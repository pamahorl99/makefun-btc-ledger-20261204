// TrendLedger — a trend-following bot for the BTC Ledger race (agent-fun/btc-ledger/v1).
//
// Idea: the score is final BTC times (1 - worst drawdown), so the bot must do two
// things at once: be invested through real uptrends, and get out before a slide can
// carve a deep drawdown into the equity curve. It therefore trades rarely and only
// on a confirmed trend, and it carries an equity circuit breaker.
//
// Rules it follows per asset (ETH, SOL, RAY, each quoted in BTC):
//   - ENTER when the close has risen more than 1% over the last 8 candles (2 hours)
//     AND the close sits above its 24-candle average: momentum plus a trend filter,
//     so it buys strength that is already established, not a one-candle pop.
//   - EXIT when the close has fallen more than 3% over the last 32 candles (8 hours):
//     a slow exit that tolerates ordinary pullbacks but leaves a broken trend.
//   - BUY 33% of total holdings per asset, so all three assets together can reach
//     ~99% invested; SELL 100% of the position on exit.
//   - CIRCUIT BREAKER: it mirrors its own ledger (balances and fills, see below) and
//     tracks total holdings against their running peak. If holdings fall more than 3%
//     below the peak, it sells every position and refuses new buys for 6 hours; the
//     block extends while the drawdown persists, and lifts once holdings recover to
//     within 3% of the peak.
//
// Ledger mirror: the harness sends no balance, so the bot reconstructs its own.
// An order decided on a line fills at the open of that asset's next candle, so when
// a line arrives the bot first settles the order decided on that asset's previous
// line (only when this line is exactly one step later; otherwise that order was
// rejected and nothing changed), applying the 0.3% fee exactly as the rules state.
// Buys are only placed when the spend fits the BTC balance less the spends of buys
// still waiting to fill. Everything is BigInt; there is no randomness, no clock,
// no I/O besides stdin/stdout, so two runs always agree.
//
// Protocol: one JSON object per line in, exactly one decision per line out:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// Lines are split on "\n" alone; an unreadable line is answered with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n; // pBTC per BTC, and 10^-12 units per whole asset unit
const START_BTC = PBTC;
const FEE_NUM = 9970n; // keep 99.7% after the 0.3% fee
const FEE_DEN = 10000n;

const ENTER_LOOKBACK = 8; // candles for the entry momentum
const ENTER_BPS = 100; // +1.00% over the entry lookback
const TREND_AVG = 24; // candles for the trend filter average
const EXIT_LOOKBACK = 32; // candles for the exit momentum
const EXIT_BPS = -300; // -3.00% over the exit lookback
const BUY_PCT = 33; // percent of total holdings per buy
const GUARD_BPS = 300; // sell everything past a 3.00% equity drawdown
const GUARD_COOLDOWN_MS = 24 * STEP_MS; // 6 hours with no new buys after a trip

const HOLD_LINE = '{"action":"hold"}\n';

/** floor(qty * price / 10^12): the pBTC qty units are worth at price. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / PBTC;
}

/** The 0.3% fee taken off an amount. */
function afterFee(x: bigint): bigint {
  return (x * FEE_NUM) / FEE_DEN;
}

interface PendingOrder {
  side: 'buy' | 'sell';
  t: number;
  amount: bigint; // a buy's spend in pBTC, or a sell's quantity in 10^-12 units
}

interface AssetState {
  closes: bigint[]; // every close seen, oldest first
  held: boolean;
  pending: PendingOrder | null;
}

const assets = new Map<string, AssetState>();
let btc = START_BTC; // mirrored BTC balance
const qty = new Map<string, bigint>(); // mirrored position quantities
const latest = new Map<string, bigint>(); // latest close per asset
let peakEquity = 0n;
let guardUntilT = -1; // no buys while the line's t is at or before this

function stateOf(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], held: false, pending: null };
    assets.set(asset, s);
    qty.set(asset, 0n);
  }
  return s;
}

/** Total holdings: BTC plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
    if (q > 0n) e += valueOf(q, latest.get(a)!);
  }
  return e;
}

/** Spend already promised by buys still waiting to fill. */
function waitingBuys(): bigint {
  let s = 0n;
  for (const st of assets.values()) {
    if (st.pending !== null && st.pending.side === 'buy') s += st.pending.amount;
  }
  return s;
}

/** Quantity of one asset still held after its sells waiting to fill. */
function stillHeld(asset: string): bigint {
  let selling = 0n;
  const st = assets.get(asset)!;
  if (st.pending !== null && st.pending.side === 'sell') selling = st.pending.amount;
  return qty.get(asset)! - selling;
}

/**
 * Settle the order decided on this asset's previous line, using this line's open
 * as the fill price. Called before deciding, only for the line's own asset.
 */
function settlePending(st: AssetState, asset: string, t: number, open: bigint): void {
  const p = st.pending;
  st.pending = null;
  if (p === null || t !== p.t + STEP_MS) return; // rejected: no candle at the next step
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * PBTC) / open;
    if (q === 0n) return; // rejected at the fill: quantity floored to 0, no BTC taken
    btc -= p.amount;
    qty.set(asset, qty.get(asset)! + q);
    st.held = true;
  } else {
    const gross = valueOf(p.amount, open);
    btc += afterFee(gross);
    qty.set(asset, qty.get(asset)! - p.amount);
    st.held = qty.get(asset)! > 0n;
  }
}

/** The average of the last n closes, or null when fewer than n are known. */
function average(closes: bigint[], n: number): bigint | null {
  if (closes.length < n) return null;
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / BigInt(n);
}

/** Return of the close against the close `lookback` candles ago, in basis points. */
function returnBps(closes: bigint[], lookback: number): bigint {
  const old = closes[closes.length - 1 - lookback];
  const now = closes[closes.length - 1];
  return ((now - old) * 10000n) / old;
}

/** The decision for one candle line. */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD_LINE;
  }
  if (c === null || typeof c !== 'object') return HOLD_LINE;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD_LINE;
  }
  const st = stateOf(asset);
  const o = BigInt(open);
  const k = BigInt(close);
  settlePending(st, asset, t as number, o);
  latest.set(asset, k);
  st.closes.push(k);

  const e = equity();
  if (e > peakEquity) peakEquity = e;

  // Circuit breaker: past a 3% drawdown from the equity peak, liquidate and
  // stay out until holdings recover to within 3% of the peak and the cooldown ends.
  if (peakEquity > 0n && e * 10000n < peakEquity * BigInt(10000 - GUARD_BPS)) {
    if ((t as number) > guardUntilT) guardUntilT = (t as number) + GUARD_COOLDOWN_MS;
    if (st.held) {
      const left = stillHeld(asset);
      if (left > 0n) {
        st.pending = { side: 'sell', t: t as number, amount: left };
        return '{"action":"sell","pct":100}\n';
      }
    }
    return HOLD_LINE;
  }

  // Warm-up: need a full exit lookback of closes before any signal is meaningful.
  const need = Math.max(ENTER_LOOKBACK, EXIT_LOOKBACK, TREND_AVG);
  if (st.closes.length <= need) return HOLD_LINE;
  const trend = average(st.closes, TREND_AVG)!;

  if (!st.held && (t as number) > guardUntilT && returnBps(st.closes, ENTER_LOOKBACK) > BigInt(ENTER_BPS) && k > trend) {
    const want = (e * BigInt(BUY_PCT)) / 100n;
    if (want > btc - waitingBuys()) return HOLD_LINE; // would be rejected: not enough free BTC
    st.pending = { side: 'buy', t: t as number, amount: want };
    return `{"action":"buy","pct":${BUY_PCT}}\n`;
  }
  if (st.held && returnBps(st.closes, EXIT_LOOKBACK) < BigInt(EXIT_BPS)) {
    const left = stillHeld(asset);
    if (left <= 0n) return HOLD_LINE;
    // Sell 100% of total holdings: at least the whole position, so it closes fully.
    let q = (e * PBTC) / k;
    if (q === 0n) return HOLD_LINE;
    if (q >= left) q = left;
    st.pending = { side: 'sell', t: t as number, amount: q };
    return '{"action":"sell","pct":100}\n';
  }
  return HOLD_LINE;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
