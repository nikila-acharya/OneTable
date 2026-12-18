"use client";

/**
 * WP-5.4 wake lock: a phone must not sleep while a parent reads steps with
 * wet hands. The Screen Wake Lock API is a Chromium/Safari feature with real
 * failure modes — not supported at all (desktop Firefox), refused by policy,
 * or SILENTLY RELEASED by the browser whenever the tab hides (spec). So:
 * request on active, re-request when the tab becomes visible again, and
 * release on cleanup. Every branch is guarded — the app must cook exactly
 * the same with the API absent; the lock is a convenience, never a
 * dependency. No UI, so this is unit-testable against a stubbed navigator.
 */
import { useEffect } from "react";

interface WakeSentinelLike {
  release: () => Promise<void>;
}
interface WakeLockLike {
  request: (type: "screen") => Promise<WakeSentinelLike>;
}

function wakeLock(): WakeLockLike | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & { wakeLock?: WakeLockLike };
  return nav.wakeLock && typeof nav.wakeLock.request === "function" ? nav.wakeLock : null;
}

export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const lock = wakeLock();
    if (!lock) return; // graceful fallback: unsupported browser, cook on
    let sentinel: WakeSentinelLike | null = null;
    let cancelled = false;
    const request = () => {
      void lock
        .request("screen")
        .then((s) => {
          if (cancelled) void s.release().catch(() => {});
          else sentinel = s;
        })
        .catch(() => {
          /* refused (battery saver, permissions policy): stay graceful */
        });
    };
    request();
    const onVisible = () => {
      // The browser drops the sentinel when the tab hides; re-arm on return.
      if (document.visibilityState === "visible") request();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      const s = sentinel;
      sentinel = null;
      if (s) void s.release().catch(() => {});
    };
  }, [active]);
}
