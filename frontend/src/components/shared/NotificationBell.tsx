import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, CheckCheck } from 'lucide-react';
import { api, API_BASE_URL } from '@/lib/api';
import { cn } from '@/lib/utils';
import type { NotificationItem } from '@/types/api';

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [connected, setConnected] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const loadSnapshot = useCallback(async () => {
    try {
      const res = await api.listNotifications(25);
      setItems(res.items);
      setUnread(res.unread_count);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    let es: EventSource | null = null;
    let cancelled = false;
    let retryTimer: number | null = null;

    const connect = async () => {
      if (cancelled) return;
      try {
        const { ticket } = await api.createNotificationTicket();
        if (cancelled) return;
        es = new EventSource(`${API_BASE_URL}/api/notifications/stream?ticket=${encodeURIComponent(ticket)}`);
        es.addEventListener('snapshot', (ev) => {
          try {
            const data = JSON.parse((ev as MessageEvent).data) as {
              items: NotificationItem[];
              unread_count: number;
            };
            setItems(data.items);
            setUnread(data.unread_count);
            setConnected(true);
          } catch {
            // ignore
          }
        });
        es.addEventListener('notification', (ev) => {
          try {
            const notif = JSON.parse((ev as MessageEvent).data) as NotificationItem;
            setItems((prev) => {
              if (prev.some((x) => x.id === notif.id)) return prev;
              return [notif, ...prev].slice(0, 30);
            });
            setUnread((u) => u + 1);
          } catch {
            // ignore
          }
        });
        es.onerror = () => {
          setConnected(false);
          es?.close();
          es = null;
          if (!cancelled) {
            retryTimer = window.setTimeout(() => void connect(), 5000);
          }
        };
      } catch {
        setConnected(false);
        if (!cancelled) {
          retryTimer = window.setTimeout(() => void connect(), 8000);
        }
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      es?.close();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onClickOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [open]);

  async function handleReadAll() {
    try {
      await api.markAllNotificationsRead();
      setItems((prev) => prev.map((n) => ({ ...n, read_at: n.read_at ?? new Date().toISOString() })));
      setUnread(0);
    } catch {
      // ignore
    }
  }

  async function handleReadOne(id: string) {
    try {
      await api.markNotificationRead(id);
      setItems((prev) =>
        prev.map((n) => (n.id === id ? { ...n, read_at: n.read_at ?? new Date().toISOString() } : n)),
      );
      setUnread((u) => Math.max(0, u - 1));
    } catch {
      // ignore
    }
  }

  return (
    <div className="relative" ref={wrapRef}>
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void loadSnapshot();
        }}
        className="relative h-8 w-8 rounded-lg border border-[var(--border-color)] flex items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-[var(--bg-muted)] cursor-pointer"
        aria-label="In-app notifications"
        title="In-app alerts (active while app is open)"
      >
        <Bell className="h-3.5 w-3.5" />
        {unread > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-[#E23744] text-white text-[10px] font-bold flex items-center justify-center font-tabular">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 max-w-[90vw] surface-card shadow-lg z-50 overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-[var(--border-color)] flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
                Alerts
                <span className={cn('h-1.5 w-1.5 rounded-full', connected ? 'bg-emerald-500' : 'bg-amber-500')} />
              </p>
              <p className="text-[10px] text-gray-400">Live while this tab is open</p>
            </div>
            {unread > 0 && (
              <button
                type="button"
                onClick={() => void handleReadAll()}
                className="text-[11px] font-medium text-[#E23744] hover:underline flex items-center gap-1 cursor-pointer"
              >
                <CheckCheck className="h-3 w-3" /> Mark all read
              </button>
            )}
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-[var(--border-color)]">
            {items.length === 0 ? (
              <p className="p-5 text-center text-xs text-gray-500">No alerts yet.</p>
            ) : (
              items.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => {
                    if (!n.read_at) void handleReadOne(n.id);
                  }}
                  className={cn(
                    'w-full text-left px-3.5 py-2.5 hover:bg-[var(--bg-muted)]/60 transition-colors cursor-pointer space-y-0.5',
                    !n.read_at ? 'bg-red-50/40 dark:bg-red-500/5' : '',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-gray-900 dark:text-white truncate">
                      {n.title}
                    </span>
                    {!n.read_at && <span className="h-1.5 w-1.5 rounded-full bg-[#E23744] shrink-0" />}
                  </div>
                  <p className="text-[11px] text-gray-600 dark:text-gray-300 leading-snug">{n.body}</p>
                  <p className="text-[10px] text-gray-400 font-tabular">
                    {new Date(n.created_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}
                  </p>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
