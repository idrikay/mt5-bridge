'use strict';

const { isDuplicateTrade, DUPLICATE_WINDOW_MS, _recentTrades } = require('../utils/signal.utils');

describe('isDuplicateTrade', () => {

  beforeEach(() => {
    // Reset the dedup map between tests so state from one test
    // cannot affect another.
    _recentTrades.clear();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ── First call ────────────────────────────────────────────────────────────

  it('returns false on the first call for a given strategyId + signal', () => {
    expect(isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG')).toBe(false);
  });

  // ── Duplicate detection ───────────────────────────────────────────────────

  it('returns true when the same signal is received immediately after the first', () => {
    isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG');
    expect(isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG')).toBe(true);
  });

  it('returns true when the same signal arrives within the dedup window', () => {
    isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG');
    jest.advanceTimersByTime(DUPLICATE_WINDOW_MS - 1);
    expect(isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG')).toBe(true);
  });

  // ── Window expiry ─────────────────────────────────────────────────────────

  it('returns false after the dedup window has expired', () => {
    isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG');
    jest.advanceTimersByTime(DUPLICATE_WINDOW_MS + 1);
    expect(isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG')).toBe(false);
  });

  // ── Key isolation ─────────────────────────────────────────────────────────
  // The dedup key is strategyId + signal — different combinations should
  // be tracked independently.

  it('does not flag a duplicate when the signal differs', () => {
    isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG');
    expect(isDuplicateTrade('ESIntradayDV_ES 06-25', 'SHORT')).toBe(false);
  });

  it('does not flag a duplicate when the strategyId differs', () => {
    isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG');
    expect(isDuplicateTrade('GCIntradayDV_GC 12-25', 'LONG')).toBe(false);
  });

  it('tracks FLAT signals independently from directional signals', () => {
    isDuplicateTrade('ESIntradayDV_ES 06-25', 'LONG');
    expect(isDuplicateTrade('ESIntradayDV_ES 06-25', 'FLAT')).toBe(false);
  });

  it('detects duplicates for FLAT signals just as for directional ones', () => {
    isDuplicateTrade('ESIntradayDV_ES 06-25', 'FLAT');
    expect(isDuplicateTrade('ESIntradayDV_ES 06-25', 'FLAT')).toBe(true);
  });

  // ── Multiple strategies ───────────────────────────────────────────────────

  it('tracks multiple strategies concurrently without interference', () => {
    isDuplicateTrade('StrategyA_ES 06-25', 'LONG');
    isDuplicateTrade('StrategyB_NQ 06-25', 'SHORT');

    expect(isDuplicateTrade('StrategyA_ES 06-25', 'LONG')).toBe(true);
    expect(isDuplicateTrade('StrategyB_NQ 06-25', 'SHORT')).toBe(true);
    expect(isDuplicateTrade('StrategyA_ES 06-25', 'SHORT')).toBe(false);
  });
});