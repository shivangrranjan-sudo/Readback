// read with fetch() since EventSource can't send an Authorization header
import { getToken } from "./api.ts";

type Listener = () => void;
const listeners = new Set<Listener>();
let controller: AbortController | null = null;
let connected = false;
let everConnected = false;
let retry: ReturnType<typeof setTimeout> | undefined;

export const liveConnected = () => connected;

const notify = () => listeners.forEach((fn) => fn());

async function connect(): Promise<void> {
  const mine = new AbortController();
  controller = mine;
  let giveUp = false;
  try {
    const res = await fetch("/api/events", {
      headers: { authorization: `Bearer ${getToken() ?? ""}`, accept: "text/event-stream" },
      signal: mine.signal,
    });
    // 401: bad token, 404: older server
    if (res.status === 401 || res.status === 404) giveUp = true;
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

    connected = true;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // events are separated by a blank line
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.+)$/m.exec(block)?.[1];
        if (event === "change") notify();
        else if (event === "ready") {
          // may have missed changes while offline
          if (everConnected) notify();
          everConnected = true;
        }
      }
    }
  } catch {
    /* aborted or network error: fall through to reconnect */
  } finally {
    connected = false;
    if (controller === mine) {
      controller = null;
      if (listeners.size > 0 && !giveUp) {
        retry = setTimeout(() => {
          retry = undefined;
          void connect();
        }, 3000);
      }
    }
  }
}

export function subscribeLive(fn: Listener): () => void {
  listeners.add(fn);
  if (!controller && retry === undefined) void connect();
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      clearTimeout(retry);
      retry = undefined;
      controller?.abort();
      controller = null;
      everConnected = false;
    }
  };
}
