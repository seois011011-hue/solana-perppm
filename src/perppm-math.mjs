/**
 * PerpPM core quantitative library:
 * - Paradigm dynamic pm-AMM (Moallemi & Robinson, 2024) math with 2% USDC fee awareness
 * - Multi-venue Perps consensus & spread circuit-breaker oracle
 * - Black-Scholes / perp-funding digital option fair value, Greeks & delta-hedge sizing
 * - Live Devnet market question parser
 */

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

/**
 * Standard normal PDF phi(z).
 * @param {number} z
 * @returns {number}
 */
export function phi(z) {
  return Math.exp((-z * z) / 2) * INV_SQRT_2PI;
}

/**
 * Standard normal CDF Phi(z), matching @pm-amm/sdk Abramowitz & Stegun approximation.
 * @param {number} z
 * @returns {number}
 */
export function capitalPhi(z) {
  if (z < -8) return 0;
  if (z > 8) return 1;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * Inverse standard normal CDF Phi^-1(p), clamped cleanly away from 0 and 1.
 * @param {number} p
 * @returns {number}
 */
export function phiInv(p) {
  if (p <= 1e-4) return -3.7;
  if (p >= 0.9999) return 3.7;
  if (p === 0.5) return 0;
  const a = [
    -39.69683028665376,
    220.9460984245205,
    -275.9285104469687,
    138.357751867269,
    -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406,
    161.5858368580409,
    -155.6989798598866,
    66.80131188771972,
    -13.28068155288572,
  ];
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

/**
 * Convert raw Q64.64/I80F48-like lZero (micro-unit scale) into human mUSDC effective liquidity L_eff.
 * @param {number} lZeroRawNum
 * @param {number} endTs
 * @param {number} nowSecs
 * @returns {number}
 */
export function computeLEffUsdc(lZeroRawNum, endTs, nowSecs) {
  if (!Number.isFinite(lZeroRawNum) || lZeroRawNum <= 0) return 0;
  const remaining = Math.max(endTs - nowSecs, 1);
  return (lZeroRawNum * Math.sqrt(remaining)) / 1e6;
}

/**
 * Implied YES price P = Phi((y - x) / L_eff) from reserves in human mUSDC units.
 * @param {number} xUsdc
 * @param {number} yUsdc
 * @param {number} lEffUsdc
 * @returns {number}
 */
export function priceFromReserves(xUsdc, yUsdc, lEffUsdc) {
  if (lEffUsdc <= 0) return 0.5;
  return capitalPhi((yUsdc - xUsdc) / lEffUsdc);
}

/**
 * Dynamic pm-AMM pool value V(P) = L_eff * phi(Phi^-1(P)) in human mUSDC.
 * @param {number} price
 * @param {number} lEffUsdc
 * @returns {number}
 */
export function poolValueUsdc(price, lEffUsdc) {
  if (lEffUsdc <= 0) return 0;
  return lEffUsdc * phi(phiInv(price));
}

function findUFromY(yTarget, lEff) {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const yMid = lEff * (mid * capitalPhi(mid) + phi(mid));
    if (yMid < yTarget) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function findUFromX(xTarget, lEff) {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const xMid = lEff * (mid * capitalPhi(mid) + phi(mid) - mid);
    if (xMid > xTarget) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function reservesAtU(u, lEff) {
  const y = lEff * (u * capitalPhi(u) + phi(u));
  const x = y - lEff * u;
  return { x, y };
}

/**
 * Replicate on-chain lazy accrual (`accrual::compute_accrual`):
 * Computes current price from (reserveYes, reserveNo) using L_eff(lastAccrualTs),
 * then projects reserves onto L_eff(now) at that constant price.
 * @param {object} params
 * @returns {{price: number, lEffOldUsdc: number, lEffNowUsdc: number, reserveYesUsdc: number, reserveNoUsdc: number}}
 */
export function accrueMarketState({
  lZeroRawNum,
  reserveYesUsdc,
  reserveNoUsdc,
  endTs,
  lastAccrualTs,
  nowSecs,
}) {
  const lEffOldUsdc = computeLEffUsdc(lZeroRawNum, endTs, lastAccrualTs || nowSecs);
  const lEffNowUsdc = computeLEffUsdc(lZeroRawNum, endTs, nowSecs);
  const rawPrice = priceFromReserves(reserveYesUsdc, reserveNoUsdc, lEffOldUsdc);
  const price = Math.max(0.0001, Math.min(0.9999, rawPrice));
  const u = phiInv(price);
  const { x, y } = reservesAtU(u, lEffNowUsdc);
  return {
    price,
    lEffOldUsdc,
    lEffNowUsdc,
    reserveYesUsdc: x,
    reserveNoUsdc: y,
  };
}

/**
 * Fee-aware Paradigm dynamic pm-AMM swap quote across all 6 directions.
 * Fee (default 2% = 200 bps) applies to USDC buys (input) and USDC sells (output); YES<->NO is free.
 * @param {object} params
 * @returns {{netAmountIn: number, output: number, effectivePrice: number, spotBefore: number, spotAfter: number, priceImpactBps: number, feeUsdc: number, newReserveYes: number, newReserveNo: number}}
 */
export function estimateFeeAwareSwap({
  reserveYesUsdc,
  reserveNoUsdc,
  lEffUsdc,
  amountIn,
  direction,
  feeBps = 200,
}) {
  const spotBefore = priceFromReserves(reserveYesUsdc, reserveNoUsdc, lEffUsdc);
  if (lEffUsdc <= 0 || amountIn <= 0) {
    return {
      netAmountIn: 0,
      output: 0,
      effectivePrice: spotBefore,
      spotBefore,
      spotAfter: spotBefore,
      priceImpactBps: 0,
      feeUsdc: 0,
      newReserveYes: reserveYesUsdc,
      newReserveNo: reserveNoUsdc,
    };
  }

  const feeFrac = feeBps / 10000;
  let netAmountIn = amountIn;
  let output = 0;
  let feeUsdc = 0;
  let newReserveYes = reserveYesUsdc;
  let newReserveNo = reserveNoUsdc;

  if (direction === "usdcToYes") {
    feeUsdc = amountIn * feeFrac;
    netAmountIn = amountIn - feeUsdc;
    newReserveNo = reserveNoUsdc + netAmountIn;
    const uNew = findUFromY(newReserveNo, lEffUsdc);
    newReserveYes = reservesAtU(uNew, lEffUsdc).x;
    output = Math.max(0, netAmountIn + (reserveYesUsdc - newReserveYes));
  } else if (direction === "usdcToNo") {
    feeUsdc = amountIn * feeFrac;
    netAmountIn = amountIn - feeUsdc;
    newReserveYes = reserveYesUsdc + netAmountIn;
    const uNew = findUFromX(newReserveYes, lEffUsdc);
    newReserveNo = reservesAtU(uNew, lEffUsdc).y;
    output = Math.max(0, netAmountIn + (reserveNoUsdc - newReserveNo));
  } else if (direction === "yesToUsdc") {
    const uNew = (reserveNoUsdc - reserveYesUsdc - amountIn) / lEffUsdc;
    const rNew = reservesAtU(uNew, lEffUsdc);
    const grossUsdc = Math.max(0, reserveNoUsdc - rNew.y);
    feeUsdc = grossUsdc * feeFrac;
    output = Math.max(0, grossUsdc - feeUsdc);
    newReserveYes = rNew.x;
    newReserveNo = rNew.y;
  } else if (direction === "noToUsdc") {
    const uNew = (reserveNoUsdc - reserveYesUsdc + amountIn) / lEffUsdc;
    const rNew = reservesAtU(uNew, lEffUsdc);
    const grossUsdc = Math.max(0, reserveYesUsdc - rNew.x);
    feeUsdc = grossUsdc * feeFrac;
    output = Math.max(0, grossUsdc - feeUsdc);
    newReserveYes = rNew.x;
    newReserveNo = rNew.y;
  } else if (direction === "yesToNo") {
    newReserveYes = reserveYesUsdc + amountIn;
    const uNew = findUFromX(newReserveYes, lEffUsdc);
    newReserveNo = reservesAtU(uNew, lEffUsdc).y;
    output = Math.max(0, reserveNoUsdc - newReserveNo);
  } else if (direction === "noToYes") {
    newReserveNo = reserveNoUsdc + amountIn;
    const uNew = findUFromY(newReserveNo, lEffUsdc);
    newReserveYes = reservesAtU(uNew, lEffUsdc).x;
    output = Math.max(0, reserveYesUsdc - newReserveYes);
  } else {
    throw new Error(`Unsupported swap direction: ${direction}`);
  }

  const spotAfter = priceFromReserves(newReserveYes, newReserveNo, lEffUsdc);
  const priceImpactBps = Math.abs(spotAfter - spotBefore) * 10000;
  const effectivePrice =
    direction === "usdcToYes" || direction === "usdcToNo"
      ? output > 0
        ? amountIn / output
        : 1
      : amountIn > 0
        ? output / amountIn
        : 0;

  return {
    netAmountIn,
    output,
    effectivePrice,
    spotBefore,
    spotAfter,
    priceImpactBps,
    feeUsdc,
    newReserveYes,
    newReserveNo,
  };
}

/**
 * Expected uniform daily Loss-Versus-Rebalancing V(P) / (2 * (T - t)_days) in mUSDC/day.
 * @param {number} price
 * @param {number} lEffUsdc
 * @param {number} remainingSecs
 * @returns {number}
 */
export function expectedDailyLvrUsdc(price, lEffUsdc, remainingSecs) {
  if (lEffUsdc <= 0 || remainingSecs <= 0) return 0;
  const remainingDays = Math.max(remainingSecs / 86400, 1 / 24);
  return poolValueUsdc(price, lEffUsdc) / (2 * remainingDays);
}

/**
 * Daily USDC volume needed so LP/creator fee share offsets expected daily LVR.
 * @param {number} price
 * @param {number} lEffUsdc
 * @param {number} remainingSecs
 * @param {number} feeShareBps
 * @returns {number}
 */
export function lpBreakevenDailyVolumeUsdc(price, lEffUsdc, remainingSecs, feeShareBps = 100) {
  const lvr = expectedDailyLvrUsdc(price, lEffUsdc, remainingSecs);
  const share = feeShareBps / 10000;
  return share > 0 ? lvr / share : 0;
}

/**
 * Robust trimmed median spot consensus across multiple live Perp/Spot venues.
 * @param {Array<{venue: string, price: number}>} quotes
 * @param {number} maxDeviationPct
 * @returns {{spot: number, venueCount: number, maxDeviationPct: number, healthy: boolean, quotes: Array<{venue: string, price: number, devPct: number}>}}
 */
export function computeConsensusSpot(quotes, maxDeviationPct = 1.5) {
  const valid = (quotes || []).filter((q) => q && Number.isFinite(q.price) && q.price > 0);
  if (valid.length === 0) {
    return { spot: 0, venueCount: 0, maxDeviationPct: 100, healthy: false, quotes: [] };
  }
  const sorted = [...valid].sort((a, b) => a.price - b.price);
  const mid = Math.floor(sorted.length / 2);
  const spot =
    sorted.length % 2 === 1 ? sorted[mid].price : (sorted[mid - 1].price + sorted[mid].price) / 2;

  const enriched = valid.map((q) => ({
    ...q,
    devPct: (Math.abs(q.price - spot) / spot) * 100,
  }));
  const maxDev = Math.max(...enriched.map((q) => q.devPct));
  return {
    spot,
    venueCount: valid.length,
    maxDeviationPct: maxDev,
    healthy: valid.length >= 2 && maxDev <= maxDeviationPct,
    quotes: enriched,
  };
}

/**
 * Annualized realized volatility from closing price series.
 * @param {number[]} closes
 * @param {number} barsPerYear
 * @returns {number}
 */
export function annualizedRealizedVol(closes, barsPerYear = 8760) {
  if (!Array.isArray(closes) || closes.length < 3) return 0.65;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) {
      rets.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (rets.length < 2) return 0.65;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.max(0.05, Math.min(3.0, Math.sqrt(variance * barsPerYear)));
}

/**
 * Black-Scholes / perp-carry binary option valuation & Greeks.
 * @param {object} params
 * @returns {{fairProb: number, d2: number, deltaPerShare: number, gammaPerShare: number, vegaPerShare: number, pinRiskLevel: "LOW"|"ELEVATED"|"HIGH"}}
 */
export function digitalOptionMetrics({
  spot,
  strike,
  timeToExpiryYears,
  sigma,
  annualFundingRate = 0,
  comparator = "ABOVE",
}) {
  if (spot <= 0 || strike <= 0) {
    return {
      fairProb: 0.5,
      d2: 0,
      deltaPerShare: 0,
      gammaPerShare: 0,
      vegaPerShare: 0,
      pinRiskLevel: "LOW",
    };
  }
  const tau = Math.max(timeToExpiryYears, 1 / (365 * 24));
  const vol = Math.max(sigma, 0.05);
  const rootTau = Math.sqrt(tau);
  const d2 = (Math.log(spot / strike) + (annualFundingRate - 0.5 * vol * vol) * tau) / (vol * rootTau);
  const callProb = capitalPhi(d2);
  const fairProb = comparator === "BELOW" ? 1 - callProb : callProb;

  const pdfD2 = phi(d2);
  const sign = comparator === "BELOW" ? -1 : 1;
  const deltaPerShare = (sign * pdfD2) / (spot * vol * rootTau);
  const d1 = d2 + vol * rootTau;
  const gammaPerShare = (-sign * pdfD2 * d1) / (spot * spot * vol * vol * tau);
  const vegaPerShare = -sign * pdfD2 * (d1 / vol);

  const distPct = Math.abs(spot / strike - 1);
  let pinRiskLevel = "LOW";
  if (tau < 2 / 365 && distPct < 0.04) pinRiskLevel = "HIGH";
  else if (tau < 7 / 365 && distPct < 0.08) pinRiskLevel = "ELEVATED";

  return {
    fairProb,
    d2,
    deltaPerShare,
    gammaPerShare,
    vegaPerShare,
    pinRiskLevel,
  };
}

/**
 * Compute fee-adjusted arbitrage edge, optimal USDC trade size, and exact Perp delta-hedge sizing.
 * @param {object} params
 * @returns {{action: "BUY_YES"|"BUY_NO"|"NO_EDGE", direction: "usdcToYes"|"usdcToNo"|null, rawEdgePct: number, netEdgePct: number, optimalTradeUsdc: number, expectedNetEvUsdc: number, expectedShares: number, effectiveEntryPrice: number, hedgeSide: "SHORT"|"LONG"|"NONE", hedgeAssetUnits: number, hedgeNotionalUsd: number, hedgeRatioPer100Usdc: number}}
 */
export function analyzePerpPmEdge({
  marketPrice,
  fairProb,
  reserveYesUsdc,
  reserveNoUsdc,
  lEffUsdc,
  spot,
  deltaPerShare,
  maxTradeUsdc = 500,
  feeBps = 200,
}) {
  const feeFrac = feeBps / 10000;
  const rawYesEdge = fairProb - marketPrice;
  const rawNoEdge = 1 - fairProb - (1 - marketPrice);

  const unitYes = estimateFeeAwareSwap({
    reserveYesUsdc,
    reserveNoUsdc,
    lEffUsdc,
    amountIn: 5,
    direction: "usdcToYes",
    feeBps,
  });
  const unitNo = estimateFeeAwareSwap({
    reserveYesUsdc,
    reserveNoUsdc,
    lEffUsdc,
    amountIn: 5,
    direction: "usdcToNo",
    feeBps,
  });

  const yesNetEdge = fairProb - unitYes.effectivePrice;
  const noNetEdge = 1 - fairProb - unitNo.effectivePrice;

  const sizes = [5, 10, 25, 50, 100, 200, 350, 500].filter((s) => s <= maxTradeUsdc);
  let best = {
    action: "NO_EDGE",
    direction: null,
    ev: 0,
    size: 0,
    shares: 0,
    effectivePrice: marketPrice,
    netEdgePct: Math.max(yesNetEdge, noNetEdge) * 100,
  };

  for (const cand of [
    { action: "BUY_YES", direction: "usdcToYes", winProb: fairProb, baseNet: yesNetEdge },
    { action: "BUY_NO", direction: "usdcToNo", winProb: 1 - fairProb, baseNet: noNetEdge },
  ]) {
    if (cand.baseNet <= 0.002) continue;
    for (const s of sizes) {
      const q = estimateFeeAwareSwap({
        reserveYesUsdc,
        reserveNoUsdc,
        lEffUsdc,
        amountIn: s,
        direction: cand.direction,
        feeBps,
      });
      const ev = q.output * cand.winProb - s;
      if (ev > best.ev && ev > 0.05) {
        best = {
          action: cand.action,
          direction: cand.direction,
          ev,
          size: s,
          shares: q.output,
          effectivePrice: q.effectivePrice,
          netEdgePct: (cand.winProb - q.effectivePrice) * 100,
        };
      }
    }
  }

  const rawEdgePct = Math.max(rawYesEdge, rawNoEdge) * 100;
  if (best.action === "NO_EDGE") {
    const netPct = Math.max(yesNetEdge, noNetEdge) * 100;
    const minEntryYes = marketPrice / (1 - feeFrac);
    const minEntryNo = (1 - marketPrice) / (1 - feeFrac);
    return {
      action: "NO_EDGE",
      direction: null,
      rawEdgePct,
      netEdgePct: Number.isFinite(netPct) ? netPct : rawEdgePct - 2,
      optimalTradeUsdc: 0,
      expectedNetEvUsdc: 0,
      expectedShares: 0,
      effectiveEntryPrice: fairProb >= marketPrice ? minEntryYes : minEntryNo,
      hedgeSide: "NONE",
      hedgeAssetUnits: 0,
      hedgeNotionalUsd: 0,
      hedgeRatioPer100Usdc: 0,
    };
  }

  // Hedge sign:
  // Long YES exposure has signed spot sensitivity +deltaPerShare (positive for ABOVE, negative for BELOW).
  // Long NO exposure has signed spot sensitivity -deltaPerShare (inverse payoff 1 - YES).
  const posDeltaPerShare = best.action === "BUY_YES" ? deltaPerShare : -deltaPerShare;
  const totalAssetDelta = best.shares * posDeltaPerShare;
  const hedgeSide = totalAssetDelta > 0 ? "SHORT" : "LONG";
  const hedgeAssetUnits = Math.abs(totalAssetDelta);
  const hedgeNotionalUsd = hedgeAssetUnits * spot;

  const q100 = estimateFeeAwareSwap({
    reserveYesUsdc,
    reserveNoUsdc,
    lEffUsdc,
    amountIn: 100,
    direction: best.direction,
    feeBps,
  });
  const hedgeRatioPer100Usdc = Math.abs(q100.output * posDeltaPerShare) * spot;

  return {
    action: best.action,
    direction: best.direction,
    rawEdgePct,
    netEdgePct: best.netEdgePct,
    optimalTradeUsdc: best.size,
    expectedNetEvUsdc: best.ev,
    expectedShares: best.shares,
    effectiveEntryPrice: best.effectivePrice,
    hedgeSide,
    hedgeAssetUnits,
    hedgeNotionalUsd,
    hedgeRatioPer100Usdc,
  };
}

/**
 * Parse real Solana Devnet pm-AMM crypto price market titles into asset, comparator, and USD strike.
 * Rejects ratio/wallet-balance/percent-change titles.
 * @param {string} rawName
 * @returns {{asset: "SOL"|"BTC"|"ETH"|"DOGE", comparator: "ABOVE"|"BELOW", strike: number}|null}
 */
export function parseOracleMarketSpec(rawName) {
  if (!rawName || typeof rawName !== "string") return null;
  const name = rawName.trim();
  if (/ratio|balance|dominance|%\s*by|mcap|tvl|fdv|market\s*cap|\btouch\b|funding|\bapr\b|\bapy\b|twap|yield|volume|open\s*interest/i.test(name)) {
    return null;
  }
  if (/\b(SOL|BTC|ETH|DOGE)\s*\/\s*(SOL|BTC|ETH|DOGE)\b/i.test(name)) return null;
  if (/\b(?:SOL|BTC|ETH|DOGE)\s*[+-]\d+(?:\.\d+)?%/i.test(name)) return null;

  const assetMatch = name.match(/\b(BTC|ETH|SOL|DOGE)\b/i);
  if (!assetMatch) return null;
  const asset = assetMatch[1].toUpperCase();

  let comparator = null;
  if (/(?:>=|≥|>|above|over|exceed|hits?|reaches?)/i.test(name)) {
    comparator = "ABOVE";
  } else if (/(?:<=|≤|<|below|under)/i.test(name)) {
    comparator = "BELOW";
  }
  if (!comparator) return null;

  // Prefer explicit $ price first, fallback to numeric token right after comparator.
  const dollarMatch = name.match(/\$([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*([kKmM])?/);
  let numStr = null;
  let suffix = "";
  if (dollarMatch) {
    numStr = dollarMatch[1];
    suffix = dollarMatch[2] || "";
  } else {
    const cmpNum = name.match(
      /(?:above|below|over|under|>=|<=|>|<|≥|≤)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*([kKmM])?/i,
    );
    if (cmpNum) {
      numStr = cmpNum[1];
      suffix = cmpNum[2] || "";
    }
  }
  if (!numStr) return null;

  let strike = Number(numStr.replace(/,/g, ""));
  if (!Number.isFinite(strike) || strike <= 0) return null;
  if (suffix.toLowerCase() === "k") strike *= 1000;
  if (suffix.toLowerCase() === "m") strike *= 1_000_000;

  // Sanity guard to reject years accidentally captured as strikes (e.g. "SOL above 2026" without $)
  if (!dollarMatch && (strike === 2025 || strike === 2026 || strike === 2027)) return null;

  return { asset, comparator, strike };
}
