/**
 * Minimal lifecycle contract that `AcpServerRetirementGuard` requires from a
 * pooled ACP server instance.
 */
export type AcpGuardedServer = {
  readonly poolKey: string;
  readonly dialectId: string;
  readonly isExited: boolean;
  stop(): Promise<void>;
};

/** Handle tracking an in-flight `pool.open()` call so retirements can invalidate it. */
export type AcpOpenToken = {
  readonly key: string;
  readonly dialectId: string;
  retired: boolean;
};

/**
 * Prevents overlapping dual-instance races during ACP server shutdown/crash.
 *
 * Distinguishes two retirement modes:
 * - `draining`: healthy old server finishing active sibling leases (e.g. after
 *   config/credential fingerprint change). Does NOT block new servers.
 * - `retired` / `stopping`: broken, timed-out, or force-stopped server awaiting
 *   confirmed OS root exit. Blocks any `open()` for the same `poolKey` via
 *   `awaitForKey()` until OS exit is proven, retrying failed stops rather than
 *   silently spawning a conflicting second instance.
 */
export class AcpServerRetirementGuard {
  private readonly draining = new Set<AcpGuardedServer>();
  private readonly retiredByKey = new Map<string, Set<AcpGuardedServer>>();
  private readonly failedStopsByKey = new Map<string, Set<AcpGuardedServer>>();
  private readonly activeOpens = new Set<AcpOpenToken>();
  private readonly keyWaiters = new Map<string, Set<() => void>>();

  beginOpen(meta: { key: string; dialectId: string }): AcpOpenToken {
    const token: AcpOpenToken = {
      key: meta.key,
      dialectId: meta.dialectId,
      retired: false,
    };
    this.activeOpens.add(token);
    return token;
  }

  endOpen(token: AcpOpenToken): void {
    this.activeOpens.delete(token);
  }

  invalidateActiveOpens(predicate: (token: AcpOpenToken) => boolean): void {
    for (const token of this.activeOpens) {
      if (predicate(token)) {
        token.retired = true;
      }
    }
  }

  markDraining(server: AcpGuardedServer): void {
    if (server.isExited) {
      this.clearExited(server);
      return;
    }
    this.draining.add(server);
  }

  isDraining(server: AcpGuardedServer): boolean {
    return this.draining.has(server);
  }

  /**
   * Transitions a server into the guarded `retired / stopping` state for its
   * `poolKey`. Any concurrent or subsequent `awaitForKey(server.poolKey)` will
   * block until `clearExited(server)` is called after confirmed OS exit.
   */
  markRetired(server: AcpGuardedServer): void {
    this.draining.delete(server);
    if (server.isExited) {
      this.clearExited(server);
      return;
    }
    let set = this.retiredByKey.get(server.poolKey);
    if (!set) {
      set = new Set();
      this.retiredByKey.set(server.poolKey, set);
    }
    set.add(server);
  }

  markStopFailed(server: AcpGuardedServer): void {
    if (server.isExited) {
      this.clearExited(server);
      return;
    }
    this.markRetired(server);
    let set = this.failedStopsByKey.get(server.poolKey);
    if (!set) {
      set = new Set();
      this.failedStopsByKey.set(server.poolKey, set);
    }
    set.add(server);
  }

  clearExited(server: AcpGuardedServer): void {
    this.draining.delete(server);

    const failedSet = this.failedStopsByKey.get(server.poolKey);
    if (failedSet) {
      failedSet.delete(server);
      if (failedSet.size === 0) {
        this.failedStopsByKey.delete(server.poolKey);
      }
    }

    const retiredSet = this.retiredByKey.get(server.poolKey);
    if (retiredSet) {
      retiredSet.delete(server);
      if (retiredSet.size === 0) {
        this.retiredByKey.delete(server.poolKey);
        this.wakeKeyWaiters(server.poolKey);
      }
    }
  }

  hasRetiredForKey(key: string): boolean {
    const set = this.retiredByKey.get(key);
    return Boolean(set && set.size > 0);
  }

  getDrainingServers(): AcpGuardedServer[] {
    return [...this.draining];
  }

  getRetiredServers(): AcpGuardedServer[] {
    const result: AcpGuardedServer[] = [];
    for (const set of this.retiredByKey.values()) {
      for (const server of set) {
        result.push(server);
      }
    }
    return result;
  }

  /**
   * Waits until every retired/stopping server for `key` has confirmed OS exit.
   *
   * If a previous stop failed to confirm exit, retries `stop()` once; if the
   * old process still refuses to exit, throws instead of allowing overlapping
   * dual instances.
   */
  async awaitForKey(key: string, signal?: AbortSignal): Promise<void> {
    this.throwIfAborted(signal);

    // Retry any previously failed stops for this key before waiting.
    const failed = this.failedStopsByKey.get(key);
    if (failed && failed.size > 0) {
      for (const server of [...failed]) {
        this.throwIfAborted(signal);
        if (server.isExited) {
          this.clearExited(server);
          continue;
        }
        try {
          await server.stop();
        } catch (error) {
          if (!server.isExited) {
            throw new Error(
              `Previous ACP server for key "${key.slice(0, 12)}" failed to exit after retry: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        if (server.isExited) {
          this.clearExited(server);
        } else {
          throw new Error(
            `Previous ACP server for key "${key.slice(0, 12)}" did not confirm OS exit; refusing overlapping respawn`,
          );
        }
      }
    }

    while (this.hasRetiredForKey(key)) {
      this.throwIfAborted(signal);

      // Re-check whether any retired server already finished exiting.
      const current = this.retiredByKey.get(key);
      if (current) {
        for (const server of [...current]) {
          if (server.isExited) {
            this.clearExited(server);
          }
        }
      }
      if (!this.hasRetiredForKey(key)) {
        return;
      }

      await new Promise<void>((resolve, reject) => {
        let waiters = this.keyWaiters.get(key);
        if (!waiters) {
          waiters = new Set();
          this.keyWaiters.set(key, waiters);
        }

        const onWake = () => {
          cleanup();
          resolve();
        };

        const onAbort = () => {
          cleanup();
          reject(createAbortError(signal!));
        };

        const cleanup = () => {
          waiters?.delete(onWake);
          if (waiters && waiters.size === 0) {
            this.keyWaiters.delete(key);
          }
          signal?.removeEventListener('abort', onAbort);
        };

        waiters.add(onWake);
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
  }

  private wakeKeyWaiters(key: string): void {
    const waiters = this.keyWaiters.get(key);
    if (!waiters) {
      return;
    }
    this.keyWaiters.delete(key);
    for (const wake of waiters) {
      wake();
    }
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
  }
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error(typeof signal.reason === 'string' ? signal.reason : 'Aborted');
  error.name = 'AbortError';
  return error;
}
