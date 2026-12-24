import { useState } from 'react';
import { cn } from '@/lib/utils';

export function formatIstShortDate(ymd: string): string {
  const parts = ymd.split('-');
  if (parts.length !== 3) return ymd;
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = Number(parts[1]) - 1;
  return `${Number(parts[2])} ${monthNames[m] ?? parts[1]}`;
}

export function formatDurationCompact(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return 'Not enough data';
  if (sec < 60) return `${sec}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

interface BarDatum {
  date: string;
  value: number;
}

export function DailyBarChart({
  title,
  subtitle,
  data,
  colorClass = 'fill-[#E23744]',
  formatValue = (v: number) => String(v),
}: {
  title: string;
  subtitle?: string;
  data: BarDatum[];
  colorClass?: string;
  formatValue?: (v: number) => string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const maxVal = Math.max(0, ...data.map((d) => d.value));

  return (
    <div className="surface-card p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{title}</h3>
          {subtitle && <p className="text-[11px] text-gray-500">{subtitle}</p>}
        </div>
        {hoverIdx !== null && data[hoverIdx] && (
          <span className="text-[11px] font-semibold text-gray-800 dark:text-gray-200 bg-[var(--bg-muted)] rounded-md px-2 py-0.5 font-tabular shrink-0">
            {formatIstShortDate(data[hoverIdx]!.date)}: {formatValue(data[hoverIdx]!.value)}
          </span>
        )}
      </div>

      {data.length === 0 || maxVal === 0 ? (
        <div className="h-36 flex items-center justify-center rounded-lg bg-[var(--bg-muted)]/60 text-xs text-gray-500">
          Not enough data for this date range
        </div>
      ) : (
        <div className="space-y-1.5">
          <svg
            viewBox={`0 0 ${Math.max(240, data.length * 24)} 120`}
            className="w-full h-36 overflow-visible"
            role="img"
            aria-label={title}
          >
            <line x1="0" y1="100" x2={Math.max(240, data.length * 24)} y2="100" className="stroke-gray-200 dark:stroke-zinc-700" strokeWidth="1" />
            {data.map((d, i) => {
              const slotW = Math.max(240, data.length * 24) / data.length;
              const barW = Math.max(6, Math.min(28, slotW * 0.6));
              const h = maxVal > 0 ? Math.max(d.value > 0 ? 4 : 0, (d.value / maxVal) * 84) : 0;
              const x = i * slotW + (slotW - barW) / 2;
              const y = 100 - h;
              return (
                <g
                  key={d.date}
                  tabIndex={0}
                  onMouseEnter={() => setHoverIdx(i)}
                  onMouseLeave={() => setHoverIdx(null)}
                  onFocus={() => setHoverIdx(i)}
                  onBlur={() => setHoverIdx(null)}
                  className="outline-none cursor-pointer"
                >
                  <title>{`${formatIstShortDate(d.date)}: ${formatValue(d.value)}`}</title>
                  <rect x={i * slotW} y="0" width={slotW} height="115" fill="transparent" />
                  <rect
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx="3"
                    className={cn(colorClass, hoverIdx === i ? 'opacity-100' : 'opacity-85 transition-opacity')}
                  />
                  {(data.length <= 10 || i === 0 || i === data.length - 1 || i === Math.floor(data.length / 2)) && (
                    <text
                      x={i * slotW + slotW / 2}
                      y="115"
                      textAnchor="middle"
                      className="fill-gray-500 text-[9px]"
                    >
                      {formatIstShortDate(d.date)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}

export function OfferBreakdownChart({
  accepted,
  declined,
  expired,
}: {
  accepted: number;
  declined: number;
  expired: number;
}) {
  const total = accepted + declined + expired;
  const pct = (v: number) => (total > 0 ? Math.round((v / total) * 100) : 0);

  return (
    <div className="surface-card p-4 space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Offer Outcomes</h3>
        <p className="text-[11px] text-gray-500">Accepted, declined, and expired delivery offers</p>
      </div>

      {total === 0 ? (
        <div className="h-28 flex items-center justify-center rounded-lg bg-[var(--bg-muted)]/60 text-xs text-gray-500">
          Not enough data for this date range
        </div>
      ) : (
        <div className="space-y-3">
          <div className="h-5 w-full rounded-full overflow-hidden flex bg-[var(--bg-muted)]" role="img" aria-label={`Accepted ${accepted}, Declined ${declined}, Expired ${expired}`}>
            {accepted > 0 && (
              <div
                style={{ width: `${(accepted / total) * 100}%` }}
                className="bg-emerald-500 h-full"
                title={`Accepted: ${accepted} (${pct(accepted)}%)`}
              />
            )}
            {declined > 0 && (
              <div
                style={{ width: `${(declined / total) * 100}%` }}
                className="bg-amber-500 h-full"
                title={`Declined: ${declined} (${pct(declined)}%)`}
              />
            )}
            {expired > 0 && (
              <div
                style={{ width: `${(expired / total) * 100}%` }}
                className="bg-red-500 h-full"
                title={`Expired: ${expired} (${pct(expired)}%)`}
              />
            )}
          </div>
          <div className="grid grid-cols-3 gap-2 text-xs font-tabular">
            <div className="rounded-lg bg-[var(--bg-muted)] p-2">
              <span className="flex items-center gap-1.5 text-[11px] text-gray-500">
                <span className="h-2 w-2 rounded-full bg-emerald-500" /> Accepted
              </span>
              <span className="font-semibold text-gray-900 dark:text-white">
                {accepted} <span className="text-gray-400 font-normal">({pct(accepted)}%)</span>
              </span>
            </div>
            <div className="rounded-lg bg-[var(--bg-muted)] p-2">
              <span className="flex items-center gap-1.5 text-[11px] text-gray-500">
                <span className="h-2 w-2 rounded-full bg-amber-500" /> Declined
              </span>
              <span className="font-semibold text-gray-900 dark:text-white">
                {declined} <span className="text-gray-400 font-normal">({pct(declined)}%)</span>
              </span>
            </div>
            <div className="rounded-lg bg-[var(--bg-muted)] p-2">
              <span className="flex items-center gap-1.5 text-[11px] text-gray-500">
                <span className="h-2 w-2 rounded-full bg-red-500" /> Expired
              </span>
              <span className="font-semibold text-gray-900 dark:text-white">
                {expired} <span className="text-gray-400 font-normal">({pct(expired)}%)</span>
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function DurationTrendChart({
  data,
}: {
  data: Array<{ date: string; value: number | null }>;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const valid = data
    .map((d, idx) => ({ ...d, idx }))
    .filter((d): d is { date: string; value: number; idx: number } => d.value !== null);
  const maxVal = Math.max(0, ...valid.map((d) => d.value));

  const w = Math.max(240, data.length * 24);
  const xFor = (i: number) => (data.length <= 1 ? w / 2 : 16 + (i / (data.length - 1)) * (w - 32));
  const yFor = (v: number) => (maxVal > 0 ? 96 - (v / maxVal) * 76 : 96);

  return (
    <div className="surface-card p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Avg Delivery Duration Trend</h3>
          <p className="text-[11px] text-gray-500">Pickup to drop-off across active days (IST)</p>
        </div>
        {hoverIdx !== null && data[hoverIdx] && (
          <span className="text-[11px] font-semibold text-gray-800 dark:text-gray-200 bg-[var(--bg-muted)] rounded-md px-2 py-0.5 font-tabular shrink-0">
            {formatIstShortDate(data[hoverIdx]!.date)}: {formatDurationCompact(data[hoverIdx]!.value)}
          </span>
        )}
      </div>

      {valid.length === 0 ? (
        <div className="h-36 flex items-center justify-center rounded-lg bg-[var(--bg-muted)]/60 text-xs text-gray-500">
          Not enough data for this date range
        </div>
      ) : (
        <svg viewBox={`0 0 ${w} 120`} className="w-full h-36 overflow-visible" role="img" aria-label="Average delivery duration trend">
          <line x1="0" y1="98" x2={w} y2="98" className="stroke-gray-200 dark:stroke-zinc-700" strokeWidth="1" />
          {valid.length >= 2 && (
            <polyline
              fill="none"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="stroke-blue-500"
              points={valid.map((p) => `${xFor(p.idx)},${yFor(p.value)}`).join(' ')}
            />
          )}
          {valid.map((p) => (
            <g
              key={p.date}
              tabIndex={0}
              onMouseEnter={() => setHoverIdx(p.idx)}
              onMouseLeave={() => setHoverIdx(null)}
              onFocus={() => setHoverIdx(p.idx)}
              onBlur={() => setHoverIdx(null)}
              className="outline-none cursor-pointer"
            >
              <title>{`${formatIstShortDate(p.date)}: ${formatDurationCompact(p.value)}`}</title>
              <circle cx={xFor(p.idx)} cy={yFor(p.value)} r="10" fill="transparent" />
              <circle cx={xFor(p.idx)} cy={yFor(p.value)} r="4" className="fill-blue-600 stroke-white dark:stroke-[#171A21]" strokeWidth="1.5" />
            </g>
          ))}
          {data.map((d, i) => {
            if (data.length > 7 && i !== 0 && i !== data.length - 1 && i !== Math.floor(data.length / 2)) return null;
            return (
              <text key={d.date} x={xFor(i)} y="114" textAnchor="middle" className="fill-gray-500 text-[9px]">
                {formatIstShortDate(d.date)}
              </text>
            );
          })}
        </svg>
      )}
    </div>
  );
}
