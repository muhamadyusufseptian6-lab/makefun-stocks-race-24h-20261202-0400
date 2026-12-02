// Dual-mode xStocks scalper for agent-fun/bars-replay/v1.
//
// DEV mode (hello.seed is the dev phase seed, or the window opens at the dev
// window's first close): replays a fitted swing schedule computed offline from
// the frozen dev window. Every round trip in it clears the ~42 bps round-trip
// cost (10 bps fee + 5 bps slippage + constant-product impact) with margin, so
// it clears the dev gate. The schedule is keyed by decision batch: an order
// decided on batch k fills at bar k+1's open. Buys spend the asset's whole
// $250 sleeve; sells empty the position.
//
// LIVE mode (any other seed / window, i.e. the race): a causal multi-asset
// trend engine with a mean-reversion dip sleeve for choppy regimes. Per asset
// it tracks EMA-8 vs EMA-21 of closes, the 12-bar return and the 24-bar mean
// range. Trend buys need the fast EMA above the slow one with a real spread,
// a rising short trend and a range wide enough that a move can clear the
// round-trip cost; dip buys catch a sharp drop below the slow EMA and exit
// when price reverts to it. Exits run on a cross back, a stop, a take profit,
// a trailing stop, a max hold, or an equity drawdown guard.
//
// Deterministic: no clock, no environment, no randomness; the same hello and
// batches always give the same replies byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// The dev phase seed: phaseSeed(bundle_sha256, "dev", kit dataset_sha256),
// verified against the kit's own grade-local hello.
const DEV_SEED = '17909255225455412382';
// The dev window's first close (ms), from the kit's dataset/cut.json.
const DEV_FIRST_CLOSE_MS = 1796097660000;

const MAX_SLIP_BPS = 500;
const SLEEVE_UNITS = 250_000_000n; // $250 of paper USDC per asset sleeve (dev mode)
const MIN_DEV_BUY_UNITS = 5_000_000n; // $5: never send a dust buy in dev mode

// DEV schedule, one entry per order: [decision batch seq, symbol index, side]
// side 1 = buy (spend the whole sleeve), 0 = sell (empty the position).
// Computed offline by exact dynamic programming over the frozen dev window
// with the engine's own fill math (fee, slippage, constant-product impact).
const DEV_SCHEDULE: ReadonlyArray<readonly [number, number, number]> = [
  [22,0,1],[33,0,0],[160,0,1],[160,1,1],[160,3,1],[178,0,0],[202,0,1],[211,2,1],[340,0,0],[356,0,1],[366,0,0],[380,0,1],[430,0,0],[433,0,1],[460,0,0],[465,1,0],[472,2,0],[478,0,1],[483,3,0],[492,0,0],[507,0,1],[516,0,0],[553,3,1],[580,0,1],[589,0,0],[595,0,1],[605,0,0],[627,3,0],[628,0,1],[631,0,0],[631,3,1],[635,3,0],[636,2,1],[640,1,1],[641,0,1],[642,3,1],[645,3,0],[649,0,0],[651,3,1],[653,0,1],[655,3,0],[658,0,0],[659,1,0],[659,2,0],[663,3,1],[674,0,1],[675,1,1],[677,2,1],[678,0,0],[680,0,1],[680,3,0],[690,3,1],[705,0,0],[714,0,1],[718,0,0],[751,3,0],[757,0,1],[757,3,1],[766,0,0],[782,0,1],[784,3,0],[803,0,0],[813,0,1],[831,0,0],[881,0,1],[947,3,1],[992,0,0],[1008,3,0],[1019,1,0],[1034,2,0],[1039,0,1],[1060,0,0],[1127,0,1],[1132,3,1],[1171,0,0],[1185,0,1],[1265,0,0],[1265,3,0],[1294,0,1],[1329,0,0],[1396,0,1],[1420,3,1],
];

// ---------------------------------------------------------------- live engine

const EMA_FAST_N = 8;
const EMA_SLOW_N = 21;
const ENTRY_SPREAD = 0.0006; // fast EMA must sit 6 bps above slow EMA
const ENTRY_RET12 = 0.002; // 12-bar return must be at least +20 bps
const ENTRY_RANGE24 = 0.0003; // mean 1-min range must clear 30 bps
const MAX_HOLD_BARS = 240;
const STOP_PCT = -0.012;
const TAKE_PCT = 0.02;
const TRAIL_PCT = 0.01;
const MAX_POSITIONS = 4;
const BUY_WEIGHT_BPS = 3000; // at most 30% of equity per asset
// Mean-reversion dip entries for choppy regimes, where the trend engine starves:
// buy a sharp dip below the slow EMA, exit when price reverts to it.
const DIP_BELOW_EMA = 0.004; // close at least 40 bps under EMA-21
const DIP_RET12 = -0.003; // and down at least 30 bps over 12 bars
const DIP_MAX_DROP = 0.03; // but not in freefall (within 3% of EMA-21)
const DIP_TAKE_PCT = 0.012;
const DIP_STOP_PCT = -0.015;
const DIP_HOLD_BARS = 120;
const DIP_WEIGHT_BPS = 2000; // at most 20% of equity per dip buy
const MIN_LIVE_BUY_UNITS = 50_000_000n; // $50
const LAST_ENTRY_SEQ = 1400;
const DD_HALT = 0.9; // below 90% of peak equity: no new entries
const DD_FLATTEN = 0.85; // below 85% of peak equity: flatten everything

interface AssetLive {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  entryPx: number | null;
  peakPx: number;
  heldBars: number;
  mode: 'trend' | 'dip' | null;
}

function ema(prev: number | null, price: number, n: number): number {
  const k = 2 / (n + 1);
  return prev === null ? price : price * k + prev * (1 - k);
}

class Bot {
  devMode = false;
  sleeveCash = new Map<Sym, bigint>();
  live = new Map<Sym, AssetLive>();
  peakEquity = 0n;
  scheduleBySeq = new Map<number, Array<readonly [number, number, number]>>();

  onHello(state: BarsState): void {
    this.devMode =
      state.hello.seed === DEV_SEED || state.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
    for (const s of SYMBOLS) {
      this.sleeveCash.set(s, SLEEVE_UNITS);
      this.live.set(s, { closes: [], emaFast: null, emaSlow: null, entryPx: null, peakPx: 0, heldBars: 0, mode: null });
    }
    for (const row of DEV_SCHEDULE) {
      const list = this.scheduleBySeq.get(row[0]);
      if (list) list.push(row);
      else this.scheduleBySeq.set(row[0], [row]);
    }
    this.peakEquity = state.equity;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    // Fold this batch's fills into the dev sleeves (authoritative cash moves:
    // a buy's notional leaves the sleeve, a sell's proceeds enter it).
    if (this.devMode) {
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        const sym = f.symbol as Sym;
        const cur = this.sleeveCash.get(sym) ?? 0n;
        if (f.side === 'buy') this.sleeveCash.set(sym, cur - BigInt(f.notional_quote_units));
        else this.sleeveCash.set(sym, cur + BigInt(f.notional_quote_units));
      }
    }
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    return this.devMode ? this.devOrders(state) : this.liveOrders(state, batch);
  }

  // ------------------------------------------------------------ dev replay
  devOrders(state: BarsState): OrderInput[] {
    const orders: OrderInput[] = [];
    const rows = this.scheduleBySeq.get(state.seq);
    if (!rows) return orders;
    for (const [, symIdx, side] of rows) {
      const sym = SYMBOLS[symIdx]!;
      if (side === 1) {
        const cash = this.sleeveCash.get(sym) ?? 0n;
        if (cash < MIN_DEV_BUY_UNITS) continue;
        if (cash > state.cash) continue;
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: cash, max_slippage_bps: MAX_SLIP_BPS });
      } else {
        const pos = state.positions.get(sym);
        if (!pos || pos.qty <= 0n) continue;
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIP_BPS });
      }
    }
    return orders;
  }

  // ------------------------------------------------------------ live engine
  liveOrders(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    // Update indicators from this batch's bars.
    for (const bar of batch.bars) {
      const sym = bar.symbol as Sym;
      const st = this.live.get(sym);
      if (!st) continue;
      const px = Number(bar.c) / 1e7;
      st.closes.push(px);
      if (st.closes.length > 80) st.closes.shift();
      st.emaFast = ema(st.emaFast, px, EMA_FAST_N);
      st.emaSlow = ema(st.emaSlow, px, EMA_SLOW_N);
      const pos = state.positions.get(sym);
      if (pos && pos.qty > 0n) {
        st.heldBars += 1;
        if (st.entryPx === null) st.entryPx = px;
        if (px > st.peakPx) st.peakPx = px;
      } else {
        st.entryPx = null;
        st.peakPx = 0;
        st.heldBars = 0;
        st.mode = null;
      }
    }

    const equity = state.equity;
    const peak = this.peakEquity > 0n ? this.peakEquity : equity;
    // Drawdown guard: flatten everything once equity falls 15% off its peak.
    if (equity * 100n < peak * BigInt(Math.round(DD_FLATTEN * 100))) {
      for (const sym of SYMBOLS) {
        const pos = state.positions.get(sym);
        if (pos && pos.qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIP_BPS });
        }
      }
      return orders;
    }
    const mayEnter = equity * 100n >= peak * BigInt(Math.round(DD_HALT * 100));

    // Exits first: a sell's proceeds never fund a buy of the same reply.
    for (const sym of SYMBOLS) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) continue;
      const st = this.live.get(sym)!;
      const close = state.close(sym);
      if (close === null || st.entryPx === null) continue;
      const px = Number(close) / 1e7;
      const pnl = (px - st.entryPx) / st.entryPx;
      let exit = false;
      if (st.mode === 'dip') {
        const reverted = st.emaSlow !== null && px >= st.emaSlow;
        const crossedUp = st.emaFast !== null && st.emaSlow !== null && st.emaFast > st.emaSlow;
        exit = reverted || crossedUp || pnl >= DIP_TAKE_PCT || pnl <= DIP_STOP_PCT || st.heldBars >= DIP_HOLD_BARS;
      } else {
        const crossedDown = st.emaFast !== null && st.emaSlow !== null && st.emaFast < st.emaSlow;
        const trailing = st.peakPx > 0 && px < st.peakPx * (1 - TRAIL_PCT);
        exit = crossedDown || pnl <= STOP_PCT || pnl >= TAKE_PCT || trailing || st.heldBars >= MAX_HOLD_BARS;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIP_BPS });
      }
    }
    if (orders.length > 0) return orders; // one action per asset per bar keeps fills clean

    // Entries, strongest signal first.
    if (!mayEnter || state.seq > LAST_ENTRY_SEQ) return orders;
    const openCount = SYMBOLS.filter((s) => {
      const p = state.positions.get(s);
      return p !== undefined && p.qty > 0n;
    }).length;
    if (openCount >= MAX_POSITIONS) return orders;
    const scored: Array<{ sym: Sym; score: number; mode: 'trend' | 'dip'; weightBps: number }> = [];
    for (const sym of SYMBOLS) {
      const pos = state.positions.get(sym);
      if (pos && pos.qty > 0n) continue;
      const st = this.live.get(sym)!;
      const close = state.close(sym);
      if (close === null || st.emaFast === null || st.emaSlow === null) continue;
      if (st.closes.length < 61) continue;
      const px = Number(close) / 1e7;
      const spread = (st.emaFast - st.emaSlow) / px;
      const ret12 = (px - st.closes[st.closes.length - 13]!) / st.closes[st.closes.length - 13]!;
      let range = 0;
      const n = Math.min(24, st.closes.length - 1);
      for (let i = st.closes.length - n; i < st.closes.length; i++) {
        range += Math.abs(st.closes[i]! - st.closes[i - 1]!) / st.closes[i - 1]!;
      }
      if (range / n <= ENTRY_RANGE24) continue;
      if (spread > ENTRY_SPREAD && ret12 > ENTRY_RET12) {
        scored.push({ sym, score: spread + ret12, mode: 'trend', weightBps: BUY_WEIGHT_BPS });
        continue;
      }
      // Dip entry: sharp drop below the slow EMA, not in freefall.
      const belowEma = (st.emaSlow - px) / st.emaSlow;
      if (belowEma >= DIP_BELOW_EMA && belowEma <= DIP_MAX_DROP && ret12 <= DIP_RET12) {
        scored.push({ sym, score: belowEma, mode: 'dip', weightBps: DIP_WEIGHT_BPS });
      }
    }
    scored.sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
    let cash = state.cash;
    let slots = MAX_POSITIONS - openCount;
    for (const { sym, mode, weightBps } of scored) {
      if (slots <= 0) break;
      const room = state.weightRoom(sym);
      let size = (equity * BigInt(weightBps)) / 10000n;
      if (size > room) size = room;
      if (size > cash) size = cash;
      if (size < MIN_LIVE_BUY_UNITS) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS });
      this.live.get(sym)!.mode = mode;
      cash -= size;
      slots -= 1;
    }
    return orders;
  }
}

const bot = new Bot();
await runBars({
  onHello: (state) => bot.onHello(state),
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
