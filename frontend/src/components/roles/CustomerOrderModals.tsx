import { useState } from 'react';
import { Loader2, Receipt, Star, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import { friendlyCurrency, friendlyPayment, friendlyStatus } from '@/lib/labels';
import { cn } from '@/lib/utils';
import type { OrderReceipt } from '@/types/api';

export function ReceiptModal({
  receipt,
  onClose,
}: {
  receipt: OrderReceipt;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Order receipt">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={onClose} />
      <div className="relative z-10 w-full max-w-md surface-card shadow-xl p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-2 border-b border-[var(--border-color)] pb-3">
          <div>
            <h3 className="text-base font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
              <Receipt className="h-4 w-4 text-[#E23744]" />
              Invoice {receipt.receipt_number}
            </h3>
            <p className="text-[11px] text-gray-500">
              {new Date(receipt.placed_at).toLocaleString()} · Simulated payment record
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-7 w-7 rounded-md hover:bg-[var(--bg-muted)] flex items-center justify-center text-gray-500 cursor-pointer"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-1 text-xs">
          <p className="font-semibold text-gray-900 dark:text-white">{receipt.restaurant.name}</p>
          {receipt.restaurant.address && <p className="text-gray-500">{receipt.restaurant.address}</p>}
          <div className="flex items-center gap-2 pt-1">
            <Badge variant="neutral">{friendlyStatus(receipt.status)}</Badge>
            <Badge variant={receipt.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
              {friendlyPayment(receipt.payment_status)}
            </Badge>
          </div>
        </div>

        <div className="rounded-lg bg-[var(--bg-muted)]/70 p-3 space-y-2 text-xs">
          {receipt.items.length === 0 ? (
            <div className="flex justify-between">
              <span className="text-gray-600 dark:text-gray-300">Order total (no itemized menu)</span>
              <span className="font-semibold font-tabular">{friendlyCurrency(receipt.total, receipt.currency)}</span>
            </div>
          ) : (
            receipt.items.map((item, idx) => (
              <div key={`${item.name}-${idx}`} className="flex items-start justify-between gap-2">
                <div>
                  <span className="font-medium text-gray-900 dark:text-white">
                    {item.qty}× {item.name}
                  </span>
                  {item.addons && item.addons.length > 0 && (
                    <p className="text-[11px] text-gray-500">+ {item.addons.map((a) => a.name).join(', ')}</p>
                  )}
                </div>
                <span className="font-tabular text-gray-800 dark:text-gray-200 shrink-0">
                  {friendlyCurrency(item.price * item.qty, receipt.currency)}
                </span>
              </div>
            ))
          )}
          <div className="border-t border-[var(--border-color)] pt-2 space-y-1">
            <div className="flex justify-between text-gray-600 dark:text-gray-300">
              <span>Item subtotal</span>
              <span className="font-tabular">{friendlyCurrency(receipt.subtotal, receipt.currency)}</span>
            </div>
            <div className="flex justify-between text-gray-600 dark:text-gray-300">
              <span>Delivery fee</span>
              <span className="font-tabular">{friendlyCurrency(receipt.delivery_fee, receipt.currency)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold text-gray-900 dark:text-white pt-1">
              <span>Total Paid</span>
              <span className="font-tabular">{friendlyCurrency(receipt.total, receipt.currency)}</span>
            </div>
          </div>
        </div>

        {receipt.delivery_address && (
          <div className="text-xs text-gray-600 dark:text-gray-300">
            <span className="font-semibold text-gray-900 dark:text-white">Delivered to: </span>
            {receipt.delivery_address}
          </div>
        )}

        <p className="text-[10px] text-gray-400">
          Note: Payments on Tomato Live are simulated for demonstration purposes. No real money is charged.
        </p>
      </div>
    </div>
  );
}

export function ReviewModal({
  orderId,
  restaurantName,
  onClose,
  onSubmitted,
}: {
  orderId: string;
  restaurantName: string;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const [restRating, setRestRating] = useState(5);
  const [deliveryRating, setDeliveryRating] = useState(5);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.submitOrderReview(orderId, {
        restaurant_rating: restRating,
        delivery_rating: deliveryRating,
        comment: comment.trim() || undefined,
      });
      onSubmitted();
      onClose();
    } catch (error) {
      setErr(error instanceof ApiError ? error.message : 'Could not save your review.');
    } finally {
      setBusy(false);
    }
  }

  const Stars = ({ value, onChange, label }: { value: number; onChange: (n: number) => void; label: string }) => (
    <div className="space-y-1">
      <span className="text-xs font-medium text-gray-700 dark:text-gray-200">{label}</span>
      <div className="flex items-center gap-1">
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            onClick={() => onChange(n)}
            aria-label={`${label}: ${n} stars`}
            className="p-1 cursor-pointer"
          >
            <Star
              className={cn(
                'h-6 w-6 transition-colors',
                n <= value ? 'fill-amber-400 text-amber-400' : 'text-gray-300 dark:text-gray-600',
              )}
            />
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Rate your order">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={onClose} />
      <form onSubmit={(e) => void handleSubmit(e)} className="relative z-10 w-full max-w-sm surface-card shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between">
          <div>
            <h3 className="text-base font-semibold text-gray-900 dark:text-white">Rate your order</h3>
            <p className="text-xs text-gray-500">{restaurantName}</p>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700 cursor-pointer" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <Stars label="Food & Restaurant" value={restRating} onChange={setRestRating} />
        <Stars label="Delivery Experience" value={deliveryRating} onChange={setDeliveryRating} />

        <div>
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-200 mb-1">Comment (optional)</label>
          <textarea
            rows={3}
            maxLength={500}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Share honest feedback about food quality or delivery…"
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-2.5 text-xs"
          />
        </div>

        {err && <p className="text-xs text-red-600">{err}</p>}

        <div className="flex gap-2">
          <Button type="submit" size="sm" className="flex-1" disabled={busy}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Submit Review
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </div>
  );
}
