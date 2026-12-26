const DURABLE_SSE_EVENTS = new Set(['snapshot', 'replay', 'status', 'dispatch']);
const MAX_SEEN_DURABLE_IDS = 256;

export interface SseCursorState {
  lastDurableCursor: bigint | null;
  seenReplayIds: Set<string>;
  seenEventFingerprints: Set<string>;
}

export function createSseCursorState(): SseCursorState {
  return {
    lastDurableCursor: null,
    seenReplayIds: new Set<string>(),
    seenEventFingerprints: new Set<string>(),
  };
}

function addBounded(set: Set<string>, value: string, max = MAX_SEEN_DURABLE_IDS): void {
  if (set.has(value)) return;
  if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

/**
 * Evaluates an incoming SSE frame against durable cursor tracking state.
 * - Accepts numeric durable IDs from `snapshot`, `replay`, `status`, and `dispatch` only.
 * - Never overwrites the cursor with ephemeral events (`location`, `eta`, `rider_offline`, `done`).
 * - Never regresses the cursor on out-of-order frames.
 * - Always delivers `snapshot` frames even if its ID matches a previously seen live event.
 * - Deduplicates repeated `replay` frames by durable ID and ignores exact duplicate `status`/`dispatch` frames
 *   while still delivering distinct `dispatch` updates that share the same latest `order_events.id`.
 */
export function processSseCursor(
  state: SseCursorState,
  event: string,
  id: string | null,
  data?: string,
): { process: boolean; updatedCursor: string | null } {
  const isNumericId = Boolean(id && /^\d+$/.test(id));
  const isDurableEvent = DURABLE_SSE_EVENTS.has(event);

  if (!isDurableEvent || !isNumericId || !id) {
    return {
      process: true,
      updatedCursor: state.lastDurableCursor !== null ? state.lastDurableCursor.toString() : null,
    };
  }

  const parsed = BigInt(id);

  if (event === 'replay') {
    if (state.seenReplayIds.has(id) || (state.lastDurableCursor !== null && parsed <= state.lastDurableCursor)) {
      return {
        process: false,
        updatedCursor: state.lastDurableCursor !== null ? state.lastDurableCursor.toString() : null,
      };
    }
    addBounded(state.seenReplayIds, id);
  } else if (event === 'status' || event === 'dispatch') {
    const fingerprint = `${event}:${id}:${data ?? ''}`;
    if (state.seenEventFingerprints.has(fingerprint)) {
      return {
        process: false,
        updatedCursor: state.lastDurableCursor !== null ? state.lastDurableCursor.toString() : null,
      };
    }
    if (state.lastDurableCursor !== null && parsed < state.lastDurableCursor) {
      return {
        process: false,
        updatedCursor: state.lastDurableCursor.toString(),
      };
    }
    addBounded(state.seenEventFingerprints, fingerprint);
    addBounded(state.seenReplayIds, id);
  } else if (event === 'snapshot') {
    addBounded(state.seenReplayIds, id);
  }

  if (state.lastDurableCursor === null || parsed > state.lastDurableCursor) {
    state.lastDurableCursor = parsed;
  }

  return {
    process: true,
    updatedCursor: state.lastDurableCursor.toString(),
  };
}
