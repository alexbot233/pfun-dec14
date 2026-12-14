/**
 * main.ts — Deterministic two-phase paper-trading bot for pump.fun on the make.fun replay/v2 harness
 * -----------------------------------------------------------------------------------------------
 * This file is the complete, self-contained decision engine for a single replay run. It is executed
 * by Node 22 with erasable TypeScript syntax and has no external dependencies. The harness invokes
 * our onBatch callback once per decision slot with a folded view of chain state and the batch of
 * events that just occurred. We return an ordered list of orders (sells first, then buys) and the
 * harness simulates fills with realistic latency, fees, and slippage.
 *
 * This header is the authoritative design document for the implementation below. Every constant,
 * gate, and branch in the code traces back to a rationale described here. The code after this
 * header is intentionally compact and deterministic; this document explains why it is shaped the
 * way it is.
 *
 * ===============================================================================================
 * SECTION 1: PROBLEM STATEMENT
 * ===============================================================================================
 * We are given a replay of real pump.fun-style token launches and trades over a fixed 6-hour
 * window (the Dec 14 dev window). Starting capital is 10 SOL. The bot must make trading decisions
 * at each batch to maximize net PnL measured in lamports at the end of the window.
 *
 * The problem is not "predict the market perfectly" — it is "produce a robust, positive-PnL
 * policy under harsh execution constraints and strict validity rules." The replay is historical
 * and deterministic, so the same bot produces the same result, but the bot must be designed to
 * be sound rather than overfit to a single lucky path. The core tension is:
 *
 *   - We need volume/coverage: at least 20 distinct mints must complete a round trip whose buy
 *     leg is >= 0.01 SOL. Missing this disqualifies the run.
 *   - We need profitability: fees, slippage, and adverse selection eat small edges. Random
 *     churn loses money.
 *   - We need risk control: peak drawdown must stay within 50%. A single blown-up position or
 *     too many concurrent losers can crater equity.
 *   - We need capital efficiency: only 5 positions can be open at once, and fills are delayed
 *     by two slots, so capital is often tied up in-flight.
 *
 * The winning shape is therefore a barbell: a cheap, reliable "coverage" leg that guarantees
 * the 20 required round trips with minimal downside, plus a selective "alpha" leg that risks
 * only the remaining budget on clearly favorable flow. Sitting on cash is allowed and is often
 * better than a bad trade, because every order pays real fees.
 *
 * Key success criteria (all must hold):
 *   1. >= 20 distinct mints with a completed round trip (buy filled >= 0.01 SOL, then sold).
 *   2. Peak drawdown <= 50% of equity.
 *   3. Net PnL > 0 lamports at end of run.
 *   4. Obey all harness caps (positions, orders per batch, per-mint buy ceiling, sell-before-buy).
 *
 * Non-goals:
 *   - We do not attempt to predict exact tops/bottoms.
 *   - We do not use leverage, shorting, or multi-hop routing.
 *   - We do not persist state across runs or learn online; each run is fresh.
 *   - We do not rely on external data, clocks, or randomness.
 *
 * ===============================================================================================
 * SECTION 2: ECONOMICS AND COST MODEL
 * ===============================================================================================
 * Every trade has explicit and implicit costs. Understanding them is the difference between a
 * bot that "trades a lot" and a bot that actually makes money.
 *
 * Explicit per-order costs (charged by harness on submission/fill modeling):
 *   - Base transaction fee:       5,000 lamports per order
 *   - Priority fee:             100,000 lamports per order
 *   - Total fixed per order:    105,000 lamports (~0.000105 SOL)
 *
 * Implicit costs:
 *   - Protocol/creator curve charges: ~95 bps (about 0.95%) baked into the bonding-curve math.
 *     This means a round trip loses ~1.9% just to curve fees before price movement.
 *   - Slippage / price impact: we set max_slippage_bps = 1600 (16%) as a safety cap, but
 *     real impact depends on reserve depth. Buying into thin liquidity moves price against us.
 *   - Fill delay: decisions are made on slot s but execute at s+2. Two slots of latency means
 *     the price can move between decision and fill. This is adverse-selection risk.
 *   - Transaction failure rate: ~2% of txs fail. A failed buy means we paid nothing but also
 *     got no exposure; a failed sell means we remain exposed longer than intended. We budget
 *     for this by allowing 24 guardrail buy attempts to achieve 20 completed trips.
 *   - Opportunity cost: capital locked in a position or in-flight buy cannot be used elsewhere.
 *     With only 10 SOL and max 5 positions, idle/wrong positions are expensive.
 *
 * Break-even reasoning for a round trip:
 *   - Fixed fees: 2 orders * 105,000 = 210,000 lamports.
 *   - Curve fees: ~1.9% of notional. On a 0.012 SOL (12,000,000 lamport) ticket that's
 *     ~228,000 lamports.
 *   - Total friction per 0.012 SOL round trip: roughly 438,000 lamports (~3.65% of ticket).
 *   - Therefore a guardrail ticket needs > ~3.7% favorable move to break even, OR it must be
 *     treated as a "coverage cost" that the selective leg pays for. We accept that guardrail
 *     tickets are near break-even and aim to exit them quickly at +2% or cut at -5% to keep
 *     the expected loss per ticket small and bounded.
 *
 * Break-even reasoning for a selective 0.10 SOL ticket:
 *   - Fixed fees: 210,000 lamports (0.21% of 0.10 SOL) — much cheaper in relative terms.
 *   - Curve fees: ~1.9% of notional => ~1,900,000 lamports.
 *   - Total friction: ~2.11% of ticket. An +8% take-profit yields ~5.9% net, which is
 *     attractive. A -14% loss cut yields ~-16.1% net, which hurts but is survivable if
 *     winners outnumber losers.
 *
 * This is why the bot uses small fixed tickets for coverage and larger tickets only for
 * high-conviction setups: fixed fees punish tiny tickets, but large tickets on bad setups
 * punish the portfolio. The tiered sizing balances both.
 *
 * Reserve-depth constraint (economic, not just a rule):
 *   - The harness caps a buy to 1% of the mint's real SOL reserve at decision time.
 *   - A mint with 2 SOL reserve allows at most 0.02 SOL buy. A mint with 20 SOL reserve allows
 *     0.2 SOL. This naturally limits size on thin/young curves and permits size on deep ones.
 *   - We respect this as a safety feature: thin curves have high impact and are easy to rug.
 *
 * ===============================================================================================
 * SECTION 3: HARNESS GUARDRAILS (ENFORCED EXTERNALLY, RESPECTED INTERNALLY)
 * ===============================================================================================
 * The replay harness enforces hard rules. Violating them wastes orders or causes rejections;
 * respecting them proactively makes the bot predictable.
 *
 *   G1. Capital: 10 SOL total, non-leveraged, long-only. No borrowing, no shorting.
 *       => We never size above free cash. We treat free cash as sacred.
 *
 *   G2. Max 5 open positions (held tokens + buys in flight). This is a hard cap.
 *       => Before issuing a buy we compute freeSlots = max_open_positions - committedPositionCount().
 *          committedPositionCount() includes positions and pending buys, so it correctly
 *          accounts for in-flight orders that have not filled yet.
 *
 *   G3. At most 16 orders per reply. Sells must be emitted before buys.
 *       => We build one `orders` array, push all sells first, then buys. We check the cap
 *          before every push.
 *
 *   G4. Per-mint buy in one reply capped at 1% of real SOL reserve at decision time via
 *       state.maxBuyLamports(mint). Harness rejects over-ceiling buys.
 *       => We query the ceiling, clamp spend to it, and then haircut to 95% of ceiling to
 *          leave room for rounding / reserve drift between decision and execution.
 *
 *   G5. Fills are delayed by two slots (decision on slot s executes at s+2).
 *       => We never assume a buy filled immediately. We track pending orders via
 *          state.pending and avoid double-buying a mint that already has a buy in flight.
 *          We also avoid selling before a minimum settle window (ENTRY_SETTLE_SLOTS).
 *
 *   G6. Use state.freeCashLamports() for sizing (cash minus pending buy amounts & tx fees).
 *       => We read freeCashLamports() once per batch and decrement our local `freeCash`
 *          as we plan buys, including the per-order tx fee. This prevents over-commitment
 *          within a single batch.
 *
 *   G7. Costs: 5,000 lamport base fee + 100,000 lamport priority fee per order; ~95 bps
 *       protocol/creator curve charges; ~2% tx fail rate.
 *       => We keep a cash cushion (0.02 SOL guardrail / 0.30 SOL selective) so fees never
 *          strand us. We budget extra guardrail attempts for failures.
 *
 *   G8. Resting on cash is a real competitor.
 *       => We do not buy unless entry gates pass. No "spray and pray" in selective phase.
 *
 * ===============================================================================================
 * SECTION 4: THE TWO-PHASE ARCHITECTURE
 * ===============================================================================================
 * The bot runs as a single state machine with two phases, determined by a simple condition:
 *
 *     guardrailPhase = (completedTrips < REQUIRED_TRIPS)
 *
 * Phase A (guardrail / coverage):
 *   Purpose: guarantee the 20 required distinct round trips cheaply and reliably.
 *   Behavior:
 *     - Only buy mints that pass the conservative guardrail eligibility filter.
 *     - Only buy mints we have never bought before (distinctness).
 *     - Fixed ticket size: 0.012 SOL (just above the 0.01 SOL qualifying floor).
 *     - One buy per mint per decision; no averaging down.
 *     - Budget at most 24 buy orders total in Phase A (BUY_ORDER_BUDGET is 40 lifetime but
 *       guardrail budget is 24). The slack covers ~2% tx failures and a few bad fills.
 *     - Exit each guardrail leg quickly to recycle capital:
 *         * age > 25 slots since entry  OR
 *         * unrealized PnL >= +2% (take small win)  OR
 *         * unrealized PnL <= -5% (cut small loss)
 *     - A guardrail "trip" is counted only when: buy filled with quote_lamports >= 0.01 SOL
 *       AND we later observe a filled sell for that same mint. This matches the scoring rule.
 *   End condition: completedTrips >= 20. Then we stop guardrail buying entirely.
 *
 * Phase B (selective / alpha):
 *   Purpose: deploy remaining risk budget into high-conviction fresh flow to earn net PnL.
 *   Behavior:
 *     - Only buy mints that pass the stricter selective eligibility filter.
 *     - Never buy a mint that already completed a trip (no double-dipping; keeps book clean).
 *     - Rank candidates by a conviction score; buy top-ranked first.
 *     - Tiered sizing: 0.10 SOL base, 0.14 SOL mid-rank, up to ceiling for top rank.
 *     - Apply cash buffer (0.30 SOL) so we don't drain to zero and can still pay fees/exits.
 *     - Respect lifetime buy-order budget (40 total).
 *     - Exits are the full exit policy (profit target, trail, loss cut, stale, time, drain,
 *       flow reversal) — no forced fast guardrail exit in Phase B.
 *
 * Why two phases instead of one blended policy?
 *   - The 20-trip requirement is binary and disqualifying. Mixing it with alpha hunting risks
 *     running out of time/capital before coverage is done.
 *   - Coverage wants small, fast, diversified tickets. Alpha wants fewer, larger, higher-
 *     conviction tickets. Different sizing and exit regimes are cleaner than one compromise.
 *   - Once coverage is done, we can loosen the "never revisit" rule's opportunity cost and
 *     focus purely on expectancy.
 *
 * Phase transition is irreversible within a run (completedTrips only increments). This is
 * deliberate: we don't want to oscillate between modes.
 *
 * ===============================================================================================
 * SECTION 5: ENTRY FILTERS AND CONVICTION RANKING
 * ===============================================================================================
 * Entries are the highest-leverage decision. A bad entry pays fees immediately and risks
 * drawdown; a missed entry costs only opportunity. Therefore filters are conservative.
 *
 * --- 5a. Common preconditions (both phases) ---
 *   - Mint must not already be a held position.
 *   - Mint must not already have a buy order in flight (pending). Prevents double-entry.
 *   - Curve must exist in state and must not be complete/migrated.
 *   - Per-mint ceiling (state.maxBuyLamports) must be >= MIN_ROUND_TRIP_BUY (0.01 SOL).
 *     If the ceiling is below the qualifying floor, the trade cannot count and is not worth it.
 *   - We have free position slots and free cash for spend + tx fee.
 *   - We are within the order budget for the current phase.
 *
 * --- 5b. Guardrail eligibility (Phase A) ---
 *   guardrailEligible(coin, slot) requires ALL of:
 *     - vQuote > 0 and vToken > 0: curve has real reserves / price is computable.
 *     - trades >= 4: not a dead stub; some activity exists.
 *     - buys >= 2: at least minimal buy-side interest.
 *     - realQuote >= 1,200,000,000n (1.2 SOL): enough depth that 0.012 SOL is a small bite
 *       and the 1% ceiling will allow it.
 *     - slot - lastTradeSlot <= 2000: not stale; recent activity.
 *     - buyVolume not badly dominated by sellVolume (buyVolume*100 >= sellVolume*90 when
 *       buyVolume > 0): avoid obvious dump-in-progress.
 *     - flow not massively sell-skewed (if flowSell > flowBuy*3 and flowSell > 0.3 SOL): avoid
 *       acute sell pressure.
 *     - emaNow not more than 10% below emaPrior: avoid catching a falling knife.
 *
 *   Rationale: guardrail entries should be "boringly safe." We are not trying to pick winners,
 *   we are trying to get 20 clean round trips through. The filter rejects the worst cases
 *   (dead, draining, stale, crashing) while leaving enough candidates to fill 20 trips.
 *
 * --- 5c. Selective eligibility (Phase B) ---
 *   selectiveEligible(coin, slot) requires ALL of:
 *     - vQuote > 0 and vToken > 0.
 *     - trades >= MIN_TRADES_FOR_SELECTIVE (10): real activity, not a stub.
 *     - buys >= 4 and sells >= 1: two-sided market with meaningful buy participation.
 *     - buyVolume * 100 >= sellVolume * 120: cumulative buy volume at least 20% above sells.
 *       This is a net-demand proxy.
 *     - flowBuy * 100 >= flowSell * 130: recent flow is buy-dominated by 30%+. More sensitive
 *       than cumulative volume; catches current momentum.
 *     - realQuote >= SELECTIVE_RESERVE_FLOOR (2 SOL): enough depth for a 0.10-0.20 SOL buy
 *       within the 1% cap (2 SOL reserve => 0.02 SOL cap is borderline, but we still require
 *       the floor; actual ceiling check is separate and binding).
 *     - slot - lastTradeSlot <= FRESH_SLOT_LIMIT (800): fresh flow only. Stale mints are
 *       illiquid and prone to gaps.
 *     - emaNow > 0 and emaPrior > 0: EMA initialized.
 *     - emaNow * 100 >= emaPrior * 101: EMA rising by at least 1% (price slope positive).
 *       This is the momentum confirmation.
 *     - Not in "drained after peak" state: if realPeak > 6 SOL and realQuote < half peak,
 *       skip (curve has already dumped).
 *     - buyVolume >= 1,500,000,000n (1.5 SOL): minimum cumulative buy interest.
 *     - flowBuy >= 200,000,000n (0.2 SOL): minimum recent buy interest.
 *
 *   Rationale: selective entries must pay for themselves and then some. We demand both
 *   cumulative and recent buy dominance, positive momentum, freshness, and depth. This is
 *   intentionally strict; false negatives (missed trades) are cheaper than false positives.
 *
 * --- 5d. Conviction ranking ---
 *   When multiple candidates qualify in the same batch, we rank them by convictionScore().
 *   The score is a deterministic linear combination of observable signals:
 *
 *     netSol      = (buyVolume - sellVolume) / 1e9        (cumulative net demand, SOL)
 *     recentSol   = (flowBuy - flowSell) / 1e9            (recent net demand, SOL)
 *     activity    = min(trades, 300)                        (capped activity count)
 *     thrust      = emaNow / emaPrior                       (momentum ratio)
 *     reservePart = min(realQuote / 1e9, 30)               (depth, capped)
 *     flowRatio   = flowBuy / flowSell (or 3 if no sells)  (recent buy/sell ratio)
 *
 *     rank = netSol * 0.4
 *          + recentSol * 2.0
 *          + activity * 0.015
 *          + (thrust - 1) * 250
 *          + reservePart * 0.05
 *          + flowRatio * 0.8
 *
 *   Phase B bonuses:
 *     +2 if recentSol > 0.5   (meaningful recent net inflow)
 *     +2 if thrust > 1.03     (strong momentum)
 *     +1 if realQuote > 5 SOL (deep reserve, more room)
 *
 *   Why these weights:
 *     - recentSol has the highest weight (2.0 per SOL) because recent flow is the most
 *       actionable signal under a 2-slot delay.
 *     - thrust is amplified (*250 on the small delta) so a 2% EMA move contributes ~5 points,
 *       comparable to a few SOL of recent flow. Momentum matters.
 *     - netSol is lower weight (0.4) because cumulative volume can be old/news.
 *     - activity is tiny (0.015) — just a tiebreaker to prefer liquid mints.
 *     - reservePart is small — depth is good but not a buy signal by itself.
 *     - flowRatio rewards clean buy dominance.
 *
 *   Sorting: descending by rank, then ascending by mint id for determinism (stable tie-break).
 *
 * ===============================================================================================
 * SECTION 6: SIZING MATH AND CLAMPS
 * ===============================================================================================
 * Sizing is where risk is actually controlled. We size per-order, per-mint, and per-batch.
 *
 * --- 6a. Base ticket selection ---
 *   Phase A (guardrail):
 *     spend = GUARDRAIL_TICKET = 12_000_000n (0.012 SOL)
 *     Fixed, no rank-based scaling. The goal is coverage, not conviction.
 *
 *   Phase B (selective):
 *     spend = 100_000_000n (0.10 SOL)           default
 *     spend = 140_000_000n (0.14 SOL)           if rank > 8  (stronger conviction)
 *     spend = SELECTIVE_CEILING = 200_000_000n  if rank > 15 (top conviction, 0.20 SOL)
 *
 *     Then apply a cash-proportional cap:
 *       cashBound = (freeCash - 150_000_000n) / 2n  when freeCash > 200_000_000n
 *       spend = min(spend, cashBound)
 *     This prevents a single buy from consuming more than half the disposable cash,
 *     preserving room for other entries and exit fees.
 *
 * --- 6b. Hard clamps (always applied, in order) ---
 *   1. Ceiling clamp: spend = min(spend, ceiling) where ceiling = state.maxBuyLamports(mint).
 *   2. Ceiling haircut: if ceiling > 0 and spend*100 > ceiling*95 then
 *        spend = (ceiling * 95n) / 100n.
 *      This 5% haircut protects against reserve drift between decision and execution.
 *   3. Minimum floor: if spend < MIN_ROUND_TRIP_BUY (0.01 SOL), skip. A buy below 0.01 SOL
 *      would not count as a qualifying leg and is not worth the fixed fee.
 *   4. Cash check: if freeCash < spend + perOrderFee, skip.
 *   5. Cushion check (Phase B): afterSpend = freeCash - (spend + perOrderFee);
 *      if afterSpend < SELECTIVE_CASH_CUSHION (0.30 SOL), skip.
 *      This keeps a reserve for tx fees, slippage, and future exits.
 *   6. Cushion check (Phase A): only enforced once coverage is already done (defensive;
 *      in practice Phase A ends at 20). Uses GUARDRAIL_CASH_CUSHION (0.05 SOL).
 *
 * --- 6c. Per-batch / per-run limits ---
 *   - Max 16 orders per batch (caps.max_orders_per_batch, enforced by harness too).
 *   - Sells are pushed before buys, so exit liquidity is prioritized.
 *   - Max 5 open positions total (including pending buys) — tracked via freeSlots.
 *   - One buy per mint per decision (we skip mints with pending buys or existing positions).
 *   - No averaging down: once we have a position or a prior buy record (in guardrail phase),
 *     we do not buy again.
 *   - Lifetime buy order budget: 40 total (BUY_ORDER_BUDGET).
 *   - Guardrail buy order budget: 24 (GUARDRAIL_ORDER_BUDGET) while in Phase A.
 *
 * --- 6d. Slippage ---
 *   - SLIPPAGE_BPS = 1600 (16%) on every order, both buys and sells.
 *   - This is wide enough to tolerate normal curve movement over 2-slot delay, but the
 *     harness still bounds execution by available reserves. We prefer a fill with slippage
 *     over a rejected order when our edge thesis is intact.
 *
 * --- 6e. Fee accounting ---
 *   - perOrderFee = state.txFeeLamports() (base + priority, 105,000 lamports).
 *   - We subtract (spend + perOrderFee) from our local freeCash immediately when planning
 *     a buy, so subsequent buys in the same batch see reduced cash.
 *   - We do not subtract sell fees from freeCash (sells return cash), but the harness
 *     accounts for them on execution.
 *
 * ===============================================================================================
 * SECTION 7: EXIT POLICY IN EVALUATION ORDER
 * ===============================================================================================
 * Exits are evaluated once per batch per held position. Sells are emitted before any buys.
 * The policy is deliberately ordered: take clear wins, protect gains with a trail, cut losses,
 * then handle staleness/time/structural decay. First matching rule wins.
 *
 * Important preconditions before any ordinary exit:
 *   - The curve must exist and not be complete. (Complete curve => skip; nothing to do.)
 *   - The position must have been held for at least ENTRY_SETTLE_SLOTS (6 slots) since
 *     entry. This prevents churn during the 2-slot fill latency window and avoids selling
 *     before we have a reliable fill record. The settle gate applies to both normal and
 *     guardrail-forced exits in the main loop (the guardrail function itself uses age).
 *   - No pending sell already queued for this mint. Prevents double-sell.
 *
 * Exit evaluation order (first match wins):
 *
 *   1. PROFIT TARGET (+8%)
 *      Condition: gainBps >= PROFIT_TARGET_BPS (800 bps)
 *      where gainBps = ((value - cost) * 10_000n) / cost
 *      Reason: +8% gross clears fees comfortably (~5.9% net on a 0.10 SOL ticket) and locks
 *      in a real win. Pump.fun curves can reverse fast; taking 8% is disciplined.
 *
 *   2. TRAILING STOP (arm at +8%, fire on 3.5% giveback from peak)
 *      Condition: peakBps >= TRAIL_TRIGGER_BPS (800) AND
 *                 givebackBps = ((peakValue - value) * 10_000n) / peakValue >= TRAIL_DROP_BPS (350)
 *      Reason: lets winners run past +8% if momentum continues, but protects most of the gain
 *      once the move fades. The 3.5% giveback is wide enough to ignore noise but tight enough
 *      to avoid round-tripping a big winner back to breakeven.
 *      Implementation note: peakValue is tracked per mint in the TradePlan and updated to the
 *      current liquidation value whenever we evaluate the position.
 *
 *   3. LOSS CUT (-14%)
 *      Condition: gainBps <= -LOSS_CUT_BPS (-1400 bps)
 *      Reason: caps downside. A -14% loss on a 0.12 SOL selective-sized ticket is painful but
 *      survivable; without a cut, a rug or drain can take -50%+ and wreck drawdown.
 *
 *   4. STALE EXIT (no trade for 3500 slots)
 *      Condition: slot - coin.lastTradeSlot > QUIET_EXIT_SLOTS (3500)
 *      Reason: a quiet mint is dead capital. It also signals loss of interest / liquidity.
 *      Freeing the slot lets us redeploy into active flow.
 *
 *   5. TIME EXIT (held > 9000 slots)
 *      Condition: plan exists and (slot - plan.entrySlot) > MAX_LIFETIME_SLOTS (9000)
 *      Reason: hard maximum hold. Prevents bag-holding into the end of the window. Even a
 *      flat position has opportunity cost.
 *
 *   6. CURVE DRAIN
 *      Condition: coin.realPeak > 4_000_000_000n (4 SOL) AND
 *                 coin.realQuote * 4n < coin.realPeak * 2n (current < 50% of peak)
 *      Reason: a curve that had real liquidity and then lost half of it is experiencing
 *      structural outflow. This is a rug/drain signature. Exit regardless of our PnL.
 *
 *   7. FLOW REVERSAL
 *      Condition: coin.flowSell > coin.flowBuy * 2n AND coin.flowSell > 500_000_000n (0.5 SOL)
 *      Reason: recent sells dominating buys by 2x with meaningful absolute sell volume means
 *      the immediate pressure is against us. Better to exit early than wait for loss cut.
 *
 *   8. PHASE A GUARDRAIL FAST EXIT (only while guardrailPhase is true)
 *      Condition (forcedGuardrailExit):
 *        - plan exists, was bought, not tripDone, entryCost >= MIN_ROUND_TRIP_BUY
 *        - AND (age > 25 slots OR pnlBps >= +200 (+2%) OR pnlBps <= -500 (-5%))
 *      Reason: coverage tickets must recycle fast. We need capital and slots back to complete
 *      20 trips. A +2% take-profit covers some friction; a -5% cut bounds loss; the 25-slot
 *      age limit prevents lingering.
 *
 * Note on ordering: profit target is checked before trailing so that an exact +8% hit
 * exits cleanly. Trailing is checked before loss cut so a profitable position that peaked
 * high gets a trail exit rather than waiting to become a loser. Structural exits (drain,
 * flow reversal) come after PnL exits because PnL is the ground truth of our position.
 *
 * Sells are always full-position exits (token_amount = holding.token_amount). We do not
 * partially scale out; simplicity and determinism are preferred, and partial exits would
 * complicate trip accounting.
 *
 * ===============================================================================================
 * SECTION 8: POSITION ACCOUNTING
 * ===============================================================================================
 * Correct accounting is essential for both the guardrail trip counter and for avoiding
 * duplicate/rule-breaking orders.
 *
 * --- 8a. Data structures ---
 *   book: Map<mint, CoinStats>
 *     - Rolling per-mint market state derived from CreateEvent/TradeEvent/MarkEvent.
 *     - Holds reserves, volumes, EMA, flow-window totals, last trade slot, peak reserve.
 *     - Purely observational; no decision state.
 *
 *   history: Map<mint, TradePlan>
 *     - Per-mint our own trading history/plan.
 *     - Fields:
 *         entrySlot:   slot of the buy fill we recorded (decision slot from fill)
 *         entryCost:   quote_lamports spent on the filled buy (lamports)
 *         everBought:  true once any buy filled
 *         tripDone:    true once a qualifying round trip completed
 *         peakValue:   highest observed liquidation value since entry (for trailing stop)
 *     - A mint can have a plan even if not currently held (after a completed trip).
 *
 *   completedTrips: number
 *     - Count of distinct mints with a completed qualifying round trip.
 *     - Incremented only when a sell fill is observed for a mint that:
 *         had everBought && !tripDone && entryCost >= MIN_ROUND_TRIP_BUY.
 *
 *   buyFillsSeen: number
 *     - Diagnostic counter of filled buys observed. Not used for decisions but kept for
 *       symmetry and easy debugging.
 *
 *   buyOrdersIssued: number
 *     - Count of buy orders we emitted (planned) over the lifetime of the run.
 *     - Used to enforce GUARDRAIL_ORDER_BUDGET and BUY_ORDER_BUDGET.
 *     - Counts issued orders, not fills (conservative: failures still consume budget).
 *
 * --- 8b. Fill processing ---
 *   We process batch.fills every batch:
 *     - buy fill (status filled): create/update TradePlan. Set everBought, record entryCost,
 *       entrySlot, initialize peakValue to entryCost. If a plan existed (shouldn't in normal
 *       flow due to no-rebuy rules), we overwrite with the latest fill.
 *     - sell fill (status filled): if plan qualifies (everBought, not tripDone, entryCost >=
 *       0.01 SOL), mark tripDone and increment completedTrips.
 *
 *   We only count 'filled' status. Rejected/failed orders do not create phantom trips.
 *
 * --- 8c. Pending-order awareness ---
 *   Before buying: scan state.pending for any pending buy for the same mint. Skip if found.
 *   Before selling: scan state.pending for any pending sell for the same mint. Skip if found.
 *   This prevents duplicate orders that would waste fees or violate intent.
 *
 *   We also use state.committedPositionCount() for slot accounting, which includes pending
 *   buys. This is safer than counting only settled positions.
 *
 * --- 8d. Position value estimation ---
 *   liquidationValue(tokenAmount, coin) computes the expected quote out from the constant-
 *   product curve:
 *     invariant = vQuote * vToken
 *     nextToken = vToken + tokenAmount
 *     nextQuote = invariant / nextToken
 *     proceeds  = vQuote - nextQuote
 *   This is an estimate (actual fill depends on execution slot and slippage), but it is
 *   deterministic and good enough for exit decisions. If reserves are missing/zero, returns 0n.
 *
 * --- 8e. Cash accounting within a batch ---
 *   freeCash starts as state.freeCashLamports() (which already excludes pending buy amounts
 *   and tx fees reserved by the harness). As we plan buys we subtract (spend + perOrderFee).
 *   We do not add proceeds from planned sells because sells settle later (s+2). This is
 *   conservative and prevents over-spending.
 *
 * ===============================================================================================
 * SECTION 9: DETERMINISM ARGUMENT
 * ===============================================================================================
 * The bot must be deterministic: same replay input => same decisions => same result.
 * We satisfy this by construction:
 *
 *   D1. No clock/time: we never read Date.now(), performance.now(), or wall-clock time.
 *       All time-like reasoning uses slot numbers from the replay (batch.slot, event.slot).
 *
 *   D2. No randomness: no Math.random(), no crypto RNG, no UUIDs, no non-deterministic
 *       iteration over hash seeds. All randomness would break replay reproducibility.
 *
 *   D3. No network: no fetch, no sockets, no external APIs. The only I/O is the harness
 *       callback interface.
 *
 *   D4. No file I/O: we do not read or write files during execution. State lives only in
 *       module-level memory for the duration of the run.
 *
 *   D5. Pure decision function of replay state: onBatch reads only (state, batch) provided
 *       by the harness and our own module-level maps that were derived exclusively from
 *       prior batches in the same run. No hidden inputs.
 *
 *   D6. Deterministic iteration order:
 *       - Map iteration in JS preserves insertion order, which is deterministic given the
 *         same event sequence. We iterate state.positions and book/maps in that order.
 *       - When we build the candidate shortlist we sort explicitly by (rank desc, mint asc).
 *         The mint tie-break is a string comparison, fully deterministic.
 *       - We do not rely on object property enumeration order for logic (and where we do
 *         iterate objects from the harness, the harness defines them).
 *
 *   D7. Integer arithmetic for money: all lamport/token amounts use bigint. No floating
 *       point in financial calculations. The only floats are in convictionScore(), which
 *       is used only for ranking (and ties are broken by mint string). Even if float math
 *       had tiny platform variance (it doesn't in practice for these values on Node 22),
 *       the mint tie-break and integer gates would keep behavior stable. In practice Node
 *       22/V8 gives deterministic float results for the same operations.
 *
 *   D8. No mutation of harness objects beyond reading them. We treat batch/state as input.
 *
 *   D9. Module state resets naturally per process/run. The harness runs the bot as a fresh
 *       process for a replay, so module-level maps start empty each time.
 *
 * Given the same harness version, same replay data, and same Node 22 runtime, this bot will
 * emit the same orders on the same slots every time.
 *
 * ===============================================================================================
 * SECTION 10: PARAMETER TABLE WITH RATIONALE
 * ===============================================================================================
 * Each parameter is listed with its value, unit, and why it was chosen.
 *
 *   NAME                          VALUE            UNIT / TYPE   RATIONALE
 *   ----------------------------  ---------------  ------------  --------------------------------
 *   SOL                           1_000_000_000n   lamports      Constant: 1 SOL in lamports.
 *   MIN_ROUND_TRIP_BUY            10_000_000n      lamports      Qualifying floor (0.01 SOL).
 *                                                              Must match scoring rule exactly.
 *   GUARDRAIL_TICKET              12_000_000n      lamports      0.012 SOL. Slightly above floor
 *                                                              so small slippage/rounding
 *                                                              doesn't drop us below 0.01.
 *   SELECTIVE_CEILING             200_000_000n     lamports      0.20 SOL max selective ticket.
 *                                                              Caps single-trade risk.
 *   SELECTIVE_RESERVE_FLOOR       2_000_000_000n   lamports      2 SOL min reserve. Ensures
 *                                                              depth and a usable 1% ceiling.
 *   REQUIRED_TRIPS                20               count         Hard validity requirement.
 *   BUY_ORDER_BUDGET              40               orders        Lifetime buy cap. Prevents
 *                                                              runaway churn/fees.
 *   GUARDRAIL_ORDER_BUDGET        24               orders        Phase A buy cap. 20 needed +
 *                                                              4 slack for ~2% fails.
 *   MIN_TRADES_FOR_SELECTIVE      10               trades        Filters stubs; needs real flow.
 *   FRESH_SLOT_LIMIT              800              slots         Selective freshness window.
 *                                                              Avoids stale/illiquid mints.
 *   PROFIT_TARGET_BPS             800n             bps           +8%. Clears fees, banks win.
 *   LOSS_CUT_BPS                  1400n            bps           -14%. Bounds downside.
 *   TRAIL_TRIGGER_BPS             800n             bps           Arm trail after +8% gain.
 *   TRAIL_DROP_BPS                350n             bps           Exit on 3.5% giveback from peak.
 *                                                              Balances noise vs protection.
 *   MAX_LIFETIME_SLOTS            9000             slots         Max hold time. Frees capital.
 *   QUIET_EXIT_SLOTS              3500             slots         Exit if no trades for 3500 slots.
 *                                                              Dead capital / illiquidity.
 *   ENTRY_SETTLE_SLOTS            6                slots         Min hold before ordinary sell.
 *                                                              Covers 2-slot fill delay + margin.
 *   SLIPPAGE_BPS                  1600             bps           16% max slippage. Wide enough
 *                                                              for 2-slot latency moves.
 *   FLOW_WINDOW                   500              slots         Rolling window for flow stats.
 *   PRICE_ONE                     10^18n           fixed-point   Price scale for EMA math.
 *   GUARDRAIL_CASH_CUSHION        50_000_000n      lamports      0.05 SOL reserve in Phase A.
 *   SELECTIVE_CASH_CUSHION        300_000_000n     lamports      0.30 SOL reserve in Phase B.
 *                                                              Keeps fees/exit room.
 *   Guardrail reserve floor       1_200_000_000n   lamports      1.2 SOL min for guardrail.
 *   Guardrail max staleness       2000             slots         Guardrail freshness limit.
 *   Guardrail fast age            25               slots         Max age before forced exit.
 *   Guardrail take bps            200n             bps           +2% quick take profit.
 *   Guardrail cut bps             500n             bps           -5% quick loss cut.
 *   Selective rank mid            8                rank          Threshold for 0.14 SOL ticket.
 *   Selective rank ceiling        15               rank          Threshold for 0.20 SOL ticket.
 *   Drain peak min                4_000_000_000n   lamports      4 SOL peak before drain rule.
 *   Drain ratio                   < 50% of peak    ratio         Structural outflow trigger.
 *   Flow reversal sell min        500_000_000n     lamports      0.5 SOL recent sell minimum.
 *   Flow reversal ratio           sell > 2*buy     ratio         Acute sell pressure trigger.
 *
 * All values are conservative by design. The bot prefers missing a marginal trade over taking
 * a bad one, because resting cash has zero downside and fees are certain.
 *
 * ===============================================================================================
 * SECTION 11: FAILURE MODES CONSIDERED
 * ===============================================================================================
 * We explicitly considered the following failure modes and how the design responds.
 *
 *   F1. Failure to reach 20 round trips.
 *       Cause: too-strict filters, too few buys, or tx failures.
 *       Mitigation: guardrail phase uses relaxed filter, fixed small ticket, 24-order budget
 *       (4 extra), never revisits mints in Phase A, and exits quickly to recycle slots/cash.
 *
 *   F2. Round trips not qualifying (buy < 0.01 SOL).
 *       Cause: sizing below floor or ceiling haircut too aggressive.
 *       Mitigation: GUARDRAIL_TICKET is 0.012 SOL (20% above floor). We reject any spend
 *       below MIN_ROUND_TRIP_BUY. Ceiling check ensures we only enter when ceiling allows.
 *
 *   F3. Drawdown > 50%.
 *       Cause: many concurrent losers, oversized positions, or bag-holding a rug.
 *       Mitigation: max 5 positions, -14% loss cut, -5% guardrail cut, drain exit, flow
 *       reversal exit, stale/time exits, cash cushion, no averaging down.
 *
 *   F4. Fee bleed from overtrading.
 *       Cause: buying every mint, churning exits.
 *       Mitigation: strict entry filters, order budgets (24/40), one buy per mint, settle
 *       window prevents rapid re-sell, resting cash is allowed.
 *
 *   F5. Buying a rug / instant dump.
 *       Cause: thin liquidity, no real demand, creator dump.
 *       Mitigation: reserve floor, trade-count minimum, buy/sell volume balance, EMA slope
 *       check, flow reversal exit, drain exit, loss cut. 2-slot delay is unfixable but
 *       sizing limits damage.
 *
 *   F6. Stale pending-order double spend.
 *       Cause: issuing another buy while one is in flight; or selling twice.
 *       Mitigation: scan state.pending for same-mint same-side orders before acting.
 *       Use committedPositionCount() and freeCashLamports() which include pending.
 *
 *   F7. Over-commitment within a single batch.
 *       Cause: multiple buys planned against the same free cash.
 *       Mitigation: local freeCash decremented by (spend + perOrderFee) after each planned
 *       buy; freeSlots decremented too.
 *
 *   F8. Selling before buy settles (fill delay confusion).
 *       Cause: 2-slot delay means position appears later; early decisions may misread.
 *       Mitigation: ENTRY_SETTLE_SLOTS = 6 minimum hold before ordinary sells; guardrail
 *       forced exit uses its own age but still sits behind the settle gate in the loop,
 *       which is conservative. Peak/cost tracking is updated on fills.
 *
 *   F9. Curve completes/migrates while we hold.
 *       Cause: bonding curve graduates; trading rules change.
 *       Mitigation: skip mints where curve.complete is true for both entry and exit.
 *
 *   F10. Division by zero / missing reserves.
 *        Cause: malformed or early event with zero reserves.
 *        Mitigation: all price/value functions guard against zero denominators and return 0n.
 *        Eligibility requires vQuote > 0 and vToken > 0.
 *
 *   F11. Floating point drift in money.
 *        Cause: JS number precision.
 *        Mitigation: all money is bigint lamports. Floats used only for ranking score.
 *
 *   F12. Order cap overflow (>16 per batch).
 *        Cause: too many exits + entries.
 *        Mitigation: check orders.length >= caps.max_orders_per_batch before every push.
 *        Sells are prioritized so risk reduction always fits.
 *
 *   F13. Rebuying a mint that already completed a trip.
 *        Cause: wasted complexity and possible confusion.
 *        Mitigation: guardrail phase skips seen.everBought; selective phase skips seen.tripDone.
 *
 *   F14. Cash drain leaving no fee budget.
 *        Cause: sizing to exact free cash.
 *        Mitigation: subtract perOrderFee in planning; enforce cash cushions; keep 0.05/0.30 SOL.
 *
 *   F15. Adverse selection on stale mints.
 *        Cause: buying a mint that last traded long ago.
 *        Mitigation: freshness gates (2000 slots guardrail, 800 slots selective) and quiet exit.
 *
 * ===============================================================================================
 * SECTION 12: TUNING HISTORY NOTES
 * ===============================================================================================
 * These notes summarize the tuning intent behind the current parameter set. They are not
 * a claim of optimality, only a record of the design reasoning used for this version.
 *
 *   Round 1 (baseline):
 *     - Established the two-phase structure: guardrail coverage then selective alpha.
 *     - Chose 0.012 SOL guardrail ticket to safely clear the 0.01 SOL qualifying floor.
 *     - Set 24 guardrail order budget for 20 required trips (20% slack for tx failures).
 *     - Used simple momentum + reserve + flow gates. Result: reliable coverage, modest PnL.
 *
 *   Round 2 (current):
 *     - Restored the proven guardrail budget / Phase A/B gates after an over-permissive
 *       rewrite caused fee bleed and missed coverage reliability.
 *     - Capped total buy orders (40 lifetime) to prevent churn.
 *     - Made exits and sizing pending-aware (pending sell/buy checks, committedPositionCount,
 *       freeCashLamports decrement). This fixed double-order and over-commit edge cases.
 *     - Kept selective sizing tiered (0.10 / 0.14 / 0.20 SOL) but bounded by half of
 *       disposable cash to reduce single-hit drawdown.
 *     - Kept profit target at +8% and loss cut at -14% (2.8:1 reward/risk on gross bps,
 *       roughly 2:1 net after fees) which matches the observed curve reversal speed.
 *     - Added flow-reversal and drain exits to catch structural dumps earlier than the
 *       generic loss cut.
 *     - Confirmed settle window (6 slots) avoids selling into fill-latency confusion.
 *
 *   Known tradeoffs:
 *     - The bot may under-trade in quiet windows; this is accepted (cash is safe).
 *     - The 16% slippage cap is permissive; it favors fills over rejects. Tightening it
 *       would reduce bad fills but increase missed exits during fast moves.
 *     - Guardrail tickets are near break-even by design; they are a compliance cost.
 *     - Selective phase is strict and may miss some winners; it prioritizes drawdown control.
 *
 *   What we would watch in future sweeps (if allowed):
 *     - PROFIT_TARGET_BPS / TRAIL_DROP_BPS balance (let winners run vs bank gains).
 *     - FRESH_SLOT_LIMIT sensitivity (freshness vs candidate count).
 *     - SELECTIVE_CASH_CUSHION (deploy more vs keep safety buffer).
 *     - Guardrail age limit (25 slots) vs trip completion speed.
 *
 * ===============================================================================================
 * END OF DESIGN DOCUMENT
 * ===============================================================================================
 * Implementation follows. The code is the source of truth for behavior; this header is the
 * source of truth for intent. Keep them consistent when changing parameters.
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
const LOSS_CUT_BPS = 1400n; // -14%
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
