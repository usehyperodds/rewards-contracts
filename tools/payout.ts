/**
 * The $ODDS weekly payout (ops/token/PAYOUT.md): the card a week's lines are posted on, the EIP-712
 * message a holder signs, holdings read from Transfer events, the scoring, the boosts for holding
 * streaks and trading on Hyperodds, the split, each wallet's ceiling and the order the ETH is sent
 * in. Pure: no network and no floats in anything that decides money, so the server and anyone
 * re-running the week from public data get the same digits.
 */
import { brierUnits } from "./brier";

export const PAYOUT_DOMAIN = { name: "Hyperodds Weekly Payout", version: "1" } as const;

export const PAYOUT_TYPES = {
  PayoutLines: [
    { name: "holder", type: "address" },
    { name: "week", type: "string" },
    { name: "lines", type: "PayoutLine[]" },
    { name: "time", type: "uint64" },
    { name: "nonce", type: "uint64" },
  ],
  /**
   * Each line names its market (the title) and the side its probability is for (side 0's label), so
   * the wallet shows what is being signed, and Hyperodds refuses a line whose names aren't the card's.
   */
  PayoutLine: [
    { name: "outcome", type: "uint32" },
    { name: "market", type: "string" },
    { name: "side", type: "string" },
    { name: "probabilityBps", type: "uint16" },
  ],
} as const;

/** A line is a probability from 1% to 99%. */
export const LINE_MIN_BPS = 100;
export const LINE_MAX_BPS = 9900;
/** At most this many markets from one category on a card. */
export const CARD_PER_CATEGORY = 3;
/** The payout's share of the creator fee accrued from graduation, in basis points. */
export const PAYOUT_SHARE_BPS = 5000;
/** Fewer qualifying wallets than this and nothing is paid: the whole pool stays in the holder reserve. */
export const MIN_QUALIFYING = 3;
/** The week whose rules changed while its card was open, and the day they did (UTC). */
export const RULES_CHANGED = { week: "2026-11-30", on: "2026-12-03" } as const;
/** A boost of 1.0 in the units `capShares` takes: streak bps × use bps. */
export const BOOST_ONE = 100_000_000n;
/**
 * Bumped whenever the scoring or what is paid changes, so a published week names the method it used.
 * v3: holders are paid in ETH, and the fee's $ODDS part stays in the Safe.
 */
export const PAYOUT_METHOD = "payout-v3";

const DAY_MS = 24 * 3600_000;
export const WEEK_MS = 7 * DAY_MS;

export interface PayoutLineEntry {
  outcome: number;
  probabilityBps: number;
}

/** A line as signed: the entry and the market's names. */
export interface SignedLineEntry extends PayoutLineEntry {
  market: string;
  side: string;
}

export interface PayoutLinesMessage {
  holder: string;
  week: string;
  lines: SignedLineEntry[];
  time: number;
  nonce: string;
}

/** The typed data a wallet signs, uint64 fields as bigint (viem's and wagmi's signTypedData take it as is). */
export function payoutTypedData(m: PayoutLinesMessage) {
  return {
    domain: PAYOUT_DOMAIN,
    types: PAYOUT_TYPES,
    primaryType: "PayoutLines" as const,
    message: {
      holder: m.holder,
      week: m.week,
      lines: m.lines.map((l) => ({
        outcome: l.outcome,
        market: l.market,
        side: l.side,
        probabilityBps: l.probabilityBps,
      })),
      time: BigInt(m.time),
      nonce: BigInt(m.nonce),
    },
  };
}

/** The Monday 00:00 UTC a moment's week starts on, as YYYY-MM-DD. */
export function weekOf(ms: number): string {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day))
    .toISOString()
    .slice(0, 10);
}

/** Null unless `week` is a Monday written YYYY-MM-DD. */
export function weekStartMs(week: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) return null;
  const ms = Date.parse(`${week}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== week) return null;
  return new Date(ms).getUTCDay() === 1 ? ms : null;
}

/** The week after `week`. */
export function nextWeek(week: string): string {
  const start = weekStartMs(week);
  if (start === null) throw new RangeError(`not a week: ${week}`);
  return weekOf(start + WEEK_MS);
}

/** The first card's week: the first Monday 00:00 UTC after graduation. */
export function firstWeekAfter(graduatedAt: number): string {
  return nextWeek(weekOf(graduatedAt));
}

export interface CardCandidate {
  outcome: number;
  category: string;
  volume24h: number;
  /** The market's cutoff and close (an hour before it), ms. */
  cutoff: number;
  close: number;
}

export interface CardOptions {
  size: number;
  perCategory?: number;
  /** At most this many markets whose cutoff falls on one UTC day. */
  perDay?: number;
  /** A market's lines must close at least this long after publication, ms. */
  minLeadMs?: number;
}

/**
 * The week's card: the most traded eligible markets whose cutoff falls in the week and whose lines
 * close at least `minLeadMs` after publication, at most `perCategory` from one category and `perDay`
 * from one UTC day, so the card runs through the week. Fewer eligible markets make a smaller card.
 * Ties on volume go to the lower outcome id, so the same inputs always pick the same card.
 * Eligibility (listed, no touch market, no fallback book, a fixed cutoff) is the caller's, as the
 * forecast record decides it.
 */
export function selectCard(
  candidates: readonly CardCandidate[],
  week: string,
  publishedAt: number,
  opts: CardOptions,
): CardCandidate[] {
  const start = weekStartMs(week);
  if (start === null) throw new RangeError(`not a week: ${week}`);
  const perCategory = opts.perCategory ?? CARD_PER_CATEGORY;
  const perDay = opts.perDay ?? Number.POSITIVE_INFINITY;
  const opensBy = publishedAt + (opts.minLeadMs ?? 0);
  const inWeek = candidates
    .filter(
      (c) => c.cutoff >= start && c.cutoff < start + WEEK_MS && c.close > publishedAt && c.close >= opensBy,
    )
    .sort((a, b) => b.volume24h - a.volume24h || a.outcome - b.outcome);
  const card: CardCandidate[] = [];
  const byCategory = new Map<string, number>();
  const byDay = new Map<number, number>();
  for (const c of inWeek) {
    if (card.length >= opts.size) break;
    const day = Math.floor(c.cutoff / DAY_MS);
    const inCategory = byCategory.get(c.category) ?? 0;
    const onDay = byDay.get(day) ?? 0;
    if (inCategory >= perCategory || onDay >= perDay) continue;
    byCategory.set(c.category, inCategory + 1);
    byDay.set(day, onDay + 1);
    card.push(c);
  }
  return card;
}

export interface TransferRow {
  block: number;
  logIndex: number;
  from: string;
  to: string;
  value: bigint;
}

const byPosition = (a: TransferRow, b: TransferRow) => a.block - b.block || a.logIndex - b.logIndex;

/**
 * The wallet's lowest balance from the end of `fromBlock` to the end of `toBlock`: its balance after
 * every transfer through `fromBlock`, then after each transfer in or out of it up to `toBlock`.
 */
export function lowestBalance(
  transfers: readonly TransferRow[],
  wallet: string,
  fromBlock: number,
  toBlock: number,
): bigint {
  const w = wallet.toLowerCase();
  const own = transfers
    .filter((t) => t.block <= toBlock && (t.from.toLowerCase() === w || t.to.toLowerCase() === w))
    .sort(byPosition);
  let balance = 0n;
  let lowest: bigint | null = null;
  for (const t of own) {
    if (t.block > fromBlock && lowest === null) lowest = balance;
    if (t.from.toLowerCase() === w) balance -= t.value;
    if (t.to.toLowerCase() === w) balance += t.value;
    if (lowest !== null && balance < lowest) lowest = balance;
  }
  const low = lowest ?? balance;
  return low < 0n ? 0n : low;
}

/** The wallet's balance at the end of `block`. */
export function balanceAt(transfers: readonly TransferRow[], wallet: string, block: number): bigint {
  const w = wallet.toLowerCase();
  let balance = 0n;
  for (const t of transfers) {
    if (t.block > block) continue;
    if (t.from.toLowerCase() === w) balance -= t.value;
    if (t.to.toLowerCase() === w) balance += t.value;
  }
  return balance < 0n ? 0n : balance;
}

/** A card market as scoring reads it. A null close price or a result other than 0 or 1 leaves the card. */
export interface CardResult {
  outcome: number;
  closeBps: number | null;
  outcomeBps: number | null;
}

export interface HolderLines {
  holder: string;
  /** Lowest balance over the card, in the token's smallest unit. */
  holding: bigint;
  /** The counted line per outcome. */
  lines: ReadonlyMap<number, number>;
  /** The holding streak and trading boosts in basis points; 10000 (×1.0) when absent. */
  streakBps?: number;
  useBps?: number;
}

export type Tier = "top" | "middle" | "bottom";

export interface ScoredHolder {
  holder: string;
  holding: bigint;
  /** Lines on markets that stayed on the card. */
  lineCount: number;
  /** Sum of per-market skill, in 10⁻⁸ units; the weekly skill is this over `scoredMarkets`. */
  skillUnits: number;
  qualifies: boolean;
  /** Why it doesn't, when it doesn't. */
  reason: "excluded" | "holding" | "lines" | null;
  tier: Tier | null;
  streakBps: number;
  useBps: number;
  /** holding × tier × streak × use (each in bps), the share's weight; 0 when it doesn't qualify. */
  weight: bigint;
}

export interface WeekScore {
  method: typeof PAYOUT_METHOD;
  /** Markets that stayed on the card: a close price and a result of 0 or 1. */
  scoredMarkets: number[];
  minLines: number;
  holders: ScoredHolder[];
  qualifying: number;
  /** Fewer than MIN_QUALIFYING qualifying wallets: nothing is paid. */
  rolled: boolean;
}

export interface ScoreOptions {
  minHolding: bigint;
  /** Top, middle and bottom third multipliers in basis points. */
  tiersBps: readonly [number, number, number];
  excluded?: ReadonlySet<string>;
}

/** Skill on one market in 10⁻⁸ units: (c − o)² − (p − o)², above zero when the line beat the close. */
export function skillUnits(lineBps: number, closeBps: number, outcomeBps: number): number {
  return brierUnits(closeBps, outcomeBps) - brierUnits(lineBps, outcomeBps);
}

/** Thirds by rank: top while 3·rank < n, middle while 3·rank < 2n, bottom after. */
export function tierOf(rank: number, n: number): Tier {
  if (3 * rank < n) return "top";
  if (3 * rank < 2 * n) return "middle";
  return "bottom";
}

export function scoreWeek(
  card: readonly CardResult[],
  holders: readonly HolderLines[],
  o: ScoreOptions,
): WeekScore {
  const scored = card.filter(
    (c) => c.closeBps !== null && (c.outcomeBps === 0 || c.outcomeBps === 10_000),
  ) as { outcome: number; closeBps: number; outcomeBps: number }[];
  const n = scored.length;
  const minLines = Math.ceil(n / 2);
  const rows: ScoredHolder[] = holders.map((h) => {
    let lineCount = 0;
    let units = 0;
    for (const c of scored) {
      const p = h.lines.get(c.outcome);
      if (p === undefined) continue;
      lineCount++;
      units += skillUnits(p, c.closeBps, c.outcomeBps);
    }
    const reason = o.excluded?.has(h.holder.toLowerCase())
      ? "excluded"
      : h.holding < o.minHolding
        ? "holding"
        : n === 0 || lineCount < minLines
          ? "lines"
          : null;
    return {
      holder: h.holder.toLowerCase(),
      holding: h.holding,
      lineCount,
      skillUnits: units,
      qualifies: reason === null,
      reason,
      tier: null,
      streakBps: h.streakBps ?? 10_000,
      useBps: h.useBps ?? 10_000,
      weight: 0n,
    };
  });
  const ranked = rows
    .filter((r) => r.qualifies)
    .sort((a, b) => b.skillUnits - a.skillUnits || (a.holder < b.holder ? -1 : 1));
  const q = ranked.length;
  const multiplier = { top: o.tiersBps[0], middle: o.tiersBps[1], bottom: o.tiersBps[2] };
  let groupStart = 0;
  for (let i = 0; i < q; i++) {
    const r = ranked[i] as ScoredHolder;
    // Wallets tied on skill take the tier of the best rank among them.
    if (i > 0 && (ranked[i - 1] as ScoredHolder).skillUnits !== r.skillUnits) groupStart = i;
    r.tier = tierOf(groupStart, q);
    r.weight = r.holding * BigInt(multiplier[r.tier]) * BigInt(r.streakBps) * BigInt(r.useBps);
  }
  const rolled = q < MIN_QUALIFYING;
  if (rolled) for (const r of ranked) r.weight = 0n;
  const order = new Map(ranked.map((r, i) => [r.holder, i]));
  rows.sort(
    (a, b) => (order.get(a.holder) ?? q) - (order.get(b.holder) ?? q) || (a.holder < b.holder ? -1 : 1),
  );
  return {
    method: PAYOUT_METHOD,
    scoredMarkets: scored.map((c) => c.outcome),
    minLines,
    holders: rows,
    qualifying: q,
    rolled,
  };
}

/** The weekly skill as published: skill units over the scored markets, to 6 decimals. */
export function weeklySkill(units: number, scoredMarkets: number): number | null {
  if (scoredMarkets === 0) return null;
  return Math.round((units / scoredMarkets / 1e8) * 1e6) / 1e6;
}

/**
 * `total` split in proportion to `weights`, each share rounded down. What rounding leaves is returned
 * as `remainder`, never handed to anyone.
 */
export function allocate(
  total: bigint,
  weights: readonly bigint[],
): { amounts: bigint[]; remainder: bigint } {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum === 0n || total <= 0n)
    return { amounts: weights.map(() => 0n), remainder: total > 0n ? total : 0n };
  const amounts = weights.map((w) => (total * w) / sum);
  return { amounts, remainder: total - amounts.reduce((a, b) => a + b, 0n) };
}

/**
 * A published price as an exact fraction: the shortest decimal that reads back as the same number,
 * which is how the week's JSON prints it, so anyone recomputing the caps from the API gets the same
 * wei.
 */
export function priceFraction(x: number): { num: bigint; den: bigint } {
  const m = Number.isFinite(x) && x > 0 ? /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x)) : null;
  if (!m) throw new RangeError(`no price to value a holding at: ${x}`);
  const frac = m[2] ?? "";
  const exp = Number(m[3] ?? 0) - frac.length;
  const digits = BigInt((m[1] as string) + frac);
  return exp >= 0 ? { num: digits * 10n ** BigInt(exp), den: 1n } : { num: digits, den: 10n ** BigInt(-exp) };
}

/**
 * Consecutive card weeks, newest first, in which the wallet held at least that week's minimum: its
 * lowest balance over the week's window, as a holding is read. The first week it didn't ends it.
 */
export function streakWeeks(
  transfers: readonly TransferRow[],
  wallet: string,
  weeks: readonly { fromBlock: number; toBlock: number; minHolding: bigint }[],
): number {
  let n = 0;
  for (const w of weeks) {
    if (lowestBalance(transfers, wallet, w.fromBlock, w.toBlock) < w.minHolding) break;
    n++;
  }
  return n;
}

/** The holding streak boost: 1.0 plus `stepBps` per week of the streak, at most `maxBps`. */
export function streakBoost(weeks: number, stepBps: number, maxBps: number): number {
  return Math.max(10_000, Math.min(maxBps, 10_000 + weeks * stepBps));
}

/** The use boost for a week's trading volume through Hyperodds: the highest step it reaches. */
export function useBoost(volumeUsd: number, steps: readonly { usd: number; bps: number }[]): number {
  let bps = 10_000;
  for (const s of steps) if (volumeUsd >= s.usd && s.bps > bps) bps = s.bps;
  return bps;
}

/** A wallet's notional through Hyperodds in [from, to): px × sz of each fill that is its own. */
export function volumeOf(
  fills: readonly { user: string; time: number; px: number; sz: number }[],
  wallet: string,
  from: number,
  to: number,
): number {
  const w = wallet.toLowerCase();
  let usd = 0;
  for (const f of fills) if (f.user.toLowerCase() === w && f.time >= from && f.time < to) usd += f.px * f.sz;
  return Math.round(usd * 100) / 100;
}

export interface CappedShare {
  /** The proportional share, rounded down, before the ceiling. */
  uncapped: bigint;
  /** What the wallet is paid, in ETH. */
  eth: bigint;
  /** Whether its ceiling cut the share. */
  capped: boolean;
}

export interface CappedPayout {
  shares: CappedShare[];
  /** The holders' total. */
  eth: bigint;
  /** Everything not paid to holders: what the ceilings hold back and the rounding. */
  remainder: bigint;
}

/**
 * Each wallet's ETH from the week's pool in proportion to its weight, then held to its ceiling:
 * `holdingBps` of its own holding's value at the week's price, times its boost (streak bps × use
 * bps, BOOST_ONE for none). What a ceiling holds back is never handed to another wallet.
 */
export function capShares(
  pool: bigint,
  wallets: readonly { weight: bigint; holding: bigint; boost?: bigint }[],
  o: { tokenEth: number; holdingBps: number },
): CappedPayout {
  if (!Number.isInteger(o.holdingBps) || o.holdingBps < 1 || o.holdingBps > 10_000)
    throw new RangeError("the ceiling must be a whole number of basis points from 1 to 10000");
  const { num, den } = priceFraction(o.tokenEth);
  const uncapped = allocate(
    pool,
    wallets.map((w) => w.weight),
  ).amounts;
  const shares = wallets.map((w, i): CappedShare => {
    const share = uncapped[i] as bigint;
    // The ceiling in ETH wei, rounded down: holding × price × bps × boost, divided once.
    const ceiling =
      (w.holding * num * BigInt(o.holdingBps) * (w.boost ?? BOOST_ONE)) / (den * 10_000n * BOOST_ONE);
    return share <= ceiling
      ? { uncapped: share, eth: share, capped: false }
      : { uncapped: share, eth: ceiling, capped: true };
  });
  const paid = shares.reduce((a, s) => a + s.eth, 0n);
  return { shares, eth: paid, remainder: pool - paid };
}

/** One transfer of a week's payout: a wallet and the ETH it is sent. */
export interface PlannedTransfer {
  holder: string;
  amount: bigint;
}

/**
 * The transfers the week's payout can make now, in the published order, from what each wallet is
 * owed and has been paid so far: each wallet is sent what it is still owed, or what the allowance
 * has left. Once the allowance runs out the rest waits for its next reset, still in that order.
 */
export function payPlan(
  dues: readonly { holder: string; due: bigint; paid: bigint }[],
  allowance: bigint,
): { transfers: PlannedTransfer[]; unpaid: bigint } {
  let left = allowance > 0n ? allowance : 0n;
  const transfers: PlannedTransfer[] = [];
  let unpaid = 0n;
  for (const d of dues) {
    const owed = d.due > d.paid ? d.due - d.paid : 0n;
    const amount = owed < left ? owed : left;
    if (amount > 0n) transfers.push({ holder: d.holder, amount });
    left -= amount;
    unpaid += owed - amount;
  }
  return { transfers, unpaid };
}

export interface FeeEvent {
  block: number;
  logIndex: number;
  kind: "tax" | "graduated" | "claimed";
  /** The fee's currency: the zero address for ETH, the token's address for $ODDS. */
  currency: string;
  /** Who the hook charged it to: the creator fee's recipient at the time. */
  recipient?: string;
  amount: bigint;
}

export interface Position {
  block: number;
  logIndex: number;
}

const after = (e: Position, p: Position) =>
  e.block > p.block || (e.block === p.block && e.logIndex > p.logIndex);
const notAfter = (e: Position, p: Position) => !after(e, p);

/**
 * The payout's share of the creator fee charged after `from` and up to and including `until`, per
 * currency: the hook's own CreatorTaxCharged events, so the figure is exact and anyone can recompute
 * it from the chain. With `recipient`, only what was charged to that address.
 */
export function payoutAccrual(
  events: readonly FeeEvent[],
  from: Position,
  until: Position,
  token: string,
  shareBps = PAYOUT_SHARE_BPS,
  recipient?: string,
): { eth: bigint; token: bigint; feeEth: bigint; feeToken: bigint } {
  let feeEth = 0n;
  let feeToken = 0n;
  const t = token.toLowerCase();
  const to = recipient?.toLowerCase();
  for (const e of events) {
    if (e.kind !== "tax" || !after(e, from) || !notAfter(e, until)) continue;
    if (to !== undefined && e.recipient?.toLowerCase() !== to) continue;
    const c = e.currency.toLowerCase();
    if (c === "0x0000000000000000000000000000000000000000") feeEth += e.amount;
    else if (c === t) feeToken += e.amount;
  }
  const share = BigInt(shareBps);
  return { eth: (feeEth * share) / 10_000n, token: (feeToken * share) / 10_000n, feeEth, feeToken };
}

/** The holders' line: the holding-weighted mean of the lines, in basis points; null with no holding. */
export function holdersLine(lines: readonly { holding: bigint; probabilityBps: number }[]): number | null {
  let weight = 0n;
  let sum = 0n;
  for (const l of lines) {
    if (l.holding <= 0n) continue;
    weight += l.holding;
    sum += l.holding * BigInt(l.probabilityBps);
  }
  if (weight === 0n) return null;
  return Number((sum * 2n + weight) / (2n * weight));
}

/** Of one holder's accepted lines on an outcome, the one that counts: the latest signed, ties to the higher id. */
export function countedLine<L extends { time: number; id: number }>(lines: readonly L[]): L | null {
  let best: L | null = null;
  for (const l of lines)
    if (!best || l.time > best.time || (l.time === best.time && l.id > best.id)) best = l;
  return best;
}

/** The window a week's entry minimum is priced over: the seven days before its card publishes. */
export const PRICE_WINDOW_MS = WEEK_MS;
/** The window used instead when the seven days hold too few swaps to price. */
export const FALLBACK_PRICE_MS = DAY_MS;
/**
 * Fewer swaps than this in the seven days and the week is priced over the last day instead. Under
 * about three trades a day, a single trade sets the price for most of a day, so a handful of trades
 * could steer the week's bar; the last day's price is at least current.
 */
export const MIN_PRICE_SWAPS = 24;

/** The pool's price after a swap: ETH for one whole token. */
export interface PricePoint {
  at: number;
  ethPerToken: number;
}

/**
 * The time-weighted average of the pool's price over [from, to): each price counts for as long as
 * it stood, from its swap to the next one. The average is taken in log space, as Uniswap's own
 * oracle averages ticks, so a spike moves it by its share of the window rather than by its size.
 * The price standing at `from` is the last swap at or before it; with none, the window starts at
 * the first swap in it. Null when no swap comes before `to`.
 */
export function timeWeightedPrice(points: readonly PricePoint[], from: number, to: number): number | null {
  const sorted = points
    .filter((p) => p.at < to && Number.isFinite(p.ethPerToken) && p.ethPerToken > 0)
    .sort((a, b) => a.at - b.at);
  const first = sorted[0];
  if (!first) return null;
  let standing: PricePoint | null = null;
  for (const p of sorted) if (p.at <= from) standing = p;
  const start = standing ? from : first.at;
  let price = (standing ?? first).ethPerToken;
  let t = start;
  let sum = 0;
  for (const p of sorted) {
    if (p.at <= start) continue;
    sum += Math.log(price) * (p.at - t);
    t = p.at;
    price = p.ethPerToken;
  }
  sum += Math.log(price) * (to - t);
  return to > start ? Math.exp(sum / (to - start)) : price;
}

/** ETH for one whole token from a Uniswap v4 sqrtPriceX96, for a pool with native ETH as currency0. */
export function ethPerTokenOf(sqrtPriceX96: bigint): number {
  const r = Number(sqrtPriceX96) / 2 ** 96;
  return 1 / (r * r);
}

/** The mean close of the candles that opened in [from, to) and closed by `to`; null with none. */
export function meanClose(
  candles: readonly { t: number; T: number; c: number }[],
  from: number,
  to: number,
): number | null {
  const closes = candles.filter((k) => k.t >= from && k.t < to && k.T <= to && k.c > 0).map((k) => k.c);
  return closes.length === 0 ? null : closes.reduce((a, b) => a + b, 0) / closes.length;
}

/**
 * The week's entry minimum in token wei: `usd` at the averaged price, rounded up to whole tokens
 * (after trimming float noise, so $100 at exactly $0.1 a token is 1,000, not 1,001).
 */
export function minHoldingWei(usd: number, ethPerToken: number, usdPerEth: number): bigint {
  const tokens = usd / (ethPerToken * usdPerEth);
  if (!Number.isFinite(tokens) || tokens <= 0) throw new RangeError("no price for the entry minimum");
  return BigInt(Math.ceil(Number(tokens.toFixed(6)))) * 10n ** 18n;
}
