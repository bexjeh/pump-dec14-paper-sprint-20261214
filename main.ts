// Dip-bounce paper trader for the Dec 14 six-hour Pump.fun sprint.
// A coin must first fall hard from its own peak, print a trough, then
// bounce with net buying behind it before any capital is committed.
// Winners earn larger size only after they are already in profit;
// losing positions are never averaged down.
import {runBot} from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const DIP_MIN = 0.30;
const DIP_MAX = 0.48;
const BOUNCE_MIN = 0.08;
const BOUNCE_MAX = 0.20;
// Tail-tuned revision: only deep-liquidity dips qualify, size builds
// larger under the reserve cap, losers are cut sooner, and winners get
// a full double before the trailing stop takes over the exit.
const REAL_FLOOR_SOL = 45;
const REAL_CEIL_SOL = 78;
const INITIAL_TARGET_SOL = 2.0;
const FULL_TARGET_SOL = 4.5;
const EARNED_ADD_CHUNK_SOL = 0.7;
const EARNED_GAIN_MIN = 0.02;
const HARD_STOP = -0.05;
const TAKE_PROFIT = 1.0;
const TRAIL_ARM = 0.5;
const TRAIL_GIVE_BACK = 0.15;
const STALL_SLOTS = 400;
const MAX_HOLD_SLOTS = 6000;
const PROBE_SOL = 0.02;
const PROBE_HOLD_SLOTS = 25;
const DISTINCT_GOAL = 24;
const FLOW_WINDOW_SLOTS = 180;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1200;

type FlowPrint = {slot: number; signedSol: number; buyer: string};
type CoinMemory = {
  peakPrice: number;
  troughPrice: number;
  peakSlot: number;
  troughSlot: number;
  lastPrice: number;
  seenTrades: number;
  flow: FlowPrint[];
};
type PositionMemory = {
  kind: "main" | "probe";
  openedSlot: number;
  referencePrice: number;
  plannedSol: number;
  lastBuySlot: number;
  peakGain: number;
  exiting: boolean;
  exitReason: string;
};
type SentBuy = {mint: string; sol: number};

const coinMemory = new Map<string, CoinMemory>();
const positionMemory = new Map<string, PositionMemory>();
const sentBuys = new Map<string, SentBuy>();
const roundTripMints = new Set<string>();
const plannedProbeMints = new Set<string>();
const cooldownUntil = new Map<string, number>();
const stoppedMints = new Set<string>();
const mainEntriesPerMint = new Map<string, number>();
let orderCounter = 0;

function nextClientId(): string {
  orderCounter += 1;
  return "dec14-order-" + orderCounter;
}

function curvePrice(state: any, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realReserveSol(state: any, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  return Number(curve.real_quote_reserves) / LAMPORTS;
}

function maxBuySol(state: any, mint: string): number {
  return Number(state.maxBuyLamports(mint)) / LAMPORTS;
}

function freeCashSol(state: any): number {
  return Number(state.freeCashLamports()) / LAMPORTS;
}

function estimatedGain(state: any, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports === 0n) return null;
  const tokens = Number(holding.token_amount);
  const virtualTokens = Number(curve.virtual_token_reserves);
  const virtualQuote = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || virtualTokens <= 0 || virtualQuote <= 0) return null;
  const grossOut = virtualQuote * tokens / (virtualTokens + tokens);
  const netOut = grossOut * 0.9875;
  return netOut / Number(holding.cost_lamports) - 1;
}

function rememberTrade(event: any): void {
  const virtualTokens = Number(event.virtual_token_reserves);
  const virtualQuote = Number(event.virtual_quote_reserves);
  if (virtualTokens <= 0 || virtualQuote <= 0) return;
  const price = virtualQuote / virtualTokens;
  let memory = coinMemory.get(event.mint);
  if (!memory) {
    memory = {
      peakPrice: price,
      troughPrice: price,
      peakSlot: event.slot,
      troughSlot: event.slot,
      lastPrice: price,
      seenTrades: 0,
      flow: [],
    };
    coinMemory.set(event.mint, memory);
  }
  memory.seenTrades += 1;
  memory.lastPrice = price;
  if (price > memory.peakPrice) {
    memory.peakPrice = price;
    memory.peakSlot = event.slot;
    memory.troughPrice = price;
    memory.troughSlot = event.slot;
  } else if (price < memory.troughPrice) {
    memory.troughPrice = price;
    memory.troughSlot = event.slot;
  }
  const sol = Number(event.sol_amount) / LAMPORTS;
  memory.flow.push({slot: event.slot, signedSol: event.is_buy ? sol : -sol, buyer: event.is_buy ? event.user : ""});
  const cutoff = event.slot - FLOW_WINDOW_SLOTS;
  while (memory.flow.length > 0 && memory.flow[0].slot < cutoff) memory.flow.shift();
}

function recentFlow(memory: CoinMemory, slot: number): {net: number; buys: number; sells: number; buyers: number} {
  let net = 0;
  let buys = 0;
  let sells = 0;
  const buyerSet = new Set<string>();
  for (const print of memory.flow) {
    if (print.slot < slot - FLOW_WINDOW_SLOTS) continue;
    net += print.signedSol;
    if (print.signedSol > 0) {
      buys += print.signedSol;
      if (print.buyer) buyerSet.add(print.buyer);
    } else sells -= print.signedSol;
  }
  return {net, buys, sells, buyers: buyerSet.size};
}

function noteFills(batch: any): void {
  for (const fill of batch.fills) {
    const sent = sentBuys.get(fill.client_id);
    if (fill.side === "buy") {
      if (fill.status === "filled" && Number(fill.quote_lamports) >= 10_000_000) {
        roundTripMints.add(fill.mint);
      }
      if (sent && fill.status !== "filled") {
        const meta = positionMemory.get(fill.mint);
        if (meta) meta.plannedSol = Math.max(0, meta.plannedSol - sent.sol);
        if (meta && meta.plannedSol <= 0.001) positionMemory.delete(fill.mint);
        plannedProbeMints.delete(fill.mint);
      }
      sentBuys.delete(fill.client_id);
    }
    if (fill.side === "sell" && fill.status !== "filled") {
      const meta = positionMemory.get(fill.mint);
      if (meta) meta.exiting = false;
    }
  }
}

function queueBuy(orders: any[], state: any, mint: string, sol: number): boolean {
  const capped = Math.min(sol, maxBuySol(state, mint) * 0.98);
  if (capped < 0.012) return false;
  if (freeCashSol(state) - queuedBuySol(orders) < capped + 0.05) return false;
  const clientId = nextClientId();
  orders.push({
    side: "buy",
    mint,
    client_id: clientId,
    quote_lamports: BigInt(Math.floor(capped * LAMPORTS)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
  sentBuys.set(clientId, {mint, sol: capped});
  return true;
}

function queuedBuySol(orders: any[]): number {
  let total = 0;
  for (const order of orders) {
    if (order.side === "buy") total += Number(order.quote_lamports) / LAMPORTS;
  }
  return total;
}

function queueSellAll(orders: any[], state: any, mint: string, reason: string): void {
  const holding = state.positions.get(mint);
  const meta = positionMemory.get(mint);
  if (!holding || !meta || meta.exiting) return;
  meta.exiting = true;
  meta.exitReason = reason;
  orders.push({
    side: "sell",
    mint,
    client_id: nextClientId(),
    token_amount: holding.token_amount,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
}

function cleanFinishedPositions(state: any, slot: number): void {
  for (const [mint, meta] of [...positionMemory.entries()]) {
    const held = state.positions.has(mint);
    let buyPending = false;
    for (const pending of state.pending.values()) {
      if (pending.order.side === "buy" && pending.order.mint === mint) buyPending = true;
    }
    if (!held && !buyPending && slot > meta.openedSlot + 4) {
      if (meta.kind === "main") {
        cooldownUntil.set(mint, slot + 600);
        if (meta.exitReason === "hard-stop") stoppedMints.add(mint);
      }
      plannedProbeMints.delete(mint);
      positionMemory.delete(mint);
    }
  }
}

function exitDecisions(orders: any[], state: any, slot: number): void {
  for (const [mint, meta] of positionMemory.entries()) {
    if (!state.positions.has(mint) || meta.exiting) continue;
    const gain = estimatedGain(state, mint);
    if (gain === null) continue;
    if (gain > meta.peakGain) meta.peakGain = gain;
    const age = slot - meta.openedSlot;
    if (meta.kind === "probe") {
      if (age >= PROBE_HOLD_SLOTS) queueSellAll(orders, state, mint, "probe-done");
      continue;
    }
    if (gain <= HARD_STOP) queueSellAll(orders, state, mint, "hard-stop");
    else if (gain >= TAKE_PROFIT) queueSellAll(orders, state, mint, "take-profit");
    else if (meta.peakGain >= TRAIL_ARM && gain <= meta.peakGain - TRAIL_GIVE_BACK) {
      queueSellAll(orders, state, mint, "trailing-stop");
    } else if (age >= STALL_SLOTS && gain < EARNED_GAIN_MIN && meta.peakGain < 0.08) {
      queueSellAll(orders, state, mint, "stall-exit");
    } else if (age >= MAX_HOLD_SLOTS) {
      queueSellAll(orders, state, mint, "max-hold");
    }
  }
}

function addDecisions(orders: any[], state: any, slot: number): void {
  const ranked = [...positionMemory.entries()]
    .filter(([, meta]) => meta.kind === "main" && !meta.exiting)
    .map(([mint, meta]) => ({mint, meta, gain: estimatedGain(state, mint) ?? -1}))
    .sort((a, b) => b.gain - a.gain || (a.mint < b.mint ? -1 : 1));
  for (const {mint, meta, gain} of ranked) {
    if (orders.length >= 14) return;
    const price = curvePrice(state, mint);
    if (price <= 0 || meta.referencePrice <= 0) continue;
    if (meta.plannedSol < INITIAL_TARGET_SOL - 0.001) {
      const stillBouncing = price >= meta.referencePrice;
      const notChasing = price <= meta.referencePrice * 1.09;
      if (stillBouncing && notChasing && slot - meta.lastBuySlot >= 3) {
        const want = INITIAL_TARGET_SOL - meta.plannedSol;
        if (queueBuy(orders, state, mint, want)) {
          meta.plannedSol += Math.min(want, maxBuySol(state, mint) * 0.98);
          meta.lastBuySlot = slot;
        }
      }
    } else if (meta.plannedSol < FULL_TARGET_SOL - 0.001) {
      const earned = gain >= EARNED_GAIN_MIN && state.positions.has(mint);
      if (earned && slot - meta.lastBuySlot >= 20) {
        const want = Math.min(EARNED_ADD_CHUNK_SOL, FULL_TARGET_SOL - meta.plannedSol);
        if (queueBuy(orders, state, mint, want)) {
          meta.plannedSol += Math.min(want, maxBuySol(state, mint) * 0.98);
          meta.lastBuySlot = slot;
        }
      }
    }
  }
}

function signalScore(state: any, mint: string, slot: number): number | null {
  const memory = coinMemory.get(mint);
  const curve = state.curves.get(mint);
  if (!memory || !curve || curve.complete) return null;
  if (positionMemory.has(mint) || stoppedMints.has(mint)) return null;
  if ((cooldownUntil.get(mint) ?? 0) > slot) return null;
  if ((mainEntriesPerMint.get(mint) ?? 0) >= 2) return null;
  if (memory.seenTrades < 15) return null;
  const real = realReserveSol(state, mint);
  if (real < REAL_FLOOR_SOL || real > REAL_CEIL_SOL) return null;
  if (slot - memory.peakSlot > 1500 || slot - memory.troughSlot > 300) return null;
  if (memory.peakPrice <= 0 || memory.troughPrice <= 0) return null;
  const dip = 1 - memory.troughPrice / memory.peakPrice;
  if (dip < DIP_MIN || dip > DIP_MAX) return null;
  const price = memory.lastPrice;
  const bounce = price / memory.troughPrice - 1;
  if (bounce < BOUNCE_MIN || bounce > BOUNCE_MAX) return null;
  if (price > memory.peakPrice * 0.82) return null;
  const flow = recentFlow(memory, slot);
  if (flow.net < 0.75 || flow.buys < flow.sells * 1.4 || flow.buyers < 4) return null;
  const dipQuality = 1 - Math.abs(dip - 0.37) / 0.20;
  return flow.net * 2 + dipQuality + Math.min(real, 60) / 60 + bounce * 3;
}

function entryDecisions(orders: any[], state: any, batch: any): void {
  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === "TradeEvent") touched.add(event.mint);
  }
  const candidates: {mint: string; score: number}[] = [];
  for (const mint of touched) {
    const score = signalScore(state, mint, batch.slot);
    if (score !== null) candidates.push({mint, score});
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const candidate of candidates) {
    if (state.committedPositionCount() + countNewMints(orders) >= 5) break;
    if (orders.length >= 14) break;
    const price = curvePrice(state, candidate.mint);
    if (price <= 0) continue;
    const before = orders.length;
    if (queueBuy(orders, state, candidate.mint, INITIAL_TARGET_SOL)) {
      const sentSol = Number(orders[before].quote_lamports) / LAMPORTS;
      positionMemory.set(candidate.mint, {
        kind: "main",
        openedSlot: batch.slot,
        referencePrice: price,
        plannedSol: sentSol,
        lastBuySlot: batch.slot,
        peakGain: 0,
        exiting: false,
        exitReason: "",
      });
      mainEntriesPerMint.set(candidate.mint, (mainEntriesPerMint.get(candidate.mint) ?? 0) + 1);
    }
  }
}

function countNewMints(orders: any[]): number {
  const mints = new Set<string>();
  for (const order of orders) {
    if (order.side === "buy") mints.add(order.mint);
  }
  return mints.size;
}

function probeDecisions(orders: any[], state: any, batch: any): void {
  const covered = new Set<string>([...roundTripMints, ...plannedProbeMints]);
  for (const mint of positionMemory.keys()) covered.add(mint);
  if (covered.size >= DISTINCT_GOAL) return;
  let activeProbes = 0;
  for (const meta of positionMemory.values()) if (meta.kind === "probe") activeProbes += 1;
  if (activeProbes >= 2) return;
  if (state.committedPositionCount() + countNewMints(orders) >= 4) return;
  const options: {mint: string; real: number}[] = [];
  for (const event of batch.events) {
    if (event.event !== "TradeEvent" || covered.has(event.mint)) continue;
    const memory = coinMemory.get(event.mint);
    const curve = state.curves.get(event.mint);
    if (!memory || !curve || curve.complete || memory.seenTrades < 5) continue;
    const real = realReserveSol(state, event.mint);
    if (real >= 3 && real <= REAL_CEIL_SOL) options.push({mint: event.mint, real});
  }
  options.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
  for (const option of options) {
    if (activeProbes >= 2 || orders.length >= 14) break;
    if (state.committedPositionCount() + countNewMints(orders) >= 4) break;
    const price = curvePrice(state, option.mint);
    if (price <= 0) continue;
    if (queueBuy(orders, state, option.mint, PROBE_SOL)) {
      plannedProbeMints.add(option.mint);
      positionMemory.set(option.mint, {
        kind: "probe",
        openedSlot: batch.slot,
        referencePrice: price,
        plannedSol: PROBE_SOL,
        lastBuySlot: batch.slot,
        peakGain: 0,
        exiting: false,
        exitReason: "",
      });
      activeProbes += 1;
    }
  }
}

await runBot({
  onBatch(state: any, batch: any) {
    noteFills(batch);
    for (const event of batch.events) {
      if (event.event === "TradeEvent") rememberTrade(event);
    }
    cleanFinishedPositions(state, batch.slot);
    const orders: any[] = [];
    exitDecisions(orders, state, batch.slot);
    addDecisions(orders, state, batch.slot);
    entryDecisions(orders, state, batch);
    probeDecisions(orders, state, batch);
    return orders.slice(0, 16);
  },
});
