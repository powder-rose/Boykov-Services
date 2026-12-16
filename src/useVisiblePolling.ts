import { useCallback, useEffect, useRef } from "react";

export function useVisiblePolling(
  enabled: boolean,
  interval: number,
  load: (signal: AbortSignal) => Promise<void>,
) {
  const pending = useRef<AbortController | null>(null);
  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  const refresh = useCallback(async () => {
    if (!enabled || document.hidden || !navigator.onLine || pending.current)
      return;
    const request = new AbortController();
    pending.current = request;
    try {
      await load(request.signal);
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, [enabled, load]);

  useEffect(() => {
    if (!enabled) return;
    const onVisibilityChange = () => {
      if (document.hidden) cancel();
      else void refresh();
    };
    void refresh();
    const timer = window.setInterval(refresh, interval);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", cancel);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", cancel);
      window.removeEventListener("pageshow", refresh);
      cancel();
    };
  }, [enabled, interval, refresh, cancel]);

  return refresh;
}
