import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  phi,
  capitalPhi,
  phiInv,
  computeLEffUsdc,
  accrueMarketState,
  priceFromReserves,
  poolValueUsdc,
  estimateFeeAwareSwap,
  expectedDailyLvrUsdc,
  lpBreakevenDailyVolumeUsdc,
  computeConsensusSpot,
  annualizedRealizedVol,
  digitalOptionMetrics,
  analyzePerpPmEdge,
  parseOracleMarketSpec,
} from "../src/perppm-math.mjs";

const require = createRequire(import.meta.url);
const sdkMath = require("@pm-amm/sdk/math");

function invariantResidual(x, y, L) {
  const u = (y - x) / L;
  return (y - x) * capitalPhi(u) + L * phi(u) - y;
}

test("1. Normal CDF / inverse CDF symmetry & boundary clamps", () => {
  assert.ok(Math.abs(capitalPhi(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(capitalPhi(1.96) + capitalPhi(-1.96) - 1) < 1e-7);
  assert.ok(Math.abs(phiInv(0.5)) < 1e-9);
  assert.ok(Math.abs(capitalPhi(phiInv(0.32)) - 0.32) < 1e-5);
  assert.equal(phiInv(1e-7), -3.7);
  assert.equal(phiInv(1 - 1e-7), 3.7);
});

test("2. Micro-unit 1e6 scaling converts raw lZero accurately", () => {
  const lEff = computeLEffUsdc(1_000_000, 1700000000 + 86400, 1700000000);
  // sqrt(86400) = 293.938769...
  assert.ok(Math.abs(lEff - Math.sqrt(86400)) < 1e-6);
});

test("3. Curve quote matches @pm-amm/sdk/math estimateSwapOutput on 0% fee curve leg", () => {
  const L = 1000;
  const r0 = L * phi(0);
  const q = estimateFeeAwareSwap({
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    amountIn: 50,
    direction: "usdcToYes",
    feeBps: 200,
  });
  const sdk = sdkMath.estimateSwapOutput(r0, r0, L, 50 * 0.98, "yes");
  assert.ok(Math.abs(q.output - sdk.output) < 1e-4);
  assert.ok(Math.abs(q.spotAfter - sdk.priceAfter) < 1e-5);
});

test("4. Paradigm pm-AMM invariant f(x, y) = 0 holds strictly after all 6 swap directions", () => {
  const L = 2500;
  const r0 = L * phi(0);
  for (const direction of ["usdcToYes", "usdcToNo", "yesToUsdc", "noToUsdc", "yesToNo", "noToYes"]) {
    const q = estimateFeeAwareSwap({
      reserveYesUsdc: r0,
      reserveNoUsdc: r0,
      lEffUsdc: L,
      amountIn: 40,
      direction,
      feeBps: 200,
    });
    const res = invariantResidual(q.newReserveYes, q.newReserveNo, L);
    assert.ok(Math.abs(res) < 1e-5, `residual too large for ${direction}: ${res}`);
    assert.ok(q.output > 0);
  }
});

test("5. 2% fee applies on USDC legs while YES<->NO has zero fee", () => {
  const L = 5000;
  const r0 = L * phi(0);
  const buyYes = estimateFeeAwareSwap({
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    amountIn: 100,
    direction: "usdcToYes",
  });
  assert.equal(buyYes.feeUsdc, 2);
  assert.equal(buyYes.netAmountIn, 98);

  const y2n = estimateFeeAwareSwap({
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    amountIn: 100,
    direction: "yesToNo",
    feeBps: 200,
  });
  const y2nNoFee = estimateFeeAwareSwap({
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    amountIn: 100,
    direction: "yesToNo",
    feeBps: 0,
  });
  assert.equal(y2n.feeUsdc, 0);
  assert.equal(y2n.output, y2nNoFee.output);
  assert.ok(y2n.output > 94 && y2n.output < 100);
});

test("6. Buying then immediately selling YES pays round-trip fee + price impact (< initial USDC)", () => {
  const L = 1200;
  const r0 = L * phi(0);
  const buy = estimateFeeAwareSwap({
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    amountIn: 50,
    direction: "usdcToYes",
  });
  const sell = estimateFeeAwareSwap({
    reserveYesUsdc: buy.newReserveYes,
    reserveNoUsdc: buy.newReserveNo,
    lEffUsdc: L,
    amountIn: buy.output,
    direction: "yesToUsdc",
  });
  assert.ok(sell.output < 48.2 && sell.output > 46.0);
});

test("7. Daily LVR increases inversely with remaining time and scales break-even volume", () => {
  const lvr7d = expectedDailyLvrUsdc(0.5, 2000, 7 * 86400);
  const lvr1d = expectedDailyLvrUsdc(0.5, 2000, 1 * 86400);
  assert.ok(Math.abs(lvr1d / lvr7d - 7) < 1e-9);
  const beVol = lpBreakevenDailyVolumeUsdc(0.5, 2000, 1 * 86400, 100);
  assert.ok(Math.abs(beVol - lvr1d * 100) < 1e-6);
});

test("8. Multi-venue consensus rejects single stale outlier above threshold", () => {
  const clean = computeConsensusSpot([
    { venue: "Binance", price: 60.0 },
    { venue: "Hyperliquid", price: 60.05 },
    { venue: "Lighter", price: 59.98 },
    { venue: "Coinbase", price: 60.02 },
  ]);
  assert.equal(clean.healthy, true);
  assert.equal(clean.venueCount, 4);
  assert.ok(Math.abs(clean.spot - 60.01) < 0.05);

  const stale = computeConsensusSpot([
    { venue: "Binance", price: 60.0 },
    { venue: "Hyperliquid", price: 60.02 },
    { venue: "BadFeed", price: 64.0 },
  ]);
  assert.equal(stale.healthy, false);
  assert.ok(stale.maxDeviationPct > 6);
});

test("9. Single venue quote is marked unhealthy even with 0 spread", () => {
  const one = computeConsensusSpot([{ venue: "Binance", price: 47800 }]);
  assert.equal(one.healthy, false);
  assert.equal(one.venueCount, 1);
});

test("10. Realized volatility scales up for higher-variance return paths", () => {
  const calm = Array.from({ length: 100 }, (_, i) => 100 * Math.exp((i % 2 === 0 ? 1 : -1) * 0.001));
  const wild = Array.from({ length: 100 }, (_, i) => 100 * Math.exp((i % 2 === 0 ? 1 : -1) * 0.015));
  assert.ok(annualizedRealizedVol(wild) > annualizedRealizedVol(calm) * 10);
});

test("11. Digital option probability & Greeks satisfy ABOVE/BELOW complementarity & funding drift", () => {
  const base = digitalOptionMetrics({
    spot: 60,
    strike: 60,
    timeToExpiryYears: 7 / 365,
    sigma: 0.7,
    annualFundingRate: 0.0,
    comparator: "ABOVE",
  });
  const below = digitalOptionMetrics({
    spot: 60,
    strike: 60,
    timeToExpiryYears: 7 / 365,
    sigma: 0.7,
    annualFundingRate: 0.0,
    comparator: "BELOW",
  });
  assert.ok(Math.abs(base.fairProb + below.fairProb - 1) < 1e-12);
  assert.ok(base.deltaPerShare > 0);
  assert.ok(below.deltaPerShare < 0);

  const positiveCarry = digitalOptionMetrics({
    spot: 60,
    strike: 60,
    timeToExpiryYears: 30 / 365,
    sigma: 0.7,
    annualFundingRate: 0.25,
    comparator: "ABOVE",
  });
  assert.ok(positiveCarry.fairProb > base.fairProb);
});

test("12. Pin risk classification escalates near strike right before expiry", () => {
  const highPin = digitalOptionMetrics({
    spot: 60.2,
    strike: 60.0,
    timeToExpiryYears: 0.5 / 365,
    sigma: 0.65,
    comparator: "ABOVE",
  });
  const lowPin = digitalOptionMetrics({
    spot: 60.2,
    strike: 90.0,
    timeToExpiryYears: 20 / 365,
    sigma: 0.65,
    comparator: "ABOVE",
  });
  assert.equal(highPin.pinRiskLevel, "HIGH");
  assert.equal(lowPin.pinRiskLevel, "LOW");
});

test("13. Edge engine enforces 2% fee deadzone around fair value", () => {
  const L = 4000;
  const r0 = L * phi(0);
  const dead = analyzePerpPmEdge({
    marketPrice: 0.5,
    fairProb: 0.509, // < 2% fee threshold
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    spot: 60,
    deltaPerShare: 0.05,
  });
  assert.equal(dead.action, "NO_EDGE");
  assert.equal(dead.optimalTradeUsdc, 0);
});

test("14. Delta-hedge direction flips cleanly across ABOVE/BELOW and BUY_YES/BUY_NO", () => {
  const L = 4000;
  const r0 = L * phi(0);
  const aboveYes = analyzePerpPmEdge({
    marketPrice: 0.5,
    fairProb: 0.68,
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    spot: 60,
    deltaPerShare: 0.05,
  });
  assert.equal(aboveYes.action, "BUY_YES");
  assert.equal(aboveYes.hedgeSide, "SHORT");

  const aboveNo = analyzePerpPmEdge({
    marketPrice: 0.5,
    fairProb: 0.32,
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    spot: 60,
    deltaPerShare: 0.05,
  });
  assert.equal(aboveNo.action, "BUY_NO");
  assert.equal(aboveNo.hedgeSide, "LONG");

  const belowYes = analyzePerpPmEdge({
    marketPrice: 0.5,
    fairProb: 0.68,
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    spot: 60,
    deltaPerShare: -0.05,
  });
  assert.equal(belowYes.action, "BUY_YES");
  assert.equal(belowYes.hedgeSide, "LONG");

  const belowNo = analyzePerpPmEdge({
    marketPrice: 0.5,
    fairProb: 0.32,
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    lEffUsdc: L,
    spot: 60,
    deltaPerShare: -0.05,
  });
  assert.equal(belowNo.action, "BUY_NO");
  assert.equal(belowNo.hedgeSide, "SHORT");
});

test("15. Real Devnet market title parser extracts BTC/SOL/ETH/DOGE strikes cleanly", () => {
  assert.deepEqual(parseOracleMarketSpec("BTC > $56,000 on Dec 14 20:00 UTC"), {
    asset: "BTC",
    comparator: "ABOVE",
    strike: 56000,
  });
  assert.deepEqual(parseOracleMarketSpec("BTC above $100k on Dec 31?"), {
    asset: "BTC",
    comparator: "ABOVE",
    strike: 100000,
  });
  assert.deepEqual(parseOracleMarketSpec("SOL below $58.32 on 2026-12-21 03:47 UTC"), {
    asset: "SOL",
    comparator: "BELOW",
    strike: 58.32,
  });
  assert.deepEqual(parseOracleMarketSpec("SOL ≥ $52 at 2026-12-17"), {
    asset: "SOL",
    comparator: "ABOVE",
    strike: 52,
  });
  assert.deepEqual(parseOracleMarketSpec("will DOGE be above $0.0500 by tuesday 8pm UTC?"), {
    asset: "DOGE",
    comparator: "ABOVE",
    strike: 0.05,
  });
});

test("16. Market parser strictly rejects ratio, wallet-balance, and % move markets", () => {
  assert.equal(parseOracleMarketSpec("SOL/ETH ratio closes above 0.08"), null);
  assert.equal(parseOracleMarketSpec("Will the SOL balance of GKwd…vixB be at or above 2 SOL on 12/10?"), null);
  assert.equal(parseOracleMarketSpec("TOUCH SOL <= $55.7 by 12-07 21:02Z"), null);
  assert.equal(parseOracleMarketSpec("SOL +2% by Dec 8 16:00 UTC"), null);
  assert.equal(parseOracleMarketSpec("Phoenix SOL funding >10.95% APR? 24h TWAP from Dec 8 17:00 UTC"), null);
  assert.equal(parseOracleMarketSpec("Will CapMarkets win a prize in this hackathon?"), null);
});

test("17. Lazy accrual matches on-chain accrual.rs dC_t release and restores f(x,y)=0", () => {
  const lZeroHuman = 10;
  const start = 0;
  const end = 86400 * 7;
  const now = 86400;
  const lEff0 = lZeroHuman * Math.sqrt(end - start);
  const r0 = lEff0 * phi(0);
  const accrued = accrueMarketState({
    lZeroRawNum: lZeroHuman * 1e6,
    reserveYesUsdc: r0,
    reserveNoUsdc: r0,
    endTs: end,
    lastAccrualTs: start,
    nowSecs: now,
  });
  assert.ok(Math.abs(accrued.price - 0.5) < 1e-9);
  assert.ok(Math.abs((r0 - accrued.reserveYesUsdc) - 230.145) < 0.05);
  const res = invariantResidual(accrued.reserveYesUsdc, accrued.reserveNoUsdc, accrued.lEffNowUsdc);
  assert.ok(Math.abs(res) < 1e-8);
});
