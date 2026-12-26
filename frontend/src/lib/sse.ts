import { API_BASE_URL } from '@/lib/api';
import { getStoredToken } from '@/lib/auth';
import { createSseCursorState, processSseCursor } from '@/lib/sseCursor';
import type { StreamConnectionState } from '@/types/api';

export { createSseCursorState, processSseCursor };
export type { SseCursorState } from '@/lib/sseCursor';

export interface SseFrame {
  id: string | null;
  event: string;
  data: string;
}

export interface ConnectSseOptions {
  path: string;
  onStateChange: (state: StreamConnectionState) => void;
  onEvent: (frame: SseFrame) => void;
  onAuthExpired?: () => void;
  signal: AbortSignal;
}

/**
 * Authenticated fetch-based SSE reader with Authorization header (never puts JWT in URL),
 * exponential backoff reconnection, jitter, monotonic durable Last-Event-ID tracking,
 * duplicate suppression, and clean abort disposal.
 */
export async function connectAuthenticatedSse(opts: ConnectSseOptions): Promise<void> {
  let attempt = 0;
  const cursorState = createSseCursorState();

  while (!opts.signal.aborted) {
    const token = getStoredToken();
    if (!token) {
      opts.onStateChange('disconnected');
      opts.onAuthExpired?.();
      return;
    }

    opts.onStateChange(attempt === 0 ? 'connecting' : 'reconnecting');

    try {
      const reqHeaders: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      };
      if (attempt > 0 && cursorState.lastDurableCursor !== null) {
        reqHeaders['Last-Event-ID'] = cursorState.lastDurableCursor.toString();
      }

      const res = await fetch(`${API_BASE_URL}${opts.path}`, {
        method: 'GET',
        headers: reqHeaders,
        signal: opts.signal,
      });

      if (res.status === 401) {
        opts.onStateChange('disconnected');
        opts.onAuthExpired?.();
        return;
      }

      if (res.status === 403) {
        opts.onStateChange('disconnected');
        return;
      }

      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }

      attempt = 0;
      opts.onStateChange('live');

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!opts.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawBlock = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');

          if (!rawBlock.trim()) continue;

          let id: string | null = null;
          let event = 'message';
          const dataLines: string[] = [];

          for (const line of rawBlock.split('\n')) {
            if (line.startsWith(':')) continue; // keepalive comment
            if (line.startsWith('id:')) {
              id = line.slice(3).trim();
            } else if (line.startsWith('event:')) {
              event = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }

          if (dataLines.length === 0) continue;
          const data = dataLines.join('\n');
          const decision = processSseCursor(cursorState, event, id, data);
          if (!decision.process) continue;

          opts.onEvent({ id, event, data });

          if (event === 'auth_expired') {
            opts.onStateChange('disconnected');
            opts.onAuthExpired?.();
            return;
          }
          if (event === 'done') {
            // Terminal stream completed gracefully; stop reconnecting.
            return;
          }
        }
      }
    } catch {
      if (opts.signal.aborted) {
        opts.onStateChange('disconnected');
        return;
      }
    }

    if (opts.signal.aborted) {
      opts.onStateChange('disconnected');
      return;
    }

    attempt += 1;
    opts.onStateChange('reconnecting');
    const baseMs = Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4));
    const jitterMs = Math.floor(Math.random() * 600);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, baseMs + jitterMs);
      opts.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  opts.onStateChange('disconnected');
}
