"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

/**
 * Loads a JSON endpoint and refreshes it every `intervalMs` while the tab is
 * visible, so new documents and status changes appear without reloading.
 */
export function usePoll<T>(path: string | null, intervalMs = 3000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (!path || busy.current) return;
    busy.current = true;
    try {
      setData(await api<T>(path));
      setError(null);
      setUpdatedAt(new Date());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busy.current = false;
    }
  }, [path]);

  useEffect(() => {
    void load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, intervalMs);
    return () => clearInterval(t);
  }, [load, intervalMs]);

  return { data, error, updatedAt, reload: load };
}
