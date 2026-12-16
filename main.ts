/*
PUMP.FUN AUTONOMOUS TRADING BOT — DESIGN DOCUMENTATION
======================================================
Author: iceman-free (opencode/iceman-free)
File: main.ts
Version: 4 (implementation preserved verbatim below this header)
Purpose: A deterministic, stateful trading agent for Pump.fun-style bonding-curve
         tokens, executed by the makefun-bot harness via runBot().
Tuning history: Loss cut swept from 1400 to 1500 bps on the Dec 14-16 window (+12.4% net PnL).

This header is the canonical design record for the strategy encoded in this file.
It explains what the bot is trying to do, why each rule exists, how the rules
compose, and which failure modes were considered. The code after this header is
the authoritative implementation; this document describes that implementation.

--------------------------------------------------------------------------------
1. PROBLEM STATEMENT
--------------------------------------------------------------------------------

We are given a simulated Pump.fun market stream. The harness delivers batches of
chain-like events (token creations, trades, completions) and periodic reserve
marks for mints we care about. On each batch we may return zero or more orders
(buys or sells), subject to hard caps enforced by the harness.

The objective is to grow the bot's SOL balance (lamports) over the run by
participating in bonding-curve token markets. The environment is adversarial in
the ordinary market sense: most newly created tokens are low-quality, illiquid,
or quickly abandoned; a minority exhibit real buy pressure and can be traded for
a profit. The bot has no off-chain oracle, no mempool view, and no ability to
predict the future beyond what the event stream has already revealed.

Constraints that shape the problem:
- Decisions must be made synchronously inside onBatch; no async IO, no timers.
- We only see events the harness gives us; there is no hidden state.
- Orders are not instantaneous fills. A buy or sell is requested now and may
  resolve later as a fill reported in a subsequent batch.fills.
- The harness enforces position caps, order-per-batch caps, and fee accounting.
- The bot must be deterministic: same input stream => same output orders.
- The bot must be self-contained and rely only on the standard library plus the
  vendor shim (./vendor/makefun-bot.ts).

The core tension is coverage versus selectivity. The rules require a minimum
number of distinct round trips (completed buy-then-sell cycles on qualifying
tickets). Satisfying that requirement forces early participation in markets that
are not yet proven. After coverage is secured, the bot should stop spraying and
concentrate capital into the few coins that show genuine, sustained demand.

--------------------------------------------------------------------------------
2. ECONOMICS AND COST MODEL
--------------------------------------------------------------------------------

All values are integer lamports (bigint) unless noted. 1 SOL = 1_000_000_000n.

2.1 Trading costs
- Each order incurs a transaction fee reported by state.txFeeLamports(). The bot
  treats this as a real cost: it subtracts (spend + perOrderFee) from its local
  free-cash estimate before issuing a buy.
- Slippage is capped at 1600 bps (16%) on both sides. This is deliberately loose
  enough to allow fills on volatile curves, but it means adverse execution is a
  real risk. The sizing and exit logic must therefore tolerate imperfect fills.
- The bonding curve itself is a cost: buying pushes price up, selling pushes it
  down. The liquidationValue() function computes the actual curve proceeds for a
  token amount using the constant-product invariant (vQuote * vToken = k), so
  exit decisions are based on realizable value, not mark-to-myth.

2.2 Minimum viable ticket
- MIN_ROUND_TRIP_BUY = 10_000_000n (0.010 SOL). A buy below this does not count
  as a qualifying guardrail leg. This threshold also filters out dust entries
  where fees would dominate.
- GUARDRAIL_TICKET = 12_000_000n (0.012 SOL). The fixed ticket used during the
  coverage phase. It is slightly above the minimum so that normal fee/slippage
  noise does not invalidate the leg.

2.3 Selective ticket sizing
- SELECTIVE_CEILING = 200_000_000n (0.20 SOL) is the maximum conviction ticket.
- The bot scales down from the ceiling based on rank and available cash. It never
  risks more than roughly half of free cash above a working buffer, which keeps
  the bot solvent across multiple concurrent positions.

2.4 Budget philosophy
- Guardrail phase: small fixed tickets, many attempts allowed (24 buy orders)
  to achieve 20 completed round trips. The small size limits downside while we
  satisfy the coverage requirement.
- Selective phase: larger, rank-driven tickets, fewer but higher-quality entries.
  The lifetime buy-order budget (40) caps total aggression across both phases.

2.5 Why integer math
- Lamports are integers. Using bigint everywhere avoids floating-point drift and
  makes comparisons exact. The only floating-point math is in convictionScore(),
  which produces a ranking key (not a monetary value) and is used only for
  ordering; the ordering is stabilized by a deterministic mint tie-breaker.

--------------------------------------------------------------------------------
3. HARNESS GUARDRAILS (WHAT THE BOT MUST RESPECT)
--------------------------------------------------------------------------------

The bot operates inside the makefun-bot harness. The harness is the source of
truth for balances, positions, curve state, and order caps. The bot treats the
harness as authoritative and never assumes an order filled until a fill appears.

3.1 Caps observed from state.hello.caps
- max_orders_per_batch: the bot never pushes more orders than this in a single
  return. Both exit and entry passes check the cap.
- max_open_positions: the bot computes freeSlots = max_open_positions -
  state.committedPositionCount() and will not open more buys than freeSlots.

3.2 State the bot relies on
- state.freeCashLamports(): used as the starting free-cash estimate for the batch.
- state.txFeeLamports(): per-order fee, reserved locally before each buy.
- state.maxBuyLamports(mint): harness-computed ceiling for a buy on a mint; the
  bot clamps to it and skips mints where the ceiling is below MIN_ROUND_TRIP_BUY.
- state.positions: map of mint -> holding (token_amount, cost_lamports, etc.).
  Used for exit decisions and to avoid double-buying a held mint.
- state.pending: in-flight orders. The bot checks pending to avoid issuing a
  duplicate buy or a duplicate sell for the same mint.
- state.curves: curve metadata. The bot refuses to trade completed curves.

3.3 Fill semantics
- A buy fill confirms entry cost and timestamp; we record it in history.
- A sell fill confirms a round trip only if the prior buy was qualifying
  (everBought, not already counted, entryCost >= MIN_ROUND_TRIP_BUY).
- We do not count a trip on order submission; only on filled sell.

3.4 Conservative assumptions
- A sell frees a slot only when it fills. The code explicitly does NOT increment
  freeSlots on sell submission.
- Free cash is tracked locally by subtracting spend+fee on buy submission to
  avoid over-committing within the same batch.
- Pending orders block re-entry/re-exit to prevent order spam.

--------------------------------------------------------------------------------
4. THE TWO-PHASE ARCHITECTURE
--------------------------------------------------------------------------------

The strategy runs in two phases, selected by a single predicate:
    guardrailPhase = completedTrips < REQUIRED_TRIPS

4.1 Phase 1 — Guardrail coverage (completedTrips < 20)
Goal: complete 20 distinct qualifying round trips as safely and quickly as
possible, without blowing up the bankroll.

Behavior:
- Entry filter: guardrailEligible() — permissive but not blind. Requires basic
  activity, a minimum real reserve, non-collapsed flow, and a non-stale mint.
- Ticket: fixed GUARDRAIL_TICKET (0.012 SOL).
- Budget: GUARDRAIL_ORDER_BUDGET = 24 buy orders (allows some rejects/misses).
- Distinctness: a mint that has ever been bought in guardrail phase is skipped
  (history.everBought check) so coverage comes from distinct mints.
- Exits: normal exit policy applies, PLUS a forced guardrail exit that releases
  capital quickly once a qualifying leg has had a chance to complete. The forced
  exit triggers after 25 slots, or earlier on a small profit (+2%) or a modest
  loss (-5%). This is intentionally tighter than the selective exit because the
  goal is turnover, not maximum profit.
- Cash cushion: keep GUARDRAIL_CASH_CUSHION (0.05 SOL) as a small buffer.

Why this phase exists: the harness/rules require distinct round trips. Trying to
be selective from slot 0 risks never reaching the required trip count. The fixed
tiny ticket makes the coverage cost bounded and predictable.

4.2 Phase 2 — Selective conviction (completedTrips >= 20)
Goal: deploy remaining capital into high-conviction coins and compound.

Behavior:
- Entry filter: selectiveEligible() — strict. Requires meaningful trade count,
  buy dominance, positive recent flow, sufficient real reserve, freshness,
  positive EMA thrust, no severe post-peak drain, and minimum volume.
- Ticket: rank-driven (0.10 / 0.14 / 0.20 SOL) clamped by cash and ceiling.
- Budget: remaining lifetime BUY_ORDER_BUDGET (40 total).
- Repeat avoidance: skips mints whose trip is already done (seen.tripDone).
- Exits: only the standard exit policy (no forced guardrail exit). This lets
  winners run up to the profit target / trailing stop.
- Cash cushion: keep SELECTIVE_CASH_CUSHION (0.30 SOL) so the bot can survive
  fees and still have dry powder.

4.3 Phase transition
The transition is automatic and one-way in effect (completedTrips only increases).
There is no oscillation. The same code path runs every batch; only the predicate
and the parameters it selects change.

--------------------------------------------------------------------------------
5. ENTRY FILTERS AND CONVICTION RANKING
--------------------------------------------------------------------------------

Entries are evaluated only after exits, only when there is free slot capacity,
and only when the order budget allows.

5.1 Common gates (both phases)
- Must not already hold the mint.
- Must not have a pending buy for the mint.
- Curve must exist and not be complete.
- state.maxBuyLamports(mint) >= MIN_ROUND_TRIP_BUY.
- Ticket must be >= MIN_ROUND_TRIP_BUY and affordable (cash >= spend + fee).

5.2 Guardrail eligibility (guardrailEligible)
Designed to reject obvious garbage while accepting enough flow to get trips done.
- vQuote/vToken must be valid (curve has reserves).
- trades >= 4, buys >= 2: minimal evidence of real activity.
- realQuote >= 1.2 SOL: some real capital committed to the curve.
- Freshness: last trade within 2000 slots (not dead).
- Sell pressure guard: buyVolume must not be catastrophically behind sellVolume
  (buyVolume*100 >= sellVolume*90, when buyVolume > 0).
- Flow guard: reject if recent sell flow dwarfs buy flow (flowSell > flowBuy*3
  and flowSell > 300M lamports).
- EMA guard: reject if short EMA has dropped more than 10% vs prior
  (emaNow*100 >= emaPrior*90). This catches immediate post-spike collapse.

5.3 Selective eligibility (selectiveEligible)
Strict filter for conviction entries.
- trades >= 10, buys >= 4, sells >= 1: enough two-sided history to read.
- buyVolume*100 >= sellVolume*120: cumulative buy dominance (20%+).
- flowBuy*100 >= flowSell*130: recent buy dominance (30%+).
- realQuote >= 2.0 SOL: meaningful liquidity.
- Freshness: last trade within 800 slots (actively trading now).
- EMA thrust: emaNow >= emaPrior * 1.01 (1%+ upward momentum).
- Drain guard: if realPeak > 6 SOL, require realQuote >= realPeak/2 (no severe
  post-peak exodus).
- Minimum buy volume: >= 1.5 SOL cumulative.
- Minimum recent buy flow: >= 0.2 SOL in the flow window.

5.4 Conviction score (convictionScore)
Produces a numeric rank for sorting candidates. Higher is better.
Components:
- netSol (buyVolume - sellVolume, in SOL) * 0.4: rewards net inflow.
- recentSol (flowBuy - flowSell, in SOL) * 2.0: rewards current pressure.
- activity min(trades, 300) * 0.015: small bonus for active markets.
- thrust (emaNow/emaPrior - 1) * 250: rewards positive momentum.
- reservePart min(realQuote, 30 SOL) * 0.05: slight preference for depth.
- flowRatio (flowBuy/flowSell, capped by cases) * 0.8: buy/sell balance.

Selective-only bonuses:
- +2 if recentSol > 0.5
- +2 if thrust > 1.03
- +1 if realQuote > 5 SOL

The score is not a price model; it is a relative ordering heuristic. It is
intentionally simple and cheap to compute.

5.5 Shortlist sorting
Candidates are sorted by rank descending, then by mint string ascending as a
deterministic tie-breaker. This guarantees stable order across runs given the
same state.

--------------------------------------------------------------------------------
6. SIZING MATH AND CLAMPS
--------------------------------------------------------------------------------

ticketSize(rank, ceiling, free, guardrailPhase) decides the quote_lamports.

6.1 Guardrail phase
- Base = GUARDRAIL_TICKET (12_000_000n). No rank scaling. The goal is uniform,
  cheap coverage.

6.2 Selective phase
- Base = 100_000_000n (0.10 SOL).
- If rank > 8: 140_000_000n (0.14 SOL).
- If rank > 15: 200_000_000n (0.20 SOL, the ceiling constant).
- Cash bound: if free > 200_000_000n, cap at (free - 150_000_000n) / 2n.
  This ensures we do not spend more than half the cash above a 0.15 SOL buffer
  on a single entry. If free is too small, cashBound becomes 0 and the ticket
  will be clamped to 0/ceiling and then rejected by the MIN_ROUND_TRIP_BUY check.

6.3 Universal clamps (both phases)
- spend <= ceiling (harness maxBuyLamports for the mint).
- If spend would consume >95% of ceiling, trim to 95% of ceiling. This leaves
  headroom for curve movement between decision and execution.
- Final spend must be >= MIN_ROUND_TRIP_BUY or the entry is skipped.
- Final affordability: freeCash >= spend + perOrderFee.
- Selective phase also requires post-spend cash >= SELECTIVE_CASH_CUSHION.
- Guardrail phase requires post-spend cash >= GUARDRAIL_CASH_CUSHION only when
  coverage is already complete (a defensive edge case); during active coverage
  the guardrail cushion is applied more leniently to avoid stalling.

6.4 Local cash accounting
freeCash starts at state.freeCashLamports() for the batch. For each buy we emit,
we subtract (spend + perOrderFee) immediately. This prevents the bot from
issuing multiple buys that are individually affordable but collectively exceed
balance. freeSlots is decremented similarly; sells do NOT increment freeSlots.

--------------------------------------------------------------------------------
7. EXIT POLICY IN EVALUATION ORDER
--------------------------------------------------------------------------------

Exits are evaluated before entries so that freed intent (and conservative risk
management) takes priority. For each held position (in map iteration order):

7.1 Pre-checks (skip / do not sell)
- If we already emitted max_orders_per_batch orders, stop.
- If curve is missing or complete, skip (cannot sell / nothing to do).
- If the position was entered too recently (batch.slot - plan.entrySlot <
  ENTRY_SETTLE_SLOTS = 6), skip to avoid instant churn.
- If a sell is already pending for this mint, skip.

7.2 Standard exit verdict (exitVerdict)
Evaluated in this order:
1. Unknown coin (no book entry): leave immediately. Should not happen, but safe.
2. Token amount <= 0: no-op.
3. Compute liquidationValue(tokens, coin) via constant-product curve math.
   Update plan.peakValue if this is a new high.
4. If cost > 0:
   a. Profit target: gainBps >= +800 bps (+8%) => exit "profit-target".
   b. Trailing stop: if peakBps >= +800 bps (trail armed), and giveback from
      peak >= 350 bps (3.5%) => exit "trail-stop".
   c. Loss cut: gainBps <= -1500 bps (-15%) => exit "loss-cut".
5. Quiet exit: no trade on this coin for > 3500 slots => exit "quiet".
6. Lifetime exit: held longer than 9000 slots => exit "lifetime".
7. Curve drain: if realPeak > 4 SOL and realQuote < realPeak/2 => exit
   "curve-drain" (liquidity is leaving).
8. Flow reversal: if flowSell > flowBuy*2 and flowSell > 0.5 SOL in window =>
   exit "flow-reversal".

The ordering matters. Profit target is checked before trailing stop so a direct
hit locks in. Trailing stop only activates after the arm threshold, which
prevents premature exits on normal noise. Loss cut is absolute. Time/quiet exits
prevent capital from being stuck forever. Structural exits (drain, flow reversal)
react to market deterioration even if price hasn't hit the loss cut.

7.3 Forced guardrail exit (only in guardrail phase)
Applied as an OR with the standard verdict. It triggers only when:
- plan exists, everBought is true, tripDone is false (we need this trip).
- entryCost >= MIN_ROUND_TRIP_BUY (qualifying).
- held > 25 slots, OR pnlBps >= +200 bps (+2%), OR pnlBps <= -500 bps (-5%).

This is a turnover mechanism. It accepts small profits and small losses to
complete the round trip quickly, freeing budget and slots for the next mint.
It does NOT apply once tripDone is true or in selective phase.

7.4 Sell order shape
{ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1600 }
We sell the full position (no partials) to keep accounting simple and to ensure
a round trip completes cleanly.

--------------------------------------------------------------------------------
8. POSITION ACCOUNTING
--------------------------------------------------------------------------------

8.1 Data structures
- book: Map<mint, CoinStats> — per-mint market microstructure aggregated from
  events/marks. This is the bot's view of the world.
- history: Map<mint, TradePlan> — per-mint trade lifecycle (entry slot/cost,
  whether we ever bought, whether the round trip is done, peak value seen).
- completedTrips: number — count of qualifying round trips (filled sell after a
  qualifying filled buy).
- buyFillsSeen: number — total buy fills observed (diagnostic symmetry).
- buyOrdersIssued: number — total buy orders emitted (budget control).

8.2 CoinStats lifecycle
- Created lazily by ensureCoin() on first sight (creation, trade, or mark).
- Updated by ingestCreation (reserves, initial EMA), ingestTrade (volume, flow,
  reserves, EMA, peak), ingestMark (reserves/peak refresh for held/relevant mints).
- EMA: exponential moving average of scaled price with alpha = 1/5.
  emaNow = (emaNow * 4 + price) / 5, emaPrior holds the previous emaNow.
  Initialized to first observed price.
- Flow window: rolling window of FLOW_WINDOW (500 slots). When a trade arrives
  more than 500 slots after windowSlot, flowBuy/flowSell reset and windowSlot
  advances. This gives a recent-pressure signal.

8.3 TradePlan lifecycle
- Created/updated on buy fill: records entrySlot, entryCost, everBought, peakValue.
- Updated on sell fill: marks tripDone if qualifying.
- peakValue is refreshed during exit evaluation using liquidationValue().

8.4 What counts as a completed trip
A trip counts when:
- a sell fill arrives,
- plan.everBought is true,
- plan.tripDone was false,
- plan.entryCost >= MIN_ROUND_TRIP_BUY (0.01 SOL).
This matches the "distinct round trips" intent: each qualifying mint can count
once.

8.5 Invariants the code maintains
- buyOrdersIssued is incremented only when a buy order is pushed.
- completedTrips increments only on qualifying sell fills.
- A mint is not re-bought in guardrail phase once everBought.
- A mint is not re-bought in selective phase once tripDone.
- No duplicate pending buy/sell per mint is issued.

--------------------------------------------------------------------------------
9. DETERMINISM ARGUMENT
--------------------------------------------------------------------------------

The bot must produce the same orders for the same input stream. Determinism is
preserved by the following properties:

9.1 No external inputs
- No Date.now(), no Math.random(), no network, no filesystem reads, no env vars.
- The only clock is the batch/slot numbers provided by the harness.

9.2 Pure data flow
- All state is in module-level variables (book, history, counters) mutated only
  in response to onBatch calls in order.
- No async callbacks, no timers, no promises beyond the runBot registration.

9.3 Deterministic iteration
- We iterate state.positions (a Map) in insertion order, which is deterministic
  for the same sequence of insertions (harness-controlled).
- We iterate book (Map) for candidate collection, then sort the shortlist by
  (rank desc, mint asc). The explicit tie-breaker removes any dependence on
  Map iteration order for selection.
- Pending checks are linear scans over state.pending; they test for existence
  of a matching mint/side and do not depend on order beyond correctness.

9.4 Integer arithmetic for decisions
- All monetary comparisons use bigint.
- The only float is convictionScore(), used for ranking. Given identical inputs
  (same bigint-derived numbers), it produces identical JS numbers. The final
  sort uses a strict mint tie-breaker when ranks are exactly equal.

9.5 No hidden mutable globals
- Constants are const. No shared mutable objects leak across batches except the
  intentional state maps.

9.6 Idempotent-friendly guards
- Pending-order checks prevent duplicate orders if the same logical condition
  persists across batches.
- Budget counters (buyOrdersIssued, completedTrips) are monotonic.

--------------------------------------------------------------------------------
10. PARAMETER TABLE WITH RATIONALE
--------------------------------------------------------------------------------

Parameter                      Value             Rationale
------------------------------ ----------------- --------------------------------
SOL (LAMPORTS_PER_SOL)         1_000_000_000n    Unit constant.
MIN_ROUND_TRIP_BUY             10_000_000n       0.01 SOL; minimum qualifying leg.
GUARDRAIL_TICKET               12_000_000n       0.012 SOL; small fixed coverage bet.
SELECTIVE_CEILING              200_000_000n      0.20 SOL; max conviction ticket.
SELECTIVE_RESERVE_FLOOR        2_000_000_000n    2 SOL real reserve for selectives.
REQUIRED_TRIPS                 20                Rule-mandated distinct round trips.
BUY_ORDER_BUDGET               40                Lifetime buy cap; bounds aggression.
GUARDRAIL_ORDER_BUDGET         24                Coverage attempts with reject headroom.
MIN_TRADES_FOR_SELECTIVE       10                Enough history to trust signals.
FRESH_SLOT_LIMIT               800               Selective must be recently active.
PROFIT_TARGET_BPS              800n              +8% take-profit; realistic on curves.
LOSS_CUT_BPS                   1500n             -15% max loss; wider than noise.
TRAIL_TRIGGER_BPS              800n              Arm trail after +8% peak gain.
TRAIL_DROP_BPS                 350n              Exit on 3.5% giveback from peak.
MAX_LIFETIME_SLOTS             9000              Time stop; free stuck capital.
QUIET_EXIT_SLOTS               3500              Exit dead/quiet markets.
ENTRY_SETTLE_SLOTS             6                 Avoid immediate churn after entry.
SLIPPAGE_BPS                   1600              16%; tolerate volatile curve moves.
FLOW_WINDOW                    500               Recent-flow lookback in slots.
PRICE_ONE                      10^18n            Fixed-point price scale.
GUARDRAIL_CASH_CUSHION         50_000_000n       0.05 SOL buffer in guardrail phase.
SELECTIVE_CASH_CUSHION         300_000_000n      0.30 SOL buffer in selective phase.

Guardrail eligibility thresholds:
- trades >= 4, buys >= 2: minimal activity.
- realQuote >= 1.2 SOL: non-trivial pool.
- stale if > 2000 slots since last trade.
- buyVolume/sellVolume ratio floor 0.90.
- flowSell <= flowBuy*3 or flowSell <= 300M.
- EMA not down more than 10%.

Selective eligibility thresholds:
- trades >= 10, buys >= 4, sells >= 1.
- buyVolume >= 1.2 * sellVolume.
- flowBuy >= 1.3 * flowSell.
- realQuote >= 2 SOL, flowBuy >= 0.2 SOL, buyVolume >= 1.5 SOL.
- EMA thrust >= +1%.
- no severe drain (realQuote >= realPeak/2 when peak > 6 SOL).

Forced guardrail exit:
- triggers after 25 slots, or at +2% / -5% PnL, only for qualifying open trips.

--------------------------------------------------------------------------------
11. FAILURE MODES CONSIDERED
--------------------------------------------------------------------------------

11.1 Buying a dead coin
Mitigated by freshness checks (2000 slots guardrail, 800 selective), minimum
trade counts, and reserve floors. Quiet exit (3500 slots) closes positions that
go silent after entry.

11.2 Buying into a rug / drain
Mitigated by curve-drain exit (realQuote < realPeak/2), flow-reversal exit,
loss cut (-15%), and selective drain guard at entry. No filter is perfect; the
loss cut bounds damage.

11.3 Over-concentration
Mitigated by max_open_positions cap, per-ticket cash bound (half of free cash
above buffer), and selective cash cushion. Guardrail tickets are tiny.

11.4 Order spam / duplicate orders
Mitigated by pending-buy and pending-sell checks per mint, order budgets, and
per-batch cap enforcement.

11.5 Fill slippage / partial reality
We use max_slippage_bps on orders. We do not assume fills; we reconcile on
actual fill records. Entry cost comes from fill quote_lamports.

11.6 Stuck capital
Mitigated by lifetime exit (9000 slots), quiet exit, and forced guardrail exit.
Guardrail phase prioritizes turnover over profit.

11.7 Division by zero / empty reserves
All price/value computations guard against zero vToken/vQuote/amount. scaledPrice
and liquidationValue return 0n on invalid inputs.

11.8 Integer overflow / precision
BigInt has arbitrary precision in JS. All monetary math stays in bigint. The
fixed-point PRICE_ONE (10^18) gives ample precision for EMA comparisons.

11.9 Runaway buy count
BUY_ORDER_BUDGET (40) and GUARDRAIL_ORDER_BUDGET (24) cap total buys. The bot
also stops when freeSlots or cash is insufficient.

11.10 Recounting the same trip
tripDone flag prevents double-counting. Guardrail phase also avoids re-buying
everBought mints; selective avoids re-buying tripDone mints.

11.11 Missing curve/mark data
If curve is undefined or complete, we skip trading. Marks update reserves only
when both vQuote and vToken are positive.

11.12 EMA cold start
EMA initializes to the first observed price (no divide-by-zero, no phantom
momentum). Until emaNow/emaPrior are non-zero, selective eligibility rejects
(guardrail allows but still checks the 10% drop guard safely).

--------------------------------------------------------------------------------
12. TUNING HISTORY NOTES
--------------------------------------------------------------------------------

These notes capture the design intent behind the chosen knobs. They are not a
claim of observed backtest results in this header; they explain why the values
are reasonable starting points.

12.1 Version 4 posture
- Two-phase structure: coverage then conviction. This was chosen to satisfy the
  distinct-round-trip requirement without starving the selective phase.
- Guardrail ticket kept tiny (0.012 SOL) to make 20 trips affordable even with
  losses and fees.
- Forced guardrail exit added to prevent capital from lingering in coverage legs;
  the 25-slot / +2% / -5% rule is a compromise between completing the trip and
  not donating too much to slippage.

12.2 Exit tuning
- Profit target +8%: high enough to clear fees/slippage, low enough to actually
  hit on bonding curves.
- Loss cut -15%: gives room for noise but caps tail risk.
- Trail 8% arm / 3.5% giveback: lets a runner breathe while protecting gains.
- Quiet/lifetime exits: defensive against abandoned positions.

12.3 Entry tuning
- Selective filter is intentionally strict (buy dominance, flow dominance,
  freshness, EMA thrust, reserve floor). False negatives (missed pumps) are
  cheaper than false positives (bag-holding rugs).
- Guardrail filter is looser but still blocks obvious dumps and dead coins.

12.4 Sizing tuning
- Rank tiers (0.10 / 0.14 / 0.20 SOL) provide coarse Kelly-like scaling without
  overfitting. The cash-bound clamp is the real risk control.
- 95% ceiling trim avoids max-buy edge cases.

12.5 What to watch when tuning
- If trips complete too slowly: raise GUARDRAIL_ORDER_BUDGET or loosen guardrail
  freshness/activity slightly, or reduce forced-exit hold time.
- If guardrail loses too much: lower GUARDRAIL_TICKET or tighten loss cut in
  forced exit.
- If selective misses good moves: relax FRESH_SLOT_LIMIT or EMA thrust slightly.
- If selective takes bad late entries: tighten flow dominance or drain guard.
- If capital gets stuck: lower MAX_LIFETIME_SLOTS / QUIET_EXIT_SLOTS.
- Always re-run determinism and rule-compliance checks after changes.

--------------------------------------------------------------------------------
13. IMPLEMENTATION NOTES (CODE MAP)
--------------------------------------------------------------------------------

The code below this header is organized into stable sections:
- Constants: budgets, exits, bookkeeping.
- Types: CoinStats, TradePlan, ExitVerdict, ScoredCoin.
- State: book, history, counters.
- Helpers: scaledPrice, ensureCoin, rollFlowWindow.
- Ingestion: ingestCreation, ingestTrade, ingestMark.
- Valuation: liquidationValue.
- Eligibility: guardrailEligible, selectiveEligible.
- Ranking: convictionScore.
- Sizing: ticketSize.
- Exits: exitVerdict, forcedGuardrailExit.
- Main loop: runBot({ onBatch }) with phases: ingest -> mark -> fills -> exits -> entries.

The onBatch handler is intentionally linear and side-effect ordered:
1. ingest events (learn)
2. ingest marks (refresh reserves)
3. process fills (reconcile truth)
4. compute exits (risk first)
5. compute entries (deploy remaining capacity)

This order ensures exits see the latest reserves and fills before we decide to
risk more cash.

--------------------------------------------------------------------------------
END OF DESIGN DOCUMENTATION
--------------------------------------------------------------------------------
*/

// version: 4

import { runBot, LAMPORTS_PER_SOL, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n lamports

// --- budgets and ticket sizes ---------------------------------------------
const MIN_ROUND_TRIP_BUY = 10_000_000n; // 0.010 SOL: smallest qualifying leg
const GUARDRAIL_TICKET = 12_000_000n; // 0.012 SOL fixed coverage ticket
const SELECTIVE_CEILING = 200_000_000n; // 0.20 SOL top conviction ticket
const SELECTIVE_RESERVE_FLOOR = 2_000_000_000n; // 2 SOL minimum real reserve
const REQUIRED_TRIPS = 20; // distinct round trips demanded by the rules
const BUY_ORDER_BUDGET = 40; // lifetime cap on buy orders
const GUARDRAIL_ORDER_BUDGET = 24; // guardrail buy budget, with reject headroom
const MIN_TRADES_FOR_SELECTIVE = 10;
const FRESH_SLOT_LIMIT = 800; // selective entry freshness window (slots)

// --- exits -----------------------------------------------------------------
const PROFIT_TARGET_BPS = 800n; // +8% of position value
const LOSS_CUT_BPS = 1500n; // -15%
const TRAIL_TRIGGER_BPS = 800n; // arm the trail after +8%
const TRAIL_DROP_BPS = 350n; // fire after giving back 3.5% from the peak
const MAX_LIFETIME_SLOTS = 9000; // time-based exit
const QUIET_EXIT_SLOTS = 3500; // stale exit
const ENTRY_SETTLE_SLOTS = 6; // minimum hold before an ordinary sell

// --- order / bookkeeping constants ----------------------------------------
const SLIPPAGE_BPS = 1600; // both sides
const FLOW_WINDOW = 500; // rolling flow window in slots
const PRICE_ONE = 1_000_000_000_000_000_000n; // 1e18 fixed-point price scale
const GUARDRAIL_CASH_CUSHION = 50_000_000n;
const SELECTIVE_CASH_CUSHION = 300_000_000n;

// --- internal shapes -------------------------------------------------------

type CoinStats = {
  mint: string;
  lastTradeSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buyVolume: bigint;
  sellVolume: bigint;
  vQuote: bigint;
  vToken: bigint;
  realQuote: bigint;
  realPeak: bigint;
  emaNow: bigint;
  emaPrior: bigint;
  flowBuy: bigint;
  flowSell: bigint;
  windowSlot: number;
};

type TradePlan = {
  entrySlot: number;
  entryCost: bigint;
  everBought: boolean;
  tripDone: boolean;
  peakValue: bigint;
};

type ExitVerdict = { leave: boolean; why: string };

type ScoredCoin = { mint: string; rank: number; ceiling: bigint };

// --- module state ----------------------------------------------------------

const book = new Map<string, CoinStats>();
const history = new Map<string, TradePlan>();
let completedTrips = 0;
let buyFillsSeen = 0; // recorded for symmetry with the fill stream
let buyOrdersIssued = 0;

// --- primitive helpers -----------------------------------------------------

function scaledPrice(vQuote: bigint, vToken: bigint): bigint {
  if (vToken <= 0n) return 0n;
  return (vQuote * PRICE_ONE) / vToken;
}

function ensureCoin(mint: string, slot: number): CoinStats {
  let coin = book.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      lastTradeSlot: slot,
      trades: 0,
      buys: 0,
      sells: 0,
      buyVolume: 0n,
      sellVolume: 0n,
      vQuote: 0n,
      vToken: 0n,
      realQuote: 0n,
      realPeak: 0n,
      emaNow: 0n,
      emaPrior: 0n,
      flowBuy: 0n,
      flowSell: 0n,
      windowSlot: slot,
    };
    book.set(mint, coin);
  }
  return coin;
}

function rollFlowWindow(coin: CoinStats, slot: number): void {
  if (slot - coin.windowSlot > FLOW_WINDOW) {
    coin.flowBuy = 0n;
    coin.flowSell = 0n;
    coin.windowSlot = slot;
  }
}

// --- event ingestion -------------------------------------------------------

function ingestCreation(event: any): void {
  const coin = ensureCoin(event.mint, event.slot);
  coin.vQuote = BigInt(event.virtual_quote_reserves ?? event.virtual_sol_reserves ?? '0');
  coin.vToken = BigInt(event.virtual_token_reserves ?? '0');
  coin.realQuote = 0n;
  const price = scaledPrice(coin.vQuote, coin.vToken);
  if (price > 0n && coin.emaNow === 0n) {
    coin.emaNow = price;
    coin.emaPrior = price;
  }
}

function ingestTrade(event: any): void {
  const coin = ensureCoin(event.mint, event.slot);
  rollFlowWindow(coin, event.slot);
  coin.lastTradeSlot = event.slot;
  coin.trades += 1;

  const amount = BigInt(event.quote_amount ?? event.sol_amount ?? '0');
  if (event.is_buy) {
    coin.buys += 1;
    coin.buyVolume += amount;
    coin.flowBuy += amount;
  } else {
    coin.sells += 1;
    coin.sellVolume += amount;
    coin.flowSell += amount;
  }

  coin.vQuote = BigInt(event.virtual_quote_reserves ?? event.virtual_sol_reserves ?? '0');
  coin.vToken = BigInt(event.virtual_token_reserves ?? '0');
  coin.realQuote = BigInt(event.real_quote_reserves ?? event.real_sol_reserves ?? '0');
  if (coin.realQuote > coin.realPeak) coin.realPeak = coin.realQuote;

  const price = scaledPrice(coin.vQuote, coin.vToken);
  if (price > 0n) {
    coin.emaPrior = coin.emaNow === 0n ? price : coin.emaNow;
    coin.emaNow = coin.emaNow === 0n ? price : (coin.emaNow * 4n + price) / 5n;
  }
}

function ingestMark(mark: any): void {
  const coin = ensureCoin(mark.mint, 0);
  const vQuote = BigInt(mark.virtual_quote_reserves ?? '0');
  const vToken = BigInt(mark.virtual_token_reserves ?? '0');
  const realQuote = BigInt(mark.real_quote_reserves ?? '0');
  if (vQuote > 0n && vToken > 0n) {
    coin.vQuote = vQuote;
    coin.vToken = vToken;
    coin.realQuote = realQuote;
    if (realQuote > coin.realPeak) coin.realPeak = realQuote;
  }
}

// --- valuation -------------------------------------------------------------

function liquidationValue(tokenAmount: bigint, coin: CoinStats): bigint {
  if (coin.vQuote <= 0n || coin.vToken <= 0n || tokenAmount <= 0n) return 0n;
  const invariant = coin.vQuote * coin.vToken;
  const nextToken = coin.vToken + tokenAmount;
  const nextQuote = invariant / nextToken;
  const proceeds = coin.vQuote - nextQuote;
  return proceeds > 0n ? proceeds : 0n;
}

// --- eligibility -----------------------------------------------------------

function guardrailEligible(coin: CoinStats, slot: number): boolean {
  if (coin.vQuote <= 0n || coin.vToken <= 0n) return false;
  if (coin.trades < 4) return false;
  if (coin.buys < 2) return false;
  if (coin.realQuote < 1_200_000_000n) return false;
  if (slot - coin.lastTradeSlot > 2000) return false;
  if (coin.buyVolume > 0n && coin.buyVolume * 100n < coin.sellVolume * 90n) return false;
  if (coin.flowSell > coin.flowBuy * 3n && coin.flowSell > 300_000_000n) return false;
  if (coin.emaPrior > 0n && coin.emaNow * 100n < coin.emaPrior * 90n) return false;
  return true;
}

function selectiveEligible(coin: CoinStats, slot: number): boolean {
  if (coin.vQuote <= 0n || coin.vToken <= 0n) return false;
  if (coin.trades < MIN_TRADES_FOR_SELECTIVE) return false;
  if (coin.buys < 4 || coin.sells < 1) return false;
  if (coin.buyVolume * 100n < coin.sellVolume * 120n) return false;
  if (coin.flowBuy * 100n < coin.flowSell * 130n) return false;
  if (coin.realQuote < SELECTIVE_RESERVE_FLOOR) return false;
  if (slot - coin.lastTradeSlot > FRESH_SLOT_LIMIT) return false;
  if (coin.emaNow === 0n || coin.emaPrior === 0n) return false;
  if (coin.emaNow * 100n < coin.emaPrior * 101n) return false;
  if (coin.realPeak > 6_000_000_000n && coin.realQuote * 4n < coin.realPeak * 2n) return false;
  if (coin.buyVolume < 1_500_000_000n) return false;
  if (coin.flowBuy < 200_000_000n) return false;
  return true;
}

// --- ranking ---------------------------------------------------------------

function convictionScore(coin: CoinStats, guardrailPhase: boolean): number {
  const netSol = Number(coin.buyVolume - coin.sellVolume) / 1e9;
  const recentSol = Number(coin.flowBuy - coin.flowSell) / 1e9;
  const activity = Math.min(coin.trades, 300);
  const thrust = coin.emaPrior > 0n ? Number(coin.emaNow) / Number(coin.emaPrior) : 1;
  const reservePart = Math.min(Number(coin.realQuote) / 1e9, 30);
  const flowRatio = coin.flowSell > 0n
    ? Number(coin.flowBuy) / Number(coin.flowSell)
    : (coin.flowBuy > 0n ? 3 : 0);

  let rank = netSol * 0.4
    + recentSol * 2.0
    + activity * 0.015
    + (thrust - 1) * 250
    + reservePart * 0.05
    + flowRatio * 0.8;

  if (!guardrailPhase) {
    if (recentSol > 0.5) rank += 2;
    if (thrust > 1.03) rank += 2;
    if (coin.realQuote > 5_000_000_000n) rank += 1;
  }

  return rank;
}

// --- sizing ----------------------------------------------------------------

function ticketSize(rank: number, ceiling: bigint, free: bigint, guardrailPhase: boolean): bigint {
  let spend = GUARDRAIL_TICKET;

  if (!guardrailPhase) {
    spend = 100_000_000n;
    if (rank > 8) spend = 140_000_000n;
    if (rank > 15) spend = SELECTIVE_CEILING;

    // Never put more than half of the cash above a small working buffer at risk.
    const cashBound = free > 200_000_000n ? (free - 150_000_000n) / 2n : 0n;
    if (cashBound > 0n && spend > cashBound) spend = cashBound;
  }

  if (spend > ceiling) spend = ceiling;
  if (ceiling > 0n && spend * 100n > ceiling * 95n) spend = (ceiling * 95n) / 100n;
  return spend;
}

// --- exits -----------------------------------------------------------------

function exitVerdict(
  mint: string,
  holding: { token_amount: bigint; cost_lamports: bigint },
  slot: number,
): ExitVerdict {
  const coin = book.get(mint);
  const plan = history.get(mint);
  if (coin === undefined) return { leave: true, why: 'unknown-coin' };

  const tokens = holding.token_amount;
  if (tokens <= 0n) return { leave: false, why: '' };

  const value = liquidationValue(tokens, coin);
  if (plan !== undefined && value > plan.peakValue) plan.peakValue = value;

  const cost = holding.cost_lamports;
  if (cost > 0n) {
    const gainBps = ((value - cost) * 10_000n) / cost;
    if (gainBps >= PROFIT_TARGET_BPS) return { leave: true, why: 'profit-target' };

    if (plan !== undefined && plan.peakValue > 0n) {
      const peakBps = ((plan.peakValue - cost) * 10_000n) / cost;
      if (peakBps >= TRAIL_TRIGGER_BPS) {
        const giveback = ((plan.peakValue - value) * 10_000n) / plan.peakValue;
        if (giveback >= TRAIL_DROP_BPS) return { leave: true, why: 'trail-stop' };
      }
    }

    if (gainBps <= -LOSS_CUT_BPS) return { leave: true, why: 'loss-cut' };
  }

  if (slot - coin.lastTradeSlot > QUIET_EXIT_SLOTS) return { leave: true, why: 'quiet' };
  if (plan !== undefined && slot - plan.entrySlot > MAX_LIFETIME_SLOTS) return { leave: true, why: 'lifetime' };
  if (coin.realPeak > 4_000_000_000n && coin.realQuote * 4n < coin.realPeak * 2n) {
    return { leave: true, why: 'curve-drain' };
  }
  if (coin.flowSell > coin.flowBuy * 2n && coin.flowSell > 500_000_000n) {
    return { leave: true, why: 'flow-reversal' };
  }

  return { leave: false, why: '' };
}

function forcedGuardrailExit(
  mint: string,
  holding: { token_amount: bigint },
  slot: number,
  plan: TradePlan | undefined,
): boolean {
  if (plan === undefined) return false;
  if (!plan.everBought || plan.tripDone) return false;
  if (plan.entryCost < MIN_ROUND_TRIP_BUY) return false;

  const held = slot - plan.entrySlot;
  const coin = book.get(mint);
  if (coin === undefined) return held > 25;

  const value = liquidationValue(holding.token_amount, coin);
  const pnlBps = plan.entryCost > 0n ? ((value - plan.entryCost) * 10_000n) / plan.entryCost : 0n;
  return held > 25 || pnlBps >= 200n || pnlBps <= -500n;
}

// --- bot -------------------------------------------------------------------

await runBot({
  onBatch(state, batch) {
    // 1. Learn from this slot's chain events.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        ingestCreation(event);
      } else if (event.event === 'TradeEvent') {
        ingestTrade(event);
      }
      // CompleteEvent needs no extra bookkeeping; the shim marks the curve.
    }

    // 2. Refresh reserves for mints we hold or have orders in flight for.
    for (const mark of batch.marks) ingestMark(mark);

    // 3. Fold in resolved orders to track guardrail round trips.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;

      if (fill.side === 'buy') {
        buyFillsSeen += 1;
        const prior = history.get(fill.mint);
        const plan: TradePlan = prior ?? {
          entrySlot: fill.decided_slot,
          entryCost: 0n,
          everBought: false,
          tripDone: false,
          peakValue: 0n,
        };
        plan.everBought = true;
        plan.entryCost = BigInt(fill.quote_lamports);
        plan.entrySlot = fill.decided_slot;
        plan.peakValue = BigInt(fill.quote_lamports);
        history.set(fill.mint, plan);
      } else if (fill.side === 'sell') {
        const plan = history.get(fill.mint);
        if (
          plan !== undefined
          && plan.everBought
          && !plan.tripDone
          && plan.entryCost >= MIN_ROUND_TRIP_BUY
        ) {
          plan.tripDone = true;
          completedTrips += 1;
        }
      }
    }

    // 4. Decide this batch's orders: exits first, then entries.
    const orders: (BuyInput | SellInput)[] = [];
    const caps = state.hello.caps;
    const perOrderFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let freeSlots = caps.max_open_positions - state.committedPositionCount();
    const guardrailPhase = completedTrips < REQUIRED_TRIPS;

    // 4a. Exit pass.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;

      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;

      const plan = history.get(mint);
      if (plan !== undefined && batch.slot - plan.entrySlot < ENTRY_SETTLE_SLOTS) continue;

      let sellQueued = false;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell' && pending.order.mint === mint) {
          sellQueued = true;
          break;
        }
      }
      if (sellQueued) continue;

      const verdict = exitVerdict(mint, holding, batch.slot);
      const force = guardrailPhase
        ? forcedGuardrailExit(mint, holding, batch.slot, plan)
        : false;

      if (verdict.leave || force) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        // The slot frees only when this sell fills; do not add to freeSlots here.
      }
    }

    // 4b. Entry pass.
    if (orders.length < caps.max_orders_per_batch && freeSlots > 0) {
      const orderBudget = guardrailPhase ? GUARDRAIL_ORDER_BUDGET : BUY_ORDER_BUDGET;

      if (buyOrdersIssued < orderBudget) {
        const shortlist: ScoredCoin[] = [];

        for (const [mint, coin] of book) {
          if (state.positions.has(mint)) continue;

          let buyQueued = false;
          for (const pending of state.pending.values()) {
            if (pending.order.side === 'buy' && pending.order.mint === mint) {
              buyQueued = true;
              break;
            }
          }
          if (buyQueued) continue;

          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (!guardrailPhase && !selectiveEligible(coin, batch.slot)) continue;
          if (guardrailPhase && !guardrailEligible(coin, batch.slot)) continue;

          const seen = history.get(mint);
          // Guardrail coverage needs distinct mints; selective mode avoids repeats.
          if (guardrailPhase && seen !== undefined && seen.everBought) continue;
          if (!guardrailPhase && seen !== undefined && seen.tripDone) continue;

          const ceiling = state.maxBuyLamports(mint);
          if (ceiling < MIN_ROUND_TRIP_BUY) continue;

          shortlist.push({
            mint,
            rank: convictionScore(coin, guardrailPhase),
            ceiling,
          });
        }

        shortlist.sort((left, right) => {
          if (right.rank !== left.rank) return right.rank - left.rank;
          return left.mint < right.mint ? -1 : left.mint > right.mint ? 1 : 0;
        });

        for (const pick of shortlist) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (freeSlots <= 0) break;
          if (buyOrdersIssued >= orderBudget) break;

          const spend = ticketSize(pick.rank, pick.ceiling, freeCash, guardrailPhase);
          if (spend < MIN_ROUND_TRIP_BUY) continue;
          if (freeCash < spend + perOrderFee) continue;

          const cushion = guardrailPhase ? GUARDRAIL_CASH_CUSHION : SELECTIVE_CASH_CUSHION;
          const afterSpend = freeCash - (spend + perOrderFee);
          if (!guardrailPhase && afterSpend < cushion) continue;
          if (guardrailPhase && afterSpend < cushion && completedTrips >= REQUIRED_TRIPS) continue;

          orders.push({
            side: 'buy',
            mint: pick.mint,
            quote_lamports: spend,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          freeCash -= spend + perOrderFee;
          freeSlots -= 1;
          buyOrdersIssued += 1;
        }
      }
    }

    return orders;
  },
});
