import React, { useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Loader2,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, formatEta, shortId } from '@/lib/utils';
import type { AdminOrder, SupportAskResponse } from '@/types/api';

interface AiSupportDrawerProps {
  open: boolean;
  orders: AdminOrder[];
  selectedOrderId: string | null;
  onSelectOrderId: (orderId: string) => void;
  onClose: () => void;
}

const PRESET_QUESTIONS = [
  'Where is my order?',
  'Why is my order late?',
  'Has my payment succeeded?',
];

export function AiSupportDrawer({
  open,
  orders,
  selectedOrderId,
  onSelectOrderId,
  onClose,
}: AiSupportDrawerProps) {
  const [question, setQuestion] = useState('Where is my order?');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SupportAskResponse | null>(null);
  const [expandedTools, setExpandedTools] = useState<Record<number, boolean>>({});
  const [showRawJson, setShowRawJson] = useState(false);

  if (!open) return null;

  const activeOrderId = selectedOrderId || orders[0]?.id || '';

  async function runAsk(q: string) {
    if (!activeOrderId || !q.trim()) return;
    setLoading(true);
    setError(null);
    setExpandedTools({});
    try {
      const res = await api.askSupport(activeOrderId, q.trim());
      setResult(res);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(
          err.status === 429
            ? `Rate limited (HTTP 429). Retry in ${err.retryAfterSec ?? 10}s.`
            : `${err.code}: ${err.message}`,
        );
      } else {
        setError('Failed to query /api/support/ask.');
      }
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void runAsk(question);
  }

  const isLiveGemini = result?.provider === 'gemini';

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/50" onClick={onClose}>
      <aside
        className="w-full max-w-md h-full bg-[#18181B] border-l border-[#27272A] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Grounded AI Support Inspector"
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#27272A] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Bot className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="text-xs font-semibold text-zinc-100">Grounded AI Support Inspector</h2>
              <p className="text-[10px] text-zinc-500">POST /api/support/ask · Read-only bound tools</p>
            </div>
          </div>
          <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close AI Support drawer">
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Order Selector & Prompt Form */}
        <div className="p-3 border-b border-[#27272A] space-y-2.5 shrink-0">
          <div>
            <label htmlFor="ai-order-select" className="block text-[10px] uppercase tracking-wider text-zinc-500 mb-1">
              Target Order
            </label>
            <select
              id="ai-order-select"
              value={activeOrderId}
              onChange={(e) => onSelectOrderId(e.target.value)}
              className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-[11px] font-mono-tabular text-zinc-200 focus:outline-none focus:border-zinc-500"
            >
              {orders.length === 0 && <option value="">No orders available</option>}
              {orders.map((o) => (
                <option key={o.id} value={o.id}>
                  #{shortId(o.id)} · {o.status} · {o.restaurant_name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {PRESET_QUESTIONS.map((pq) => (
              <button
                key={pq}
                type="button"
                disabled={loading || !activeOrderId}
                onClick={() => {
                  setQuestion(pq);
                  void runAsk(pq);
                }}
                className="rounded border border-[#27272A] bg-[#09090B] px-2 py-1 text-[10px] text-zinc-300 hover:border-zinc-500 hover:text-white transition-colors cursor-pointer disabled:opacity-40"
              >
                {pq}
              </button>
            ))}
          </div>

          <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about status, ETA, payment, or delay…"
              className="flex-1 h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
            />
            <Button type="submit" size="sm" variant="emerald" disabled={loading || !activeOrderId}>
              {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              Ask
            </Button>
          </form>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          {error && (
            <div className="rounded-md border border-red-500/30 bg-red-500/10 p-2.5 text-[11px] text-red-300">
              {error}
            </div>
          )}

          {loading && (
            <div className="rounded-md border border-[#27272A] bg-[#09090B] p-4 flex items-center gap-2 text-xs text-zinc-400">
              <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
              Executing authorized read-only tools &amp; verifying grounding…
            </div>
          )}

          {!loading && !result && !error && (
            <div className="rounded-md border border-dashed border-[#27272A] p-6 text-center text-xs text-zinc-500">
              Select an order and ask a question to inspect live Gemini tool calls, grounding verification, and deterministic delay classification.
            </div>
          )}

          {result && !loading && (
            <>
              {/* Provider + Grounding Badges */}
              <div className="flex items-center flex-wrap gap-1.5">
                <Badge variant={isLiveGemini ? 'emerald' : 'amber'}>
                  <Cpu className="h-2.5 w-2.5" />
                  {isLiveGemini ? 'LIVE GEMINI' : result.provider}
                </Badge>
                <Badge variant={result.grounded ? 'emerald' : 'red'}>
                  <ShieldCheck className="h-2.5 w-2.5" />
                  {result.grounded ? 'GROUNDED' : 'UNGROUNDED'}
                </Badge>
                {result.grounding_override && (
                  <Badge variant="amber">
                    <AlertTriangle className="h-2.5 w-2.5" /> GUARD OVERRIDE
                  </Badge>
                )}
              </div>

              {result.fallback_reason && (
                <div className="rounded border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[10px] font-mono-tabular text-amber-300">
                  Fallback reason: {result.fallback_reason}
                </div>
              )}

              {/* Natural-language answer */}
              <div className="rounded-md border border-[#27272A] bg-[#09090B] p-3">
                <div className="text-[9px] uppercase tracking-wider text-zinc-500 mb-1">Answer</div>
                <p className="text-xs leading-relaxed text-zinc-100">{result.answer}</p>
              </div>

              {/* Authoritative Facts Grid */}
              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2">
                  <span className="text-zinc-500 uppercase text-[9px]">Order Status</span>
                  <div className="font-mono-tabular text-zinc-100 font-semibold mt-0.5">{result.order_status}</div>
                </div>
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2">
                  <span className="text-zinc-500 uppercase text-[9px]">Payment</span>
                  <div className="font-mono-tabular text-zinc-100 font-semibold mt-0.5">{result.payment_status}</div>
                </div>
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2">
                  <span className="text-zinc-500 uppercase text-[9px]">ETA</span>
                  <div className="font-mono-tabular text-zinc-100 font-semibold mt-0.5">
                    {formatEta(result.eta_seconds)} ({result.eta_status})
                  </div>
                </div>
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2">
                  <span className="text-zinc-500 uppercase text-[9px]">Delay Class</span>
                  <div
                    className={cn(
                      'font-mono-tabular font-semibold mt-0.5',
                      result.delay_reason.severity === 'high'
                        ? 'text-red-400'
                        : result.delay_reason.severity === 'medium'
                          ? 'text-amber-400'
                          : 'text-emerald-400',
                    )}
                  >
                    {result.delay_reason.code}
                  </div>
                </div>
              </div>

              <div className="rounded border border-[#27272A] bg-[#09090B] px-2.5 py-2 text-[10px] text-zinc-400">
                <span className="text-zinc-500 uppercase text-[9px] block mb-0.5">Delay Evidence</span>
                {result.delay_reason.evidence}
              </div>

              {/* Tool Execution Steps (prompt-kit inspired structured trace) */}
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 mb-1.5">
                  Tool Execution Trace ({result.tool_calls.length})
                </div>
                <div className="space-y-1.5 border-l border-[#27272A] pl-3 ml-1.5">
                  {result.tool_calls.map((tc, idx) => {
                    const expanded = Boolean(expandedTools[idx]);
                    return (
                      <div key={`${tc.name}-${idx}`} className="relative">
                        <span
                          className={cn(
                            'absolute -left-[17px] top-2.5 h-2 w-2 rounded-full border border-[#09090B]',
                            tc.ok ? 'bg-emerald-400' : 'bg-red-400',
                          )}
                        />
                        <div className="rounded border border-[#27272A] bg-[#09090B]">
                          <button
                            type="button"
                            onClick={() => setExpandedTools((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                            className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-zinc-900/80"
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <CheckCircle2
                                className={cn('h-3 w-3 shrink-0', tc.ok ? 'text-emerald-400' : 'text-red-400')}
                              />
                              <span className="font-mono-tabular text-[11px] text-zinc-200 truncate">
                                {tc.name}
                              </span>
                            </div>
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                            )}
                          </button>
                          {expanded && (
                            <pre className="border-t border-[#27272A] p-2 text-[10px] font-mono-tabular text-zinc-300 overflow-x-auto max-h-40">
                              {JSON.stringify(tc.summary, null, 2)}
                            </pre>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Collapsible raw response JSON */}
              <div className="rounded border border-[#27272A] bg-[#09090B]">
                <button
                  type="button"
                  onClick={() => setShowRawJson((v) => !v)}
                  className="w-full px-2.5 py-1.5 flex items-center justify-between text-[10px] uppercase tracking-wider text-zinc-400 hover:text-zinc-200 cursor-pointer"
                >
                  <span>Raw Response JSON</span>
                  {showRawJson ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </button>
                {showRawJson && (
                  <pre className="border-t border-[#27272A] p-2.5 text-[10px] font-mono-tabular text-zinc-400 overflow-x-auto max-h-56">
                    {JSON.stringify(result, null, 2)}
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
