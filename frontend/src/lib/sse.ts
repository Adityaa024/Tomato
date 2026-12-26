import { API_BASE_URL } from '@/lib/api';
import { getStoredToken } from '@/lib/auth';
import type { StreamConnectionState } from '@/types/api';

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
 * exponential backoff reconnection, jitter, frame deduplication, and clean abort disposal.
 */
export async function connectAuthenticatedSse(opts: ConnectSseOptions): Promise<void> {
  let attempt = 0;
  // Durable numeric cursor persisted across reconnects for this connection path (BUG-05).
  let lastDurableEventId: string | null = null;

  while (!opts.signal.aborted) {
    const token = getStoredToken();
    if (!token) {
      opts.onStateChange('disconnected');
      opts.onAuthExpired?.();
      return;
    }

    opts.onStateChange(attempt === 0 ? 'connecting' : 'reconnecting');

    try {
      // Deduplicate repeated non-snapshot frames within a connection; keep durable cursor across reconnects.
      let lastSeenId: string | null = null;
      const reqHeaders: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      };
      if (attempt > 0 && lastDurableEventId && /^\d+$/.test(lastDurableEventId)) {
        reqHeaders['Last-Event-ID'] = lastDurableEventId;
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
          // Always process authoritative snapshot frames on reconnect even if id === '1'.
          if (event !== 'snapshot' && id && id === lastSeenId) continue;
          if (id) {
            lastSeenId = id;
            // Record durable numeric cursor emitted by snapshot / replay events for Last-Event-ID reconnect.
            if ((event === 'snapshot' || event === 'replay') && /^\d+$/.test(id)) {
              lastDurableEventId = id;
            }
          }

          const data = dataLines.join('\n');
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
