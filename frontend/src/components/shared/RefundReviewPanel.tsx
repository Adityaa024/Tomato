import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Eye, RefreshCw, ShieldAlert, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import { friendlyCurrency, friendlyOrderRef } from '@/lib/labels';

interface AdminRefundRow {
  id: string;
  order_id: string;
  evidence_id: string | null;
  amount: number;
  payment_amount: number;
  refund_type: string;
  complaint_category: string;
  status: string;
  policy_decision: string;
  reason: string;
  review_note: string | null;
  appeal_note: string | null;
  is_simulated: boolean;
  escalated: boolean;
  created_at: string;
}

/**
 * Genuine Admin-only complaint & simulated refund review queue.
 * Fetches private evidence photos with Bearer Authorization header as short-lived Blob URLs.
 */
export function RefundReviewPanel() {
  const [rows, setRows] = useState<AdminRefundRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [noteById, setNoteById] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewBlob, setPreviewBlob] = useState<{ refundId: string; url: string } | null>(null);
  const previewBlobUrlRef = useRef<string | null>(null);

  const loadQueue = useCallback(async () => {
    try {
      const res = await api.listAdminRefunds();
      setRows(res.refunds);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load refund queue. Please retry.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadQueue();
    return () => {
      if (previewBlobUrlRef.current) {
        URL.revokeObjectURL(previewBlobUrlRef.current);
        previewBlobUrlRef.current = null;
      }
    };
  }, [loadQueue]);

  async function viewEvidence(refundId: string, evidenceId: string) {
    try {
      if (previewBlobUrlRef.current) {
        URL.revokeObjectURL(previewBlobUrlRef.current);
        previewBlobUrlRef.current = null;
      }
      const url = await api.fetchPrivateEvidenceBlobUrl(evidenceId);
      previewBlobUrlRef.current = url;
      setPreviewBlob({ refundId, url });
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Could not load private evidence image.');
    }
  }

  async function transition(refundId: string, nextStatus: string) {
    setBusyId(refundId);
    setNotice(null);
    try {
      await api.transitionAdminRefund(refundId, nextStatus, noteById[refundId]);
      setNotice(`Refund moved to ${nextStatus} (simulated mock refund).`);
      await loadQueue();
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Refund transition failed.');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="surface-card p-5 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-gray-900 dark:text-white flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-[#E23744]" />
            Food Quality &amp; Simulated Refund Queue
          </h3>
          <p className="text-xs text-gray-500">
            Admin-only review queue. Read-only demo admins cannot access private customer photos or approve refunds.
          </p>
        </div>
        <Button size="xs" variant="outline" onClick={() => void loadQueue()}>
          <RefreshCw className="h-3.5 w-3.5" /> Refresh
        </Button>
      </div>

      {notice && (
        <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
          {notice}
        </div>
      )}

      {loading ? (
        <p className="text-xs text-gray-500">Loading refund queue…</p>
      ) : error ? (
        <div role="alert" className="rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-xs text-gray-500">No simulated refund requests yet.</p>
      ) : (
        <div className="space-y-3">
          {rows.map((r) => (
            <div key={r.id} className="rounded-xl border border-[var(--border-color)] p-4 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-bold text-gray-900 dark:text-white">{friendlyOrderRef(r.order_id)}</span>
                  <Badge variant="neutral">{r.complaint_category.replaceAll('_', ' ')}</Badge>
                  <Badge variant={r.status === 'REFUNDED' ? 'emerald' : r.status === 'REJECTED' ? 'red' : 'amber'}>
                    {r.status}
                  </Badge>
                  <Badge variant="neutral">{r.policy_decision}</Badge>
                </div>
                <span className="font-bold font-tabular text-sm">
                  {friendlyCurrency(r.amount)} / {friendlyCurrency(r.payment_amount)}
                </span>
              </div>

              <p className="text-gray-600 dark:text-gray-300">{r.reason}</p>
              {r.appeal_note && (
                <p className="text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 rounded px-2 py-1">
                  <strong>Appeal:</strong> {r.appeal_note}
                </p>
              )}

              {r.evidence_id && (
                <div className="space-y-2">
                  <Button size="xs" variant="outline" onClick={() => void viewEvidence(r.id, r.evidence_id!)}>
                    <Eye className="h-3 w-3" /> View Restricted Photo
                  </Button>
                  {previewBlob?.refundId === r.id && (
                    <img
                      src={previewBlob.url}
                      alt="Restricted customer complaint evidence"
                      className="max-h-56 rounded-lg border border-[var(--border-color)]"
                    />
                  )}
                </div>
              )}

              {['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING'].includes(r.status) && (
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-color)]">
                  <input
                    value={noteById[r.id] ?? ''}
                    onChange={(e) => setNoteById((prev) => ({ ...prev, [r.id]: e.target.value }))}
                    placeholder="Admin review note (optional)…"
                    className="flex-1 min-w-[180px] h-8 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 text-xs"
                  />
                  {r.status === 'UNDER_REVIEW' || r.status === 'REQUESTED' ? (
                    <Button size="xs" variant="emerald" disabled={busyId === r.id} onClick={() => void transition(r.id, 'APPROVED')}>
                      <CheckCircle2 className="h-3 w-3" /> Approve
                    </Button>
                  ) : null}
                  {r.status === 'APPROVED' || r.status === 'PROCESSING' ? (
                    <Button size="xs" variant="emerald" disabled={busyId === r.id} onClick={() => void transition(r.id, 'REFUNDED')}>
                      <CheckCircle2 className="h-3 w-3" /> Complete Simulated Refund
                    </Button>
                  ) : null}
                  <Button size="xs" variant="danger" disabled={busyId === r.id} onClick={() => void transition(r.id, 'REJECTED')}>
                    <XCircle className="h-3 w-3" /> Reject
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
