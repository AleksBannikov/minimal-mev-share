# Minimal MEV-Share

Minimal MEV-Share experimentation scaffold using TypeScript (ESM) and ethers v6.

## Prerequisites
- Node.js 20+
- npm (or yarn)

## Setup
1) Install dependencies:
```bash
npm install
```
2) Create `.env` (see `.env.example`):
```env
# Ethereum JSON-RPC endpoint
RPC_URL=https://mainnet.infura.io/v3/<your-key>

# Executor pays gas and signs swap txs
EXECUTOR_KEY=0x...
# Flashbots reputation key for MEV-Share auth
FB_REPUTATION_KEY=0x...
```

## Build & Run
- Build TypeScript to `dist/`:
```bash
npm run build
```
- Start (reads `.env`):
```bash
npm run start
```

What it does:
- Connects to Flashbots MEV-Share (Mainnet by default)
- Streams transactions and prepares a Uniswap V2 backrun bundle for relevant txs

Sending is short-circuited by default in code; enable when ready and ensure the executor wallet is funded.

## Notes
- The MEV-Share client is loaded via `createRequire` for CJS interop under ESM.
- If you hit rate limits (429) or `INSUFFICIENT_FUNDS`, use a higher-tier RPC and/or a funded key (or a fork).

## Linting
```bash
npm run lint
```
