import type { ComplaintCategory } from '../../db/schema.js';
import { FOOD_SAFETY_CATEGORIES, VISUAL_EVIDENCE_RECOMMENDED } from '../refunds/policy.js';

export interface ComplaintDetection {
  category: ComplaintCategory | null;
  requiresPhotoHint: boolean;
  isFoodSafety: boolean;
  suggestedReply: string | null;
}

const PATTERNS: Array<{ category: ComplaintCategory; regex: RegExp }> = [
  { category: 'FOREIGN_OBJECT', regex: /\b(hair|insect|bug|plastic|glass|metal|cockroach|keeda|baal|kankar|stone|foreign)\b/i },
  { category: 'SPOILED_FOOD', regex: /\b(rotten|spoiled|stale|mold|mould|fungus|bad smell|smells bad|stinking|sada|kharab|baasi|sour|khata)\b/i },
  { category: 'ALLERGY_CONCERN', regex: /\b(allerg|peanut|nut|gluten|dairy|lactose|reaction)\b/i },
  { category: 'VEG_NONVEG_MISMATCH', regex: /\b(non[- ]?veg.*veg|veg.*non[- ]?veg|chicken in veg|meat in veg|paneer.*chicken)\b/i },
  { category: 'FOOD_SPILLAGE', regex: /\b(spill|spilled|leaked|leak|gir gaya|bikhra|leaking)\b/i },
  { category: 'DAMAGED_PACKAGING', regex: /\b(damaged|crushed|broken|torn|open seal|tamper|box broken|pack.*kharab|toota)\b/i },
  { category: 'WRONG_ITEM', regex: /\b(wrong item|wrong dish|wrong order|different item|galat item|galat khana|galat order)\b/i },
  { category: 'MISSING_ITEM', regex: /\b(missing|not in bag|forgot|nahi aaya|gayab|incomplete|cam|kam item)\b/i },
  { category: 'COLD_FOOD', regex: /\b(cold|thanda|not hot|freezing|lukewarm)\b/i },
  { category: 'ORDER_NOT_DELIVERED', regex: /\b(not delivered|never received|marked delivered|nahi mila|mila nahi)\b/i },
  { category: 'DELIVERY_DELAY', regex: /\b(late|delay|delayed|taking too long|der|kab aayega|slow)\b/i },
  { category: 'RIDER_UNREACHABLE', regex: /\b(rider.*unreachable|cannot reach rider|not picking|call.*rider|phone off)\b/i },
  { category: 'DUPLICATE_PAYMENT', regex: /\b(charged twice|double charge|duplicate payment|do baar|twice deducted)\b/i },
  { category: 'PAYMENT_FAILURE', regex: /\b(payment fail|money deducted|paisa kat|upi fail|transaction fail)\b/i },
  { category: 'REFUND_NOT_RECEIVED', regex: /\b(refund.*status|where.*refund|refund not received|paisa wapas|refund kab)\b/i },
  { category: 'RESTAURANT_CANCELLATION', regex: /\b(restaurant cancel|kitchen cancel|store cancel)\b/i },
  { category: 'INCORRECT_DELIVERY_ADDRESS', regex: /\b(wrong address|change address|incorrect address|galat address)\b/i },
];

export function detectComplaintFromText(text: string): ComplaintDetection {
  for (const { category, regex } of PATTERNS) {
    if (regex.test(text)) {
      const isFoodSafety = FOOD_SAFETY_CATEGORIES.has(category);
      const requiresPhoto = VISUAL_EVIDENCE_RECOMMENDED.has(category);
      const isHinglish = /\b(hai|nahi|mera|meri|kharab|galat|gaya|thanda|aaya|kab|paisa|baasi|sada|der)\b/i.test(text);

      let suggestedReply: string | null = null;
      if (isFoodSafety) {
        suggestedReply = isHinglish
          ? 'Mujhe bahut afsos hai. Kripya ye khana mat khayein. Aap affected item ka clear photo upload kar sakte hain aur item ka naam batayein? Main ise human safety review aur simulated refund policy check ke liye escalate kar raha hoon.'
          : "I'm very sorry about this. Please avoid consuming the affected food. Could you upload a photo and identify the affected item? I will log this for manual review and check refund eligibility under our policy.";
      } else if (requiresPhoto) {
        suggestedReply = isHinglish
          ? 'Is problem ke liye maafi chahte hain. Kripya affected item aur packaging ka ek clear photo upload karein taaki hum aapka claim verify kar sakein.'
          : "I'm sorry you received your order in that condition. Could you upload a photo of the affected item/packaging so we can review it against our refund policy?";
      } else if (category === 'MISSING_ITEM') {
        suggestedReply = isHinglish
          ? 'Maafi chahte hain ki item missing tha. Missing item ke liye photo zaroori nahi hai — kripya batayein kaun sa item nahi mila, main refund eligibility check karta hoon.'
          : "I'm sorry an item was missing. A photo is not required for missing items — please share which item was missing and I can check refund eligibility.";
      }
      return { category, requiresPhotoHint: requiresPhoto, isFoodSafety, suggestedReply };
    }
  }
  return { category: null, requiresPhotoHint: false, isFoodSafety: false, suggestedReply: null };
}
