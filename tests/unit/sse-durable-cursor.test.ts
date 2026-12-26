import { describe, expect, it } from 'vitest';
import { createSseCursorState, processSseCursor } from '../../frontend/src/lib/sseCursor.js';
import { formatSseFrame } from '../../src/modules/tracking/routes.js';

describe('FIX 02 — Frontend SSE durable cursor & backend frame contract', () => {
  it('1. snapshot 101 -> status 102 -> disconnect => reconnect cursor 102', () => {
    const state = createSseCursorState();
    expect(processSseCursor(state, 'snapshot', '101', '{"version":1}')).toEqual({
      process: true,
      updatedCursor: '101',
    });
    expect(processSseCursor(state, 'status', '102', '{"version":2,"status":"ACCEPTED"}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
  });

  it('2. snapshot 101 -> dispatch 102 -> disconnect => reconnect cursor 102', () => {
    const state = createSseCursorState();
    expect(processSseCursor(state, 'snapshot', '101', '{"version":1}')).toEqual({
      process: true,
      updatedCursor: '101',
    });
    expect(processSseCursor(state, 'dispatch', '102', '{"version":2,"dispatch_status":"ASSIGNED"}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
  });

  it('3. snapshot 101 -> status 102 -> GPS -> ETA (with or without ephemeral ID) => cursor stays 102', () => {
    const state = createSseCursorState();
    processSseCursor(state, 'snapshot', '101', '{"version":1}');
    processSseCursor(state, 'status', '102', '{"version":2}');
    // Ephemeral events without IDs
    expect(processSseCursor(state, 'location', null, '{"lat":28.6,"lng":77.2}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
    expect(processSseCursor(state, 'eta', null, '{"eta_seconds":300}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
    // Even if a proxy/legacy source emits a small ephemeral ID on location/eta/rider_offline/done, cursor never regresses
    expect(processSseCursor(state, 'location', '1', '{"lat":28.61,"lng":77.21}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
    expect(processSseCursor(state, 'rider_offline', '2', '{"is_online":false}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
    expect(processSseCursor(state, 'done', '3', '{"status":"DELIVERED"}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
  });

  it('4. multiple missed durable events replayed on reconnect advance cursor monotonically', () => {
    const state = createSseCursorState();
    processSseCursor(state, 'snapshot', '101', '{"version":1}');
    expect(processSseCursor(state, 'replay', '102', '{"id":102}')).toEqual({
      process: true,
      updatedCursor: '102',
    });
    expect(processSseCursor(state, 'replay', '103', '{"id":103}')).toEqual({
      process: true,
      updatedCursor: '103',
    });
    expect(processSseCursor(state, 'replay', '104', '{"id":104}')).toEqual({
      process: true,
      updatedCursor: '104',
    });
    // Authoritative snapshot at 104 is always processed
    expect(processSseCursor(state, 'snapshot', '104', '{"version":4}')).toEqual({
      process: true,
      updatedCursor: '104',
    });
  });

  it('5. duplicate durable events are suppressed while distinct dispatch sharing latestEventId still passes', () => {
    const state = createSseCursorState();
    processSseCursor(state, 'snapshot', '101', '{"version":1}');
    expect(processSseCursor(state, 'status', '102', '{"version":2,"dispatch_status":"WAITING"}').process).toBe(true);
    // Exact duplicate status frame dropped
    expect(processSseCursor(state, 'status', '102', '{"version":2,"dispatch_status":"WAITING"}').process).toBe(false);
    // Distinct dispatch payload sharing latest durable order_events.id 102 is STILL delivered!
    expect(processSseCursor(state, 'dispatch', '102', '{"version":2,"dispatch_status":"OFFERED"}').process).toBe(true);
    // Exact duplicate replay of 102 dropped
    expect(processSseCursor(state, 'replay', '102', '{"id":102}').process).toBe(false);
  });

  it('6. out-of-order lower durable IDs are dropped without regressing cursor', () => {
    const state = createSseCursorState();
    processSseCursor(state, 'snapshot', '101', '{"version":1}');
    processSseCursor(state, 'status', '105', '{"version":5}');
    expect(processSseCursor(state, 'status', '103', '{"version":3}')).toEqual({
      process: false,
      updatedCursor: '105',
    });
    expect(processSseCursor(state, 'dispatch', '104', '{"version":4}')).toEqual({
      process: false,
      updatedCursor: '105',
    });
    expect(processSseCursor(state, 'replay', '102', '{"id":102}')).toEqual({
      process: false,
      updatedCursor: '105',
    });
  });

  it('7. ignores non-numeric / malformed durable cursor IDs and handles BigInt IDs cleanly', () => {
    const state = createSseCursorState();
    expect(processSseCursor(state, 'snapshot', 'abc-invalid', '{}')).toEqual({
      process: true,
      updatedCursor: null,
    });
    expect(processSseCursor(state, 'status', '9007199254740993', '{}')).toEqual({
      process: true,
      updatedCursor: '9007199254740993',
    });
    expect(processSseCursor(state, 'status', '9007199254740994', '{}')).toEqual({
      process: true,
      updatedCursor: '9007199254740994',
    });
  });

  it('8. cross-order isolation: separate stream cursor states never bleed IDs', () => {
    const orderA = createSseCursorState();
    const orderB = createSseCursorState();
    processSseCursor(orderA, 'snapshot', '500', '{"order_id":"A"}');
    processSseCursor(orderA, 'status', '510', '{"order_id":"A"}');
    expect(processSseCursor(orderB, 'snapshot', '12', '{"order_id":"B"}')).toEqual({
      process: true,
      updatedCursor: '12',
    });
    expect(processSseCursor(orderB, 'status', '13', '{"order_id":"B"}')).toEqual({
      process: true,
      updatedCursor: '13',
    });
  });

  it('9. backend formatSseFrame aligns with frontend contract (omits id on ephemeral frames)', () => {
    expect(formatSseFrame(102, 'status', { status: 'ACCEPTED' })).toContain('id: 102\nevent: status\n');
    expect(formatSseFrame(102, 'dispatch', { dispatch_status: 'ASSIGNED' })).toContain('id: 102\nevent: dispatch\n');
    expect(formatSseFrame(undefined, 'location', { lat: 28.6 })).not.toContain('id:');
    expect(formatSseFrame(undefined, 'eta', { eta_seconds: 120 })).not.toContain('id:');
    expect(formatSseFrame(undefined, 'done', { status: 'DELIVERED' })).not.toContain('id:');
  });

  it('10. repeated disconnects maintain monotonic cursor across multiple simulated reconnect cycles', () => {
    const state = createSseCursorState();
    // Connection 1
    processSseCursor(state, 'snapshot', '200', '{"version":1}');
    processSseCursor(state, 'status', '201', '{"version":2}');
    expect(state.lastDurableCursor?.toString()).toBe('201');
    // Reconnect 1
    processSseCursor(state, 'replay', '202', '{"id":202}');
    processSseCursor(state, 'snapshot', '202', '{"version":3}');
    processSseCursor(state, 'dispatch', '205', '{"dispatch_status":"ASSIGNED"}');
    expect(state.lastDurableCursor?.toString()).toBe('205');
    // Reconnect 2 (no new events — snapshot 205 re-delivered, cursor stays 205)
    processSseCursor(state, 'snapshot', '205', '{"version":4}');
    expect(state.lastDurableCursor?.toString()).toBe('205');
    // Reconnect 3 (terminal frame delivered without ID)
    processSseCursor(state, 'done', null, '{"status":"DELIVERED"}');
    expect(state.lastDurableCursor?.toString()).toBe('205');
  });

  it('11. auth_expired event passes through cleanly without altering durable cursor', () => {
    const state = createSseCursorState();
    processSseCursor(state, 'snapshot', '300', '{"version":1}');
    expect(processSseCursor(state, 'auth_expired', null, '{"message":"expired"}')).toEqual({
      process: true,
      updatedCursor: '300',
    });
  });

  it('12. bounded seenReplayIds evicts oldest entries cleanly without losing monotonic cursor', () => {
    const state = createSseCursorState();
    for (let i = 1; i <= 320; i++) {
      processSseCursor(state, 'replay', String(i), `{"id":${i}}`);
    }
    expect(state.lastDurableCursor?.toString()).toBe('320');
    expect(state.seenReplayIds.size).toBeLessThanOrEqual(256);
    // Evicted old ID is still blocked by monotonic high-watermark
    expect(processSseCursor(state, 'replay', '5', '{"id":5}').process).toBe(false);
  });
});
