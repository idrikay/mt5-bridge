'use strict';

const metaapiPkg = require('metaapi.cloud-sdk');
const MetaApi = metaapiPkg.default || metaapiPkg.MetaApi || metaapiPkg;

require('dotenv').config();

const logger = require('../../logger');

// ---------------------------------------------------------------------------
// Optional TTS confirmations — set TTS_ENABLED=true in .env to hear spoken
// trade confirmations. Requires the `say` package to be installed.
// ---------------------------------------------------------------------------
let _say;
const TTS_ENABLED = process.env.TTS_ENABLED === 'true';
if (TTS_ENABLED) {
  try { _say = require('say'); } catch { logger.warn('TTS_ENABLED is set but the `say` package is not installed'); }
}
function speak(text) { if (TTS_ENABLED && _say) _say.speak(text); }

// ---------------------------------------------------------------------------
// Timeouts (ms)
// ---------------------------------------------------------------------------
const TIMEOUTS = {
  TRADE_EXECUTION: 75_000,
  PRICE_FETCH:     15_000,
  POSITION_SYNC:  120_000,
  ORDER_COOLDOWN:     500,
  SL_RETRY_BASE:    1_000,
  SL_RETRY_MAX:     3_000,
  SL_BACKGROUND: [2_000, 5_000, 10_000, 20_000],
  SL_FINAL:        30_000,
};

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------
const METAAPI_KEY        = process.env.METAAPI_KEY;
const METAAPI_ACCOUNT_ID = process.env.METAAPI_ACCOUNT_ID_1;

if (!METAAPI_KEY)        throw new Error('METAAPI_KEY missing in .env');
if (!METAAPI_ACCOUNT_ID) throw new Error('METAAPI_ACCOUNT_ID_1 missing in .env');

// ---------------------------------------------------------------------------
// Instrument map
//
// volume   — lot size for the initial entry
// pyramid  — lot size per pyramid add-on (falls back to volume if unset)
// reversed — pair has USD as the base currency; signal direction is
//            inverted before the order reaches the broker (e.g. a LONG
//            signal on 6C becomes a sell order on USDCAD)
// ---------------------------------------------------------------------------
const INSTRUMENT_MAP = {
  '6A':   { mt5Symbol: 'AUDUSD', reversed: false, volume: 0.30, pyramid: 0.20 },
  '6B':   { mt5Symbol: 'GBPUSD', reversed: false, volume: 0.30, pyramid: 0.20 },
  '6C':   { mt5Symbol: 'USDCAD', reversed: true,  volume: 0.30, pyramid: 0.20 },
  '6E':   { mt5Symbol: 'EURUSD', reversed: false, volume: 0.30, pyramid: 0.20 },
  '6J':   { mt5Symbol: 'USDJPY', reversed: true,  volume: 0.30, pyramid: 0.20 },
  '6N':   { mt5Symbol: 'NZDUSD', reversed: false, volume: 0.30, pyramid: 0.20 },
  '6S':   { mt5Symbol: 'USDCHF', reversed: true,  volume: 0.30, pyramid: 0.20 },
  'GC':   { mt5Symbol: 'XAUUSD', reversed: false, volume: 0.04, pyramid: 0.02 },
  'SI':   { mt5Symbol: 'XAGUSD', reversed: false, volume: 0.01, pyramid: 0.01 },
  'ES':   { mt5Symbol: 'SPX500', reversed: false, volume: 0.20, pyramid: 0.10 },
  'NQ':   { mt5Symbol: 'NAS100', reversed: false, volume: 0.05, pyramid: 0.05 },
  'YM':   { mt5Symbol: 'US30',   reversed: false, volume: 0.20, pyramid: 0.10 },
  'RTY':  { mt5Symbol: 'US2000', reversed: false, volume: 0.05, pyramid: 0.05 },
  'FESX': { mt5Symbol: 'EU50',   reversed: false, volume: 0.05, pyramid: 0.05 },
  'FDAX': { mt5Symbol: 'GER30',  reversed: false, volume: 0.05, pyramid: 0.05 },
  'NKD':  { mt5Symbol: 'JP225',  reversed: false, volume: 0.05, pyramid: 0.05 },
};

// ---------------------------------------------------------------------------
// Mutex
//
// Serializes order placement so concurrent signals queue behind each other
// rather than racing to the broker. Errors inside one task do not affect
// subsequent queued tasks — this._tail always resolves, never rejects.
// ---------------------------------------------------------------------------
class Mutex {
  constructor() {
    this._tail = Promise.resolve();
  }

  /**
   * Enqueues an async function. Returns a Promise that resolves or rejects
   * with the result of fn(), once all previously enqueued tasks have settled.
   */
  run(fn) {
    const result = this._tail.then(() => fn());
    this._tail   = result.catch(() => {});
    return result;
  }
}

// ---------------------------------------------------------------------------
// MT5Client
// ---------------------------------------------------------------------------
class MT5Client {
  constructor() {
    this.api        = new MetaApi(METAAPI_KEY);
    this.connection = null;
    this.connected  = false;

    this._mutex          = new Mutex();
    this._lastOrderTime  = new Map(); // mt5Symbol → timestamp, for cooldown
    this._pendingSignals = new Map(); // strategyId → timestamp, for 100ms rate limit

    this._validateInstrumentMap();
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  _validateInstrumentMap() {
    let warnings = 0;
    for (const [key, config] of Object.entries(INSTRUMENT_MAP)) {
      if (config.pyramid === undefined) {
        logger.warn({ symbol: key, volume: config.volume }, 'No pyramid volume defined — will default to entry volume');
        warnings++;
      }
    }
    if (!warnings) {
      logger.info({ count: Object.keys(INSTRUMENT_MAP).length }, 'Instrument map loaded');
    }
  }

  /** Converts a NinjaTrader root symbol (e.g. "ES") to its MT5 equivalent (e.g. "SPX500"). */
  resolveSymbol(symbol) {
    if (Object.values(INSTRUMENT_MAP).some(i => i.mt5Symbol === symbol)) return symbol;
    if (INSTRUMENT_MAP[symbol]) return INSTRUMENT_MAP[symbol].mt5Symbol;
    logger.warn({ symbol }, 'Symbol not found in instrument map — using as-is');
    return symbol;
  }

  /** Reverse-lookup: MT5 symbol → NinjaTrader key (e.g. "XAUUSD" → "GC"). */
  _getOriginalSymbol(mt5Symbol) {
    const entry = Object.entries(INSTRUMENT_MAP).find(([, c]) => c.mt5Symbol === mt5Symbol);
    return entry?.[0] ?? null;
  }

  /**
   * Returns the lot size for an order.
   * isPyramid=false → config.volume  (initial entry)
   * isPyramid=true  → config.pyramid (each add-on)
   */
  _getInstrumentVolume(mt5Symbol, isPyramid = false) {
    const config = Object.values(INSTRUMENT_MAP).find(i => i.mt5Symbol === mt5Symbol);
    if (!config) {
      logger.warn({ symbol: mt5Symbol }, 'Unknown symbol — defaulting to 0.01 lots');
      return 0.01;
    }
    return isPyramid ? (config.pyramid ?? config.volume) : config.volume;
  }

  /** Sums the open lot volume across all tickets for a symbol. */
  _getTotalOpenVolume(mt5Symbol) {
    const positions = this.connection.terminalState?.positions;
    if (!Array.isArray(positions)) return 0;
    return positions
      .filter(p => p.symbol === mt5Symbol)
      .reduce((sum, p) => sum + (p.volume || 0), 0);
  }

  // ── Position state ────────────────────────────────────────────────────────

  /**
   * Returns the current position for a symbol, or null if flat.
   * forceSync=true triggers a terminal state refresh before reading —
   * used on the critical path before reversals and exits.
   */
  async _getCurrentPosition(mt5Symbol, forceSync = false) {
    if (forceSync) {
      try {
        const conn   = this.connection;
        const syncFn = conn.synchronize
          ? () => conn.synchronize('positions')
          : () => conn.waitSynchronized();
        await Promise.race([
          syncFn(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Sync timeout')), 5_000))
        ]);
      } catch {
        // Proceed with whatever state is currently cached
      }
    }

    const positions = this.connection.terminalState?.positions;
    if (!Array.isArray(positions)) return null;

    const p = positions.find(pos => pos.symbol === mt5Symbol);
    if (!p) return null;

    return {
      id:        p.id,
      volume:    p.volume,
      type:      p.type,
      side:      p.type === 'POSITION_TYPE_BUY' ? 'long' : 'short',
      openPrice: p.openPrice,
    };
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Connects to MetaAPI, waits for the account to deploy and synchronise,
   * and logs a brief account summary on success.
   */
  async init() {
    logger.info('Initializing MT5 account...');

    const account = await this.api.metatraderAccountApi.getAccount(METAAPI_ACCOUNT_ID);
    logger.info({ state: account.state }, 'Account found');

    await account.waitDeployed();
    logger.info('Account deployed');

    await account.waitConnected();
    logger.info('Connected to broker');

    const conn = account.getStreamingConnection();
    await conn.connect();

    try {
      await Promise.race([
        conn.waitSynchronized(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Sync timeout')), TIMEOUTS.POSITION_SYNC))
      ]);
      logger.info('Terminal state synchronized');
    } catch {
      const ts = conn.terminalState;
      if (ts?.accountInformation) {
        logger.warn('Full sync timed out — partial account data available, continuing');
      } else {
        throw new Error('Terminal state unavailable after sync timeout');
      }
    }

    this.connection = conn;
    this.connected  = true;

    const info = conn.terminalState.accountInformation;
    if (info) {
      logger.info({
        balance:  info.balance,
        equity:   info.equity,
        currency: info.currency,
        leverage: info.leverage,
      }, 'MT5 ready');
    }
  }

  async shutdown() {
    logger.info('Shutting down MT5 client...');
    try {
      if (this.connection) await this.connection.close();
      if (this.api)        await this.api.close();
      logger.info('Shutdown complete');
    } catch (err) {
      logger.warn({ err: err.message }, 'Error during shutdown');
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Closes all open tickets for a symbol. Called directly on FLAT signals
   * from the route. Handles the multi-ticket case where pyramid adds have
   * accumulated more than one open position.
   */
  async closeAllPositions(symbol) {
    if (!this.connected) throw new Error('MT5 not connected');

    const mt5Symbol = this.resolveSymbol(symbol);

    return this._mutex.run(async () => {
      const positions = (this.connection.terminalState?.positions || [])
        .filter(p => p.symbol === mt5Symbol);

      if (positions.length === 0) {
        logger.info({ symbol: mt5Symbol }, 'No open positions to close');
        return { status: 'skipped', reason: 'No positions to close', count: 0 };
      }

      logger.info({ symbol: mt5Symbol, count: positions.length }, 'Closing all positions');

      for (const pos of positions) {
        await this.connection.closePosition(pos.id);
      }

      speak(`All positions closed for ${mt5Symbol}`);
      logger.info({ symbol: mt5Symbol, count: positions.length }, 'All positions closed');

      return {
        status:      'closed',
        symbol:      mt5Symbol,
        count:       positions.length,
        positionIds: positions.map(p => p.id),
      };
    });
  }

  /**
   * Top-level signal handler. Reads live terminal state and routes to the
   * appropriate action: skip (already in position), reverse, pyramid add,
   * or new entry.
   *
   * @param {object}  params
   * @param {string}  params.strategyId        - Unique identifier for the originating strategy
   * @param {string}  params.symbol            - NinjaTrader root symbol (e.g. "ES", "6E")
   * @param {string}  params.signal            - LONG | SHORT | FLAT
   * @param {string}  params.side              - buy | sell (pre-computed from signal in the route)
   * @param {number}  params.volume            - Entry volume from instrument config
   * @param {number}  [params.stopLossPips]    - Pip-based SL distance (NinjaTrader signals)
   * @param {number}  [params.stopLossPercent] - Percentage-based SL (Sierra Chart signals)
   * @param {boolean} [params.isPyramid]       - true if this is a pyramid add-on, not a new entry
   * @param {string}  [params.comment]         - Order comment passed to the broker
   * @param {string}  [params.requestId]       - Trace ID for log correlation
   */
  async handleSignal({
    strategyId,
    symbol,
    signal,
    side,
    stopLossPips,
    stopLossPercent,
    isPyramid = false,
    comment   = '',
    requestId = 'unknown',
  }) {
    const log       = logger.child({ requestId });
    const mt5Symbol = this.resolveSymbol(symbol);

    // Reversed pairs (USDCAD, USDJPY, USDCHF) — a LONG signal from NinjaTrader
    // maps to a sell order at the broker since USD is the base currency.
    const config = INSTRUMENT_MAP[symbol];
    if (config?.reversed) {
      const prev = { side, signal };
      side   = side   === 'buy'  ? 'sell' : 'buy';
      signal = signal === 'LONG' ? 'SHORT' : (signal === 'SHORT' ? 'LONG' : signal);
      log.info({ symbol, from: prev, to: { side, signal } }, 'Reversed pair — direction flipped');
    }

    log.info({ symbol: mt5Symbol, signal, isPyramid }, 'handleSignal');

    // Guard against the same strategy firing twice within 100ms — distinct from
    // the route-level 4-second dedup window, which covers network-level duplicates.
    const now         = Date.now();
    const lastPending = this._pendingSignals.get(strategyId);
    if (lastPending && (now - lastPending) < 100) {
      log.warn({ strategyId }, 'Duplicate signal within 100ms — skipping');
      return { status: 'skipped', reason: 'rate_limit', action: 'none' };
    }
    this._pendingSignals.set(strategyId, now);

    // Normalise stop-loss config into a single object so _applyStopLoss
    // doesn't need to know which source the signal came from.
    const stopConfig = stopLossPips
      ? { pips: stopLossPips }
      : { percent: stopLossPercent ?? 0.5 };

    try {
      const currentPosition = await this._getCurrentPosition(mt5Symbol, true);
      const currentState    = currentPosition ? currentPosition.side : 'flat';
      const requestedState  = side === 'buy' ? 'long' : 'short';

      log.info({ symbol: mt5Symbol, currentState, requestedState }, 'Position state');

      // ── FLAT ─────────────────────────────────────────────────────────────
      if (signal === 'FLAT') {
        if (currentState === 'flat' && this._getTotalOpenVolume(mt5Symbol) === 0) {
          log.info({ symbol: mt5Symbol }, 'Already flat — nothing to close');
          return { status: 'skipped', reason: 'already_flat', action: 'none' };
        }
        return this._closeAll(mt5Symbol);
      }

      // ── LONG ─────────────────────────────────────────────────────────────
      if (signal === 'LONG') {
        if (currentState === 'long' && !isPyramid) {
          log.info({ symbol: mt5Symbol }, 'Already long — skipping');
          return { status: 'skipped', reason: 'already_long', action: 'none', existingPositionId: currentPosition.id };
        }
        if (currentState === 'short') {
          return this._placeWithRetry({ mt5Symbol, side: 'buy', stopConfig, isPyramid: false, comment: `${comment} (Reverse to LONG)`, requestId });
        }
        return this._placeWithRetry({ mt5Symbol, side: 'buy', stopConfig, isPyramid, comment, requestId });
      }

      // ── SHORT ────────────────────────────────────────────────────────────
      if (signal === 'SHORT') {
        if (currentState === 'short' && !isPyramid) {
          log.info({ symbol: mt5Symbol }, 'Already short — skipping');
          return { status: 'skipped', reason: 'already_short', action: 'none', existingPositionId: currentPosition.id };
        }
        if (currentState === 'long') {
          return this._placeWithRetry({ mt5Symbol, side: 'sell', stopConfig, isPyramid: false, comment: `${comment} (Reverse to SHORT)`, requestId });
        }
        return this._placeWithRetry({ mt5Symbol, side: 'sell', stopConfig, isPyramid, comment, requestId });
      }

      throw new Error(`Unknown signal: "${signal}"`);

    } finally {
      setTimeout(() => this._pendingSignals.delete(strategyId), 1_000);
    }
  }

  // ── Internal order flow ───────────────────────────────────────────────────

  /** Closes all open tickets for a symbol without going through the mutex queue. */
  async _closeAll(mt5Symbol) {
    const positions = (this.connection.terminalState?.positions || [])
      .filter(p => p.symbol === mt5Symbol);

    if (positions.length === 0) {
      return { status: 'skipped', reason: 'no_positions', action: 'none' };
    }

    for (const pos of positions) {
      await this.connection.closePosition(pos.id);
    }
    speak(`Positions closed for ${mt5Symbol}`);
    return { status: 'closed', action: 'exit', count: positions.length };
  }

  /**
   * Wraps _placeOrder with up to maxRetries attempts on trade timeout.
   * A 3-second pause is inserted between attempts to give the broker time
   * to process any partially-submitted order.
   */
  async _placeWithRetry(params, maxRetries = 2) {
    const log = logger.child({ requestId: params.requestId });
    let lastError;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        if (attempt > 1) {
          log.info({ attempt, maxRetries }, 'Retrying order placement');
          await this.delay(3_000);
        }
        return await this._placeOrder(params);
      } catch (err) {
        lastError = err;
        if (err.message !== 'Trade timeout' || attempt >= maxRetries) throw err;
        log.warn({ attempt }, 'Trade timeout — retrying');
      }
    }
    throw lastError;
  }

  /**
   * Core order placement logic, serialized through the Mutex.
   * Covers three paths: reversal (close existing → open fresh),
   * pyramid add (add to existing position), and new entry.
   */
  async _placeOrder({ mt5Symbol, side, stopConfig, isPyramid = false, comment = '', requestId = 'unknown' }) {
    const isReversal     = comment.toLowerCase().includes('reverse');
    const requestedState = side === 'buy' ? 'long' : 'short';
    const log            = logger.child({ requestId, symbol: mt5Symbol });

    return this._mutex.run(async () => {
      log.info({ side, isPyramid, isReversal }, 'Order queued');

      // Cooldown guard — prevents back-to-back entries caused by rapid signal
      // delivery. Bypassed for reversals where timing is critical.
      if (!isReversal) {
        const elapsed = Date.now() - (this._lastOrderTime.get(mt5Symbol) || 0);
        if (elapsed < TIMEOUTS.ORDER_COOLDOWN) {
          log.warn({ elapsed, cooldown: TIMEOUTS.ORDER_COOLDOWN }, 'Order cooldown active — skipping');
          return { status: 'skipped', reason: 'order_cooldown' };
        }
      }

      this._lastOrderTime.set(mt5Symbol, Date.now());

      // Refresh position state before acting — forceSync on reversals where
      // stale data would cause us to skip the close-existing step.
      const currentPosition = await this._getCurrentPosition(mt5Symbol, isReversal);

      // ── Reversal ──────────────────────────────────────────────────────────
      if (isReversal) {
        if (currentPosition?.side === requestedState) {
          log.info({ currentSide: requestedState }, 'Already in requested direction — skipping reversal');
          return { status: 'skipped', reason: 'already_in_direction', action: 'none' };
        }

        const hadPosition = this._getTotalOpenVolume(mt5Symbol) > 0;
        if (hadPosition) {
          log.info('Closing existing position(s) before reversal');
          await this._closeAllTickets(mt5Symbol);
        }

        const volume = this._getInstrumentVolume(mt5Symbol, false);
        const result = await this._submitOrder(mt5Symbol, side, volume, comment, requestId);

        speak(`${hadPosition ? 'Reversed' : 'Opened'} ${requestedState}: ${mt5Symbol}`);

        if (result.positionId) {
          await this._applyStopLoss(mt5Symbol, result.positionId, side, stopConfig, requestId);
        }

        return { ...result, status: 'filled', action: hadPosition ? 'reversed' : 'new_position' };
      }

      // ── New entry or pyramid add ──────────────────────────────────────────
      if (currentPosition) {
        if (currentPosition.side === requestedState) {
          if (!isPyramid) {
            // handleSignal already catches this, but the mutex adds a final
            // safety net for any signal that slipped through before the lock
            // was acquired.
            log.warn({ positionId: currentPosition.id }, 'Duplicate entry prevented inside mutex');
            return { status: 'skipped', reason: 'duplicate_prevented', existingPositionId: currentPosition.id };
          }
          // else: pyramid add onto an existing position in the same direction — fall through
        } else {
          // Opposite direction without a reversal comment — close to flat and
          // let the next signal re-enter.
          log.info({ currentSide: currentPosition.side, requestedSide: requestedState }, 'Opposite position detected — closing to flat');
          const allPositions = (this.connection.terminalState?.positions || [])
            .filter(p => p.symbol === mt5Symbol);
          for (const pos of allPositions) await this.connection.closePosition(pos.id);
          return { status: 'closed', reason: 'opposite_position_closed', action: 'exit' };
        }
      }

      const volume = this._getInstrumentVolume(mt5Symbol, isPyramid);
      const result = await this._submitOrder(mt5Symbol, side, volume, comment, requestId);

      speak(`${isPyramid ? 'Pyramid add' : 'Opened'} ${requestedState}: ${mt5Symbol} ${volume} lots`);

      // Stop-loss is applied only on the initial entry. Pyramid adds inherit
      // the SL from the position that's already open.
      if (!isPyramid && result.positionId) {
        await this._applyStopLoss(mt5Symbol, result.positionId, side, stopConfig, requestId);
      }

      return { ...result, status: 'filled', action: isPyramid ? 'pyramid' : 'new_position' };
    });
  }

  /** Submits a single market order and enforces the trade execution timeout. */
  async _submitOrder(mt5Symbol, side, volume, comment, requestId) {
    const conn            = this.connection;
    const truncatedComment = comment?.substring(0, 31);
    const log             = logger.child({ requestId, symbol: mt5Symbol });

    log.info({ side, volume }, 'Submitting order');

    const orderFn = side === 'buy'
      ? () => conn.createMarketBuyOrder( mt5Symbol, volume, undefined, undefined, { comment: truncatedComment })
      : () => conn.createMarketSellOrder(mt5Symbol, volume, undefined, undefined, { comment: truncatedComment });

    const result = await Promise.race([
      orderFn(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Trade timeout')), TIMEOUTS.TRADE_EXECUTION))
    ]);

    log.info({ positionId: result.positionId }, 'Order filled');
    return result;
  }

  /**
   * Iteratively closes all open tickets for a symbol one at a time.
   * Used internally by the reversal path where pyramid adds may have
   * created multiple tickets that all need to be closed before the
   * new direction can be opened.
   */
  async _closeAllTickets(mt5Symbol) {
    try {
      const conn = this.connection;
      if (conn.synchronize) {
        await Promise.race([
          conn.synchronize('positions'),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Sync timeout')), 5_000))
        ]);
      }
    } catch { /* proceed with cached state */ }

    let remaining = (this.connection.terminalState?.positions || [])
      .filter(p => p.symbol === mt5Symbol);

    logger.info({ symbol: mt5Symbol, count: remaining.length }, 'Closing tickets');
    let closed = 0;

    while (remaining.length > 0) {
      const pos = remaining[0];
      try {
        await this.connection.closePosition(pos.id);
        closed++;
        await this.delay(300);
      } catch (err) {
        logger.warn({ positionId: pos.id, err: err.message }, 'Failed to close ticket — stopping loop');
        break;
      }

      try {
        const conn = this.connection;
        if (conn.synchronize) {
          await Promise.race([
            conn.synchronize('positions'),
            new Promise((_, rej) => setTimeout(() => rej(new Error('Sync timeout')), 5_000))
          ]);
        }
      } catch { /* use cached */ }

      remaining = (this.connection.terminalState?.positions || [])
        .filter(p => p.symbol === mt5Symbol);
    }

    logger.info({ symbol: mt5Symbol, closed }, 'Tickets closed');
    return closed;
  }

  // ── Stop-loss ─────────────────────────────────────────────────────────────

  /**
   * Applies a stop loss to a newly opened position.
   *
   * Accepts either a pip distance or a percentage via stopConfig:
   *   { pips: 25 }     — fixed pip distance (used for forex 6x symbols)
   *   { percent: 0.5 } — percentage of entry price (used for indices and commodities)
   *
   * Because the position may not appear in terminal state immediately after the
   * order fill confirmation, this method polls with retries before calculating
   * the SL price. If all synchronous attempts fail it schedules background
   * retries rather than leaving the position unprotected silently.
   */
  async _applyStopLoss(mt5Symbol, positionId, side, stopConfig, requestId) {
    const log   = logger.child({ requestId, symbol: mt5Symbol, positionId });
    const label = stopConfig.pips ? `${stopConfig.pips} pips` : `${stopConfig.percent ?? 0.5}%`;

    log.info({ stopLoss: label }, 'Applying stop loss');

    const calcSlPrice = (entryPrice) => {
      if (stopConfig.pips) {
        const pipValue = mt5Symbol.includes('JPY') ? 0.01 : 0.0001;
        return side === 'buy'
          ? entryPrice - stopConfig.pips * pipValue
          : entryPrice + stopConfig.pips * pipValue;
      }
      const factor = (stopConfig.percent ?? 0.5) / 100;
      return side === 'buy'
        ? entryPrice * (1 - factor)
        : entryPrice * (1 + factor);
    };

    // Poll terminal state — the position may take several hundred milliseconds
    // to appear after the order fill response is received.
    let position = null;
    for (let attempt = 0; attempt < 10 && !position; attempt++) {
      if (attempt > 0) {
        const wait = Math.min(TIMEOUTS.SL_RETRY_BASE + attempt * 500, TIMEOUTS.SL_RETRY_MAX);
        await this.delay(wait);
        if (attempt > 2 && this.connection.synchronize) {
          try { await this.connection.synchronize('positions'); } catch { /* ignore */ }
        }
      }

      const positions = this.connection.terminalState?.positions;
      if (Array.isArray(positions)) {
        position = positions.find(p => p.id === positionId)
          // Fallback: use the most recently opened ticket for this symbol if
          // the ID isn't visible yet (can happen on slow broker sync).
          || positions.filter(p => p.symbol === mt5Symbol).at(-1);

        if (position) positionId = position.id;
      }
    }

    // If polling didn't find the position, fall back to current market price
    const entryPrice = position?.openPrice ?? await this._getMarketPrice(mt5Symbol, side, requestId);

    if (!entryPrice) {
      log.error('Could not determine entry price — position left without stop loss');
      return;
    }

    const slPrice = calcSlPrice(entryPrice);
    log.info({ entryPrice, slPrice: slPrice.toFixed(5) }, 'Stop loss price calculated');

    // Attempt to set the SL synchronously with up to 3 tries
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) await this.delay(2_000);
        await this.connection.modifyPosition(positionId, slPrice, undefined);
        log.info('Stop loss applied');
        return;
      } catch (err) {
        log.warn({ attempt: attempt + 1, err: err.message }, 'Stop loss attempt failed');
      }
    }

    // All synchronous attempts failed — schedule background retries
    log.warn('Scheduling background stop loss retries');

    TIMEOUTS.SL_BACKGROUND.forEach((delayMs, i) => {
      setTimeout(async () => {
        try {
          await this.connection.modifyPosition(positionId, slPrice, undefined);
          log.info({ attempt: i + 1 }, 'Background stop loss applied');
        } catch {
          log.warn({ attempt: i + 1 }, 'Background stop loss attempt failed');
        }
      }, delayMs);
    });

    setTimeout(async () => {
      try {
        await this.connection.modifyPosition(positionId, slPrice, undefined);
        log.info('Final background stop loss applied');
      } catch {
        log.error('All stop loss attempts exhausted — position has no stop loss');
      }
    }, TIMEOUTS.SL_FINAL);
  }

  /** Fetches the current market price for a symbol, used as a fallback when
   *  the position's open price isn't yet available in terminal state. */
  async _getMarketPrice(mt5Symbol, side, requestId) {
    try {
      const price = await Promise.race([
        this.connection.getSymbolPrice(mt5Symbol),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Price timeout')), TIMEOUTS.PRICE_FETCH))
      ]);
      return side === 'buy' ? price?.ask : price?.bid;
    } catch (err) {
      logger.warn({ requestId, symbol: mt5Symbol, err: err.message }, 'Could not fetch market price');
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
const mt5Client = new MT5Client();
module.exports = { mt5Client, instrumentMap: INSTRUMENT_MAP };