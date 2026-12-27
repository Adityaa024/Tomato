import type { AuthoritativeSupportFacts } from './tools.js';

export interface FallbackContext {
  conversationHistory?: Array<{ role: 'user' | 'assistant'; text: string }>;
  activeComplaintCategory?: string | null;
}

function detectSingleTextLanguage(text: string): 'hi' | 'hinglish' | 'en' | null {
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  if (
    /\b(?:mera|meri|mere|kahan|kahaan|kyu|kyun|der|late\s+kyu|kab|pahunch|aaya|nhi|nahi|hai|mera\s+order|haan|hanji|khana|kharab|gir|gaya)\b/i.test(
      text,
    )
  ) {
    return 'hinglish';
  }
  if (/[a-zA-Z]{4,}/.test(text)) return 'en';
  return null;
}

function detectFallbackLanguage(
  question: string,
  conversationHistory?: Array<{ role: 'user' | 'assistant'; text: string }>,
): 'hi' | 'hinglish' | 'en' {
  const trimmed = question.trim();
  const isShortFollowUp =
    trimmed.length <= 20 && /^(?:yes|y|yeah|yep|ok|okay|sure|haan|han|ji|hanji|no|nope|nahi|nhi)[.!?\s]*$/i.test(trimmed);
  if (!isShortFollowUp) {
    const direct = detectSingleTextLanguage(trimmed);
    if (direct) return direct;
  } else if (/^(?:haan|han|ji|hanji|nahi|nhi)/i.test(trimmed)) {
    return 'hinglish';
  }
  // Inherit language from the most recent user message on short confirmations like "yes" / "ok".
  if (conversationHistory && conversationHistory.length > 0) {
    for (let i = conversationHistory.length - 1; i >= 0; i--) {
      const m = conversationHistory[i];
      if (m && m.role === 'user') {
        const priorLang = detectSingleTextLanguage(m.text);
        if (priorLang) return priorLang;
      }
    }
  }
  return detectSingleTextLanguage(trimmed) ?? 'en';
}

function formatComplaintNote(category: string, lang: 'hi' | 'hinglish' | 'en'): string {
  if (lang === 'hi') {
    if (category === 'MISSING_ITEM') {
      return 'आपकी missing item की शिकायत को नोट किया गया है। इस शिकायत के लिए फोटो अनिवार्य नहीं है; कृपया कौन-सा item नहीं मिला बताएं और Help सेक्शन से शिकायत दर्ज करें ताकि टीम मैनुअल रिव्यू कर सके। अभी कोई refund जारी नहीं हुआ है।';
    }
    return `आपकी ${category} से जुड़ी शिकायत का संदर्भ सुरक्षित रखा गया है। कृपया Help सेक्शन में आवश्यक विवरण/फोटो साझा करें ताकि टीम जांच कर सके।`;
  }
  if (lang === 'hinglish') {
    if (category === 'MISSING_ITEM') {
      return 'Aapki missing item complaint context active hai. Iske liye photo zaroori nahi hai — kripya batayein kaun sa item missing hai aur Help section se complaint raise karein taaki team manual review kar sake. Abhi koi refund issue nahi hua hai.';
    }
    return `Aapki ${category} complaint ka context active hai. Kripya Help section mein details ya photo share karein taaki team ise review kar sake.`;
  }
  if (category === 'MISSING_ITEM') {
    return 'Your missing-item complaint context is active. No photo is required for missing items — please specify which item is missing and submit a report from the Help section for manual review. No refund has been issued yet.';
  }
  return `Your ${category} complaint context is active. Please submit the relevant details or photo from the Help section for team review.`;
}

export function buildDeterministicAnswer(
  question: string,
  facts: AuthoritativeSupportFacts,
  role?: string,
  context?: FallbackContext,
): string {
  const parts: string[] = [];
  const isCustomer = !role || role === 'customer';
  const subject = isCustomer ? 'Your order' : 'Order';
  const lang = detectFallbackLanguage(question, context?.conversationHistory);

  if (lang === 'hi') {
    parts.push(
      `ऑर्डर (${facts.order_id}) की वर्तमान स्थिति ${facts.order_status} है (payment: ${facts.payment_status}, dispatch: ${facts.dispatch_status})।`,
    );
    if (facts.assigned_rider_id) {
      if (facts.rider_location?.is_online && !facts.rider_location.is_stale) {
        parts.push(
          `राइडर असाइन है और लाइव लोकेशन अपडेट सक्रिय है (${facts.rider_location.age_seconds ?? 0} सेकंड पहले: ${facts.rider_location.lat.toFixed(4)}, ${facts.rider_location.lng.toFixed(4)})।`,
        );
      } else if (facts.rider_location?.is_online) {
        parts.push(
          `राइडर असाइन और ऑनलाइन है, लेकिन पिछला GPS अपडेट ${facts.rider_location.age_seconds ?? 0} सेकंड पुराना है।`,
        );
      } else {
        parts.push('राइडर असाइन है, लेकिन उसकी लोकेशन अभी ऑफ़लाइन या अज्ञात है, इसलिए लाइव ETA उपलब्ध नहीं है।');
      }
    } else if (facts.order_status === 'DELIVERED') {
      parts.push('यह ऑर्डर डिलीवर हो चुका है।');
    } else if (facts.order_status === 'CANCELLED') {
      parts.push('यह ऑर्डर कैंसल हो चुका है।');
    } else {
      parts.push('अभी कोई राइडर असाइन नहीं है।');
    }
    if (facts.eta.eta_seconds !== null && facts.order_status !== 'DELIVERED') {
      const mins = Math.max(1, Math.round(facts.eta.eta_seconds / 60));
      parts.push(`अनुमानित डिलीवरी समय लगभग ${mins} मिनट (~${facts.eta.distance_km ?? '?'} किमी) है।`);
    } else if (facts.order_status !== 'DELIVERED' && facts.order_status !== 'CANCELLED') {
      parts.push(`ETA अभी उपलब्ध नहीं है (${facts.eta.eta_status})।`);
    }
    parts.push(`कारण/जांच: ${facts.delay_reason.code} — ${facts.delay_reason.evidence}`);
    const openInc = facts.incidents_summary?.filter((i) =>
      ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'].includes(i.state),
    ) ?? [];
    if (openInc.length > 0) {
      parts.push(`खुली शिकायतें: ${openInc.map((i) => `${i.category} (${i.state})`).join(', ')}।`);
    }
    if (facts.refunds_summary && facts.refunds_summary.length > 0) {
      const summary = facts.refunds_summary
        .map((r) => `${facts.currency} ${r.amount} (${r.status}${r.is_simulated ? ', simulated' : ''})`)
        .join(', ');
      parts.push(`रिफंड रिकॉर्ड: ${summary}। डेमो रिफंड simulated होते हैं और असली पैसे ट्रांसफर नहीं करते।`);
    }
    if (context?.activeComplaintCategory) {
      parts.push(formatComplaintNote(context.activeComplaintCategory, 'hi'));
    }
    return parts.join(' ');
  }

  if (lang === 'hinglish') {
    parts.push(
      `${isCustomer ? 'Aapka order' : 'Order'} (${facts.order_id}) abhi ${facts.order_status} hai (payment: ${facts.payment_status}, dispatch: ${facts.dispatch_status}).`,
    );
    if (facts.assigned_rider_id) {
      if (facts.rider_location?.is_online && !facts.rider_location.is_stale) {
        parts.push(
          `Rider assigned hai aur fresh GPS update mila hai (${facts.rider_location.age_seconds ?? 0}s pehle: ${facts.rider_location.lat.toFixed(4)}, ${facts.rider_location.lng.toFixed(4)}).`,
        );
      } else if (facts.rider_location?.is_online) {
        parts.push(
          `Rider assigned aur online hai, lekin pichla GPS update ${facts.rider_location.age_seconds ?? 0}s purana hai.`,
        );
      } else {
        parts.push('Rider assigned hai, lekin abhi uski location offline ya unavailable hai, isliye live ETA available nahi hai.');
      }
    } else if (facts.order_status === 'DELIVERED') {
      parts.push('Ye order deliver ho chuka hai.');
    } else if (facts.order_status === 'CANCELLED') {
      parts.push('Ye order cancel ho chuka hai.');
    } else {
      parts.push('Abhi koi rider assigned nahi hai.');
    }
    if (facts.eta.eta_seconds !== null && facts.order_status !== 'DELIVERED') {
      const mins = Math.max(1, Math.round(facts.eta.eta_seconds / 60));
      parts.push(`Estimated delivery time lagbhag ${mins} minute (~${facts.eta.distance_km ?? '?'} km) hai.`);
    } else if (facts.order_status !== 'DELIVERED' && facts.order_status !== 'CANCELLED') {
      parts.push(`ETA abhi available nahi hai (${facts.eta.eta_status}).`);
    }
    parts.push(`Status/delay reason: ${facts.delay_reason.code} — ${facts.delay_reason.evidence}`);
    const openInc = facts.incidents_summary?.filter((i) =>
      ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'].includes(i.state),
    ) ?? [];
    if (openInc.length > 0) {
      parts.push(`Open complaint(s): ${openInc.map((i) => `${i.category} (${i.state})`).join(', ')}.`);
    }
    if (facts.refunds_summary && facts.refunds_summary.length > 0) {
      const summary = facts.refunds_summary
        .map((r) => `${facts.currency} ${r.amount} (${r.status}${r.is_simulated ? ', simulated' : ''})`)
        .join(', ');
      parts.push(`Refund record(s): ${summary}. Demo refunds simulated hote hain, asli paise transfer nahi hote.`);
    }
    if (context?.activeComplaintCategory) {
      parts.push(formatComplaintNote(context.activeComplaintCategory, 'hinglish'));
    }
    return parts.join(' ');
  }

  parts.push(
    `${subject} (${facts.order_id}) is currently ${facts.order_status} (payment: ${facts.payment_status}, dispatch: ${facts.dispatch_status}).`,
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
    parts.push(`${subject} has been delivered.`);
  } else if (facts.order_status === 'CANCELLED') {
    parts.push(`${subject} has been cancelled.`);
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

  if (facts.refunds_summary && facts.refunds_summary.length > 0) {
    const summary = facts.refunds_summary
      .map((r) => `${facts.currency} ${r.amount} (${r.status}${r.is_simulated ? ', simulated' : ''})`)
      .join(', ');
    parts.push(`Refund record(s): ${summary}. Note: demonstration refunds are simulated and do not transfer real money.`);
  }

  if (context?.activeComplaintCategory) {
    parts.push(formatComplaintNote(context.activeComplaintCategory, 'en'));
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

  // 6. Status-aware refund & compensation grounding (English, Hindi, Hinglish)
  const refundCheck = verifyRefundClaims(text, facts);
  if (!refundCheck.grounded) {
    return refundCheck;
  }

  // 7. Secret/internal leakage sanity check
  if (/whsec_[a-z0-9_]+|bearer\s+[a-z0-9._-]{20,}|AIza[0-9A-Za-z_-]{20,}|postgres(?:ql)?:\/\/\S+/i.test(text)) {
    return { grounded: false, reason: 'Model response contained sensitive credential pattern' };
  }

  return { grounded: true };
}

function toMinorSafe(amount: number, amountMinor?: string): bigint {
  if (amountMinor !== undefined && /^-?\d+$/.test(amountMinor)) {
    return BigInt(amountMinor);
  }
  return BigInt(Math.round(amount * 100));
}

function extractRefundAmounts(clause: string): number[] {
  const amounts: number[] = [];
  const patterns = [
    /(?:₹|rs\.?|inr|\$|usd|€|£)\s*(\d{1,7}(?:,\d{3})*(?:\.\d{1,2})?)/gi,
    /(\d{1,7}(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:\/-|rupees?|rs\.?|inr|rup(?:ay|aye|ee)|रुपये|रुपए)/gi,
  ];
  for (const re of patterns) {
    for (const m of clause.matchAll(re)) {
      const raw = (m[1] ?? '').replace(/,/g, '');
      const val = Number(raw);
      if (Number.isFinite(val) && val > 0) amounts.push(val);
    }
  }
  return amounts;
}

const NEGATION_OR_CONDITIONAL_PREFIX =
  /(?:\b(?:no|not|never|cannot|can't|won't|wouldn't|hasn't|haven't|isn't|wasn't|didn't|doesn't|unable to|without|nahi|nahin|na|if|once|when|until|before|unless|after|may|might|could|would|eligible for|policy|only if|subject to|pending|not yet|abhi tak)\b|नहीं|न|यदि|अगर|जब)/i;

const NEGATION_AFTER =
  /(?:^\s*(?:nahi|nahin|not|no|na)\b|नहीं)/i;

function isClauseNegatedOrConditional(clause: string, matchIndex: number, matchLength: number): boolean {
  const beforeStart = Math.max(0, matchIndex - 55);
  const before = clause.slice(beforeStart, matchIndex);
  if (NEGATION_OR_CONDITIONAL_PREFIX.test(before)) return true;
  const after = clause.slice(matchIndex + matchLength, matchIndex + matchLength + 20);
  if (NEGATION_AFTER.test(after)) return true;
  return false;
}

function findUnnegatedMatch(clause: string, re: RegExp): RegExpExecArray | null {
  const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let m: RegExpExecArray | null;
  while ((m = globalRe.exec(clause)) !== null) {
    if (!isClauseNegatedOrConditional(clause, m.index, m[0].length)) {
      return m;
    }
  }
  return null;
}

function amountMatchesAny(claimed: number, allowedMinorValues: bigint[]): boolean {
  const claimedMinor = BigInt(Math.round(claimed * 100));
  return allowedMinorValues.some((allowed) => {
    const diff = allowed > claimedMinor ? allowed - claimedMinor : claimedMinor - allowed;
    return diff <= 100n; // ₹1 rounding tolerance
  });
}

/**
 * Enforces strict lifecycle-state, amount, partial/full, and simulated-refund
 * truthfulness for refund and compensation claims in English, Hindi, and Hinglish.
 */
function verifyRefundClaims(
  text: string,
  facts: AuthoritativeSupportFacts,
): GroundingCheckResult {
  const records = Array.isArray(facts.refunds_summary) ? facts.refunds_summary : [];
  const hasAnyRecord = records.length > 0 || facts.payment_status === 'REFUNDED';

  const completedRecords = records.filter((r) => r.status === 'REFUNDED');
  const processingRecords = records.filter((r) => r.status === 'PROCESSING');
  const approvedRecords = records.filter((r) => r.status === 'APPROVED');
  const hasSimulatedRecord = records.some((r) => r.is_simulated);

  const hasCompleted = facts.payment_status === 'REFUNDED' || completedRecords.length > 0;
  const hasProcessingOrHigher = hasCompleted || processingRecords.length > 0;
  const hasApprovedOrHigher = hasProcessingOrHigher || approvedRecords.length > 0;
  const hasAnyNonRejected =
    facts.payment_status === 'REFUNDED' ||
    records.some((r) => r.status !== 'REJECTED');

  const orderTotalMinor = toMinorSafe(facts.total, facts.total_minor);
  const completedMinorSum = completedRecords.reduce(
    (sum, r) => sum + toMinorSafe(r.amount, r.amount_minor),
    0n,
  );
  const approvedOrHigherMinorValues: bigint[] = [];
  for (const r of records) {
    if (r.status === 'REFUNDED' || r.status === 'PROCESSING' || r.status === 'APPROVED') {
      approvedOrHigherMinorValues.push(toMinorSafe(r.amount, r.amount_minor));
    }
  }
  const completedMinorValues = completedRecords.map((r) => toMinorSafe(r.amount, r.amount_minor));
  if (completedRecords.length > 1) completedMinorValues.push(completedMinorSum);
  if (completedRecords.length === 0 && facts.payment_status === 'REFUNDED' && orderTotalMinor > 0n) {
    completedMinorValues.push(orderTotalMinor);
  }
  const processingOrHigherMinorSum = records
    .filter((r) => r.status === 'PROCESSING' || r.status === 'REFUNDED')
    .reduce((sum, r) => sum + toMinorSafe(r.amount, r.amount_minor), 0n);
  if (processingRecords.length > 0) {
    approvedOrHigherMinorValues.push(processingOrHigherMinorSum);
  }
  const approvedOrHigherSum = records
    .filter((r) => r.status === 'APPROVED' || r.status === 'PROCESSING' || r.status === 'REFUNDED')
    .reduce((sum, r) => sum + toMinorSafe(r.amount, r.amount_minor), 0n);
  if (approvedRecords.length > 0 || processingRecords.length > 0) {
    approvedOrHigherMinorValues.push(approvedOrHigherSum);
  }
  if (records.length === 0 && facts.payment_status === 'REFUNDED' && orderTotalMinor > 0n) {
    approvedOrHigherMinorValues.push(orderTotalMinor);
  }

  const isFullRefundActuallyCompleted =
    orderTotalMinor > 0n &&
    (completedRecords.length > 0
      ? completedMinorSum >= orderTotalMinor
      : facts.payment_status === 'REFUNDED');

  // Split into clauses so negations in one sentence never mask a hallucination in another.
  const clauses = text
    .split(/[.!?;\n]+|\b(?:but|however|lekin|parantu|magar)\b/i)
    .map((c) => c.trim())
    .filter(Boolean);

  // Completed / credited / issued payout claims — ONLY REFUNDED (or payment_status === 'REFUNDED') may satisfy.
  const midGap = '(?:\\s+(?!not\\b|never\\b|no\\b|nahi\\b|nahin\\b|being\\b)[\\w₹$€£.,-]+){0,5}';
  const completedClaimRe = new RegExp(
    `(?:\\b(?:refund${midGap}\\s+(?:has been|was|is|already|successfully)?\\s*(?:credited|completed|issued|transferred|settled|received|disbursed|paid\\s+out|done|(?<!being\\s)processed)|(?:credited|completed|issued|transferred|settled|disbursed)\\s+(?:a|your|the)(?:\\s+[\\w₹$€£.,-]+){0,4}\\s+refund|refunded\\s+(?:your|the)\\s+(?:order|payment|amount|full|partial)|money(?:\\s+(?:has been|was|is|already))?\\s+(?:back|returned|credited|refunded)|refund\\s+(?:aa\\s+gaya|mil\\s+gaya|credit\\s+ho\\s+gaya|complete\\s+ho\\s+gaya|issue\\s+ho\\s+gaya|ho\\s+gaya\\s+hai)|pais[ae]\\s+wapas\\s+aa\\s+gay[ae]|compensation(?:\\s+(?:has been|was|is))?\\s+(?:issued|added|approved|credited))\\b|रिफंड\\s*(?:क्रेडिट|पूरा|कंप्लीट|इश्यू|जारी)?\\s*हो\\s*गया|रिफंड\\s*मिल\\s*गया|पैसे\\s*वापस\\s*आ\\s*गए)`,
    'i',
  );

  // Processing / initiated claims — require PROCESSING or REFUNDED.
  const processingClaimRe = new RegExp(
    `(?:\\b(?:refund${midGap}\\s+(?:has been|was|is|already|currently)?\\s*(?:processing|being\\s+processed|initiated|in\\s+progress)|initiated\\s+(?:a|your|the)(?:\\s+[\\w₹$€£.,-]+){0,4}\\s+refund|refund\\s+(?:process\\s+ho\\s+raha|initiate\\s+ho\\s+gaya))\\b|रिफंड\\s*(?:प्रोसेस\\s*हो\\s*रहा|शुरू\\s*हो\\s*गया))`,
    'i',
  );

  // Approved / confirmed claims — require APPROVED, PROCESSING, or REFUNDED.
  const approvedClaimRe = new RegExp(
    `(?:\\b(?:refund${midGap}\\s+(?:has been|was|is|already|successfully)?\\s*(?:approved|confirmed|accepted|sanctioned|granted)|(?:approved|confirmed|sanctioned|granted)\\s+(?:a|your|the)(?:\\s+[\\w₹$€£.,-]+){0,4}\\s+refund|refund\\s+(?:approve\\s+ho\\s+gaya|confirm\\s+ho\\s+gaya))\\b|रिफंड\\s*(?:अप्रूव|कन्फर्म|स्वीकृत)\\s*हो\\s*गया)`,
    'i',
  );

  // Real-world bank/UPI/card transfer claim when refund is simulated.
  const realMoneyClaimRe =
    /\b(?:real\s+money\s+(?:was\s+|has\s+been\s+|is\s+)?(?:transferred|sent|returned|credited)|credited\s+to\s+your\s+(?:bank\s+account|upi|card|wallet)|sent\s+to\s+your\s+(?:bank\s+account|upi|card)|back\s+in\s+your\s+(?:bank\s+account|upi|card)|actual\s+bank\s+(?:transfer|refund))\b/i;

  // Full refund claim.
  const fullRefundRe =
    /\b(?:full\s+refund|entire\s+(?:order\s+)?amount(?:\s+(?:has been|was|is))?\s+refunded|100%\s+refund|poora\s+(?:paisa|refund)|pura\s+(?:paisa|refund)|पूरा\s*रिफंड)\b/i;

  for (const clause of clauses) {
    // Simulated refunds must never be represented as actual real-world money transfers.
    if (hasSimulatedRecord && findUnnegatedMatch(clause, realMoneyClaimRe)) {
      return {
        grounded: false,
        reason: 'Model represented a simulated demonstration refund as a real-world bank/UPI/card money transfer',
      };
    }

    // Check completed / credited / issued claims strictly against REFUNDED state.
    if (findUnnegatedMatch(clause, completedClaimRe)) {
      if (!hasCompleted) {
        const statusSummary =
          records.length > 0 ? records.map((r) => r.status).join('/') : 'NONE';
        return {
          grounded: false,
          reason: `Model claimed refund is completed/credited/issued while actual refund state is ${statusSummary} (payment: ${facts.payment_status})`,
        };
      }
      if (findUnnegatedMatch(clause, fullRefundRe) && !isFullRefundActuallyCompleted) {
        return {
          grounded: false,
          reason: 'Model claimed a full refund while completed refund records total less than the order amount',
        };
      }
      const amounts = extractRefundAmounts(clause);
      for (const amt of amounts) {
        if (completedMinorValues.length > 0 && !amountMatchesAny(amt, completedMinorValues)) {
          return {
            grounded: false,
            reason: `Model claimed completed refund amount ${amt} does not match authoritative REFUNDED record(s)`,
          };
        }
      }
      continue;
    }

    // Check processing / initiated claims against PROCESSING or REFUNDED.
    if (findUnnegatedMatch(clause, processingClaimRe)) {
      if (!hasProcessingOrHigher) {
        const statusSummary =
          records.length > 0 ? records.map((r) => r.status).join('/') : 'NONE';
        return {
          grounded: false,
          reason: `Model claimed refund is processing/initiated while actual refund state is ${statusSummary}`,
        };
      }
      const amounts = extractRefundAmounts(clause);
      for (const amt of amounts) {
        if (
          approvedOrHigherMinorValues.length > 0 &&
          !amountMatchesAny(amt, approvedOrHigherMinorValues)
        ) {
          return {
            grounded: false,
            reason: `Model claimed processing refund amount ${amt} does not match authoritative refund record(s)`,
          };
        }
      }
      continue;
    }

    // Check approved / confirmed claims against APPROVED, PROCESSING, or REFUNDED.
    if (findUnnegatedMatch(clause, approvedClaimRe)) {
      if (!hasApprovedOrHigher) {
        const statusSummary =
          records.length > 0 ? records.map((r) => r.status).join('/') : 'NONE';
        return {
          grounded: false,
          reason: `Model claimed refund is approved/confirmed while actual refund state is ${statusSummary}`,
        };
      }
      const amounts = extractRefundAmounts(clause);
      for (const amt of amounts) {
        if (
          approvedOrHigherMinorValues.length > 0 &&
          !amountMatchesAny(amt, approvedOrHigherMinorValues)
        ) {
          return {
            grounded: false,
            reason: `Model claimed approved refund amount ${amt} does not match authoritative refund record(s)`,
          };
        }
      }
      continue;
    }

    // Catch standalone "full refund" affirmation when no completed/approved full refund exists.
    if (findUnnegatedMatch(clause, fullRefundRe)) {
      if (!hasAnyRecord || (!hasAnyNonRejected) || (hasCompleted && !isFullRefundActuallyCompleted)) {
        return {
          grounded: false,
          reason: 'Model claimed a full refund not supported by authoritative refund records',
        };
      }
    }
  }

  return { grounded: true };
}
