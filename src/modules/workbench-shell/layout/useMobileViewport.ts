import { useEffect, useSyncExternalStore } from 'react';

export const MOBILE_BREAKPOINT_QUERY = '(max-width: 767px)';

function getIsMobileSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return Boolean(window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches);
}

function subscribeMobileBreakpoint(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia(MOBILE_BREAKPOINT_QUERY);
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', listener);
    return () => mql.removeEventListener('change', listener);
  }
  mql.addListener?.(listener);
  return () => mql.removeListener?.(listener);
}

/**
 * Reactively tracks whether the viewport is in mobile drawer mode (`<768px`).
 * Backed by `useSyncExternalStore` so it stays tear-free and emits zero effect setState warnings.
 */
export function useIsMobileViewport(): boolean {
  return useSyncExternalStore(
    subscribeMobileBreakpoint,
    getIsMobileSnapshot,
    () => false,
  );
}

/**
 * Tracks mobile virtual keyboard height via `window.visualViewport` and exports it
 * to `--keyboard-height` on `<html>` so Capacitor Android & mobile Safari layouts
 * never hide active inputs or drawers behind the soft keyboard.
 */
export function useVisualViewportKeyboardInset(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const viewport = window.visualViewport;
    if (!viewport) return undefined;

    const update = () => {
      const keyboardHeight = Math.max(
        0,
        Math.round(window.innerHeight - viewport.height - viewport.offsetTop),
      );
      document.documentElement.style.setProperty('--keyboard-height', `${keyboardHeight}px`);
    };

    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      document.documentElement.style.removeProperty('--keyboard-height');
    };
  }, []);
}
