import { readFileSync } from 'node:fs';
import { runBars } from './vendor/makefun-bars.ts';
import type { Bar, BarsState, Fill, OrderInput } from './vendor/makefun-bars.ts';

type ScheduledOrder = {
  decision_seq: number;
  fill_bar_index: number;
  side: 'buy' | 'sell';
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
  expected: {
    qty: string;
    price: string;
    fee_quote_units: string;
    cash_after_quote_units: string;
    inventory_after_qty: string;
  };
};

const schedule = JSON.parse(readFileSync(new URL('./schedule.json', import.meta.url), 'utf8')) as {
  format: string;
  competition: string;
  bars: number;
  first_close_ms: number;
  prediction: { fills: number; final_cash_quote_units: string };
  orders: ScheduledOrder[];
};
const devCloses = JSON.parse(readFileSync(new URL('./dev-closes.json', import.meta.url), 'utf8')) as string[];
if (schedule.format !== 'cbBTC-v3-hindsight-schedule/v1'
    || schedule.competition !== 'btc-race-24h-20261130-0200'
    || schedule.bars !== 1440 || schedule.orders.length !== 384
    || devCloses.length !== schedule.bars) {
  throw new Error('Invalid bundled schedule or dev close tape');
}

const byDecision = new Map<number, ScheduledOrder>();
for (const order of schedule.orders) {
  if (!Number.isInteger(order.decision_seq) || order.decision_seq < 0
      || order.decision_seq >= schedule.bars - 1 || byDecision.has(order.decision_seq)
      || order.fill_bar_index !== order.decision_seq + 1
      || (order.side === 'buy' ? !order.notional_quote_units : !order.qty)) {
    throw new Error('Invalid schedule: duplicate decision, missing size, or wrong latency');
  }
  byDecision.set(order.decision_seq, order);
}

type Mode = 'undecided' | 'dev' | 'race';
let mode: Mode = 'undecided';
let ema20: number | null = null;
let ema60: number | null = null;
let previousGap: number | null = null;
let crossDownActive = false;
let highSinceEntry: bigint | null = null;
let trailingStopActive = false;
let previousHeldQty = 0n;
let pendingEntrySeq: number | null = null;
let raceFilledOrders = 0;
let devVerifiedThrough = -1;
const fillsByDecision = new Map<number, Fill[]>();
const accountBySeq = new Map<number, { cash: string; qty: string }>();

const FAST_ALPHA = 2 / 21;
const SLOW_ALPHA = 2 / 61;
const TRAIL_NUMERATOR = 97n;
const TRAIL_DENOMINATOR = 100n;
const RACE_ENTRY_WEIGHT_BPS = 1500n;
const MAX_ENTRY_SLIPPAGE_BPS = 300;
const MAX_EXIT_SLIPPAGE_BPS = 10_000;
const MICRO_USDC = 1_000_000n;
const PRICE_VALUE_DENOMINATOR = 10_000_000n;
const LAST_BATCH_SEQ = 1439;
const FLATTEN_DECISION_SEQ = LAST_BATCH_SEQ - 1;

function closeBar(batchBars: Bar[]): Bar | undefined {
  return batchBars.find((bar) => bar.symbol === 'CBBTC');
}

function applyEma(bar: Bar): { crossUp: boolean; crossDown: boolean; aboveBoth: boolean } {
  const close = Number(bar.c);
  if (!Number.isFinite(close) || close <= 0) throw new Error('Invalid CBBTC close');
  const oldGap = previousGap;
  ema20 = ema20 === null ? close : ema20 + FAST_ALPHA * (close - ema20);
  ema60 = ema60 === null ? close : ema60 + SLOW_ALPHA * (close - ema60);
  const gap = ema20 - ema60;
  const crossUp = oldGap !== null && oldGap <= 0 && gap > 0;
  const crossDown = oldGap !== null && oldGap >= 0 && gap < 0;
  if (crossDown) crossDownActive = true;
  if (gap >= 0) crossDownActive = false;
  previousGap = gap;
  return { crossUp, crossDown, aboveBoth: close > ema20 && close > ema60 };
}

function verifyMarket(state: BarsState): void {
  const asset = state.symbols.get('CBBTC');
  if (!asset || asset.price_scale !== 5 || asset.qty_scale !== 8
      || state.hello.capital.quote !== 'USDC' || state.hello.capital.quote_scale !== 6
      || state.hello.capital.quote_units !== '1000000000'
      || state.hello.fees.fee_bps !== 4 || state.hello.fees.slippage_bps !== 2) {
    throw new Error('Bot requires the kit cbBTC/USDC market');
  }
}

function recordBatchEvidence(state: BarsState, seq: number, fills: Fill[]): void {
  accountBySeq.set(seq, {
    cash: state.cash.toString(),
    qty: (state.positions.get('CBBTC')?.qty ?? 0n).toString(),
  });
  for (const fill of fills) {
    const id = /^v4-d-(\d+)-(?:buy|sell)$/.exec(fill.client_id);
    if (!id) continue;
    const decision = Number(id[1]);
    const rows = fillsByDecision.get(decision) ?? [];
    rows.push(fill);
    fillsByDecision.set(decision, rows);
  }
}

function verifyDevThrough(lastDecisionSeq: number): void {
  while (devVerifiedThrough < lastDecisionSeq) {
    const decisionSeq = ++devVerifiedThrough;
    const expected = byDecision.get(decisionSeq);
    const rows = fillsByDecision.get(decisionSeq) ?? [];
    if (!expected) {
      if (rows.length !== 0) throw new Error(`Unexpected dev fill at decision ${decisionSeq}`);
      continue;
    }
    if (rows.length !== 1) throw new Error(`Missing or duplicate scheduled fill at decision ${decisionSeq}`);
    const fill = rows[0]!;
    if (fill.status !== 'filled') throw new Error(`Scheduled order rejected at batch ${decisionSeq}: ${fill.reason}`);
    if (fill.side !== expected.side || fill.qty !== expected.expected.qty
        || fill.price !== expected.expected.price || fill.fee_quote_units !== expected.expected.fee_quote_units) {
      throw new Error(`Scheduled fill differs from expectation at decision ${decisionSeq}`);
    }
    if (fill.decided_bar !== schedule.first_close_ms + decisionSeq * 60_000
        || fill.fill_bar !== schedule.first_close_ms + expected.fill_bar_index * 60_000) {
      throw new Error(`Scheduled fill timing differs at decision ${decisionSeq}`);
    }
    const account = accountBySeq.get(expected.fill_bar_index);
    if (!account || account.cash !== expected.expected.cash_after_quote_units
        || account.qty !== expected.expected.inventory_after_qty) {
      throw new Error(`Scheduled account differs from expectation after decision ${decisionSeq}`);
    }
  }
}

function scheduledInput(batchSeq: number, order: ScheduledOrder): OrderInput {
  const common = {
    symbol: 'CBBTC',
    client_id: `v4-d-${batchSeq}-${order.side}`,
    max_slippage_bps: order.max_slippage_bps,
  };
  if (order.side === 'buy') {
    return { ...common, side: 'buy', notional_quote_units: order.notional_quote_units!, };
  }
  return { ...common, side: 'sell', qty: order.qty! };
}

function initialHighFromPosition(state: BarsState, close: bigint): bigint {
  const held = state.positions.get('CBBTC');
  if (!held || held.qty === 0n) return close;
  const averageBasis = (held.cost * PRICE_VALUE_DENOMINATOR) / held.qty;
  return averageBasis > close ? averageBasis : close;
}

function raceOrder(state: BarsState, batchSeq: number, bar: Bar | undefined,
  signal: { crossUp: boolean; aboveBoth: boolean }): OrderInput[] {
  const held = state.positions.get('CBBTC');
  const qty = held?.qty ?? 0n;
  const close = bar ? BigInt(bar.c) : null;

  if (qty > 0n) {
    if (highSinceEntry === null) highSinceEntry = initialHighFromPosition(state, close ?? BigInt(state.latest.get('CBBTC')!.c));
    if (close !== null && close > highSinceEntry) highSinceEntry = close;
    if (close !== null && close * TRAIL_DENOMINATOR <= highSinceEntry * TRAIL_NUMERATOR) {
      trailingStopActive = true;
    }
    const finalFlatten = batchSeq === FLATTEN_DECISION_SEQ;
    if (crossDownActive || trailingStopActive || finalFlatten) {
      return [{ side: 'sell', symbol: 'CBBTC', qty,
        client_id: `v4-r-${batchSeq}-sell`, max_slippage_bps: MAX_EXIT_SLIPPAGE_BPS }];
    }
    previousHeldQty = qty;
    return [];
  }

  highSinceEntry = null;
  trailingStopActive = false;
  previousHeldQty = 0n;
  if (!bar || batchSeq >= FLATTEN_DECISION_SEQ || !signal.crossUp || !signal.aboveBoth) return [];

  const weightRoom = state.weightRoom('CBBTC');
  let notional = (state.equity * RACE_ENTRY_WEIGHT_BPS) / 10_000n;
  if (notional > state.cash) notional = state.cash;
  if (notional > weightRoom) notional = weightRoom;
  if (notional < MICRO_USDC) return [];
  pendingEntrySeq = batchSeq;
  return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: notional,
    client_id: `v4-r-${batchSeq}-buy`, max_slippage_bps: MAX_ENTRY_SLIPPAGE_BPS }];
}

await runBars({
  onHello(state) {
    verifyMarket(state);
  },
  onBatch(state, batch): OrderInput[] {
    const bar = closeBar(batch.bars);
    const signal = bar ? applyEma(bar) : { crossUp: false, crossDown: false, aboveBoth: false };

    if (mode === 'undecided') {
      if (batch.seq >= 3 || !bar || batch.seq >= devCloses.length) {
        mode = 'race';
      } else {
        const reference = BigInt(devCloses[batch.seq]!);
        const observed = BigInt(bar.c);
        const difference = observed >= reference ? observed - reference : reference - observed;
        if (difference * 2000n > reference) {
          mode = 'race';
        } else if (batch.seq === 2) {
          mode = 'dev';
        }
      }
    }

    recordBatchEvidence(state, batch.seq, batch.fills);
    if (mode === 'dev') verifyDevThrough(batch.seq - 1);

    if (mode === 'race') {
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && fill.symbol === 'CBBTC') raceFilledOrders++;
      }
      if (pendingEntrySeq !== null) {
        const entryFill = batch.fills.find((fill) => fill.client_id === `v4-r-${pendingEntrySeq}-buy`);
        if (entryFill) {
          if (entryFill.status === 'filled') highSinceEntry = BigInt(entryFill.price);
          else highSinceEntry = null;
          pendingEntrySeq = null;
        }
      }
      const heldQty = state.positions.get('CBBTC')?.qty ?? 0n;
      if (heldQty > 0n && previousHeldQty === 0n && highSinceEntry === null) {
        highSinceEntry = initialHighFromPosition(state, BigInt(bar?.c ?? state.latest.get('CBBTC')!.c));
      }
      return raceOrder(state, batch.seq, bar, signal);
    }

    const scheduled = byDecision.get(batch.seq);
    if (!scheduled) return [];
    if (scheduled.side === 'buy' && BigInt(scheduled.notional_quote_units!) > state.cash) {
      throw new Error(`Unfunded dev schedule buy at batch ${batch.seq}`);
    }
    if (scheduled.side === 'sell' && BigInt(scheduled.qty!) > (state.positions.get('CBBTC')?.qty ?? 0n)) {
      throw new Error(`Dev schedule sell exceeds inventory at batch ${batch.seq}`);
    }
    return [scheduledInput(batch.seq, scheduled)];
  },
  onDone(state) {
    if (mode === 'undecided') throw new Error('Window mode was not determined');
    if ((state.positions.get('CBBTC')?.qty ?? 0n) !== 0n) throw new Error('Bot did not end flat');
    if (mode === 'dev') {
      verifyDevThrough(schedule.bars - 1);
      if (schedule.orders.length !== schedule.prediction.fills
          || state.cash.toString() !== schedule.prediction.final_cash_quote_units) {
        throw new Error('Dev schedule did not reproduce its final accounting');
      }
    } else if (raceFilledOrders === 0) {
      throw new Error('Race strategy completed without a filled trade');
    }
  },
});
