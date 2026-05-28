'use strict';

const express = require('express');
const router  = express.Router();

const logger                       = require('../../logger');
const { mt5Client, instrumentMap } = require('../../clients/mt5/mt5-client');
const { SignalSchema }             = require('../../schemas/Signal.schema');
const {
  isDuplicateTrade,
  parseSignalData,
  extractBaseSymbol,
  DUPLICATE_WINDOW_MS,
} = require('../../utils/Signal.utils');

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

router.all('/', async (req, res) => {
  const requestId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const log       = logger.child({ requestId });

  // Parse ---------------------------------------------------------------
  let raw, source;

  try {
    ({ data: raw, source } = parseSignalData(req));
  } catch (err) {
    log.error({ err: err.message }, 'Failed to parse signal payload');
    return res.status(400).json({
      status:  'error',
      message: 'Invalid signal payload — could not parse JSON',
      requestId,
    });
  }

  log.info({ source, payload: raw }, 'Signal received');

  // Validate ------------------------------------------------------------
  const parsed = SignalSchema.safeParse(raw);

  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`);
    log.warn({ issues }, 'Signal failed schema validation');
    return res.status(400).json({
      status:  'error',
      message: 'Invalid signal payload',
      issues,
      requestId,
    });
  }

  const {
    strategyId,
    signal,
    isPyramid,
    units,
    mode,
    stopLossPercent,
  } = parsed.data;

  // Sierra Chart sends a mode flag on historical replay bars — only process LIVE
  if (mode && mode !== 'LIVE') {
    log.info({ mode }, 'Skipping non-LIVE signal');
    return res.json({ status: 'rejected', message: 'Non-LIVE signal', mode, requestId });
  }

  // Deduplicate (synchronous — must stay before any await) --------------
  if (isDuplicateTrade(strategyId, signal)) {
    log.warn({ strategyId, signal }, 'Duplicate signal blocked');
    return res.json({
      status:  'duplicate',
      ignored: true,
      message: `Duplicate signal within ${DUPLICATE_WINDOW_MS / 1000}s window — ignored`,
      strategyId,
      signal,
      requestId,
    });
  }

  // Symbol resolution ---------------------------------------------------
  const baseSymbol = extractBaseSymbol(strategyId, source);

  if (!baseSymbol) {
    log.error({ strategyId }, 'Could not extract symbol from strategyId');
    return res.status(400).json({
      status:  'error',
      message: `Could not extract symbol from strategyId: "${strategyId}"`,
      requestId,
    });
  }

  log.info({ symbol: baseSymbol, signal, isPyramid }, 'Signal validated');

  // Pre-flight checks ---------------------------------------------------
  if (!mt5Client.connected) {
    log.warn('MT5 client not connected');
    return res.status(503).json({ status: 'error', message: 'MT5 client not connected', requestId });
  }

  const instrumentConfig = instrumentMap[baseSymbol];

  if (!instrumentConfig) {
    log.warn({ symbol: baseSymbol }, 'No instrument mapping found');
    return res.status(400).json({
      status:  'error',
      message: `No MT5 mapping found for symbol "${baseSymbol}"`,
      requestId,
    });
  }

  // Execute -------------------------------------------------------------
  try {
    // FLAT closes all open tickets for the symbol (including pyramid lots)
    if (signal === 'FLAT') {
      const result = await mt5Client.closeAllPositions(baseSymbol);
      return res.json({
        status:  'ok',
        message: `Positions closed for ${instrumentConfig.mt5Symbol}`,
        result,
        requestId,
      });
    }

    const side = signal === 'LONG' ? 'buy' : 'sell';

    const orderParams = {
      strategyId,
      symbol:         baseSymbol,
      signal,
      side,
      volume:         instrumentConfig.volume,
      isPyramid:      isPyramid || false,
      units:          units || 1,
      comment:        `${source}:${strategyId}`,
      requestId,
      stopLossPercent,
    };

    const order = await mt5Client.handleSignal(orderParams);

    log.info({ symbol: instrumentConfig.mt5Symbol, action: order.action, positionId: order.positionId }, 'Trade executed');

    return res.json({
      status:     'ok',
      message:    `Trade executed on MT5 (${source})`,
      positionId: order.positionId || order.position?.id,
      symbol:     instrumentConfig.mt5Symbol,
      action:     order.action,
      stopLoss:   source === 'SierraCharts' ? `${stopLossPercent}%` : '25 pips',
      source,
      requestId,
    });

  } catch (err) {
    log.error({ err: err.message }, 'Trade execution error');
    return res.status(500).json({ status: 'error', message: err.message, requestId });
  }
});

module.exports = router;