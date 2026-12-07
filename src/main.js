import "./polyfills.js";
import "./styles.css";

import { Connection, PublicKey } from "@solana/web3.js";
import { i80f48ToNumber, estimateSwapOutput } from "@pm-amm/sdk/math";

import {
  DEVNET,
  loadOrCreateBurner,
  getBalances,
  fundBurner,
  createBurnerClient,
  createReadOnlyClient,
  importBurner,
  resetBurner,
} from "./burner.js";
import { fetchMultiVenuePerpsSnapshot, TRACKED_ASSETS } from "./perps-feed.js";
import {
  phi,
  phiInv,
  poolValueUsdc,
  accrueMarketState,
  estimateFeeAwareSwap,
  expectedDailyLvrUsdc,
  lpBreakevenDailyVolumeUsdc,
  digitalOptionMetrics,
  analyzePerpPmEdge,
  parseOracleMarketSpec,
} from "./perppm-math.mjs";

const appEl = document.getElementById("app");
const connection = new Connection(DEVNET.rpc, "confirmed");

const state = {
  burnerKp: loadOrCreateBurner(),
  balances: { sol: 0, usdc: 0 },
  snapshot: null,
  markets: [],
  selectedPda: null,
  filterAsset: "ALL",
  onlyEdge: false,
  search: "",
  sortBy: "SCORE",
  showAllRows: false,
  tradeTab: "usdcToYes",
  tradeAmountUsdc: 25,
  hedgePosUsdc: 100,
  volOverridePct: null,
  importOpen: false,
  statusMsg: null,
  statusKind: "ok",
  busyAction: false,
  loadingChain: true,
  lastTxSig: null,
};

function decodeName(rawArr) {
  const bytes = Uint8Array.from(rawArr);
  const zero = bytes.indexOf(0);
  return new TextDecoder().decode(zero >= 0 ? bytes.slice(0, zero) : bytes).trim();
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtUsd(val, asset = "BTC") {
  if (!Number.isFinite(val)) return "-";
  if (asset === "DOGE" || val < 1) return `$${val.toFixed(4)}`;
  if (val >= 1000) return `$${val.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  return `$${val.toFixed(2)}`;
}

function fmtCountdown(endTs) {
  const secs = Math.max(0, endTs - Math.floor(Date.now() / 1000));
  if (secs <= 0) return "Expired";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  return `${h}h ${m}m`;
}

function evaluateMarket(rawItem, snap, nowSecs) {
  const m = rawItem.account;
  const endTs = m.endTs.toNumber();
  if (m.resolved || endTs <= nowSecs) return null;

  const name = decodeName(m.name);
  const spec = parseOracleMarketSpec(name);
  if (!spec) return null;

  const assetData = snap?.assets?.[spec.asset];
  if (!assetData || assetData.spot <= 0) return null;

  const accrued = accrueMarketState({
    lZeroRawNum: i80f48ToNumber(m.lZero),
    reserveYesUsdc: i80f48ToNumber(m.reserveYes) / 1e6,
    reserveNoUsdc: i80f48ToNumber(m.reserveNo) / 1e6,
    endTs,
    lastAccrualTs: m.lastAccrualTs ? m.lastAccrualTs.toNumber() : nowSecs,
    nowSecs,
  });

  const marketPrice = accrued.price;
  const lEffUsdc = accrued.lEffNowUsdc;
  const poolVal = poolValueUsdc(marketPrice, lEffUsdc);
  if (poolVal < 5) return null;

  const remainingSecs = Math.max(endTs - nowSecs, 1);
  const dailyLvr = expectedDailyLvrUsdc(marketPrice, lEffUsdc, remainingSecs);
  const beVol = lpBreakevenDailyVolumeUsdc(marketPrice, lEffUsdc, remainingSecs, 100);

  const opt = digitalOptionMetrics({
    spot: assetData.spot,
    strike: spec.strike,
    timeToExpiryYears: remainingSecs / (365 * 86400),
    sigma: assetData.realizedVol,
    annualFundingRate: assetData.annualFundingRate,
    comparator: spec.comparator,
  });

  const edge = analyzePerpPmEdge({
    marketPrice,
    fairProb: opt.fairProb,
    reserveYesUsdc: accrued.reserveYesUsdc,
    reserveNoUsdc: accrued.reserveNoUsdc,
    lEffUsdc,
    spot: assetData.spot,
    deltaPerShare: opt.deltaPerShare,
    maxTradeUsdc: 250,
  });

  const verdict =
    spec.comparator === "ABOVE"
      ? assetData.spot >= spec.strike
        ? "YES"
        : "NO"
      : assetData.spot <= spec.strike
        ? "YES"
        : "NO";

  return {
    pda: rawItem.publicKey.toBase58(),
    marketId: m.marketId.toString(),
    authority: m.authority.toBase58(),
    name,
    spec,
    assetData,
    endTs,
    remainingSecs,
    lZeroRawNum: i80f48ToNumber(m.lZero),
    rawReserveYesNum: i80f48ToNumber(m.reserveYes),
    rawReserveNoNum: i80f48ToNumber(m.reserveNo),
    lEffUsdc,
    reserveYesUsdc: accrued.reserveYesUsdc,
    reserveNoUsdc: accrued.reserveNoUsdc,
    marketPrice,
    poolValueUsdc: poolVal,
    dailyLvrUsdc: dailyLvr,
    breakevenVolUsdc: beVol,
    opt,
    edge,
    verdict,
    score:
      (edge.action === "NO_EDGE" ? -12 : Math.min(edge.netEdgePct, 65)) +
      Math.log10(Math.max(poolVal, 1)) * 14,
  };
}

function buildCurveSvg(mkt, fairProb) {
  const W = 520;
  const H = 224;
  const padL = 38;
  const padR = 14;
  const padT = 34;
  const padB = 46;
  const cw = W - padL - padR;
  const ch = H - padT - padB;

  const Lnow = Math.max(mkt.lEffUsdc, 1);
  const Lhalf = Lnow * Math.SQRT1_2;
  const Lsoon = Lnow * Math.sqrt(Math.min(1, 3600 / Math.max(mkt.remainingSecs, 3600)));
  const maxV = Math.max(Lnow * phi(0), 1);

  const pathFor = (L, dash = "") => {
    const pts = [];
    for (let i = 2; i <= 98; i += 2) {
      const p = i / 100;
      const v = L * phi(phiInv(p));
      const x = padL + p * cw;
      const y = padT + ch - (v / maxV) * ch;
      pts.push(`${pts.length === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`);
    }
    return `<path d="${pts.join(" ")}" fill="none" stroke-width="2" ${dash} />`;
  };

  const xPm = padL + mkt.marketPrice * cw;
  const xFair = padL + fairProb * cw;
  const feeLo = padL + Math.max(0.01, mkt.marketPrice * 0.98) * cw;
  const feeHi = padL + Math.min(0.99, mkt.marketPrice + (1 - mkt.marketPrice) * 0.02) * cw;
  const labelX = (x) => Math.max(padL, Math.min(x + 4, W - padR - 102));

  return `
    <svg viewBox="0 0 ${W} ${H}" class="svg-box" role="img" aria-label="Dynamic pm-AMM Pool Value Curve">
      <rect x="${feeLo.toFixed(1)}" y="${padT}" width="${Math.max(4, feeHi - feeLo).toFixed(1)}" height="${ch}" fill="rgba(245,158,11,0.13)" />
      <g stroke="#22d3ee">${pathFor(Lnow)}</g>
      <g stroke="#64748b" stroke-dasharray="4 4">${pathFor(Lhalf)}</g>
      <g stroke="#f43f5e" stroke-dasharray="2 3">${pathFor(Lsoon)}</g>
      <line x1="${xPm.toFixed(1)}" y1="${padT}" x2="${xPm.toFixed(1)}" y2="${padT + ch}" stroke="#22d3ee" stroke-width="2" />
      <line x1="${xFair.toFixed(1)}" y1="${padT}" x2="${xFair.toFixed(1)}" y2="${padT + ch}" stroke="#10b981" stroke-width="2" stroke-dasharray="4 2" />
      <line x1="${padL}" y1="${padT + ch}" x2="${W - padR}" y2="${padT + ch}" stroke="#334155" />
      <text x="${labelX(xPm).toFixed(1)}" y="13" fill="#22d3ee" font-size="10" font-family="JetBrains Mono">pm-AMM ${(mkt.marketPrice * 100).toFixed(1)}%</text>
      <text x="${labelX(xFair).toFixed(1)}" y="26" fill="#10b981" font-size="10" font-family="JetBrains Mono">Perp ${(fairProb * 100).toFixed(1)}%</text>
      <text x="${padL}" y="${padT + ch + 15}" fill="#8b9bb4" font-size="10" font-family="JetBrains Mono">0%</text>
      <text x="${padL + cw * 0.5 - 10}" y="${padT + ch + 15}" fill="#8b9bb4" font-size="10" font-family="JetBrains Mono">50%</text>
      <text x="${W - padR - 26}" y="${padT + ch + 15}" fill="#8b9bb4" font-size="10" font-family="JetBrains Mono">100%</text>
      <text x="${padL}" y="${H - 8}" fill="#94a3b8" font-size="9.5" font-family="JetBrains Mono">V(P) = L_eff * phi(Phi^-1(P))  |  2% fee band shaded</text>
    </svg>
  `;
}

function getFilteredMarkets() {
  let list = state.markets;
  if (state.filterAsset !== "ALL") {
    list = list.filter((m) => m.spec.asset === state.filterAsset);
  }
  if (state.onlyEdge) {
    list = list.filter((m) => m.edge.action !== "NO_EDGE");
  }
  if (state.search.trim()) {
    const q = state.search.trim().toLowerCase();
    list = list.filter(
      (m) => m.name.toLowerCase().includes(q) || m.pda.toLowerCase().includes(q),
    );
  }
  const sorted = [...list];
  if (state.sortBy === "LIQ") {
    sorted.sort((a, b) => b.poolValueUsdc - a.poolValueUsdc);
  } else if (state.sortBy === "EXPIRY") {
    sorted.sort((a, b) => a.endTs - b.endTs);
  } else if (state.sortBy === "EDGE") {
    sorted.sort((a, b) => b.edge.netEdgePct - a.edge.netEdgePct);
  } else {
    sorted.sort((a, b) => b.score - a.score);
  }
  return sorted;
}

function syncRecommendedTab(mkt) {
  if (!mkt) return;
  if (mkt.edge.action === "BUY_NO") state.tradeTab = "usdcToNo";
  else if (mkt.edge.action === "BUY_YES") state.tradeTab = "usdcToYes";
}

function selectedMarket() {
  const found = state.markets.find((m) => m.pda === state.selectedPda);
  if (found) return found;
  const filtered = getFilteredMarkets();
  return filtered[0] || state.markets[0] || null;
}

function render() {
  const prevActive = document.activeElement;
  const prevId = prevActive?.id || null;
  const prevStart = typeof prevActive?.selectionStart === "number" ? prevActive.selectionStart : null;
  const prevEnd = typeof prevActive?.selectionEnd === "number" ? prevActive.selectionEnd : null;
  const snap = state.snapshot;
  const pub = state.burnerKp.publicKey.toBase58();
  const shortPub = `${pub.slice(0, 4)}…${pub.slice(-4)}`;
  const filtered = getFilteredMarkets();
  const shownRows = state.showAllRows ? filtered : filtered.slice(0, 45);
  const sel = selectedMarket();
  if (sel && sel.pda !== state.selectedPda) {
    state.selectedPda = sel.pda;
    syncRecommendedTab(sel);
  }

  // Dynamic vol slider & hedge calculations for selected market
  const activeVolPct = sel
    ? (state.volOverridePct ?? Math.round(sel.assetData.realizedVol * 100))
    : 75;
  const selOpt = sel
    ? digitalOptionMetrics({
        spot: sel.assetData.spot,
        strike: sel.spec.strike,
        timeToExpiryYears: sel.remainingSecs / (365 * 86400),
        sigma: activeVolPct / 100,
        annualFundingRate: sel.assetData.annualFundingRate,
        comparator: sel.spec.comparator,
      })
    : null;

  const selQuote = sel
    ? state.tradeTab === "lp"
      ? null
      : estimateFeeAwareSwap({
          reserveYesUsdc: sel.reserveYesUsdc,
          reserveNoUsdc: sel.reserveNoUsdc,
          lEffUsdc: sel.lEffUsdc,
          amountIn: state.tradeAmountUsdc,
          direction: state.tradeTab,
        })
    : null;

  const posEdge =
    sel && selOpt
      ? analyzePerpPmEdge({
          marketPrice: sel.marketPrice,
          fairProb: selOpt.fairProb,
          reserveYesUsdc: sel.reserveYesUsdc,
          reserveNoUsdc: sel.reserveNoUsdc,
          lEffUsdc: sel.lEffUsdc,
          spot: sel.assetData.spot,
          deltaPerShare: selOpt.deltaPerShare,
          maxTradeUsdc: Math.max(25, state.hedgePosUsdc),
        })
      : null;

  // Custom delta hedge for user's selected direction & size
  let userHedge = null;
  if (sel && selOpt && selQuote && state.tradeTab !== "lp") {
    const sign = state.tradeTab === "usdcToYes" ? selOpt.deltaPerShare : -selOpt.deltaPerShare;
    const units = Math.abs(selQuote.output * sign);
    userHedge = {
      side: sign > 0 ? "SHORT" : "LONG",
      units,
      notional: units * sel.assetData.spot,
      winProb: state.tradeTab === "usdcToYes" ? selOpt.fairProb : 1 - selOpt.fairProb,
    };
  }

  appEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark">P²</div>
          <div>
            <h1 class="brand-title">PerpPM</h1>
            <div class="brand-sub">Solana Perps × Paradigm Dynamic pm-AMM Terminal & Multi-Venue Oracle</div>
          </div>
          <span class="pill pill-cyan">SOLANA DEVNET · GV1F…N16y</span>
          <span class="pill ${snap && snap.venuesOnline >= 3 ? "pill-green" : "pill-amber"}">
            ${snap ? `${snap.venuesOnline}/4 PERP VENUES LIVE` : "SYNCING VENUES…"}
          </span>
        </div>

        <div class="wallet-strip">
          <div class="wallet-metric mono">
            Burner: <a href="https://solscan.io/account/${pub}?cluster=devnet" target="_blank" rel="noreferrer">${shortPub}</a>
          </div>
          <div class="wallet-metric mono">${state.balances.usdc.toFixed(2)} mUSDC · ${state.balances.sol.toFixed(3)} SOL</div>
          <button class="btn btn-primary" id="btn-faucet" ${state.busyAction ? "disabled" : ""}>Claim Devnet Faucet</button>
          <button class="btn" id="btn-import">Import Key</button>
          <button class="btn" id="btn-reset">Reset</button>
          <button class="btn" id="btn-refresh" ${state.loadingChain ? "disabled" : ""}>${state.loadingChain ? "Syncing…" : "Refresh Chain"}</button>
        </div>
      </header>
      ${
        state.importOpen
          ? `<div class="toast" style="margin:0 0 12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <span class="mono" style="font-size:11px;color:var(--muted);">Devnet Base58 Key (never paste mainnet keys):</span>
              <input id="import-key-input" class="input" type="password" placeholder="Paste Devnet base58 secret key" style="flex:1;min-width:220px;" />
              <button class="btn btn-primary" id="btn-import-submit">Import</button>
              <button class="btn" id="btn-import-cancel">Cancel</button>
            </div>`
          : ""
      }

      ${state.statusMsg ? `<div class="toast ${state.statusKind}">${escapeHtml(state.statusMsg)}</div>` : ""}

      <section class="ribbon" aria-label="Multi-Venue Perps Consensus">
        ${TRACKED_ASSETS.map((a) => {
          const d = snap?.assets?.[a];
          if (!d) {
            return `<div class="asset-card"><div class="asset-head"><span class="asset-sym">${a}-PERP</span><span class="pill">LOADING</span></div><div class="asset-price mono">—</div></div>`;
          }
          return `
            <div class="asset-card">
              <div class="asset-head">
                <span class="asset-sym">${a}-PERP CONSENSUS</span>
                <span class="pill ${d.healthy ? "pill-green" : "pill-red"}">${d.healthy ? `${d.venueCount}/4 OK` : "SPREAD WARN"}</span>
              </div>
              <div class="asset-price mono">${fmtUsd(d.spot, a)}</div>
              <div class="asset-meta mono">
                <span>Fund: ${(d.annualFundingRate * 100).toFixed(2)}%/yr</span>
                <span>RV7d: ${(d.realizedVol * 100).toFixed(1)}%</span>
                <span>Δ: ${d.maxDeviationPct.toFixed(3)}%</span>
              </div>
            </div>
          `;
        }).join("")}
      </section>

      <main class="main-grid">
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Live Devnet pm-AMM Crypto Scanner (${filtered.length} liquid markets)</h2>
            <span class="pill pill-cyan">2% USDC-leg Fee-Adjusted Edge</span>
          </div>

          <div class="controls-row">
            ${["ALL", "SOL", "BTC", "ETH", "DOGE"]
              .map(
                (a) =>
                  `<button class="tab-btn ${state.filterAsset === a ? "active" : ""}" data-asset="${a}">${a}</button>`,
              )
              .join("")}
            <button class="tab-btn ${state.onlyEdge ? "active" : ""}" id="btn-edge-filter">Actionable Edge Only</button>
            <input id="search-box" class="input" type="text" placeholder="Filter strike / PDA" value="${escapeHtml(state.search)}" style="flex:1;min-width:175px;" />
            <select id="sort-select" class="input">
              <option value="SCORE" ${state.sortBy === "SCORE" ? "selected" : ""}>Sort: Best Composite</option>
              <option value="EDGE" ${state.sortBy === "EDGE" ? "selected" : ""}>Sort: Net Edge %</option>
              <option value="LIQ" ${state.sortBy === "LIQ" ? "selected" : ""}>Sort: Pool Value ($)</option>
              <option value="EXPIRY" ${state.sortBy === "EXPIRY" ? "selected" : ""}>Sort: Soonest Expiry</option>
            </select>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Devnet Market</th>
                  <th>Pool / L_eff</th>
                  <th>pm-AMM YES</th>
                  <th>Perp Fair</th>
                  <th>Net Edge</th>
                  <th>Signal</th>
                  <th>LVR/d</th>
                </tr>
              </thead>
              <tbody>
                ${
                  filtered.length === 0
                    ? `<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:26px;">${state.loadingChain ? "Fetching live Solana Devnet markets via @pm-amm/sdk…" : "No matching markets found."}</td></tr>`
                    : shownRows
                        .map((m) => {
                          const edgeClass =
                            m.edge.action === "BUY_YES"
                              ? "pill-green"
                              : m.edge.action === "BUY_NO"
                                ? "pill-red"
                                : "";
                          return `
                            <tr class="market-row ${sel?.pda === m.pda ? "selected" : ""}" data-pda="${m.pda}">
                              <td>
                                <div class="mkt-name">${escapeHtml(m.name)}</div>
                                <div class="mkt-sub mono">${m.pda.slice(0, 6)}…${m.pda.slice(-4)} · ${fmtCountdown(m.endTs)}</div>
                              </td>
                              <td class="mono">$${m.poolValueUsdc.toFixed(0)}<div class="mkt-sub">L=$${m.lEffUsdc.toFixed(0)}</div></td>
                              <td class="mono"><b>${(m.marketPrice * 100).toFixed(1)}%</b></td>
                              <td class="mono" style="color:var(--green)">${(m.opt.fairProb * 100).toFixed(1)}%</td>
                              <td class="mono" style="color:${m.edge.netEdgePct > 0 ? "var(--green)" : "var(--muted)"}">${m.edge.netEdgePct >= 0 ? "+" : ""}${m.edge.netEdgePct.toFixed(2)}%</td>
                              <td><span class="pill ${edgeClass}">${m.edge.action}</span></td>
                              <td class="mono">$${m.dailyLvrUsdc.toFixed(1)}</td>
                            </tr>
                          `;
                        })
                        .join("") +
                      (filtered.length > 45
                        ? `<tr><td colspan="7" class="mono" style="text-align:center;color:var(--muted);padding:10px;">Showing ${shownRows.length} of ${filtered.length} liquid markets <button class="tab-btn" id="btn-toggle-rows" style="margin-left:8px;">${state.showAllRows ? "Show top 45" : `Show all ${filtered.length}`}</button></td></tr>`
                        : "")
                }
              </tbody>
            </table>
          </div>
        </section>

        <aside class="stack">
          ${
            !sel
              ? `<div class="card"><div style="color:var(--muted)">Loading market workbench…</div></div>`
              : `
            <div class="card">
              <div class="card-header">
                <div>
                  <h2 class="card-title">${escapeHtml(sel.name)}</h2>
                  <div class="mkt-sub mono">
                    <a href="https://solscan.io/account/${sel.pda}?cluster=devnet" target="_blank" rel="noreferrer">Solscan Market PDA</a> ·
                    <a href="${DEVNET.predictAppUrl}/market/${sel.marketId}" target="_blank" rel="noreferrer">PREDICT Reference Page</a>
                  </div>
                </div>
                <span class="pill ${selOpt.pinRiskLevel === "HIGH" ? "pill-red" : selOpt.pinRiskLevel === "ELEVATED" ? "pill-amber" : "pill-green"}">PIN RISK: ${selOpt.pinRiskLevel}</span>
              </div>

              <div class="kpi-grid">
                <div class="kpi"><div class="kpi-label">pm-AMM YES</div><div class="kpi-val mono">${(sel.marketPrice * 100).toFixed(2)}%</div></div>
                <div class="kpi"><div class="kpi-label">Perp Fair Prob</div><div class="kpi-val mono" style="color:var(--green)">${(selOpt.fairProb * 100).toFixed(2)}%</div></div>
                <div class="kpi"><div class="kpi-label">Daily LVR / BE Vol</div><div class="kpi-val mono">$${sel.dailyLvrUsdc.toFixed(1)} / $${sel.breakevenVolUsdc.toFixed(0)}</div></div>
              </div>

              <div class="controls-row" style="margin-bottom:8px;">
                <button class="tab-btn ${state.tradeTab === "usdcToYes" ? "active" : ""}" data-tab="usdcToYes">Buy YES</button>
                <button class="tab-btn ${state.tradeTab === "usdcToNo" ? "active" : ""}" data-tab="usdcToNo">Buy NO</button>
                <button class="tab-btn ${state.tradeTab === "lp" ? "active" : ""}" data-tab="lp">LP Info</button>
              </div>

              <div class="preset-row">
                ${[10, 25, 50, 100]
                  .map(
                    (amt) =>
                      `<button class="tab-btn ${state.tradeAmountUsdc === amt ? "active" : ""}" data-amt="${amt}">$${amt} mUSDC</button>`,
                  )
                  .join("")}
                <input id="amt-input" class="input" type="number" min="1" max="500" value="${state.tradeAmountUsdc}" style="width:90px;" />
              </div>

              ${
                state.tradeTab === "lp"
                  ? `
                  <div class="quote-box mono">
                    <div class="quote-row"><span>Effective Liquidity L_eff</span><span>$${sel.lEffUsdc.toFixed(2)} mUSDC</span></div>
                    <div class="quote-row"><span>Accrued Pool Value V(P)</span><span>$${sel.poolValueUsdc.toFixed(2)} mUSDC</span></div>
                    <div class="quote-row"><span>Creator/LP Daily Fee Needed (1% share)</span><span>$${sel.breakevenVolUsdc.toFixed(0)}/day</span></div>
                  </div>
                  <button class="btn btn-primary" id="btn-execute" style="width:100%;" ${state.busyAction ? "disabled" : ""}>Deposit $${state.tradeAmountUsdc} mUSDC LP (Devnet)</button>
                `
                  : `
                  <div class="quote-box mono">
                    <div class="quote-row"><span>2% Protocol/Creator Fee</span><span>-$${selQuote.feeUsdc.toFixed(2)} mUSDC</span></div>
                    <div class="quote-row"><span>Est. Outcome Tokens Out</span><span>${selQuote.output.toFixed(3)} ${state.tradeTab === "usdcToYes" ? "YES" : "NO"}</span></div>
                    <div class="quote-row"><span>Fee-Adj Effective Entry / Impact</span><span>$${selQuote.effectivePrice.toFixed(3)} (${selQuote.priceImpactBps.toFixed(0)} bps)</span></div>
                    <div class="quote-row"><span>Post-Trade YES Price</span><span>${(selQuote.spotAfter * 100).toFixed(2)}%</span></div>
                    <div class="quote-row"><span>Expected Net EV vs Perp Fair</span><span style="color:${selQuote.output * userHedge.winProb - state.tradeAmountUsdc > 0 ? "var(--green)" : "var(--red)"}">${(selQuote.output * userHedge.winProb - state.tradeAmountUsdc >= 0 ? "+" : "")}$${(selQuote.output * userHedge.winProb - state.tradeAmountUsdc).toFixed(2)}</span></div>
                  </div>
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                    <button class="btn ${state.tradeTab === "usdcToYes" ? "btn-green" : "btn-red"}" id="btn-execute" ${state.busyAction ? "disabled" : ""}>Execute on Devnet</button>
                    <button class="btn" id="btn-sim">Simulate Trade + Hedge</button>
                  </div>
                `
              }

              ${
                state.lastTxSig
                  ? `<div class="toast ok mono">Confirmed: <a href="https://solscan.io/tx/${state.lastTxSig}?cluster=devnet" target="_blank" rel="noreferrer">${state.lastTxSig.slice(0, 14)}…</a></div>`
                  : ""
              }
            </div>

            <div class="card">
              <div class="card-header">
                <h2 class="card-title">Perps Delta-Hedge & Volatility Sensitivity</h2>
                <span class="pill mono">Delta ${selOpt.deltaPerShare.toFixed(5)} / ${sel.spec.asset}</span>
              </div>

              <div class="slider-row">
                <label>Annualized Volatility σ: <b class="mono">${activeVolPct}%</b> (7d realized ${(sel.assetData.realizedVol * 100).toFixed(1)}%)</label>
                <button class="tab-btn" id="btn-reset-vol">Reset RV</button>
              </div>
              <input id="vol-slider" type="range" min="15" max="200" step="1" value="${activeVolPct}" />

              ${
                userHedge
                  ? `
                <div class="hedge-callout">
                  <div style="font-size:12px;font-weight:700;margin-bottom:4px;">Delta-Neutral Hedge for ${state.tradeAmountUsdc} mUSDC ${state.tradeTab === "usdcToYes" ? "YES" : "NO"} Position</div>
                  <div class="mono" style="font-size:14px;font-weight:700;">
                    ${userHedge.side} ${userHedge.units.toFixed(4)} ${sel.spec.asset}-PERP ($${userHedge.notional.toFixed(2)} Notional)
                  </div>
                  <div style="font-size:11px;color:var(--muted);margin-top:3px;">
                    Optimal scanner signal: ${posEdge.action} · Net edge ${posEdge.netEdgePct >= 0 ? "+" : ""}${posEdge.netEdgePct.toFixed(2)}% after 2% fee
                  </div>
                </div>`
                  : ""
              }

              <div style="margin-top:12px;">
                ${buildCurveSvg(sel, selOpt.fairProb)}
              </div>
            </div>

            <div class="card">
              <div class="card-header">
                <h2 class="card-title">4-Venue Oracle Consensus & Auto-Resolution</h2>
                <span class="pill ${sel.assetData.healthy ? "pill-green" : "pill-red"}">VERDICT: ${sel.verdict}</span>
              </div>
              <div class="venue-grid mono">
                ${sel.assetData.quotes
                  .map(
                    (q) => `
                  <div class="venue-item">
                    <span>${escapeHtml(q.venue)}</span>
                    <span>${fmtUsd(q.price, sel.spec.asset)} (${q.devPct.toFixed(3)}%)</span>
                  </div>`,
                  )
                  .join("")}
              </div>
              <div class="mkt-sub mono" style="margin-top:8px;">
                Strike ${sel.spec.comparator} ${fmtUsd(sel.spec.strike, sel.spec.asset)} · Spread ${sel.assetData.maxDeviationPct.toFixed(3)}% (Circuit Breaker <= 1.500%) · CLI: npm run oracle:check
              </div>
            </div>
          `
          }
        </aside>
      </main>

      <footer class="footer-note mono">
        <span>Devnet Only · Never use burner keys with mainnet funds</span>
        <span>Data: Solana Devnet RPC + Binance Futures + Hyperliquid + Lighter + Coinbase Spot</span>
      </footer>
    </div>
  `;

  bindEvents(sel, selOpt, selQuote, userHedge);
  if (prevId) {
    const nextEl = document.getElementById(prevId);
    if (nextEl) {
      nextEl.focus({ preventScroll: true });
      if (prevStart !== null && prevEnd !== null && typeof nextEl.setSelectionRange === "function") {
        nextEl.setSelectionRange(prevStart, prevEnd);
      }
    }
  }
}

function bindEvents(sel, selOpt, selQuote, userHedge) {
  document.getElementById("btn-refresh")?.addEventListener("click", () => refreshAll());
  document.getElementById("btn-faucet")?.addEventListener("click", async () => {
    state.busyAction = true;
    state.statusKind = "ok";
    state.statusMsg = "Requesting 1,000 mUSDC + Devnet SOL from pm-AMM faucet…";
    render();
    const res = await fundBurner(connection, state.burnerKp.publicKey);
    state.busyAction = false;
    if (res.funded) {
      state.statusKind = "ok";
      state.statusMsg = `Burner funded with ${res.usdc} mUSDC (+${res.sol} SOL). Tx ${res.signature.slice(0, 12)}…`;
      state.balances = await getBalances(connection, state.burnerKp.publicKey);
    } else {
      state.statusKind = "err";
      state.statusMsg = `${res.reason}. Use "Import Key" for an already-funded Devnet wallet, or click "Simulate Trade + Hedge" to test math immediately.`;
    }
    render();
  });

  document.getElementById("btn-import")?.addEventListener("click", () => {
    state.importOpen = !state.importOpen;
    render();
    document.getElementById("import-key-input")?.focus();
  });

  document.getElementById("btn-import-cancel")?.addEventListener("click", () => {
    state.importOpen = false;
    render();
  });

  document.getElementById("btn-import-submit")?.addEventListener("click", async () => {
    const inp = document.getElementById("import-key-input");
    const k = inp?.value?.trim();
    if (!k) return;
    try {
      state.burnerKp = importBurner(k);
      state.balances = await getBalances(connection, state.burnerKp.publicKey);
      state.importOpen = false;
      state.statusKind = "ok";
      state.statusMsg = `Imported Devnet burner ${state.burnerKp.publicKey.toBase58().slice(0, 8)}…`;
    } catch (e) {
      state.statusKind = "err";
      state.statusMsg = `Invalid base58 key: ${e.message}`;
    }
    render();
  });

  document.getElementById("btn-reset")?.addEventListener("click", async () => {
    resetBurner();
    state.burnerKp = loadOrCreateBurner();
    state.balances = await getBalances(connection, state.burnerKp.publicKey);
    state.statusKind = "ok";
    state.statusMsg = `Generated fresh Devnet burner ${state.burnerKp.publicKey.toBase58().slice(0, 8)}…`;
    render();
  });

  document.querySelectorAll("[data-asset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filterAsset = btn.dataset.asset;
      render();
    });
  });

  document.getElementById("btn-edge-filter")?.addEventListener("click", () => {
    state.onlyEdge = !state.onlyEdge;
    render();
  });

  document.getElementById("search-box")?.addEventListener("input", (e) => {
    state.search = e.target.value;
    render();
  });

  document.getElementById("sort-select")?.addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    render();
  });

  document.querySelectorAll("tr.market-row").forEach((tr) => {
    tr.addEventListener("click", () => {
      state.selectedPda = tr.dataset.pda;
      const picked = state.markets.find((m) => m.pda === tr.dataset.pda);
      syncRecommendedTab(picked);
      state.volOverridePct = null;
      state.lastTxSig = null;
      render();
    });
  });

  document.getElementById("btn-toggle-rows")?.addEventListener("click", () => {
    state.showAllRows = !state.showAllRows;
    render();
  });

  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tradeTab = btn.dataset.tab;
      render();
    });
  });

  document.querySelectorAll("[data-amt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tradeAmountUsdc = Number(btn.dataset.amt);
      render();
    });
  });

  document.getElementById("amt-input")?.addEventListener("change", (e) => {
    const v = Math.max(1, Math.min(500, Number(e.target.value) || 25));
    state.tradeAmountUsdc = v;
    render();
  });

  document.getElementById("vol-slider")?.addEventListener("input", (e) => {
    state.volOverridePct = Number(e.target.value);
    render();
  });

  document.getElementById("btn-reset-vol")?.addEventListener("click", () => {
    state.volOverridePct = null;
    render();
  });

  document.getElementById("btn-sim")?.addEventListener("click", () => {
    if (!sel || !selQuote || !userHedge) return;
    const ev = selQuote.output * userHedge.winProb - state.tradeAmountUsdc;
    state.statusKind = ev >= 0 ? "ok" : "err";
    state.statusMsg =
      `Simulated ${state.tradeAmountUsdc} mUSDC -> ${selQuote.output.toFixed(2)} ${state.tradeTab === "usdcToYes" ? "YES" : "NO"} ` +
      `@${(selOpt.fairProb * 100).toFixed(1)}% fair (Net EV ${ev >= 0 ? "+" : ""}$${ev.toFixed(2)}) | ` +
      `Hedge: ${userHedge.side} ${userHedge.units.toFixed(4)} ${sel.spec.asset}-PERP ($${userHedge.notional.toFixed(2)})`;
    render();
  });

  document.getElementById("btn-execute")?.addEventListener("click", async () => {
    if (!sel) return;
    if (state.balances.usdc < state.tradeAmountUsdc || state.balances.sol < 0.002) {
      state.statusKind = "err";
      state.statusMsg = `Burner has ${state.balances.usdc.toFixed(2)} mUSDC / ${state.balances.sol.toFixed(3)} SOL. Click "Claim Devnet Faucet" or "Simulate Trade + Hedge".`;
      render();
      return;
    }
    state.busyAction = true;
    state.statusKind = "ok";
    state.statusMsg = "Submitting transaction to Solana Devnet…";
    render();
    try {
      const client = createBurnerClient(connection, state.burnerKp);
      const marketPk = new PublicKey(sel.pda);
      let sig;
      if (state.tradeTab === "lp") {
        sig = await client.send.depositLiquidity(marketPk, state.tradeAmountUsdc);
      } else {
        const amountInMicro = Math.floor(state.tradeAmountUsdc * 1e6);
        const side = state.tradeTab === "usdcToYes" ? "yes" : "no";
        const { output } = estimateSwapOutput(
          sel.reserveYesUsdc * 1e6,
          sel.reserveNoUsdc * 1e6,
          sel.lEffUsdc * 1e6,
          amountInMicro * 0.98,
          side,
        );
        const minOut = Math.max(1, Math.floor(output * 0.985));
        sig = await client.send.swap(marketPk, state.tradeTab, amountInMicro, minOut);
      }
      state.lastTxSig = sig;
      state.statusKind = "ok";
      state.statusMsg = `Devnet transaction confirmed! Signature: ${sig}`;
      await refreshAll();
    } catch (e) {
      state.statusKind = "err";
      state.statusMsg = `Devnet tx failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      state.busyAction = false;
      render();
    }
  });
}

async function refreshAll() {
  state.loadingChain = true;
  render();
  try {
    const roClient = createReadOnlyClient(connection);
    const [snap, rawMarkets, bals] = await Promise.all([
      fetchMultiVenuePerpsSnapshot(),
      roClient.fetchAllMarkets(443),
      getBalances(connection, state.burnerKp.publicKey),
    ]);
    state.snapshot = snap;
    state.balances = bals;
    const now = Math.floor(Date.now() / 1000);
    const parsed = [];
    for (const item of rawMarkets) {
      const ev = evaluateMarket(item, snap, now);
      if (ev) parsed.push(ev);
    }
    parsed.sort((a, b) => b.score - a.score);
    state.markets = parsed;
    if (!state.selectedPda && parsed[0]) {
      state.selectedPda = parsed[0].pda;
      syncRecommendedTab(parsed[0]);
    }
  } catch (e) {
    state.statusKind = "err";
    state.statusMsg = `Sync error: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    state.loadingChain = false;
    render();
  }
}

refreshAll();
