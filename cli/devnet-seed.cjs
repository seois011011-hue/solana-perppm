#!/usr/bin/env node
/**
 * PerpPM Devnet Market Builder & Seeder (Devnet-only throwaway keypair).
 * Creates live crypto-strike pm-AMM markets priced from 4-venue Perps consensus
 * and executes fee-aware confirmation swaps.
 */

const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const { i80f48ToNumber, priceFromReserves, estimateSwapOutput } = require("@pm-amm/sdk/math");

const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const APP_URL = "https://pm-amm-devnet.vercel.app";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET_PATH = process.env.WALLET || path.join(__dirname, "..", "devnet-builder.local.json");

function loadOrCreateDevnetWallet() {
  if (fs.existsSync(WALLET_PATH)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_PATH, "utf8"))));
  }
  const kp = Keypair.generate();
  fs.writeFileSync(WALLET_PATH, JSON.stringify(Array.from(kp.secretKey)));
  console.log(`Generated Devnet-only wallet at ${WALLET_PATH} (gitignored)`);
  return kp;
}

async function getUsdc(conn, owner) {
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  try {
    return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount || 0);
  } catch {
    return 0;
  }
}

async function main() {
  const math = await import("../src/perppm-math.mjs");
  const feed = await import("../src/perps-feed.js");

  const conn = new Connection(RPC_URL, "confirmed");
  const kp = loadOrCreateDevnetWallet();
  console.log("Builder Devnet Pubkey:", kp.publicKey.toBase58());

  const usdc = await getUsdc(conn, kp.publicKey);
  const sol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  console.log(`Current balances: ${sol.toFixed(4)} SOL | ${usdc.toFixed(2)} mUSDC`);

  if (usdc < 250 || sol < 0.08) {
    const res = await fetch(`${APP_URL}/api/faucet`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
      body: JSON.stringify({ wallet: kp.publicKey.toBase58(), role: "builder" }),
    });
    if (!res.ok) {
      throw new Error(
        `Devnet faucet returned HTTP ${res.status}. Claim manually at ${APP_URL} for ${kp.publicKey.toBase58()} then re-run.`,
      );
    }
    const body = await res.json();
    await conn.confirmTransaction(body.signature, "confirmed");
    console.log(`Faucet funded: ${body.amount} mUSDC (tx=${body.signature})`);
  }

  const snap = await feed.fetchMultiVenuePerpsSnapshot();
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);

  const specs = [
    { asset: "SOL", strike: Math.round(snap.assets.SOL.spot * 1.04) },
    { asset: "BTC", strike: Math.round((snap.assets.BTC.spot * 1.03) / 500) * 500 },
  ];

  const created = [];
  for (const s of specs) {
    const assetData = snap.assets[s.asset];
    const opt = math.digitalOptionMetrics({
      spot: assetData.spot,
      strike: s.strike,
      timeToExpiryYears: 7 / 365,
      sigma: assetData.realizedVol,
      annualFundingRate: assetData.annualFundingRate,
      comparator: "ABOVE",
    });
    const bps = Math.max(1500, Math.min(8500, Math.round(opt.fairProb * 10000)));
    const name = `${s.asset} > $${s.strike.toLocaleString("en-US")} by +7d [PerpPM]`.slice(0, 64);

    const { marketId, marketPda, signature } = await client.send.createMarket({
      name,
      durationSecs: 7 * 86400,
      initialPriceBps: bps,
      depositUsdc: 100,
    });
    const marketPk = new PublicKey(marketPda);
    const m = await client.fetchMarket(marketPk);
    const now = Math.floor(Date.now() / 1000);
    const lEff = i80f48ToNumber(m.lZero) * Math.sqrt(Math.max(m.endTs.toNumber() - now, 1));
    const rx = i80f48ToNumber(m.reserveYes);
    const ry = i80f48ToNumber(m.reserveNo);
    const amountInMicro = 5_000_000;
    const { output } = estimateSwapOutput(rx, ry, lEff, amountInMicro * 0.98, "yes");
    const minOutMicro = Math.floor(output * 0.99);
    const swapSig = await client.send.swap(marketPk, "usdcToYes", amountInMicro, minOutMicro);
    const after = await client.fetchMarket(marketPk);
    const priceAfter = priceFromReserves(
      i80f48ToNumber(after.reserveYes),
      i80f48ToNumber(after.reserveNo),
      lEff,
    );

    created.push({
      asset: s.asset,
      strike: s.strike,
      name,
      marketId: String(marketId),
      marketPda,
      createSig: signature,
      swapSig,
      priceAfterPct: Number((priceAfter * 100).toFixed(2)),
      solscanUrl: `https://solscan.io/account/${marketPda}?cluster=devnet`,
    });
  }

  console.log(JSON.stringify({ builderPubkey: kp.publicKey.toBase58(), created }, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
