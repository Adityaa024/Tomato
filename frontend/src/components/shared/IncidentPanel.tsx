import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import { friendlyErrorMessage, friendlyOrderRef } from '@/lib/labels';
import type { IncidentItem, UserRole } from '@/types/api';

const CATEGORIES_BY_ROLE: Record<Exclude<UserRole, 'admin' | 'demo_admin'>, Array<{ value: string; label: string }>> = {
  customer: [
    { value: 'ORDER_DELAYED', label: 'Order delayed' },
    { value: 'RIDER_NOT_MOVING', label: 'Delivery partner not moving' },
    { value: 'RIDER_UNREACHABLE', label: 'Delivery partner unreachable' },
    { value: 'STATUS_CONCERN', label: 'Delivery status concern' },
    { value: 'OTHER_DELIVERY_ISSUE', label: 'Other delivery issue' },
  ],
  restaurant: [
    { value: 'PREP_DELAYED', label: 'Food preparation delayed' },
    { value: 'ORDER_UNAVAILABLE', label: 'Order unavailable' },
    { value: 'RIDER_NOT_ARRIVED', label: 'Rider has not arrived' },
    { value: 'PICKUP_PROBLEM', label: 'Pickup problem' },
  ],
  rider: [
    { value: 'RESTAURANT_DELAY', label: 'Restaurant delay' },
    { value: 'CUSTOMER_UNREACHABLE', label: 'Unable to reach customer' },
    { value: 'INCORRECT_ADDRESS', label: 'Incorrect delivery location' },
    { value: 'VEHICLE_BREAKDOWN', label: 'Vehicle breakdown' },
    { value: 'CONNECTIVITY_PROBLEM', label: 'Connectivity problem' },
    { value: 'ASSISTANCE_REQUIRED', label: 'Delivery assistance required' },
  ],
};

function stateVariant(state: IncidentItem['state']): 'amber' | 'blue' | 'emerald' | 'neutral' {
  if (state === 'OPEN') return 'amber';
  if (state === 'ACKNOWLEDGED' || state === 'IN_PROGRESS') return 'blue';
  if (state === 'RESOLVED') return 'emerald';
  return 'neutral';
}

export function IncidentReportModal({
  orderId,
  role,
  onClose,
}: {
  orderId: string;
  role: Exclude<UserRole, 'admin' | 'demo_admin'>;
  onClose: () => void;
}) {
  const categories = CATEGORIES_BY_ROLE[role];
  const [category, setCategory] = useState(categories[0]!.value);
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [items, setItems] = useState<IncidentItem[]>([]);

  const loadExisting = useCallback(async () => {
    try {
      const res = await api.listOrderIncidents(orderId);
      setItems(res.incidents);
    } catch {
      // ignore
    }
  }, [orderId]);

  useEffect(() => {
    void loadExisting();
  }, [loadExisting]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (description.trim().length < 5) {
      setError('Please describe the issue in at least 5 characters.');
      return;
    }
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      await api.createIncident({
        order_id: orderId,
        category,
        description: description.trim(),
      });
      setDescription('');
      setSuccess('Your report has been logged for our operations team.');
      await loadExisting();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? friendlyErrorMessage(err.code, err.message, err.details)
          : 'Could not submit issue report.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Report delivery issue">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={onClose} />
      <div className="relative z-10 w-full max-w-md surface-card shadow-xl p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4 text-[#E23744]" />
              Report Issue · {friendlyOrderRef(orderId)}
            </h3>
            <p className="text-[11px] text-gray-500">
              Our operations team receives this alert immediately. Reporting does not automatically change your order status.
            </p>
          </div>
          <button type="button" onClick={onClose} className="h-7 w-7 rounded-md hover:bg-[var(--bg-muted)] flex items-center justify-center text-gray-500 cursor-pointer" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-gray-700 dark:text-gray-200">Issue category</span>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 text-sm"
            >
              {categories.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-gray-700 dark:text-gray-200">Details</span>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={1000}
              rows={3}
              placeholder="Briefly describe what is happening…"
              className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-2.5 text-sm"
            />
          </label>

          {error && (
            <p className="rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
              {error}
            </p>
          )}
          {success && (
            <p className="rounded-lg bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
              <CheckCircle2 className="h-3.5 w-3.5" /> {success}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              Submit Report
            </Button>
          </div>
        </form>

        {items.length > 0 && (
          <div className="border-t border-[var(--border-color)] pt-3 space-y-2">
            <p className="text-xs font-semibold text-gray-700 dark:text-gray-200">
              Existing Reports ({items.length})
            </p>
            <ul className="space-y-2 text-xs">
              {items.map((it) => (
                <li key={it.id} className="rounded-lg bg-[var(--bg-muted)] p-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-gray-900 dark:text-white">
                      {it.category.replaceAll('_', ' ')}
                    </span>
                    <Badge variant={stateVariant(it.state)}>{it.state.replaceAll('_', ' ')}</Badge>
                  </div>
                  <p className="text-gray-600 dark:text-gray-300 break-words">{it.description}</p>
                  {it.resolution_note && (
                    <p className="text-[11px] text-emerald-700 dark:text-emerald-300">
                      Resolution: {it.resolution_note}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
