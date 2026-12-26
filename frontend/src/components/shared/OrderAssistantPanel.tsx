import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  MessageCircleQuestion,
  RefreshCw,
  Send,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import {
  friendlyCurrency,
  friendlyDisplayName,
  friendlyErrorMessage,
  friendlyOrderRef,
  friendlyStatus,
} from '@/lib/labels';
import { cn } from '@/lib/utils';
import type { OrderItem, OrderStatus, SupportAskResponse } from '@/types/api';

interface SimpleOrderOption {
  id: string;
  status: OrderStatus;
  restaurant_name: string;
  items?: OrderItem[];
}

interface OrderAssistantPanelProps {
  orders: SimpleOrderOption[];
  selectedOrderId: string | null;
  onSelectOrderId: (id: string) => void;
}

const COMPLAINT_OPTIONS = [
  { value: 'SPOILED_FOOD', label: 'Spoiled / Bad smell' },
  { value: 'FOREIGN_OBJECT', label: 'Foreign object in food' },
  { value: 'WRONG_ITEM', label: 'Wrong item delivered' },
  { value: 'MISSING_ITEM', label: 'Missing item' },
  { value: 'FOOD_SPILLAGE', label: 'Food spillage' },
  { value: 'DAMAGED_PACKAGING', label: 'Damaged packaging' },
  { value: 'COLD_FOOD', label: 'Cold food' },
  { value: 'VEG_NONVEG_MISMATCH', label: 'Veg / non-veg mismatch' },
  { value: 'ALLERGY_CONCERN', label: 'Allergy concern' },
  { value: 'ORDER_NOT_DELIVERED', label: 'Order not delivered' },
  { value: 'DELIVERY_DELAY', label: 'Delivery delayed' },
  { value: 'OTHER', label: 'Other issue' },
];

const QUICK_PROMPTS = [
  'Where is my order?',
  'Why is it late?',
  'My food spilled',
  'Mera item missing hai',
];

interface ChatMsg {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  metadata?: Record<string, unknown>;
  created_at: string;
}

interface EvidenceSummary {
  id: string;
  complaint_category: string;
  affected_item_name: string | null;
  ai_status: string;
  ai_analysis: {
    complaint_type: string;
    visible_findings: string[];
    evidence_assessment: string;
    requires_manual_review: boolean;
    safety_disclaimer: string;
  } | null;
}

interface RefundSummary {
  id: string;
  amount: number;
  payment_amount: number;
  complaint_category: string;
  status: string;
  policy_decision: string;
  reason: string;
  is_simulated: boolean;
}

export function OrderAssistantPanel({
  orders,
  selectedOrderId,
  onSelectOrderId,
}: OrderAssistantPanelProps) {
  const activeOrderId = selectedOrderId || orders[0]?.id || '';
  const activeOrder = orders.find((o) => o.id === activeOrderId) ?? null;

  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [evidence, setEvidence] = useState<EvidenceSummary[]>([]);
  const [refunds, setRefunds] = useState<RefundSummary[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastSupport, setLastSupport] = useState<SupportAskResponse | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showPhotoBox, setShowPhotoBox] = useState(false);
  const [complaintCat, setComplaintCat] = useState('FOOD_SPILLAGE');
  const [affectedItem, setAffectedItem] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [requestingRefund, setRequestingRefund] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const loadConversation = useCallback(async () => {
    if (!activeOrderId) return;
    try {
      const data = await api.getSupportConversation(activeOrderId);
      setMessages(data.messages);
      setEvidence(data.evidence);
      setRefunds(data.refunds.refunds);
    } catch {
      // Keep UI usable even if conversation hasn't started yet
    }
  }, [activeOrderId]);

  useEffect(() => {
    setError(null);
    setNotice(null);
    setLastSupport(null);
    setShowAdvanced(false);
    setSelectedFile(null);
    setPreviewUrl(null);
    void loadConversation();
  }, [activeOrderId, loadConversation]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages.length]);

  async function sendMessage(text: string) {
    const clean = text.trim();
    if (!activeOrderId || !clean) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    const tempId = `tmp-${Date.now()}`;
    setMessages((prev) => [...prev, { id: tempId, role: 'user', content: clean, created_at: new Date().toISOString() }]);
    setInput('');
    try {
      const res = await api.sendSupportMessage(activeOrderId, clean);
      setLastSupport(res.support);
      if (res.detected_complaint) setComplaintCat(res.detected_complaint);
      if (res.requires_photo_hint) setShowPhotoBox(true);
      await loadConversation();
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      setError(
        err instanceof ApiError
          ? friendlyErrorMessage(err.code, err.message, err.details)
          : 'Could not reach the Support Assistant right now.',
      );
    } finally {
      setLoading(false);
    }
  }

  function handleFilePick(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setSelectedFile(f);
    setPreviewUrl(URL.createObjectURL(f));
  }

  async function handleUploadEvidence() {
    if (!activeOrderId || !selectedFile) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.uploadSupportEvidence({
        orderId: activeOrderId,
        file: selectedFile,
        complaintCategory: complaintCat,
        affectedItemName: affectedItem.trim() || undefined,
      });
      setSelectedFile(null);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
      setShowPhotoBox(false);
      setNotice(
        `Photo uploaded securely (metadata stripped). Assessment: ${res.evidence.ai_analysis?.evidence_assessment.replaceAll('_', ' ') ?? res.evidence.ai_status}.`,
      );
      await loadConversation();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Photo upload failed.');
    } finally {
      setUploading(false);
    }
  }

  async function handleRequestRefund(category: string, evidenceId?: string, itemName?: string) {
    if (!activeOrderId) return;
    setRequestingRefund(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.requestMockRefund(
        activeOrderId,
        `ui-ref-${activeOrderId}-${category}-${evidenceId ?? itemName ?? Date.now()}`,
        {
          complaint_category: category,
          evidence_id: evidenceId,
          affected_item_name: itemName || undefined,
        },
      );
      setNotice(
        `Simulated refund ${res.refund.status.replaceAll('_', ' ')}: ${friendlyCurrency(res.refund.amount)} (${res.refund.policy_decision.replaceAll('_', ' ')}).`,
      );
      await loadConversation();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Refund request could not be submitted.');
    } finally {
      setRequestingRefund(false);
    }
  }

  return (
    <div className="surface-card p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="h-9 w-9 rounded-full bg-[#FEF2F2] dark:bg-red-500/15 text-[#E23744] flex items-center justify-center shrink-0">
            <MessageCircleQuestion className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">Support Assistant</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              English, Hindi &amp; Hinglish · Photo evidence review · Simulated refund policy
            </p>
          </div>
        </div>
        <Button size="xs" variant="outline" onClick={() => void loadConversation()} aria-label="Refresh chat">
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </div>

      {/* Order selector */}
      <div>
        <label htmlFor="help-order-picker" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
          Order
        </label>
        <select
          id="help-order-picker"
          value={activeOrderId}
          onChange={(e) => onSelectOrderId(e.target.value)}
          className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm"
        >
          {orders.length === 0 && <option value="">No orders yet</option>}
          {orders.map((o) => (
            <option key={o.id} value={o.id}>
              {friendlyOrderRef(o.id)} — {friendlyDisplayName(o.restaurant_name)} ({friendlyStatus(o.status)})
            </option>
          ))}
        </select>
      </div>

      {/* Quick Prompts */}
      <div className="flex flex-wrap gap-1.5">
        {QUICK_PROMPTS.map((p) => (
          <button
            key={p}
            type="button"
            disabled={loading || !activeOrderId}
            onClick={() => void sendMessage(p)}
            className="rounded-full border border-[var(--border-color)] bg-[var(--bg-muted)] px-3 py-1 text-[11px] font-medium text-gray-700 dark:text-gray-200 hover:border-[#E23744] hover:text-[#E23744] cursor-pointer disabled:opacity-50"
          >
            {p}
          </button>
        ))}
        <button
          type="button"
          disabled={!activeOrderId}
          onClick={() => setShowPhotoBox((v) => !v)}
          className="inline-flex items-center gap-1 rounded-full border border-[#E23744]/40 bg-[#FEF2F2] dark:bg-red-500/10 px-3 py-1 text-[11px] font-medium text-[#E23744] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Camera className="h-3 w-3" /> Attach Photo
        </button>
      </div>

      {/* Chat Conversation Transcript */}
      <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-muted)]/40 p-3 space-y-2.5 max-h-72 overflow-y-auto">
        {messages.length === 0 ? (
          <p className="text-xs text-center text-gray-500 py-6">
            Ask about delivery status, delays, missing/wrong items, food quality, or simulated refunds. We never ask for OTPs, UPI PINs, or card details.
          </p>
        ) : (
          messages.map((m) => (
            <div
              key={m.id}
              className={cn(
                'flex flex-col max-w-[88%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-line',
                m.role === 'user'
                  ? 'ml-auto bg-[#E23744] text-white'
                  : 'mr-auto bg-[var(--bg-surface)] border border-[var(--border-color)] text-gray-900 dark:text-gray-100',
              )}
            >
              {m.role === 'assistant' && Boolean(m.metadata?.grounded) && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 mb-1">
                  <ShieldCheck className="h-3 w-3" /> Verified against live order data
                </span>
              )}
              {m.content}
            </div>
          ))
        )}
        {loading && (
          <div className="mr-auto inline-flex items-center gap-2 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] px-3 py-2 text-xs text-gray-500">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E23744]" /> Checking live order data…
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Photo Evidence Upload Panel */}
      {showPhotoBox && activeOrderId && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 p-3.5 space-y-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
              <Upload className="h-3.5 w-3.5 text-[#E23744]" /> Upload Photo Evidence (EXIF location stripped)
            </span>
            <button type="button" onClick={() => setShowPhotoBox(false)} className="text-[11px] underline cursor-pointer">
              Close
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <select
              value={complaintCat}
              onChange={(e) => setComplaintCat(e.target.value)}
              aria-label="Complaint category"
              className="h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-xs"
            >
              {COMPLAINT_OPTIONS.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
            <input
              value={affectedItem}
              onChange={(e) => setAffectedItem(e.target.value)}
              aria-label="Affected item name"
              placeholder={activeOrder?.items?.length ? `Affected item (e.g. ${activeOrder.items[0]!.name})` : 'Affected item name (optional)'}
              className="h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 text-xs"
            />
          </div>
          <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" aria-label="Upload evidence photo" onChange={handleFilePick} className="text-xs" />
          {previewUrl && (
            <img src={previewUrl} alt="Selected preview" className="h-28 rounded-lg object-cover border border-[var(--border-color)]" />
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="xs" disabled={!selectedFile || uploading} onClick={() => void handleUploadEvidence()}>
              {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
              {uploading ? 'Analyzing…' : 'Upload & Analyze'}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={requestingRefund}
              onClick={() => void handleRequestRefund(complaintCat, undefined, affectedItem)}
            >
              Request Refund Without Photo
            </Button>
          </div>
          <p className="text-[10px] text-gray-500">
            Photos are private and stripped of GPS/camera metadata. Missing photos do not automatically reject complaints like cold food or missing items.
          </p>
        </div>
      )}

      {/* Message Input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void sendMessage(input);
        }}
        className="flex items-center gap-2"
      >
        <input
          type="text"
          maxLength={500}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          aria-label="Support message"
          placeholder="Type your message (English, Hindi, or Hinglish)…"
          className="flex-1 h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 text-sm"
        />
        <Button type="submit" disabled={loading || !activeOrderId || !input.trim()}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          Send
        </Button>
      </form>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 dark:bg-red-500/10 p-2.5 text-xs text-red-700 dark:text-red-300 flex items-center gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 dark:bg-emerald-500/10 p-2.5 text-xs text-emerald-800 dark:text-emerald-200">
          {notice}
        </div>
      )}

      {/* Uploaded Evidence Findings & Refund Action */}
      {evidence.length > 0 && (
        <div className="space-y-2 border-t border-[var(--border-color)] pt-3">
          <h3 className="text-xs font-semibold text-gray-800 dark:text-gray-200">Uploaded Evidence ({evidence.length})</h3>
          {evidence.map((ev) => (
            <div key={ev.id} className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-muted)]/50 p-3 space-y-1.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge variant="neutral">{ev.complaint_category.replaceAll('_', ' ')}</Badge>
                <Badge
                  variant={
                    ev.ai_analysis?.evidence_assessment === 'SUPPORTS_COMPLAINT'
                      ? 'emerald'
                      : ev.ai_analysis?.evidence_assessment === 'ELEVATED_FOOD_SAFETY_CONCERN'
                        ? 'red'
                        : 'amber'
                  }
                >
                  {(ev.ai_analysis?.evidence_assessment ?? ev.ai_status).replaceAll('_', ' ')}
                </Badge>
              </div>
              {ev.ai_analysis?.visible_findings && (
                <p className="text-gray-700 dark:text-gray-200">{ev.ai_analysis.visible_findings.join(' · ')}</p>
              )}
              {ev.ai_analysis?.safety_disclaimer && (
                <p className="text-[10px] text-gray-500">{ev.ai_analysis.safety_disclaimer}</p>
              )}
              <Button
                size="xs"
                variant="outline"
                disabled={requestingRefund}
                onClick={() => void handleRequestRefund(ev.complaint_category, ev.id, ev.affected_item_name ?? undefined)}
              >
                Check Policy &amp; Request Simulated Refund
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Refund Status Timeline */}
      {refunds.length > 0 && (
        <div className="space-y-2 border-t border-[var(--border-color)] pt-3">
          <h3 className="text-xs font-semibold text-gray-800 dark:text-gray-200">Simulated Refunds ({refunds.length})</h3>
          {refunds.map((r) => (
            <div key={r.id} className="rounded-lg border border-[var(--border-color)] p-3 text-xs space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-gray-900 dark:text-white">
                  {friendlyCurrency(r.amount)} · {r.complaint_category.replaceAll('_', ' ')}
                </span>
                <Badge variant={r.status === 'REFUNDED' ? 'emerald' : r.status === 'REJECTED' ? 'red' : 'amber'}>
                  {r.status.replaceAll('_', ' ')} (Simulated)
                </Badge>
              </div>
              <p className="text-gray-600 dark:text-gray-300">{r.reason}</p>
            </div>
          ))}
        </div>
      )}

      {/* Expandable Tool-Call Verification Evidence */}
      {lastSupport && (
        <div className="border-t border-[var(--border-color)] pt-2">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-800 cursor-pointer"
          >
            {showAdvanced ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            Advanced tool-call evidence ({lastSupport.tool_calls.length} checks)
          </button>
          {showAdvanced && (
            <div className="mt-2 rounded-lg bg-[var(--bg-muted)] p-3 space-y-1.5 text-[11px]">
              <div className="flex flex-wrap gap-2">
                <Badge variant="emerald">Provider: {lastSupport.provider}</Badge>
                <Badge variant={lastSupport.grounded ? 'emerald' : 'red'}>Grounded: {String(lastSupport.grounded)}</Badge>
              </div>
              {lastSupport.tool_calls.map((tc, i) => (
                <div key={`${tc.name}-${i}`} className="flex items-center gap-1.5 font-mono text-gray-600 dark:text-gray-300">
                  <CheckCircle2 className={tc.ok ? 'h-3 w-3 text-emerald-600' : 'h-3 w-3 text-red-600'} />
                  {tc.name}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
