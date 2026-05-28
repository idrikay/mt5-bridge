'use strict';

// ---------------------------------------------------------------------------
// Deduplication
// Synchronous check — intentionally not async so there is no window between
// reading and writing the map where a second concurrent request can slip through.
// ---------------------------------------------------------------------------

const DUPLICATE_WINDOW_MS = 4000;
const recentTrades = new Map();

function isDuplicateTrade(strategyId, signal) {
  const key      = `${strategyId}_${signal}`;
  const lastTime = recentTrades.get(key);

  if (lastTime && (Date.now() - lastTime) < DUPLICATE_WINDOW_MS) {
    return true;
  }

  recentTrades.set(key, Date.now());

  // Prune stale entries to prevent unbounded growth over long uptime
  if (recentTrades.size > 100) {
    const cutoff = Date.now() - DUPLICATE_WINDOW_MS;
    for (const [k, t] of recentTrades) {
      if (t < cutoff) recentTrades.delete(k);
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Signal parsing
// NinjaTrader sends a POST body; Sierra Chart sends the payload as a
// URL-encoded JSON string in a `data` query parameter on a GET request.
// Both are normalized here before any further processing.
// ---------------------------------------------------------------------------

function parseSignalData(req) {
  if (req.query.data) {
    const data = JSON.parse(decodeURIComponent(req.query.data));
    return { data, source: 'SierraCharts' };
  }
  return { data: req.body, source: 'NinjaTrader' };
}

// ---------------------------------------------------------------------------
// Symbol extraction
// strategyId format — NinjaTrader:   "ESIntradayDV_ES 06-25"  → "ES"
//                     Sierra Chart:  "ScStrategy_UK100"        → "UK100"
// NinjaTrader appends a contract expiration date after a space; Sierra Chart
// symbols are already clean.
// ---------------------------------------------------------------------------

function extractBaseSymbol(strategyId, source) {
  const match = strategyId.match(/_([^_]+)$/);
  if (!match) return null;

  const extracted = match[1].trim().toUpperCase();
  return source === 'SierraCharts' ? extracted : extracted.split(/\s+/)[0];
}

module.exports = {
  isDuplicateTrade,
  parseSignalData,
  extractBaseSymbol,
  DUPLICATE_WINDOW_MS,
  // Exposed for test teardown only — not part of the public API
  _recentTrades: recentTrades,
};