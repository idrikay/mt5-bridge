'use strict';

const { extractBaseSymbol } = require('../utils/signal.utils');

describe('extractBaseSymbol', () => {

  // ── NinjaTrader ────────────────────────────────────────────────────────────
  // NinjaTrader appends a contract expiration date after the symbol, separated
  // by a space. Only the root symbol should be returned.

  describe('NinjaTrader source', () => {
    it('strips contract expiration from a futures symbol', () => {
      expect(extractBaseSymbol('ESIntradayDV_ES 06-25', 'NinjaTrader')).toBe('ES');
    });

    it('strips expiration from a gold futures symbol', () => {
      expect(extractBaseSymbol('GCIntradayDV_GC 12-25', 'NinjaTrader')).toBe('GC');
    });

    it('handles forex futures symbols correctly', () => {
      expect(extractBaseSymbol('MyStrategy_6E 03-26', 'NinjaTrader')).toBe('6E');
    });

    it('handles symbols with no expiration date', () => {
      expect(extractBaseSymbol('MyStrategy_NQ', 'NinjaTrader')).toBe('NQ');
    });

    it('uppercases the returned symbol', () => {
      expect(extractBaseSymbol('MyStrategy_gc 12-25', 'NinjaTrader')).toBe('GC');
    });

    it('uses the last underscore segment when the strategy name contains underscores', () => {
      expect(extractBaseSymbol('My_Complex_Strategy_YM 09-25', 'NinjaTrader')).toBe('YM');
    });
  });

  // ── Sierra Chart ───────────────────────────────────────────────────────────
  // Sierra Chart symbols are already clean — no expiration suffix.
  // The full extracted segment should be returned as-is (uppercased).

  describe('SierraCharts source', () => {
    it('returns the full symbol without modification', () => {
      expect(extractBaseSymbol('ScStrategy_UK100', 'SierraCharts')).toBe('UK100');
    });

    it('returns multi-character symbols correctly', () => {
      expect(extractBaseSymbol('ScStrategy_EURUSD', 'SierraCharts')).toBe('EURUSD');
    });

    it('uppercases the symbol', () => {
      expect(extractBaseSymbol('ScStrategy_uk100', 'SierraCharts')).toBe('UK100');
    });

    it('does not strip trailing content that looks like an expiration', () => {
      // Sierra Chart may legitimately include spaces in symbol names
      // for some brokers — the full segment should be preserved
      expect(extractBaseSymbol('ScStrategy_US 500', 'SierraCharts')).toBe('US 500');
    });
  });

  // ── Edge cases ────────────────────────────────────────────────────────────

  describe('edge cases', () => {
    it('returns null when strategyId has no underscore', () => {
      expect(extractBaseSymbol('NoUnderscoreStrategy', 'NinjaTrader')).toBeNull();
    });

    it('returns null for an empty string', () => {
      expect(extractBaseSymbol('', 'NinjaTrader')).toBeNull();
    });

    it('handles a strategyId that is only an underscore and symbol', () => {
      expect(extractBaseSymbol('_ES 06-25', 'NinjaTrader')).toBe('ES');
    });
  });
});