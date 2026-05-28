'use strict';

const express   = require('express');
const cors      = require('cors');
const helmet    = require('helmet');
const rateLimit = require('express-rate-limit');

const logger        = require('./logger');
const { mt5Client } = require('./clients/mt5/mt5-client');
const mt5Router     = require('./routes/mt5/mt5.route');

const PORT = process.env.PORT || 3015;

const app = express();

// ---------------------------------------------------------------------------
// Middleware
// Order matters — helmet and rate limiting must be registered before routes
// so every request passes through them regardless of which route handles it.
// ---------------------------------------------------------------------------
app.use(helmet());
app.use('/mt5', rateLimit({
  windowMs: 60_000,
  max:      30,
  message:  { status: 'error', message: 'Too many requests' },
}));
app.use(express.json());
app.use(cors());

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));
app.use('/mt5', mt5Router);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function start() {
  logger.info('Starting NinjaTrader MT5 Bridge...');

  // MT5 init is non-fatal — if MetaAPI is unreachable at boot the server still
  // starts and the client will report "not connected" on incoming signals rather
  // than taking the whole process down.
  try {
    await mt5Client.init();
  } catch (err) {
    logger.warn({ err: err.message }, 'MT5 initialization failed — server will start without an active connection');
  }

  await listen();
}

function listen() {
  return new Promise((resolve, reject) => {
    const server = app.listen(PORT, () => {
      logger.info({ port: PORT }, 'Server listening');
      resolve(server);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        logger.error({ port: PORT }, 'Port already in use — kill the existing process or set a different PORT in .env');
      }
      reject(err);
    });
  });
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

async function shutdown(signal) {
  logger.info({ signal }, 'Shutdown signal received');
  await mt5Client.shutdown();
  process.exit(0);
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ---------------------------------------------------------------------------

start().catch((err) => {
  logger.error({ err: err.message }, 'Failed to start server');
  process.exit(1);
});