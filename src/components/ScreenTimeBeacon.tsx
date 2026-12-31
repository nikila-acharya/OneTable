"use client";

/**
 * WP-7.4 (M7) — dwell-time beacon for §15 "user planning time per week".
 * The server cannot see when a tab goes idle, so the screen itself reports
 * how long it was visible: one POST with keepalive on page hide / unmount,
 * `seconds` clamped by the server registry (≤4h per send).
 *
 * Renders NOTHING. Opt-in is enforced server-side per event (an opted-out
 * household gets {tracked:false} and no row), so this component can be
 * mounted unconditionally. Event names are fixed to the two beacon-only
 * registry entries — a typo here is rejected, not silently stored.
 */
import { useEffect } from "react";

export function ScreenTimeBeacon({ screen }: { screen: "plan" | "list" }) {
  useEffect(() => {
    const event = screen === "plan" ? "plan_screen_time" : "list_screen_time";
    const startedAt = Date.now();
    let sent = false;
    const send = () => {
      if (sent) return;
      sent = true;
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      // Under 5s of dwell is navigation noise, not planning time.
      if (seconds < 5) return;
      void fetch("/api/analytics/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event, props: { seconds } }),
        keepalive: true,
      }).catch(() => {});
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") send();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", send);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", send);
      send();
    };
  }, [screen]);
  return null;
}
