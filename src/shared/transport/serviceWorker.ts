import type { NodeTransport } from '@/shared/transport/types';
import { isUnifiedShell } from '@/shared/utils';

/**
 * Each machine's pages have a service worker of their own, scoped to the
 * machine: it holds the browser's push subscription for that machine and opens
 * the session of a notification that is clicked.
 */

type WorkerAddress = Pick<NodeTransport, 'resolveUrl'>;

/** main.tsx registers it for a page of one machine; the unified shell's page is outside every machine's scope, so each workspace it mounts registers its machine's. */
export function registerNodeServiceWorker(transport: WorkerAddress): void {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register(transport.resolveUrl('/sw.js')).catch((error) => {
    console.warn('Service worker registration failed:', error);
  });
}

/** The machine's registration once its worker runs, which a push subscription needs. */
export async function readyNodeServiceWorker(transport: WorkerAddress): Promise<ServiceWorkerRegistration> {
  // `ready` waits for a worker whose scope covers the page, so in the shell it never settles.
  if (!isUnifiedShell()) return navigator.serviceWorker.ready;
  const registration = await navigator.serviceWorker.register(transport.resolveUrl('/sw.js'));
  const worker = registration.installing ?? registration.waiting;
  if (registration.active || !worker) return registration;
  await new Promise<void>((resolve, reject) => {
    worker.addEventListener('statechange', () => {
      if (worker.state === 'activated') resolve();
      else if (worker.state === 'redundant') reject(new Error('The service worker was not installed'));
    });
  });
  return registration;
}
