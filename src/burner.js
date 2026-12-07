import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import bs58 from "bs58";

export const DEVNET = {
  rpc: "https://api.devnet.solana.com",
  programId: new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
  usdcMint: new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),
  faucetUrl: "https://pm-amm-devnet.vercel.app/api/faucet",
  predictAppUrl: "https://pm-amm-devnet.vercel.app",
};

const DEFAULT_KEY = "perppm-devnet-burner-v1";

/**
 * Load saved browser Devnet burner keypair or create a fresh one.
 * @param {string} storageKey
 * @returns {Keypair}
 */
export function loadOrCreateBurner(storageKey = DEFAULT_KEY) {
  const saved = localStorage.getItem(storageKey);
  if (saved) {
    try {
      return Keypair.fromSecretKey(bs58.decode(saved));
    } catch {
      // ignore corrupted key and generate a fresh Devnet burner
    }
  }
  const kp = Keypair.generate();
  localStorage.setItem(storageKey, bs58.encode(kp.secretKey));
  return kp;
}

/**
 * Export the current browser Devnet burner secret key in base58.
 * @param {string} storageKey
 * @returns {string|null}
 */
export function exportBurner(storageKey = DEFAULT_KEY) {
  return localStorage.getItem(storageKey);
}

/**
 * Replace the stored Devnet burner with a user-supplied base58 key.
 * @param {string} secretBase58
 * @param {string} storageKey
 * @returns {Keypair}
 */
export function importBurner(secretBase58, storageKey = DEFAULT_KEY) {
  const kp = Keypair.fromSecretKey(bs58.decode(secretBase58.trim()));
  localStorage.setItem(storageKey, bs58.encode(kp.secretKey));
  return kp;
}

/**
 * Remove the stored burner keypair so a new Devnet keypair is generated on next load.
 * @param {string} storageKey
 */
export function resetBurner(storageKey = DEFAULT_KEY) {
  localStorage.removeItem(storageKey);
}

/**
 * Fetch Devnet SOL and mUSDC balances for an owner public key.
 * @param {Connection} connection
 * @param {PublicKey} owner
 * @returns {Promise<{sol: number, usdc: number}>}
 */
export async function getBalances(connection, owner) {
  const ata = getAssociatedTokenAddressSync(DEVNET.usdcMint, owner);
  const [lamports, usdc] = await Promise.all([
    connection.getBalance(owner).catch(() => 0),
    connection
      .getTokenAccountBalance(ata)
      .then((b) => Number(b.value.uiAmount ?? 0))
      .catch(() => 0),
  ]);
  return { sol: lamports / LAMPORTS_PER_SOL, usdc };
}

/**
 * Request 1,000 Devnet mUSDC + Devnet SOL fee drip for the burner wallet.
 * @param {Connection} connection
 * @param {PublicKey} owner
 * @returns {Promise<{funded: boolean, signature?: string, usdc?: number, sol?: number, reason?: string}>}
 */
export async function fundBurner(connection, owner) {
  try {
    const res = await fetch(DEVNET.faucetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58(), role: "player" }),
    });
    const text = await res.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: `Faucet returned HTTP ${res.status}` };
    }
    if (!res.ok) {
      return { funded: false, reason: body.error ?? `Faucet HTTP ${res.status}` };
    }
    await connection.confirmTransaction(body.signature, "confirmed");
    return { funded: true, signature: body.signature, usdc: body.amount, sol: body.sol ?? 0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { funded: false, reason: `Faucet unreachable (${msg})` };
  }
}

/**
 * Create an Anchor wallet adapter wrapping a local Devnet Keypair.
 * @param {Keypair} kp
 */
export function keypairWallet(kp) {
  const sign = (tx) => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async (tx) => sign(tx),
    signAllTransactions: async (txs) => txs.map(sign),
  };
}

/**
 * Create a signing @pm-amm/sdk client backed by a Devnet burner keypair.
 * @param {Connection} connection
 * @param {Keypair} kp
 * @returns {PmAmmClient}
 */
export function createBurnerClient(connection, kp) {
  const provider = new AnchorProvider(connection, keypairWallet(kp), { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, DEVNET.programId, DEVNET.usdcMint);
}

/**
 * Create a read-only @pm-amm/sdk client targeting Solana Devnet.
 * @param {Connection} connection
 * @returns {PmAmmClient}
 */
export function createReadOnlyClient(connection) {
  return PmAmmClient.readOnly(connection, DEVNET.programId, DEVNET.usdcMint);
}
