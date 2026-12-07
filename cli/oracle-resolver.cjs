#!/usr/bin/env node
/**
 * PerpPM Multi-Venue Oracle Scanner & Auto-Resolver CLI
 *
 * Usage:
 *   node cli/oracle-resolver.cjs --dry-run [--limit 15] [--json]
 *   node cli/oracle-resolver.cjs --execute --market <PDA> --wallet ./devnet-builder.local.json
 */

const fs = require("fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");
const { i80f48ToNumber } = require("@pm-amm/sdk/math");

const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

function parseArgs(argv) {
  const args = { dryRun: true, execute: false, limit: 15, json: false, market: null, wallet: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--execute") {
      args.execute = true;
      args.dryRun = false;
    } else if (a === "--dry-run") {
      args.dryRun = true;
      args.execute = false;
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--limit" && argv[i + 1]) {
      args.limit = Math.max(1, Number(argv[++i]) || 15);
    } else if (a === "--market" && argv[i + 1]) {
      args.market = argv[++i];
    } else if (a === "--wallet" && argv[i + 1]) {
      args.wallet = argv[++i];
    }
  }
  return args;
}

function decodeName(rawArr) {
  const bytes = Uint8Array.from(rawArr);
  const zero = bytes.indexOf(0);
  return new TextDecoder().decode(zero >= 0 ? bytes.slice(0, zero) : bytes).trim();
}

async function main() {
  const args = parseArgs(process.argv);
  const math = await import("../src/perppm-math.mjs");
  const feed = await import("../src/perps-feed.js");

  const conn = new Connection(RPC_URL, "confirmed");
  const [snap, rawMarkets] = await Promise.all([
    feed.fetchMultiVenuePerpsSnapshot(),
    PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT).fetchAllMarkets(443),
  ]);

  const now = Math.floor(Date.now() / 1000);
  const rows = [];

  for (const item of rawMarkets) {
    const m = item.account;
    const name = decodeName(m.name);
    const spec = math.parseOracleMarketSpec(name);
    if (!spec) continue;
    const assetData = snap.assets[spec.asset];
    if (!assetData || assetData.spot <= 0) continue;

    const endTs = m.endTs.toNumber();
    if (m.resolved && !args.market) continue;
    if (!args.execute && endTs <= now) continue;
    if (args.market && item.publicKey.toBase58() !== args.market) continue;

    const accrued = math.accrueMarketState({
      lZeroRawNum: i80f48ToNumber(m.lZero),
      reserveYesUsdc: i80f48ToNumber(m.reserveYes) / 1e6,
      reserveNoUsdc: i80f48ToNumber(m.reserveNo) / 1e6,
      endTs,
      lastAccrualTs: m.lastAccrualTs ? m.lastAccrualTs.toNumber() : now,
      nowSecs: now,
    });
    const lEffUsdc = accrued.lEffNowUsdc;
    const rxUsdc = accrued.reserveYesUsdc;
    const ryUsdc = accrued.reserveNoUsdc;
    const marketPrice = accrued.price;
    const poolVal = math.poolValueUsdc(marketPrice, lEffUsdc);
    const remainingSecs = Math.max(endTs - now, 1);
    const dailyLvr = math.expectedDailyLvrUsdc(marketPrice, lEffUsdc, remainingSecs);

    const opt = math.digitalOptionMetrics({
      spot: assetData.spot,
      strike: spec.strike,
      timeToExpiryYears: remainingSecs / (365 * 86400),
      sigma: assetData.realizedVol,
      annualFundingRate: assetData.annualFundingRate,
      comparator: spec.comparator,
    });

    const edge = math.analyzePerpPmEdge({
      marketPrice,
      fairProb: opt.fairProb,
      reserveYesUsdc: rxUsdc,
      reserveNoUsdc: ryUsdc,
      lEffUsdc,
      spot: assetData.spot,
      deltaPerShare: opt.deltaPerShare,
      maxTradeUsdc: 250,
    });

    const oracleVerdict =
      spec.comparator === "ABOVE"
        ? assetData.spot >= spec.strike
          ? "yes"
          : "no"
        : assetData.spot <= spec.strike
          ? "yes"
          : "no";

    rows.push({
      pda: item.publicKey.toBase58(),
      marketId: m.marketId.toString(),
      authority: m.authority.toBase58(),
      name,
      asset: spec.asset,
      comparator: spec.comparator,
      strike: spec.strike,
      spot: assetData.spot,
      consensusHealthy: assetData.healthy,
      spreadPct: assetData.maxDeviationPct,
      poolValueUsdc: poolVal,
      dailyLvrUsdc: dailyLvr,
      marketPricePct: marketPrice * 100,
      fairProbPct: opt.fairProb * 100,
      netEdgePct: edge.netEdgePct,
      action: edge.action,
      optimalTradeUsdc: edge.optimalTradeUsdc,
      expectedNetEvUsdc: edge.expectedNetEvUsdc,
      hedgeSide: edge.hedgeSide,
      hedgeNotionalUsd: edge.hedgeNotionalUsd,
      pinRisk: opt.pinRiskLevel,
      oracleVerdict,
      resolved: m.resolved,
      endIso: new Date(endTs * 1000).toISOString().slice(0, 16),
      expired: endTs <= now,
    });
  }

  rows.sort((a, b) => {
    const liqPenA = a.poolValueUsdc >= 5 ? 0 : -150;
    const liqPenB = b.poolValueUsdc >= 5 ? 0 : -150;
    const scoreA = liqPenA + (a.action === "NO_EDGE" ? -10 : a.netEdgePct) + Math.log10(Math.max(a.poolValueUsdc, 1)) * 12;
    const scoreB = liqPenB + (b.action === "NO_EDGE" ? -10 : b.netEdgePct) + Math.log10(Math.max(b.poolValueUsdc, 1)) * 12;
    return scoreB - scoreA;
  });

  if (args.json) {
    console.log(JSON.stringify({ updatedAt: snap.updatedAt, assets: snap.assets, count: rows.length, markets: rows.slice(0, args.limit) }, null, 2));
    return;
  }

  console.log(`\nPerpPM Oracle & Arb Scan (${new Date(snap.updatedAt * 1000).toISOString()}) | Venues online: ${snap.venuesOnline}/4`);
  for (const a of feed.TRACKED_ASSETS) {
    const d = snap.assets[a];
    console.log(
      `  ${a.padEnd(4)} spot=$${d.spot.toFixed(a === "DOGE" ? 5 : 2).padStart(9)} | spread=${d.maxDeviationPct.toFixed(3)}% (${d.healthy ? "OK" : "HOLD"}) | funding=${(d.annualFundingRate * 100).toFixed(2)}%/yr | rv7d=${(d.realizedVol * 100).toFixed(1)}%`,
    );
  }
  console.log(`\nMatched ${rows.length} live Devnet crypto markets (showing top ${Math.min(args.limit, rows.length)}):`);
  for (const r of rows.slice(0, args.limit)) {
    const hedgeStr = r.hedgeSide === "NONE" ? "-" : `${r.hedgeSide} $${r.hedgeNotionalUsd.toFixed(1)} ${r.asset}-PERP`;
    console.log(
      `  [${r.action.padEnd(7)} net=${r.netEdgePct >= 0 ? "+" : ""}${r.netEdgePct.toFixed(2)}%] pm=${r.marketPricePct.toFixed(1)}% vs fair=${r.fairProbPct.toFixed(1)}% | pool=$${r.poolValueUsdc.toFixed(0).padStart(4)} | lvr=$${r.dailyLvrUsdc.toFixed(1)}/d | hedge=${hedgeStr} | verdict=${r.oracleVerdict.toUpperCase()} | ${r.pda} | ${r.name}`,
    );
  }

  if (args.execute) {
    if (!args.market || !args.wallet) {
      console.error("\n--execute requires --market <PDA> and --wallet <path-to-keypair.json>");
      process.exit(1);
    }
    const row = rows.find((r) => r.pda === args.market);
    if (!row) throw new Error(`Market ${args.market} not found or not oracle-matched`);
    if (!row.consensusHealthy) throw new Error(`Oracle circuit breaker OPEN (spread=${row.spreadPct.toFixed(3)}%)`);
    if (!row.expired) throw new Error(`Market expires at ${row.endIso} UTC; waiting for expiry`);
    if (row.resolved) throw new Error("Market is already resolved");

    const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(args.wallet, "utf8"))));
    if (kp.publicKey.toBase58() !== row.authority) {
      throw new Error(`Wallet ${kp.publicKey.toBase58()} is not market authority ${row.authority}`);
    }
    const client = PmAmmClient.fromProvider(
      new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }),
      PROGRAM_ID,
      USDC_MINT,
    );
    const sig = await client.send.resolveMarket(new PublicKey(row.pda), row.oracleVerdict);
    console.log(`\nRESOLVED ${row.pda} -> ${row.oracleVerdict.toUpperCase()} | tx=${sig}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
