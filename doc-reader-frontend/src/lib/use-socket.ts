"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getToken, signOut, WS_URL, type ServerEvent } from "./api";

export type SocketStatus = "connecting" | "open" | "closed";

/**
 * One authenticated WebSocket to the backend. Reconnects with backoff when the
 * connection drops; a 4001 close (token expired) or a refused upgrade ends the session.
 */
export function useSocket(onEvent: (event: ServerEvent) => void) {
  const [status, setStatus] = useState<SocketStatus>("connecting");
  const wsRef = useRef<WebSocket | null>(null);
  const handlerRef = useRef(onEvent);

  useEffect(() => {
    handlerRef.current = onEvent;
  });

  useEffect(() => {
    let stopped = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    function connect() {
      const token = getToken();
      if (!token) return signOut();
      setStatus("connecting");
      const ws = new WebSocket(`${WS_URL}?token=${encodeURIComponent(token)}`);
      wsRef.current = ws;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        attempt = 0;
        setStatus("open");
      };
      ws.onmessage = (e) => {
        try {
          handlerRef.current(JSON.parse(e.data) as ServerEvent);
        } catch {
          /* ignore malformed messages */
        }
      };
      ws.onclose = (e) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (stopped) return;
        setStatus("closed");
        if (e.code === 4001) return signOut("expired");
        attempt++;
        // A refused upgrade (bad token) also closes before opening; the REST
        // 401 handler will sign out if that is the cause. Keep retrying otherwise.
        const delay = Math.min(1000 * 2 ** (opened ? 0 : attempt - 1), 15000);
        retryTimer = setTimeout(connect, delay);
      };
    }

    connect();
    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, []);

  const send = useCallback((message: unknown): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
  }, []);

  return { status, send };
}
