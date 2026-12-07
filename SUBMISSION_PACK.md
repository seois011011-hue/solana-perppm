# PerpPM — Hackathon Submission Pack (Solana Perps & Prediction Markets)

Ready for 60-second submission once a Solana browser wallet (Phantom / Solflare / Backpack) is connected & linked on `https://hackathons.solana.com/hackathons/perps-and-prediction-markets/submit`.

## 1. Fields to Copy-Paste

- **Project Name:** `PerpPM`
- **Tagline (1-liner):**
  `Live Solana Perps × Paradigm pm-AMM arbitrage scanner, delta-hedge calculator, 4-venue oracle resolver & 1-tap Devnet terminal.`
- **GitHub Repository:**
  `https://github.com/seois011011-hue/solana-perppm`
- **Live Demo URL (GitHub Pages):**
  `https://seois011011-hue.github.io/solana-perppm/`
- **Demo Video URL:**
  `https://github.com/seois011011-hue/solana-perppm/releases/download/v1.0.0/perppm-demo.mp4`
- **Tracks / Bounties to Select:**
  - **Main Track** (`$50,000` Solana Foundation Perps & Prediction Markets)
  - **`Best use of the pm-AMM by PREDICT`** (`$1,000` Sponsor Bounty — `@pm-amm/sdk` + burner wallet + custom oracle auto-resolver!)

## 2. Project Description

```markdown
**PerpPM** bridges crypto perpetual futures and **Paradigm's dynamic `pm-AMM` by PREDICT** (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) on Solana Devnet.

### What It Does Live Right Now
1. **Real-Time Solana Devnet Market Indexer (`@pm-amm/sdk`):** Calls `client.fetchAllMarkets(443)` on Devnet, parses ~480 live crypto-strike binary markets (BTC, SOL, ETH, DOGE), and replicates on-chain **lazy `dC_t` accrual (`accrual.rs`)** so reserve projections stay strictly on the Paradigm invariant curve `(y - x)Φ((y-x)/L_eff) + L_eff·φ((y-x)/L_eff) - y = 0`.
2. **4-Venue Perps + Spot Consensus Oracle:** Streams live mark/index prices, annualized funding carry, and 7-day 1h realized volatility across **Binance Futures**, **Hyperliquid Perps**, **Lighter Perps**, and **Coinbase Spot** with a `<= 1.5%` multi-venue spread circuit breaker.
3. **2%-Fee-Aware Arb Scanner & Perp Delta-Hedge Sizing:** Evaluates digital option fair probability (`Black-Scholes + perp funding drift`), enforces `pm-AMM`'s exact 2% USDC-leg fee deadzone, visualizes time-decaying `L_eff` pool value `V(P)` and LVR/break-even volume in SVG, and outputs exact **`SHORT`/`LONG` Perp hedge size** for every YES/NO position.
4. **1-Tap Devnet Burner Wallet + Auto-Resolver CLI:** Includes browser burner wallet auto-funding (`examples/burner-wallet` kit against `mUSDC` `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`), instant Trade + Hedge simulation, and `cli/oracle-resolver.cjs` (`--dry-run` / `--execute`) for oracle-backed `resolveMarket` settlement.

### Verified Checks
- `npm test`: `17/17` deterministic math, invariant conservation, lazy accrual parity, and hedge tests passing.
- `npm run oracle:check`: Live Devnet scan across 470+ crypto markets with `4/4` Perp/Spot venues at `< 0.1%` spread.
- `vite build`: Zero-error static bundle hosted live on GitHub Pages (browser-verified `434` liquid Devnet markets, `4/4` venues live, `0` console errors, `23/23` HTTP `200`).
```

## 3. Final Submit Steps (When Awake)
1. Install or unlock **Phantom / Solflare** in Chrome on `https://hackathons.solana.com/hackathons/perps-and-prediction-markets/submit` (already signed in as `cathleenracz@gmail.com` and registered `#1,812`).
2. Click **`Connect & Link Wallet`** -> approve signature to link payout wallet.
3. Paste the fields above (`GitHub`, `Live Demo`, `Demo Video`), select Main Track + `Best use of the pm-AMM by PREDICT`, and submit before **Tuesday, Dec 9, 2026 06:00 JST (`Dec 8 4:00 PM ET`)**.
