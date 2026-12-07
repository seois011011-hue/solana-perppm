# PerpPM — Solana Perps × Paradigm Dynamic `pm-AMM` Terminal

[![License: MIT](https://img.shields.io/badge/License-MIT-cyan.svg)](LICENSE)
[![Solana Devnet](https://img.shields.io/badge/Solana-Devnet-10b981.svg)](https://solscan.io/account/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet)

**Live Interactive Terminal:** <https://seois011011-hue.github.io/solana-perppm/>
**Demo Video (1080p MP4):** <https://github.com/seois011011-hue/solana-perppm/releases/download/v1.0.0/perppm-demo.mp4>

`PerpPM` bridges **crypto perpetual futures** and **Paradigm's dynamic prediction-market AMM (`pm-AMM` by PREDICT)** on Solana Devnet (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`). It continuously scans hundreds of live on-chain Devnet `pm-AMM` binary markets, prices them with Black-Scholes / funding-carry digital option fair values derived from a **4-venue Perps + Spot consensus oracle** (`Binance Futures`, `Hyperliquid`, `Lighter`, `Coinbase Spot`), identifies **2%-fee-adjusted arbitrage edges**, sizes **delta-neutral perp hedges**, and provides **1-tap Devnet burner-wallet trading** plus a CLI auto-resolver.

![PerpPM Scanner Overview](docs/screenshots/01-scanner-overview.png)

---

## Why PerpPM?

1. **Lazy On-Chain `dC_t` Accrual Parity (`src/perppm-math.mjs`):**
   On-chain `pm-AMM` (`L_eff = L_0 * sqrt(T - t)`) updates reserves lazily on trade (`accrual::compute_accrual`). Naive off-chain quotes diverge sharply once time passes between swaps. `PerpPM` replicates exact Rust `accrue_first` projection (`reserveYes`/`reserveNo` scaled onto `L_eff(now)` at constant price) before running Paradigm invariant swaps (`(y - x)Φ((y-x)/L) + Lφ((y-x)/L) - y = 0`) and applying the protocol's asymmetric **2% USDC-leg fee** (`SWAP_FEE_BPS = 200` off buys, off sell outputs, `0%` on `YES<->NO`).
2. **4-Venue Perps Consensus & Circuit Breaker (`src/perps-feed.js`):**
   Aggregates live `SOL`, `BTC`, `ETH`, and `DOGE` mark/spot prices across **Binance Futures**, **Hyperliquid Perps**, **Lighter Perps**, and **Coinbase Spot** using median consensus, realized 7-day 1h volatility, and an automatic `<= 1.5%` spread circuit breaker to block stale-feed resolutions.
3. **Cross-Venue Arbitrage & Exact Perp Delta-Hedging (`analyzePerpPmEdge`):**
   - Computes digital call/put fair probability with annualized perp funding drift `r_fund` and dynamic realized volatility `σ` (plus live UI `σ` slider & Gamma pin-risk detector).
   - Sizes trades after `2%` fee + curve slippage (`NO_EDGE` inside the fee deadzone).
   - Outputs exact **Perp Hedge Sizing** (`SHORT` / `LONG` units & USD notional across `ABOVE`/`BELOW` × `YES`/`NO`) plus LP daily LVR and break-even volume metrics.
4. **1-Tap Auto-Funded Devnet Burner Wallet (`src/burner.js`) & Instant Simulation Mode:**
   Judges can trade directly on Solana Devnet without browser wallet setup (browser keypair stored in `localStorage` with faucet request `POST /api/faucet` + Base58 Devnet import/reset) OR immediately test scenarios via **Simulate Trade + Hedge**.

![PerpPM Delta-Hedge and Curve Visualizer](docs/screenshots/02-delta-hedge-curve.png)

![PerpPM 4-Venue Oracle Consensus](docs/screenshots/03-oracle-consensus.png)

---

## Architecture

```text
+---------------------------+        +----------------------------------+
| 4-Venue Perps/Spot Feeds  |        | Solana Devnet (@pm-amm/sdk)      |
| - Binance Futures + 7d RV |        | Program: GV1FMGHRY...3TwN16y     |
| - Hyperliquid Perps       |        | mUSDC:   3WQ8hCqTN...PUMEWZ      |
| - Lighter Perps           |        | fetchAllMarkets(443) -> ~480 USD |
| - Coinbase Spot           |        | crypto markets indexed live      |
+-------------+-------------+        +----------------+-----------------+
              |                                       |
              v                                       v
+-----------------------------------------------------------------------+
| src/perppm-math.mjs (Zero-Dep Pure ESM Engine, 17 Unit Tests)         |
|  - accrueMarketState (lazy dC_t parity with anchor/pm_amm/accrual.rs) |
|  - estimateFeeAwareSwap (2% USDC-leg fee + Paradigm invariant solver) |
|  - digitalOptionMetrics (BS binary fair prob, Delta, Gamma, Pin Risk) |
|  - analyzePerpPmEdge (fee deadzone, EV optimizer, Perp delta hedge)   |
+-------------+---------------------------------------+-----------------+
              |                                       |
              v                                       v
+-----------------------------+      +----------------------------------+
| Browser Terminal (Vite SPA) |      | CLI Oracle & Seeder (CommonJS)   |
| - Live Arb Scanner          |      | - cli/oracle-resolver.cjs        |
| - Burner Wallet 1-Tap Swap  |      |   (--dry-run | --execute resolve)|
| - Interactive L_eff SVG     |      | - cli/devnet-seed.cjs            |
+-----------------------------+      +----------------------------------+
```

---

## Devnet Constants

- **Program ID:** `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`
- **Devnet Collateral (`mUSDC`, 6 dp):** `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`
- **Devnet RPC:** `https://api.devnet.solana.com`

---

## Quickstart & Verification

```bash
npm install

# Run 17 deterministic math, invariant, accrual & hedge unit tests
npm test

# Scan live Solana Devnet pm-AMM markets against 4-venue Perps consensus
npm run oracle:check

# Build production static bundle into docs/
npm run build
```

To auto-resolve an expired Devnet market you created (when consensus spread `<= 1.5%`):

```bash
node cli/oracle-resolver.cjs --execute --market <MARKET_PDA> --wallet ./devnet-builder.local.json
```

> **Security notice:** `devnet-builder.local.json` and browser `localStorage` keys are strictly **Solana Devnet only** and hold zero real value. Never reuse Devnet keys on Mainnet.
