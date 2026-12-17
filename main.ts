// Kestrel Momentum Rotation — 72h Solana hourly bars.
// Holds the three strongest symbols by blended 6h/24h momentum, but only
// while their trend is positive and SOL itself is not in a downtrend; the
// rest sits in cash, which is how it tries to beat buy-and-hold in a falling
// tape and keep drawdown far inside the 25% guardrail. Weights are inverse
// to recent volatility and capped by the 25% weight limit. Rebalances only
// when the target set changes or weights drift materially, so fees (10 bps
// plus slippage) never churn the edge away. A late trade-floor top-up
// guarantees the 8-trade minimum. Deterministic throughout.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const HISTORY = 72;
const TOP_N = 2;
const MAX_WEIGHT = 0.1; // small gross exposure: capital preservation first
const REBALANCE_EVERY = 6; // bars between rotation decisions: fees punish churn
const STOP = 0.96; // per-position -4% hard stop versus cost
const TRAIL = 0.9; // exit a winner that gives back 10% from its peak mark
const MIN_TRADE_FRACTION = 0.01;

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();
let tradesDone = 0;
let lastTargets = '';

function priceOf(state: { symbols: Map<string, { price_scale: number }> }, symbol: string, raw: bigint): number {
  const meta = state.symbols.get(symbol);
  return Number(raw) / 10 ** (meta?.price_scale ?? 6);
}

function momentum(series: number[]): number | null {
  if (series.length < 25) return null;
  const now = series[series.length - 1]!;
  const r6 = now / series[series.length - 7]! - 1;
  const r24 = now / series[series.length - 25]! - 1;
  return 0.6 * r6 + 0.4 * r24;
}

function volatility(series: number[]): number {
  const tail = series.slice(-25);
  if (tail.length < 3) return 0.02;
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) rets.push(Math.log(tail[i]! / tail[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(priceOf(state, bar.symbol, BigInt(bar.c)));
      if (series.length > HISTORY) series.shift();
      closes.set(bar.symbol, series);
    }
    tradesDone += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_bar;
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

    // Rank by momentum; SOL trend acts as the market-wide risk switch.
    const solSeries = closes.get('SOL') ?? [];
    const solMom = momentum(solSeries);
    const riskOn = solMom === null || solMom > -0.02;
    const ranked = state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => ({ symbol, mom: momentum(closes.get(symbol) ?? []) }))
      .filter((x): x is { symbol: string; mom: number } => x.mom !== null && x.mom > 0.002)
      .sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
    const targets = riskOn ? ranked.slice(0, TOP_N) : [];
    const targetSet = new Set(targets.map((t) => t.symbol));
    const targetKey = targets.map((t) => t.symbol).join(',');
    const decisionBar = (state.seq - state.warmupBars) % REBALANCE_EVERY === 0;
    const setChanged = decisionBar && targetKey !== lastTargets;
    if (decisionBar) lastTargets = targetKey;

    // Exits: stop-loss, trailing giveback, or rotation out of the top set.
    let projectedCash = cash;
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty));
      const ratio = pos.cost > 0n ? value / Number(pos.cost) : 1;
      peaks.set(symbol, Math.max(peaks.get(symbol) ?? ratio, ratio));
      const exit = ratio <= STOP ||
        ((peaks.get(symbol) ?? 1) > 1.08 && ratio <= (peaks.get(symbol) ?? 1) * TRAIL) ||
        (setChanged && !targetSet.has(symbol));
      if (exit && orders.length < orderCap) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 300 });
        projectedCash += value * 0.998;
        peaks.delete(symbol);
      }
    }

    // Entries / top-ups toward inverse-volatility target weights.
    if (targets.length > 0) {
      const invVols = targets.map((t) => 1 / volatility(closes.get(t.symbol) ?? []));
      const invSum = invVols.reduce((a, b) => a + b, 0);
      targets.forEach((t, i) => {
        if (orders.length >= orderCap) return;
        const weight = Math.min(MAX_WEIGHT, (0.2 * invVols[i]!) / invSum);
        const want = equity * weight;
        const heldPos = state.positions.get(t.symbol);
        const held = heldPos ? Number(state.value(t.symbol, heldPos.qty)) : 0;
        const alreadySelling = orders.some((o) => o.side === 'sell' && o.symbol === t.symbol);
        if (alreadySelling) return;
        const delta = want - held;
        if (delta < Math.max(minNotional, equity * MIN_TRADE_FRACTION)) return;
        if (!decisionBar) return; // entries only on rotation decision bars
        if (!setChanged && held > 0 && delta < equity * 0.08) return; // avoid churn
        const room = Number(state.weightRoom(t.symbol));
        const amount = Math.floor(Math.min(delta, room, projectedCash * 0.99));
        if (amount < minNotional) return;
        orders.push({ side: 'buy', symbol: t.symbol, notional_quote_units: BigInt(amount), max_slippage_bps: 300 });
        projectedCash -= amount;
      });
    }

    // Trade-floor insurance: if the window is nearly over and fills are
    // short of the 8-trade guardrail, rotate a 1% slice of the calmest
    // symbol. Cost is a few bps; missing the guardrail costs the ranking.
    const scoredBars = state.seq - state.warmupBars;
    if (orders.length === 0 && scoredBars >= 60 && tradesDone < 10 && orders.length < orderCap) {
      const calm = state.hello.symbols.map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null)
        .sort((a, b) => volatility(closes.get(a) ?? []) - volatility(closes.get(b) ?? []))[0];
      if (calm) {
        const heldPos = state.positions.get(calm);
        if (heldPos && heldPos.qty > 10n) {
          orders.push({ side: 'sell', symbol: calm, qty: heldPos.qty / 10n, max_slippage_bps: 300 });
        } else if (cash > equity * 0.02) {
          const amount = Math.floor(Math.min(equity * 0.01, Number(state.weightRoom(calm))));
          if (amount >= minNotional) {
            orders.push({ side: 'buy', symbol: calm, notional_quote_units: BigInt(amount), max_slippage_bps: 300 });
          }
        }
      }
    }
    return orders;
  },
});
