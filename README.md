# NinjaTrader → MT5 Bridge

A Node.js webhook server that receives trade signals from NinjaTrader (or Sierra Chart) and executes them on a MetaTrader 5 account via the MetaAPI streaming SDK. Built to run alongside live algorithmic strategies across multiple prop firm accounts.

---

## Overview

The bridge sits between a strategy platform and a broker, handling the translation layer that neither side provides out of the box: instrument mapping, position state reconciliation, pyramid sizing, reversal logic, and async order management with retry and stop-loss placement.

**Signal flow:**

```
NinjaTrader / Sierra Chart
        │
        │  HTTP POST (JSON webhook)
        ▼
  Express webhook server
  (helmet · rate limiting · Zod validation)
        │
        │  signal parsing, dedup, symbol resolution
        ▼
    MT5Client
        │
        │  MetaAPI Streaming SDK
        ▼
  MT5 broker (live / demo)
```

---

## Features

- **Dual signal source support** — NinjaTrader sends POST body; Sierra Chart sends URL-encoded query params. Both are normalized to the same internal format before processing.
- **Stateful position management** — before placing any order, the client reads live terminal state to determine whether to skip, reverse, or pyramid into an existing position.
- **Pyramid trading** — initial entries and add-on lots use separate volume configs per instrument. Reversals close all open pyramid tickets before opening the new direction.
- **Per-instrument stop loss** — forex pairs (6x symbols) use a pip-based stop; indices and commodities use a percentage-based stop. Both methods include retry loops and background fallback attempts if the position isn't yet visible in terminal state at the time of placement.
- **Deduplication** — a synchronous in-memory check (not async, to avoid race conditions) blocks duplicate signals within a configurable time window.
- **Graceful degradation** — if MetaAPI fails to connect at startup, the server still boots and remains available for health checks.

---

## Security

- **`helmet`** — sets secure HTTP response headers (CSP, HSTS, X-Frame-Options, and others) on every response.
- **Rate limiting** — the `/mt5` endpoint accepts a maximum of 30 requests per minute per client. Excess requests receive a `429` response before reaching any application logic.
- **Input validation** — every incoming signal is validated against a [Zod](https://zod.dev) schema before processing. Invalid payloads are rejected with a structured error listing every failing field.
- **Non-root container** — the Docker image runs as `uid 1001` with all Linux capabilities dropped.
- **Vulnerability scanning** — the CI pipeline runs [Trivy](https://trivy.dev) against the built image and blocks deployment on any HIGH or CRITICAL findings.
- **Secret management** — credentials are never stored in the repository or the Docker image. They are injected at deploy time via GitHub Actions secrets into a Kubernetes secret, and mounted into the pod via `envFrom`.

---

## Architecture

### `server.js`
Entry point. Registers `helmet` and rate limiting before mounting any routes, initializes the MT5 client connection, and registers shutdown handlers for `SIGINT`/`SIGTERM` to cleanly close the MetaAPI streaming connection.

### `logger.js`
Shared [pino](https://getpino.io) logger instance used across all modules. Emits newline-delimited JSON in production for log aggregator compatibility. In development, pipe output through `pino-pretty` for readable formatting:
```bash
node server.js | npx pino-pretty
```

### `routes/mt5/mt5.route.js`
Handles signal ingestion. Responsibilities: source detection, JSON parsing, Zod schema validation, mode filtering (Sierra Chart `LIVE` flag), deduplication, and symbol extraction from `strategyId`. Uses `logger.child({ requestId })` so every log line in a request automatically carries its trace ID. Delegates all trade logic to `MT5Client`.

### `clients/mt5/mt5-client.js`
Core trading client wrapping the MetaAPI SDK. Manages the streaming connection lifecycle, terminal state access, and all order operations. Key methods:

| Method | Purpose |
|---|---|
| `handleSignal()` | Top-level dispatcher — reads current position state and routes to the correct action |
| `_placeOrder()` | Executes a single market order through a `Mutex` queue to prevent concurrent submissions |
| `_closeAllTickets()` | Iteratively closes all open lots for a symbol — necessary when pyramiding has accumulated multiple tickets |
| `_applyStopLoss()` | Unified SL placement supporting both pip-based and percentage-based stops, with terminal state polling and background retry |

---

## Instrument Map

Configured in `mt5-client.js`. Each entry defines the MT5 broker symbol, initial entry volume, pyramid add volume, and whether the pair is inverted (USD as base instead of quote).

| NinjaTrader | MT5 Symbol | Reversed | Entry (lots) | Pyramid (lots) |
|---|---|---|---|---|
| 6A | AUDUSD | No | 0.30 | 0.20 |
| 6B | GBPUSD | No | 0.30 | 0.20 |
| 6C | USDCAD | Yes | 0.30 | 0.20 |
| 6E | EURUSD | No | 0.30 | 0.20 |
| 6J | USDJPY | Yes | 0.30 | 0.20 |
| 6N | NZDUSD | No | 0.30 | 0.20 |
| 6S | USDCHF | Yes | 0.30 | 0.20 |
| GC | XAUUSD | No | 0.04 | 0.02 |
| SI | XAGUSD | No | 0.01 | 0.01 |
| ES | SPX500 | No | 0.20 | 0.10 |
| NQ | NAS100 | No | 0.05 | 0.05 |
| YM | US30 | No | 0.20 | 0.10 |
| RTY | US2000 | No | 0.05 | 0.05 |
| NKD | JP225 | No | 0.05 | 0.05 |

Reversed pairs flip the signal direction automatically — a `LONG` on `6C` (USDCAD) becomes a `sell` order at the broker level.

To add an instrument, append an entry to `INSTRUMENT_MAP` in `mt5-client.js`. Symbol names must match your broker's exact naming convention.

---

## Webhook Payload

NinjaTrader strategies send the following JSON via HTTP POST to `/mt5`:

```json
{
  "strategyId": "ESIntradayDV_ES 06-25",
  "signal": "LONG",
  "price": 5321.25,
  "units": 1,
  "isPyramid": false,
  "stopLossPercent": 0.3,
  "takeProfitPercent": null,
  "timestamp": "2025-01-15T14:32:00.000Z"
}
```

`signal` accepts `LONG`, `SHORT`, or `FLAT`. `strategyId` must follow the `StrategyName_SYMBOL` pattern — the symbol is extracted by splitting on the last `_`.

Sierra Chart sends the same structure as a URL-encoded `data` query parameter on a GET request.

---

## Setup

### Prerequisites

- Node.js 18+
- A [MetaAPI](https://metaapi.cloud) account with a deployed MT5 terminal
- MT5 broker account (live or demo)

### Install

```bash
npm install
```

### Configure

Copy `.env.example` to `.env` and fill in your credentials:

```env
METAAPI_KEY=your_metaapi_token
METAAPI_ACCOUNT_ID_1=your_account_id
```

Both values are available in the MetaAPI dashboard after adding and deploying your MT5 terminal.

### Run

```bash
node server.js
```

On a successful start the account balance is logged from terminal state, confirming the streaming connection is live before the server begins accepting requests.

---

## Deployment

The project ships with a full Kubernetes deployment stack targeting DigitalOcean (DOKS), using GitHub Container Registry (GHCR) for image hosting.

### CI/CD pipeline (`.github/workflows/deploy.yml`)

Every push to `main` triggers a two-job pipeline:

1. **Build** — builds the Docker image, tags it with the short commit SHA, pushes to GHCR, then runs a Trivy vulnerability scan. HIGH or CRITICAL findings block the deploy job from running.
2. **Deploy** — authenticates with the cluster via `doctl`, creates or updates the Kubernetes secret from GitHub Actions secrets, applies manifests, updates the deployment image, and waits for the rollout to complete.

### Configuration before deploying

Before running the pipeline, update the image placeholder in `k8s/deployment.yaml`:

```yaml
image: ghcr.io/OWNER/mt5-bridge:latest
```

Replace `OWNER` with your GitHub username. The CI pipeline overwrites this
value on every deploy via `kubectl set image`, so it only matters for the
initial `kubectl apply` and for anyone deploying manually.

### GitHub secrets required

| Secret | Purpose |
|---|---|
| `DO_TOKEN` | DigitalOcean API token |
| `DO_CLUSTER_NAME` | DOKS cluster name |
| `METAAPI_KEY` | MetaAPI token |
| `METAAPI_ACCOUNT_ID_1` | MetaAPI account ID |

### Docker

```bash
# Build
docker build -t mt5-bridge .

# Run with credentials from .env
docker run -d --env-file .env -p 3015:3015 mt5-bridge
```

The image runs as a non-root user (`uid 1001`) with all Linux capabilities dropped.

---

## Response Format

Every request returns a JSON object with a `status` field:

| Status | Meaning |
|---|---|
| `ok` | Order placed successfully |
| `skipped` | Signal ignored — already in position, cooldown active, or non-LIVE mode |
| `duplicate` | Blocked by deduplication window |
| `rejected` | Missing timestamp or non-LIVE mode flag |
| `error` | Unhandled exception — check `message` field |

---

## Project Structure

```
├── server.js
├── logger.js
├── schemas/
│   └── signal.schema.js
├── utils/
│   └── signal.utils.js
├── __tests__/
│   ├── extractBaseSymbol.test.js
│   ├── isDuplicateTrade.test.js
│   └── signalSchema.test.js
├── routes/
│   └── mt5/
│       └── mt5.route.js
├── clients/
│   └── mt5/
│       └── mt5-client.js
├── k8s/
│   ├── deployment.yaml
│   ├── service.yaml
│   └── secret.template.yaml
├── .github/
│   └── workflows/
│       └── deploy.yml
├── Dockerfile
├── .env.example
└── package.json
```

---

## Testing

```bash
npm test
```

The test suite covers the three pure utility modules that form the core of
signal processing. Tests run with coverage reporting enabled by default.

| Test file | What it covers |
|---|---|
| `extractBaseSymbol.test.js` | NinjaTrader vs Sierra Chart symbol parsing, expiration stripping, edge cases |
| `isDuplicateTrade.test.js` | Dedup window logic, key isolation across strategies and signal types, window expiry |
| `signalSchema.test.js` | Valid payloads, required fields, signal enum, type checking, default values, error reporting |

For development, re-run tests automatically on file changes:

```bash
npm test -- --watch
```


## License

MIT