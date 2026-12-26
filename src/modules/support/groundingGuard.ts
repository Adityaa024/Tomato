import type { AuthoritativeSupportFacts } from './tools.js';

export function buildDeterministicAnswer(
  _question: string,
  facts: AuthoritativeSupportFacts,
): string {
  const parts: string[] = [];

  parts.push(
    `Your order (${facts.order_id}) is currently ${facts.order_status} (payment: ${facts.payment_status}, dispatch: ${facts.dispatch_status}).`,
  );

  if (facts.assigned_rider_id) {
    if (facts.rider_location) {
      if (facts.rider_location.is_online && !facts.rider_location.is_stale) {
        parts.push(
          `A rider is assigned with a fresh location update (${facts.rider_location.age_seconds ?? 0}s ago) at (${facts.rider_location.lat.toFixed(4)}, ${facts.rider_location.lng.toFixed(4)}).`,
        );
      } else if (facts.rider_location.is_online) {
        parts.push(
          `A rider is assigned and online, though their last GPS update is stale (${facts.rider_location.age_seconds ?? 0}s ago, within the offline threshold) at (${facts.rider_location.lat.toFixed(4)}, ${facts.rider_location.lng.toFixed(4)}).`,
        );
      } else {
        parts.push(
          `A rider is assigned, but their last known location is offline/stale (${facts.rider_location.age_seconds ?? 'unknown'}s ago), so a live ETA is currently unavailable.`,
        );
      }
    } else {
      parts.push('A rider is assigned, but their location is currently unknown.');
    }
  } else if (facts.order_status === 'DELIVERED') {
    parts.push('Your order has been delivered.');
  } else if (facts.order_status === 'CANCELLED') {
    parts.push('Your order has been cancelled.');
  } else {
    parts.push('No rider is currently assigned.');
  }

  if (facts.eta.eta_seconds !== null && facts.order_status !== 'DELIVERED') {
    const mins = Math.max(1, Math.round(facts.eta.eta_seconds / 60));
    parts.push(`Estimated delivery time is about ${mins} minute(s) (~${facts.eta.distance_km ?? '?'} km).`);
  } else if (facts.order_status !== 'DELIVERED' && facts.order_status !== 'CANCELLED') {
    parts.push(`ETA is currently unavailable (${facts.eta.eta_status}).`);
  }

  if (facts.delay_reason.code !== 'ON_TIME' && facts.delay_reason.code !== 'ORDER_CANCELLED') {
    parts.push(`Status/delay reason: ${facts.delay_reason.code} — ${facts.delay_reason.evidence}`);
  } else {
    parts.push(`Delay check: ${facts.delay_reason.code} — ${facts.delay_reason.evidence}`);
  }

  const openInc = facts.incidents_summary?.filter((i) =>
    ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'].includes(i.state),
  ) ?? [];
  if (openInc.length > 0) {
    parts.push(
      `Open incident(s): ${openInc.map((i) => `${i.category} (${i.severity}, ${i.state}, ${i.observation_type})`).join(', ')}.`,
    );
  }

  return parts.join(' ');
}

export interface GroundingCheckResult {
  grounded: boolean;
  reason?: string;
}

/**
 * Post-generation grounding guard checking model prose against authoritative
 * database/Valkey facts so a hallucinated status, payment claim, location, or ETA
 * can never reach the user.
 */
export function verifyGroundedAnswer(
  text: string,
  facts: AuthoritativeSupportFacts,
): GroundingCheckResult {
  const lower = text.trim().toLowerCase();
  if (lower.length === 0) {
    return { grounded: false, reason: 'Empty model answer' };
  }

  const status = facts.order_status;

  // 1. Contradictory lifecycle status claims (English + Hinglish)
  if (
    status !== 'DELIVERED' &&
    /\b(has been delivered|is delivered|already delivered|was delivered|deliver ho gaya|deliver hogaya|order mil gaya)\b/.test(
      lower,
    )
  ) {
    return { grounded: false, reason: `Model claimed DELIVERED while actual status is ${status}` };
  }
  if (
    status !== 'CANCELLED' &&
    /\b(has been cancel(?:led|ed)|is cancel(?:led|ed)|was cancel(?:led|ed)|cancel ho gaya|cancel hogaya)\b/.test(
      lower,
    )
  ) {
    return { grounded: false, reason: `Model claimed CANCELLED while actual status is ${status}` };
  }
  if (
    (status === 'PLACED' || status === 'ACCEPTED') &&
    /\b(picked up|on the way|out for delivery|in transit|en route)\b/.test(lower)
  ) {
    return { grounded: false, reason: `Model claimed transit/pickup while actual status is ${status}` };
  }
  if (
    status === 'PLACED' &&
    facts.payment_status !== 'SUCCEEDED' &&
    /\b(restaurant is preparing|kitchen is preparing|order is accepted|has been accepted)\b/.test(lower)
  ) {
    return { grounded: false, reason: 'Model claimed order is accepted/preparing while payment is pending' };
  }
  if (
    (status === 'PLACED' || status === 'ACCEPTED') &&
    /(?<!\bnot\s)(?<!\bnot\syet\s)(?<!\bisn't\s)(?<!\buntil\sit\sis\s)(?<!\bonce\sit\sis\s)(?<!\bwhen\sit\sis\s)\b(?:order is ready|food is ready|ready for pickup)\b/.test(
      lower,
    )
  ) {
    return { grounded: false, reason: `Model claimed order is READY while actual status is ${status}` };
  }

  // 2. Payment status contradictions
  if (
    facts.payment_status !== 'SUCCEEDED' &&
    /\b(payment (has |was )?(succeeded|completed|confirmed|paid)|already paid)\b/.test(lower)
  ) {
    return {
      grounded: false,
      reason: `Model claimed payment succeeded while actual payment_status is ${facts.payment_status}`,
    };
  }

  // 3. Rider assignment contradictions (respect explicit negations & conditional phrasing)
  if (
    !facts.assigned_rider_id &&
    /(?<!\bno\s)(?<!\bnot\s)(?<!\bwithout\sa\s)(?<!\buntil\sa\s)(?<!\bonce\sa\s)(?<!\bwhen\sa\s)(?<!\bbefore\sa\s)(?<!\bas\ssoon\sas\sa\s)(?<!\bif\sa\s)\b(?:rider has been assigned|rider is assigned|rider is on the way|your rider is heading)\b/.test(
      lower,
    )
  ) {
    return { grounded: false, reason: 'Model claimed a rider is assigned when none is assigned' };
  }

  // 4. Invented ETA when unavailable (iterate ALL minute mentions, incl. Hinglish)
  const etaRegex =
    /\b(?:eta(?:\s+is|\s*[:=-])?(?:\s+(?:about|around))?|arriving in|arrive in|delivery in|about|around|in)\s+(\d{1,3})\s*(?:min|mins|minute|minutes)\b|\b(\d{1,3})\s*(?:min|mins|minute|minutes)\s*(?:me|mein|m)\b/g;
  const etaMatches = Array.from(lower.matchAll(etaRegex));
  if (etaMatches.length > 0) {
    for (const m of etaMatches) {
      const claimedMinutes = Number(m[1] ?? m[2]);
      if (facts.eta.eta_seconds === null) {
        return {
          grounded: false,
          reason: `Model invented an ETA of ${claimedMinutes} minute(s) when actual ETA is unavailable (${facts.eta.eta_status})`,
        };
      }
      const actualMinutes = Math.max(1, Math.round(facts.eta.eta_seconds / 60));
      if (Math.abs(claimedMinutes - actualMinutes) > 5) {
        return {
          grounded: false,
          reason: `Model claimed ETA ${claimedMinutes}m contradicts actual ETA ${actualMinutes}m`,
        };
      }
    }
  } else if (facts.eta.eta_seconds === null && /\b(half an hour|an hour|aadha ghanta)\b/.test(lower)) {
    return {
      grounded: false,
      reason: `Model invented a qualitative ETA when actual ETA is unavailable (${facts.eta.eta_status})`,
    };
  }

  // 5. Invented GPS coordinates when no rider location exists
  const hasCoordPair = /\b-?\d{1,2}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}\b/.test(text);
  if (hasCoordPair && !facts.rider_location) {
    return { grounded: false, reason: 'Model invented coordinates when no rider location exists' };
  }

  // 6. Invented refund / compensation promises when payment is not refunded
  const hasRefundClaim =
    /(?<!\bno\s)(?<!\bnot\s)(?<!\bcannot\s)(?<!\bcan't\s)(?<!\bwon't\s)(?<!\bnever\s)\b(?:refund(?:\s+(?:has been|was|is|already))?\s+(?:issued|processed|completed|approved|initiated|confirmed|credited)|(?:issued|approved|processed|initiated|confirmed|credited)\s+(?:a|your|the)(?:\s+[\w₹$€£.,-]+){0,3}\s+refund|refunded\s+(?:your|the)\s+(?:order|payment|amount|full|partial)|compensation(?:\s+(?:has been|was|is))?\s+(?:issued|added|approved|credited))\b/.test(
      lower,
    );
  const hasRefundedRecord =
    facts.payment_status === 'REFUNDED' ||
    (Array.isArray(facts.refunds_summary) &&
      facts.refunds_summary.some(
        (r) => r.status === 'REFUNDED' || r.status === 'APPROVED' || r.status === 'PROCESSING',
      ));
  if (hasRefundClaim && !hasRefundedRecord) {
    return {
      grounded: false,
      reason: 'Model claimed a refund or compensation was issued without an approved/refunded record',
    };
  }

  // 7. Secret/internal leakage sanity check
  if (/whsec_[a-z0-9_]+|bearer\s+[a-z0-9._-]{20,}|AIza[0-9A-Za-z_-]{20,}|postgres(?:ql)?:\/\/\S+/i.test(text)) {
    return { grounded: false, reason: 'Model response contained sensitive credential pattern' };
  }

  return { grounded: true };
}
