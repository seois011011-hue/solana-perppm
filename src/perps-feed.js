import { computeConsensusSpot, annualizedRealizedVol } from "./perppm-math.mjs";

export const TRACKED_ASSETS = ["SOL", "BTC", "ETH", "DOGE"];

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch live consensus prices, annualized funding, 7d realized vol, and OI across
 * Binance Futures, Hyperliquid Perps, Lighter Perps, and Coinbase Spot.
 * @returns {Promise<{updatedAt: number, venuesOnline: number, assets: Record<string, object>}>}
 */
export async function fetchMultiVenuePerpsSnapshot() {
  const binancePremUrl = "https://fapi.binance.com/fapi/v1/premiumIndex";
  const hlUrl = "https://api.hyperliquid.xyz/info";
  const lighterUrl = "https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails";

  const [bPremRes, hlRes, lighterRes, cbResults, klineResults] = await Promise.all([
    fetchJsonWithTimeout(binancePremUrl).catch(() => null),
    fetchJsonWithTimeout(hlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    }).catch(() => null),
    fetchJsonWithTimeout(lighterUrl).catch(() => null),
    Promise.allSettled(
      TRACKED_ASSETS.map((a) =>
        fetchJsonWithTimeout(`https://api.coinbase.com/v2/prices/${a}-USD/spot`).then((d) => ({
          asset: a,
          price: Number(d?.data?.amount),
        })),
      ),
    ),
    Promise.allSettled(
      TRACKED_ASSETS.map((a) =>
        fetchJsonWithTimeout(
          `https://fapi.binance.com/fapi/v1/klines?symbol=${a}USDT&interval=1h&limit=168`,
        ).then((rows) => ({
          asset: a,
          closes: Array.isArray(rows) ? rows.map((r) => Number(r[4])) : [],
        })),
      ),
    ),
  ]);

  const bPremMap = new Map();
  if (Array.isArray(bPremRes)) {
    for (const row of bPremRes) {
      if (row?.symbol) bPremMap.set(row.symbol, row);
    }
  }

  const hlMap = new Map();
  if (Array.isArray(hlRes) && hlRes[0]?.universe && Array.isArray(hlRes[1])) {
    hlRes[0].universe.forEach((u, idx) => {
      const ctx = hlRes[1][idx];
      if (u?.name && ctx) hlMap.set(u.name.toUpperCase(), ctx);
    });
  }

  const lighterMap = new Map();
  const lighterDetails = lighterRes?.order_book_details;
  if (Array.isArray(lighterDetails)) {
    for (const d of lighterDetails) {
      if (d?.symbol) lighterMap.set(d.symbol.toUpperCase(), d);
    }
  }

  const cbMap = new Map();
  for (const r of cbResults) {
    if (r.status === "fulfilled" && Number.isFinite(r.value.price)) {
      cbMap.set(r.value.asset, r.value.price);
    }
  }

  const klineMap = new Map();
  for (const r of klineResults) {
    if (r.status === "fulfilled" && r.value.closes.length >= 24) {
      klineMap.set(r.value.asset, annualizedRealizedVol(r.value.closes, 8760));
    }
  }

  const defaultVols = { SOL: 0.72, BTC: 0.48, ETH: 0.58, DOGE: 0.85 };
  const assets = {};
  const onlineVenuesSet = new Set();

  for (const asset of TRACKED_ASSETS) {
    const quotes = [];
    const b = bPremMap.get(`${asset}USDT`);
    let binanceFundingAnnual = null;
    if (b && Number(b.markPrice) > 0) {
      quotes.push({ venue: "Binance Perp", price: Number(b.markPrice), role: "PERP" });
      onlineVenuesSet.add("Binance Perp");
      if (b.lastFundingRate !== undefined) {
        binanceFundingAnnual = Number(b.lastFundingRate) * 3 * 365;
      }
    }

    const hl = hlMap.get(asset);
    let hlFundingAnnual = null;
    let hlOiUsd = 0;
    if (hl && Number(hl.markPx || hl.oraclePx) > 0) {
      const px = Number(hl.markPx || hl.oraclePx);
      quotes.push({ venue: "Hyperliquid", price: px, role: "PERP" });
      onlineVenuesSet.add("Hyperliquid");
      if (hl.funding !== undefined) hlFundingAnnual = Number(hl.funding) * 24 * 365;
      if (hl.openInterest !== undefined) hlOiUsd = Number(hl.openInterest) * px;
    }

    const lt = lighterMap.get(asset);
    let lighterOiUsd = 0;
    let lighterVol24h = 0;
    if (lt && Number(lt.last_trade_price) > 0) {
      const px = Number(lt.last_trade_price);
      quotes.push({ venue: "Lighter Perp", price: px, role: "PERP" });
      onlineVenuesSet.add("Lighter Perp");
      lighterOiUsd = Number(lt.open_interest || 0) * px;
      lighterVol24h = Number(lt.daily_quote_token_volume || 0);
    }

    const cbPx = cbMap.get(asset);
    if (cbPx > 0) {
      quotes.push({ venue: "Coinbase Spot", price: cbPx, role: "SPOT" });
      onlineVenuesSet.add("Coinbase Spot");
    }

    const consensus = computeConsensusSpot(quotes, 1.5);
    const fundingList = [binanceFundingAnnual, hlFundingAnnual].filter((x) =>
      Number.isFinite(x),
    );
    const annualFundingRate =
      fundingList.length > 0
        ? fundingList.reduce((a, bVal) => a + bVal, 0) / fundingList.length
        : 0;

    assets[asset] = {
      asset,
      spot: consensus.spot,
      venueCount: consensus.venueCount,
      maxDeviationPct: consensus.maxDeviationPct,
      healthy: consensus.healthy,
      quotes: consensus.quotes,
      annualFundingRate,
      realizedVol: klineMap.get(asset) ?? defaultVols[asset] ?? 0.65,
      combinedPerpOiUsd: hlOiUsd + lighterOiUsd,
      lighterVol24hUsd: lighterVol24h,
    };
  }

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    venuesOnline: onlineVenuesSet.size,
    assets,
  };
}
