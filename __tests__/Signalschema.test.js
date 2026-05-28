'use strict';

const { SignalSchema } = require('../schemas/signal.schema');

// Minimal valid payload — used as a base across tests that only care about
// one field at a time.
const VALID_SIGNAL = {
  strategyId: 'ESIntradayDV_ES 06-25',
  signal:     'LONG',
  timestamp:  '2025-01-15T14:32:00.000Z',
};

describe('SignalSchema', () => {

  // ── Valid payloads ────────────────────────────────────────────────────────

  describe('valid payloads', () => {
    it('accepts a minimal valid signal', () => {
      const result = SignalSchema.safeParse(VALID_SIGNAL);
      expect(result.success).toBe(true);
    });

    it('accepts all three signal types', () => {
      for (const signal of ['LONG', 'SHORT', 'FLAT']) {
        const result = SignalSchema.safeParse({ ...VALID_SIGNAL, signal });
        expect(result.success).toBe(true);
      }
    });

    it('accepts a fully populated payload', () => {
      const result = SignalSchema.safeParse({
        ...VALID_SIGNAL,
        price:             5321.25,
        isPyramid:         true,
        units:             2,
        stopLossPercent:   0.3,
        takeProfitPercent: 0.9,
        mode:              'LIVE',
        hmmState:          'BULL',
        hmmBearProb:       0.12,
        hmmBullProb:       0.88,
      });
      expect(result.success).toBe(true);
    });
  });

  // ── Default values ────────────────────────────────────────────────────────

  describe('default values', () => {
    it('defaults isPyramid to false when omitted', () => {
      const result = SignalSchema.safeParse(VALID_SIGNAL);
      expect(result.success).toBe(true);
      expect(result.data.isPyramid).toBe(false);
    });

    it('defaults units to 1 when omitted', () => {
      const result = SignalSchema.safeParse(VALID_SIGNAL);
      expect(result.success).toBe(true);
      expect(result.data.units).toBe(1);
    });
  });

  // ── Required fields ───────────────────────────────────────────────────────

  describe('required fields', () => {
    it('rejects a payload missing strategyId', () => {
      const { strategyId, ...rest } = VALID_SIGNAL;
      const result = SignalSchema.safeParse(rest);
      expect(result.success).toBe(false);
      expect(result.error.issues.some(i => i.path.includes('strategyId'))).toBe(true);
    });

    it('rejects a payload missing signal', () => {
      const { signal, ...rest } = VALID_SIGNAL;
      const result = SignalSchema.safeParse(rest);
      expect(result.success).toBe(false);
      expect(result.error.issues.some(i => i.path.includes('signal'))).toBe(true);
    });

    it('rejects a payload missing timestamp', () => {
      const { timestamp, ...rest } = VALID_SIGNAL;
      const result = SignalSchema.safeParse(rest);
      expect(result.success).toBe(false);
      expect(result.error.issues.some(i => i.path.includes('timestamp'))).toBe(true);
    });

    it('rejects an empty strategyId string', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, strategyId: '' });
      expect(result.success).toBe(false);
    });
  });

  // ── Signal enum ───────────────────────────────────────────────────────────

  describe('signal enum', () => {
    it('rejects an unrecognised signal value', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, signal: 'BUY' });
      expect(result.success).toBe(false);
      expect(result.error.issues.some(i => i.path.includes('signal'))).toBe(true);
    });

    it('rejects a lowercase signal', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, signal: 'long' });
      expect(result.success).toBe(false);
    });
  });

  // ── Type validation ───────────────────────────────────────────────────────

  describe('type validation', () => {
    it('rejects a non-boolean isPyramid', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, isPyramid: 'true' });
      expect(result.success).toBe(false);
    });

    it('rejects a non-positive stopLossPercent', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, stopLossPercent: -0.5 });
      expect(result.success).toBe(false);
    });

    it('rejects a zero stopLossPercent', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, stopLossPercent: 0 });
      expect(result.success).toBe(false);
    });

    it('rejects hmmBearProb greater than 1', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, hmmBearProb: 1.5 });
      expect(result.success).toBe(false);
    });

    it('rejects hmmBullProb less than 0', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, hmmBullProb: -0.1 });
      expect(result.success).toBe(false);
    });

    it('rejects a non-integer units value', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, units: 1.5 });
      expect(result.success).toBe(false);
    });

    it('rejects a zero units value', () => {
      const result = SignalSchema.safeParse({ ...VALID_SIGNAL, units: 0 });
      expect(result.success).toBe(false);
    });
  });

  // ── Error reporting ───────────────────────────────────────────────────────

  describe('error reporting', () => {
    it('reports all failing fields at once rather than stopping at the first', () => {
      const result = SignalSchema.safeParse({
        strategyId: '',
        signal:     'INVALID',
        // timestamp intentionally missing
      });
      expect(result.success).toBe(false);
      // All three fields should appear in the issues list
      const paths = result.error.issues.map(i => i.path[0]);
      expect(paths).toContain('strategyId');
      expect(paths).toContain('signal');
      expect(paths).toContain('timestamp');
    });
  });
});