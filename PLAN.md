# DEX pool tracker — plan, status and decisions

Last updated 2026-12-26. ETH first; other chains follow the same code with their own `src/chains/<chain>.ts`.

The tracker watches DEX pools on one chain, keeps their state block by block from logs, and will
publish it to Redis for consumers on the same VPS. Order of work (D31): finish and launch v2, then
v4 and v3 together, then Redis, then the other chains.
`src/tracker/README.md` describes the running system; this file is the plan and the log of
decisions behind it.

---

## Part 1 — Executed

### Phase 0 — Scaffolding
Bun runtime and `bun:test`, viem, TypeScript with the `@/*` alias, `bun:sqlite` (built in, WAL).
No git commits by the assistant; the user commits.

### Phase 1 — Foundations
- `src/chains/`: `ChainConfig` per chain (`NormalizedChain` name + viem `Address` as identity,
  never numeric chain id), RPC endpoints with **measured** capabilities (probe output, not hand-edited),
  roles per endpoint, reorg depth, discovery confirmations, `getLogs` limits, multicall3, wrapped native.
- `src/tracker/db/`: SQLite migrations (`pools` registry, `tokens`, `coverage`, `cursors`, `checkpoints`,
  `whitelist_entries`), repositories per table.
- `src/pools/v2|v4`: protocol descriptors (factories, init code hashes, fee sources, events), core math
  (CPMM, tick math, swap math), PoolId/hook helpers.
- Whitelist manager (now `src/tracker/whitelist/`): N `TokenSource`s → one effective set with roles
  `deny > hub > target > connector`; failed/empty/malformed refreshes change nothing; mass-removal guard;
  grace period; native alias of wrapped native. Manual source (`src/sources/manual/`).
- Deploy-block finder tool (binary search on `eth_getCode`).

### Phase 2 — Discovery sources
GraphQL client for The Graph gateway (`GRAPH_API_KEY` in `.env`, never read by the assistant);
subgraph `DiscoverySource` for v2 and v4; `allPairsLength` completeness check; v4 PoolId derivation
verified against `topics[1]`.

### Phase 3 — Log infrastructure and state engine (3a–3h), reviewed and fixed
- **3a providers**: viem clients per endpoint, rate limits, cooldowns, failover, `RpcError.kind`
  classification, `pool.use({ role, needsArchive?, accepts?, exclude? })`, `endpoint.together(n)`.
- **3b logs**: adaptive range controller (ceiling per endpoint + filter shape, learned only from a
  stated cap or a full page; `unsupported` at 1 block), `getLogsPage`, `LogSource`.
- **3c head tracker**: bounded header journal, parent-hash verification, second-endpoint check, lower
  head needs confirmation. **One per chain**, shared by discovery and every state poller.
- **3d discovery**: creation-log decoders per registered deployment, resumable coverage, 32-block
  confirmation, `PairCreated` address-filtered per factory; v4 `Initialize` per PoolManager.
- **3e census**: topic-only `PairCreated` scan of *all* emitters into `ETH.census.db` with creation
  position; incremental import into the registry; `--redate` re-read of positions.
- **3f state engine**: `StreamScope {chain, family, stream}` (`"v2"` chain-wide Sync; v4 = PoolManager),
  `createStateStream` (`applyPage`, `rollback`, `admit(entries, at)`, `evict`, `markResyncing`, statuses),
  undo journal (memory-only, records admit blocks), page validation against the header journal,
  witnesses only inside the reorg window, poller with `admit(read)` that holds the cursor.
- **3g checkpoints**: keyed `(chain, family, stream, block[, pool])` with per-pool status; keep 3;
  restore the newest canonical one; migration consent (`--migrate`).
- **3h runner + metrics**: discovery cycles, budgets, signals, exit codes, JSON metrics line.
- **Review fixes** F1–F7 + A: migrations on startup; range-controller over-learning; 65 header
  requests per page → witnesses inside reorg window only; undated census/registry rows re-dated live
  (543k census rows, 12,895 registry rows, 0 disagreements); incremental census import; one head
  tracker + admit + per-pool status; tip mode measured live (150 blocks) → **by-hash reads inside
  the reorg window** (`getLogs.tipByBlockHash`, ETH on), ranges for catch-up.

Data at the end of Phase 3: `data/ETH.db` (registry 522,756 / 8,004 / 4,774 / 140,766 pools, all
dated, migrations 1–3), `data/ETH.census.db` (543,348 pools, all dated). After the first real run
(2026-10-02, below): registry 523,512 Uniswap v2 / 8,024 PancakeSwap / 4,776 SushiSwap / 149,356 v4,
covered to block 26,101,086; census 544,219 pools; three v2 checkpoints, newest at 26,101,118.

### Phase 4 — v2 workflow (in progress)
- **Step 0 — layout**: token sources moved to `src/sources/` (`types.ts`, `manual/index.ts`,
  `manual/tokens.<CHAIN>.json`); whitelist manager/config to `src/tracker/whitelist/`.
- **4a — state**: event decoders in pools (`src/pools/v2/protocols/univ2-events.ts`: `decodeSync`,
  `decodePairCreated`, lowercase addresses, all validation); `src/tracker/v2/state/`:
  `V2TrackedState = Pick<V2PricingState, "reserve0" | "reserve1" | "blockNumber">`, `decodeSyncLog`,
  `applySync` (last Sync in a block wins), checkpoint codec, `createV2Stream`.
- **4b — snapshot**: `createV2Snapshot` → `readReserves(pairs, at)`: multicall `getReserves` pinned by
  block, `state` role with `recentState`, pages by the endpoint's `maxMulticallCalls` (500 when
  unmeasured), failed calls reported never admitted. Live-verified: 40 real pairs, two endpoints,
  identical answers.
- **Probe side-step**: multicall ladder (100 → 8,000 `getReserves` over real pairs) added to
  `rpc-probe`; `RpcCapabilities.maxMulticallCalls?` optional. **Not re-run** (declined); ETH pages at 500.
- **4c — tracking policy**: `listPoolsByTokens` (both tokens in S, JSON-array binding);
  `src/tracker/v2/selection/`: `selectEligible`, `planMembership`, `createV2Selection.reconcile`
  (evict what left S, admit the rest in one batch at the cursor, report failed reads).
- **Code structure** (Part 4 rule rewritten): the v2 layer is plain functions — `readV2Reserves(pool,
  config, pairs, at)` (was `createV2Snapshot`), `updateTrackedPairs({ db, pool, config, whitelist,
  stream, poller })` (was `createV2Selection.reconcile` + the `V2Membership` wrapper); `createV2Poller`
  (the `Sync` query + gap policy) lives in `v2/state/`.
- **4e — workflow**: `src/tracker/v2/workflow/`, class `V2Workflow`, `step(update, whitelist)` once per
  shared head update. No stream yet → newest canonical checkpoint (polled from the next update, which
  replays N+1 onward), else a snapshot at head. Gap over `stateGapThresholdBlocks` → snapshot at head,
  never a Sync replay. Stream-level `recovery-required` → bootstrap again automatically; head-tracker
  `recovery-required` → throws. Resyncing pairs are re-read in the admit batch (`planMembership` →
  `resync`). Checkpoint after every snapshot, every `checkpointIntervalBlocks` (ETH 25), and at once
  when a rollback takes the cursor below the last save. A new stream replaces the old one only after
  its pinned read succeeds.
- **State engine classes**: `StateStream<State, Event>` (was `createStateStream`; a thin class over the
  plain `applyPage`, `rollback` and membership functions, which now call `normalizePoolId(core.scope, …)`
  instead of a stored closure), `StatePoller<State, Event>` (was `createStatePoller`; the former inner
  functions are private methods; the poll result is the explicit `PollResult` type), `StreamFreshness` (was `createStateStatus`). v2 names
  them: `V2Stream = StateStream<V2TrackedState, V2SyncEvent>`, `V2Poller = StatePoller<…>`. Same logic
  and the same test count as before the conversion.
- **Head tracker class**: `HeadTracker` (was `createHeadTracker`): the former inner functions are
  private methods, the header journal is the private `journal` field, `chain` is a `NormalizedChain`.
  Same logic and the same test count.
- **4f — runner**: `main.ts ETH` runs the full mode unless `--discovery-only`. Each cycle: one
  `pollHead` (a head that moved during verification is retried next cycle) → discovery when
  `discoveryReady(update)` (stops on a reorg beyond its confirmation horizon) → `v2.step(update,
  whitelist.effective())`. `startWhitelist` applies the manual list before the first step, then
  refreshes in the background. A clean stop (signal, budget or `--once`) saves one last checkpoint
  (`V2Workflow.checkpointNow`); the report carries `lastStep` and `finalCheckpoint`; metrics gain the
  `head` and `state:v2` streams. Offline runner tests cover both modes, restore on a second run, and
  the final checkpoint on SIGTERM.
- **4f live check** (2026-09-30, disposable copies of `ETH.db`/`ETH.census.db`; the real files were only
  read): the first `--once` run caught discovery up by 8 days (535 v2 and 5,546 v4 pools imported into
  the copy) and snapshotted all 17 eligible v2 pairs at block 26,086,249 with no failed reads, 117
  requests; the second run restored that checkpoint, 89 requests.
  `data/4f-live.ETH.2026-09-29T22-57-00.531Z.json`.
- **Live v2 conformance** (2026-09-30, disposable copies, `runner/__tests__/v2-conformance.live.test.ts`):
  snapshot at 26,086,341; a restarted run restored it, replayed Sync and followed the head to 26,086,355
  (14 blocks by hash, 94 chain-wide Syncs seen, 1 applied: Uniswap v2 WETH/USDC at 26,086,344, inside
  the restart gap), stopped by its time budget. All 17 pairs equal `getReserves` at 26,086,355; the block
  was canonical before and after. A thin sample (one Sync). Requests 117 + 297 + 3.
  `data/4h-conformance.ETH.2026-09-29T23-17-31.130Z.json`.
- **No generators** (behaviour-neutral refactor): `LogSource.page(request)` and the discovery sources'
  `page(args)` return one page per call; each caller loops (`next = page.to + 1`). Discovery sources are
  split by ordering: `BlockOrderedSource` (logs: `pin`, `checkPin` once before the first page, `page`
  checks again after its reads) and `IdOrderedSource` (subgraph: `page` returns `last` on a short page,
  `undefined` when no rows remain). Classes instead of factories: `RangeLogSource` (`createLogSource`),
  `JournalLogSource` in `logs/journal-source.ts` (`createStateLogSource`; takes the tracker, no
  `headers` callback), `LogDiscoverySource` (remembers the last v2 factory count so consecutive pages
  do not re-read it), `SubgraphDiscoverySource`. Same requests in the same order: the recorded request,
  header and count lists in the tests are unchanged; only per-call request lists and two scenarios that
  cannot exist any more ("a source that ends early", "pages for an empty interval") were rewritten.
  Test helpers: `readAll`, `ScriptedLogSource`, `ScriptedDiscoverySource`, `FixedPinSource`, `readPages`.
  Live check (2026-09-30, the 12 edited live tests, `subgraph.live` not run: it needs `GRAPH_API_KEY`
  from `.env`): 15 of 17 pass after re-running the v4 census (HTTP 429 in the batch) and log
  discovery (retries exhausted its 180-request budget; alone 163, the 2026-09-21 run 169). Two fail and
  predate the refactor: `state/stream.live` and `state/log-source.live` expect range pages, and since F7
  (2026-09-22, `tipByBlockHash: true`) the journal source reads those blocks by hash — the old
  `createStateLogSource` did the same. Their last pass was 2026-09-21; both now set
  `tipByBlockHash: false` (they test range pages; by hash is covered by `tip-by-hash.test` and
  `poll.live`) and pass.
- **Discovery cost** (D30): discovery runs every block at ~3 requests (counted from the code: was 19).
  `JournalLogSource` takes `maxBlocksByHash`: the runner's discovery source uses 2
  (`DISCOVERY_BLOCKS_BY_HASH`), state leaves it unset. `runCreationCensus` and `LogDiscoverySource`
  take an optional tracker: the pin (journal head − confirmations) and every pin check come from the
  journal, `getBlock` only for a height it no longer holds (a parked pin after an outage). The runner
  reads the three `allPairsLength` in one multicall at the pin (`runner/factory-counts.ts`,
  `needsArchive` kept) and checks the pin once. Standalone tools pass no tracker and keep their network
  checks. The dropped per-page network re-checks are covered by the next head poll: `discoveryReady`
  stops the runner on a reorg deeper than the confirmations. Per new block, counted from the code,
  the runner costs head 3 + discovery 3 + v2 state 4 ≈ 10 (was ≈ 26); an `unchanged` poll still costs
  the count multicall. Not measured live yet. The state poller's 4 are the logs by hash plus three
  header reads (cursor, head, page end) that repeat what the head journal already holds; taking them
  from the journal would bring the state poller to 1–2 per block. Done since, with the `unchanged`
  poll: D32, below.
- **Full live run after both steps** (2026-09-30; every live file except the three pool-math ones and
  `subgraph.live`, which need `.env` keys; the two 30-minute observers shortened to 120 s):
  `v2-conformance.live` follow run **190 requests, was 297** (same 150 s, 14 blocks, 10 cycles),
  17 pairs, 5 changed by Sync, 0 mismatches (`data/4h-conformance.ETH.2026-09-30T16-40-04.943Z.json`);
  `main.live` 3g 91 requests, 4f 109 + 75 (was 117 + 89). 19 of 22 files pass, counting
  `tools/discover.live` rerun alone (7-request budgets, 3 of 7 were endpoint errors). Not from these
  steps: `tools/census.live` expects `schema_migrations` = `census-init` only (stale since migration 003,
  2026-09-21 23:31); `manual-list.live` BSC — `tokens.BSC.json` does not exist yet; `probe.live` —
  blastapi, publicnode and 1rpc unusable today, 200-request budget exhausted. `log-discovery.live`
  needs 165 of its 180 requests when no request fails; today's endpoints fail ~14 (drpc transient,
  mevblocker 429), so it passes only on a quiet run (163 earlier today, 180 twice since).
  Runner routing changed too: discovery pages now pass the journal source's page validation, so a
  page with inconsistent positions fails over (counted against that endpoint) instead of the census
  marking it `incomplete`, and a log whose block hash disagrees with the journal ends the cycle.
- **Request cost, state side** (D32, 2026-10-01, offline only): per new block the runner sends 6
  requests, counted from the code (was 10): head 2 (was 3), discovery 3, v2 state 1 (was 4). A cycle
  that finds no new block sends 1 (was 4).
  - `logs/canonical.ts` holds the two header helpers every caller now uses: `canonicalHeader(pool,
    number, journal)` (the journal's header when it holds that height, one `getBlock` otherwise) and
    `checkPin(pool, pin, journal, label)` (throws `head-moved`). They replace the copies in
    `census/scan.ts`, `discovery/log-source.ts`, `runner/discovery.ts` and the witness reader.
  - `StatePoller` takes its cursor check from the journal. A page read by hash carries
    `LogPage.blockHash` and is not re-checked; a range page keeps the network check of its end and of
    the head. The gap policy, `admit` and checkpoint restore keep their network checks.
  - `JournalLogSource`: when no endpoint knows a journaled hash (the block was orphaned after the head
    poll, or has not reached them) the page fails as `head-moved`, so the poller returns `retry`
    instead of throwing. Before, the two header reads usually caught the orphaned case first, and log
    endpoints that stayed behind the head stopped the runner (exit 2); now the stream stays `stale`
    with reason `head-moved` and the metrics line counts a `head-moved` error every cycle.
  - `HeadTracker.parentOf` answers from the journal when it holds the parent.
  - `discoveryReady` is false for an `unchanged` head: no count multicall, no pin checks.
  - `EndpointStats.requestsByMethod`.
  - `createPageWitnessReader` became the plain function `readPageWitnesses`; `isCanonical` and
    `verify` are gone (the cursor check no longer re-reads the head).
  - Behaviour accepted with this: a reorg between the head poll and a page is handled by the next
    cycle (the orphaned block's page is applied and rolled back, or the read fails as `head-moved`
    and is retried), not noticed inside the same poll.
  - Measured offline with the runner's RPC fixture, whose head never moves: 2 s of cycles sent
    149 requests over 132 cycles, 1 per cycle after the first (before: 648 over 64 cycles).
    Measured live in the long run below.

- **4g — Binance source, tests only** (2026-10-02): `src/sources/binance/` — `BINANCE_SOURCE`, a
  `TokenSource` constant over the plain function that GETs Binance's public coin list
  (`getNetworkCoinAll`, about 2 MB, no key) and `parseBinanceTokens`. Every coin with a contract
  address on this chain's network is a `target`; a network's own coin (no contract) is skipped;
  Binance's trading and deposit flags are ignored on purpose. Anything that is not the expected
  answer throws, so the whitelist keeps what it had. Binance's network codes are its own, so the
  chain → code map holds only the four chains read off the recorded list (ETH, BSC, BASE,
  ROBINHOOD); another chain throws. Not in the default whitelist config: `main.ts <CHAIN>
  --binance-targets` enables it (refused together with `--discovery-only`), applies it before the
  first step like the manual list and refreshes it hourly; without the flag, rows it stored earlier
  are ignored. The list is fetched twice at start (the awaited refresh, then the manager's first
  background tick), as the manual file is read twice.
  Fixture: one live GET on 2026-10-01T22:39Z answered 971 coins; `__fixtures__/coin-list.json` is a
  cut-down recording, 9 coins kept whole. In that answer: contracts on ETH 405, BSC 431, BASE 37,
  ROBINHOOD 1; on ETH 107 of them have deposits and withdrawals closed and 189 are not traded.
  Run live through the runner in the long run below.
- **Live test upkeep** (2026-10-02): `tools/census.live` expects `CENSUS_V2_MIGRATIONS` instead of a
  literal list; `manual-list.live` runs only chains that have a token file (BSC has none yet);
  `log-discovery.live` budget 180 → 220. Run live after the edits: `manual-list.live` 3 pass (ETH,
  BASE, ROBINHOOD); `tools/census.live` passes with 7 + 7 requests; `log-discovery.live` 7 pass with
  183 of 220 requests. Its clean cost is 162 (42 per v2 case, 9 per v4 case); the other 21 were
  failures, read off the new per-method endpoint stats: mevblocker 3 × HTTP 429, and drpc failing
  all 9 log pages it was given, each costing `eth_getLogs` + `eth_blockNumber` before failover to
  blastapi (`data/3d-discovery.ETH.2026-10-01T23-06-15-346Z.json`).
- **Long live run** (2026-10-01T23:16–23:32Z, `v2-conformance.live` with `--binance-targets` on
  disposable copies; the real databases were only read): passed, 613 requests in 15.6 minutes.
  - Snapshot run, 32 s, 101 requests: discovery caught up 67,633 blocks in the copy, about 9.4 days
    (767 v2 and 8,571 v4 pools imported), the Binance list was applied, and all 1,063 eligible pairs
    were admitted at block 26,100,693 with no failed read (17 pairs without the Binance list; the
    2026-09-30 snapshot run cost 109 for those 17).
  - Follow run, 900 s, stopped by its time budget: restored that checkpoint and followed 77 blocks
    to 26,100,770 in 66 cycles; 916 chain-wide `Sync` logs seen, 310 applied. 505 requests:
    `eth_getBlockByNumber` 134, `eth_getBlockByHash` 75, `eth_getLogs` 228, `eth_call` 66,
    `eth_blockNumber` 2. Without the start (64 parent reads to rebuild the journal, 2 checkpoint
    checks) that is 439: **5.7 per new block over 77 blocks; 6.65 per cycle over 66 cycles**. It
    matches the count from the code line by line (D32): for the head, 2 per cycle plus 11 parent
    reads in cycles that covered more than one block; 2.96 log reads per block (three: `Sync`,
    `PairCreated`, `Initialize`); one factory-count multicall per cycle; and the two
    `eth_blockNumber` are the head guards of two range pages.
    No reorg, no `head-moved` retry, no stream error; endpoint failures were 2 × HTTP 429 and one
    timeout, all on mevblocker. mevblocker served 400 requests and drpc 105; blastapi, publicnode and
    1rpc served none.
  - Conformance: all 1,063 pairs equal `getReserves` at 26,100,770; 69 of them changed by `Sync`
    after the snapshot; 0 mismatches; the block was canonical before and after; 7 requests.
  - The earlier follow run (2026-09-30, before D32) cost 190 requests for 14 blocks and 17 pairs.
  `data/4h-conformance.ETH.2026-10-01T23-31-42.415Z.json`.
- **First run on the real databases** (2026-10-01T23:41Z to 2026-10-02T00:41Z, `main.ts ETH
  --max-requests=3000 --max-seconds=3600`, manual list only): stopped by its time budget after 272
  cycles with no failed cycle. Backups taken first, byte-identical to the originals:
  `data/ETH.pre-launch.2026-10-01T23-40-41Z.db` and `data/ETH.census.pre-launch.2026-10-01T23-40-41Z.db`.
  - First cycle: discovery caught up 9.4 days in the real registry (775 v2 pools imported; 8,590 v4
    pools over the hour) and the 17 pairs were snapshotted at block 26,100,819.
  - Then 299 blocks to 26,101,118: 2,576 chain-wide `Sync` logs seen, 79 applied. One real reorg of
    depth 1 was rolled back and replayed with no error and no retry. State was fresh at the end.
  - 1,831 requests: `eth_getBlockByNumber` 544, `eth_getBlockByHash` 94, `eth_getLogs` 903,
    `eth_call` 272, `eth_blockNumber` 18. That is 2 head reads and 1 multicall per cycle and 3 log
    reads per block, as in the long run; about 5.8 per block after the first cycle.
  - Endpoints: mevblocker 1,559 requests with one timeout, drpc 272 with none; the other three
    served nothing.
  - Afterwards both databases pass `integrity_check`; coverage is one range per stream up to
    26,101,086 with no parked pin; three checkpoints of 17 pairs are kept (26,101,071, 26,101,096,
    26,101,118, the last one saved on the clean stop); the whitelist holds the manual list's 6 hubs
    and 1 target. The final state was not compared with the chain in this run (the long run above
    did that for 1,063 pairs on copies).
  `data/tracker.ETH.2026-10-01T23-41-23.049Z.json`.

### Phase 6 — v4 (in progress)
- **Probe** (2026-10-02, block 26,183,620, read-only): the registry holds 149k v4 pools, 112,940 of
  them hookless. For the manual list (6 hubs, ACX and native ETH) 299 hookless pools exist and 85
  hold liquidity, in 16 pairs. The PoolManager emits about 23 logs per block; about 4 touch those 85
  pools. Their full tick maps are 165,093 bitmap words (152,504 from 22 pools with spacing 1); a
  band of −50%…+100% is 1,467.
- **6a — state from logs** (D34), offline only:
  - `src/pools/v4/core/events.ts`: `decodePoolEvent` decodes `Swap`, `ModifyLiquidity` and
    `ProtocolFeeUpdated` in one viem call over `POOL_STATE_EVENTS` and checks their fields.
  - `src/tracker/v4/state/`: `V4TrackedState` = core `V4PoolState` plus an optional tick band
    (`lower`, `upper`, `ticks`, `sorted`); `applyV4Event`; `decodeV4Log` (refuses a log the
    PoolManager did not emit); `createV4Stream`, `createV4Poller` (one address-filtered query per
    PoolManager, stream id `state:v4:<manager>`). No checkpoint codec: whether v4 checkpoints at
    all is decided with 6d (Part 3, Open).
  - A liquidity change the held state could not have produced marks the pool `inconsistent` and
    drops its band instead of failing the page. It is only a flag until the 6d workflow reads it,
    marks the pool `resyncing` and reads it again.
  - Gap policy: replay up to `V4_REPLAY_LIMIT_BLOCKS` (300), a snapshot beyond. The number is an
    estimate, not measured (Part 3, Open).
- **6b — snapshot reader and band** (D36), offline only:
  - `src/tracker/v4/snapshot.ts`: `readV4Snapshot` reads each pool from StateView at one block in
    three rounds: `getSlot0` and `getLiquidity`, the bitmap words its band covers, `getTickLiquidity`
    for every tick those words mark. A band ends where its words end, so it reaches at least as far
    as asked. A pool with any failed call is reported and gets no state.
  - `src/pools/v4/core/tick-bitmap.ts`: the word of a tick, the ticks of a word.
  - `src/tracker/v4/band.ts`: `bandWidth(token0, token1)` gives the band of a pair in ticks.
  - `stablecoin: true` in the manual list travels in the existing `meta` column (no migration) and
    comes out as `EffectiveToken.stablecoin`. The ETH list marks USDC, USDT, USD1, DAI and USDG.
  - `src/tracker/providers/multicall.ts`: `multicallAt`, contract reads at one block in pages of one
    `eth_call` each (D16). `readV2Reserves` uses it too; its request count is unchanged.
- **6c — selection** (D37), offline only:
  - `src/tracker/v4/selection/`: `selectV4Eligible` applies the tracking rule and gives each pool
    its tick spacing and band; `updateTrackedV4Pools` evicts, admits and re-reads through
    `readV4Snapshot` at the cursor, as `updateTrackedPairs` does for v2.
  - `planMembership` and the update's result type moved to `src/tracker/state/plan-membership.ts`,
    shared by v2 and v4. `listPoolsByTokens` also returns tick spacing and hooks.
  - Tests use the Binance coin list as the target source. The first recorded fixture was cut to 9
    coins (4 with an ETH contract), so the whole list was recorded on 2026-10-13, reduced to the
    fields the parser reads: `src/sources/binance/__fixtures__/coin-list.all.json`, 975 coins, 406
    with an ETH contract (BSC 437, BASE 37, ROBINHOOD 1). One test admits a pool set built on all
    406 (1,223 pools) page by page. The pools in that test are made up; the real pool count for
    these tokens comes from the registry in the 6e live run.
- **6d — workflow and runner** (D38), offline only:
  - `src/tracker/v4/workflow/`: `V4Workflow`, one `step` per head update. It starts from a snapshot
    at head, polls, then updates the tracked pools; a gap longer than 300 blocks or a poller that
    asks for recovery gets a new snapshot at head. No checkpoint is saved or restored.
  - `src/tracker/v4/selection/repairs.ts`: `planRepairs` finds the pools that need a new read
    although they stay eligible. An `inconsistent` pool is marked `resyncing` and read again in
    the same update. A pool whose price has moved out of its band is read again and stays
    `synced`; the update counts it as `rebanded`.
  - The check reads a full copy of the stream's states once per processed poll: 1.7 ms for 85
    pools with 60 ticks each, 82 ms for 1,500 pools with 150 ticks each (measured offline).
  - Runner: `--v4` starts one `V4Workflow` per PoolManager of the chain, after the v2 step, on the
    same head update. The report gains `lastV4Steps`. Without the flag nothing v4 runs.
- **6e — live check** (2026-10-13, `src/tracker/v4/__tests__/v4-conformance.live.test.ts`, on
  disposable copies of the databases, Binance's listed tokens as targets). A `V4Workflow` runs in
  the test's process, takes its snapshot, follows for 15 minutes, and is then compared with the
  chain. Two runs, 2,584 requests together.
  - **Size**: 408 whitelisted tokens, 13,074 registry pools between them, 11,439 eligible under
    D37. Only 1,810 of those hold liquidity; they have 8,499 initialized band ticks in total.
  - **Second run, passed**: the snapshot at 26,185,429 read all 11,439 pools in 441 requests and
    100 s. Then 73 blocks to 26,185,502 in 61 cycles: 424 logs applied, 71 pools changed by them,
    no re-read. Following cost 280 requests, 3.84 per block: 2.84 for the head, which the runner
    shares with discovery and v2, and one log read per block for v4. (The first run's "937 pools
    changed by logs" was inflated by its two bugs; 71 is the real figure for 73 blocks.)
  - **Conformance**: all 11,439 pools equal StateView at 26,185,502, band tick by band tick, 0
    mismatches, 0 unread; the block was canonical before and after; 464 requests. 20 exact-input
    walks over the tracked bands of the 10 pools with the most band ticks (147 to 404), about a 1%
    price move each way, equal V4Quoter to the wei.
  - **Confirmed live**: the address filter with three events (one `eth_getLogs` per block by hash);
    a page as one `eth_call`; 256 StateView calls in one request on mevblocker, drpc and blastapi.
  - **First run, failed, two bugs fixed**:
    - viem's `multicall` with `allowFailure` reports a refused REQUEST (a 429, a timeout) as a
      failure of every call in it, so its pools counted as unreadable and the page was not retried:
      814 pools at the snapshot, 513 at the comparison. `multicallAt` now throws that error, and
      the pool reads the page from another endpoint. v2's reader had the same weakness.
    - `wordRange` ended a word at its last usable tick, so a pool whose asked band ended between
      that tick and the next word looked out of band for ever: about 63 pools were read again
      every block (3,459 re-reads in 55 polls). A word now ends at the tick before the next word.
  - **Left open by the run**: two cycles of the second run failed in the head poll right after the
    snapshot (`every head endpoint failed`: mevblocker cooling down after the snapshot's requests,
    the others behind the head). The test goes on to the next cycle; the runner would have
    stopped (the open failed-cycle rule).
  `data/6e-v4-conformance.ETH.2026-10-13T18-41-37.062Z.json` (passed),
  `data/6e-v4-conformance.ETH.2026-10-13T18-15-43.185Z.json` (first run).
- **Runner: a failed cycle is tried again** (D39), offline only: `runner/cycle-failure.ts` says
  which errors are endpoint trouble. `main.ts` logs such a cycle, counts it (`failedCycles`,
  `lastCycleError` in the report) and goes on; a stop request and every other error still end the
  run. Discovery that failed is owed: it runs on the next cycle even if the head has not moved,
  which discovery otherwise skips. With `--once` the run ends only after a cycle that completed.
- **v4 checkpoints** (D40), offline only: `V4Workflow` saves after a snapshot, every
  `checkpointIntervalBlocks` and on a clean stop, and starts from the newest canonical checkpoint,
  as `V2Workflow` does. `v4/state/codec.ts` is the stored form (a band as `[tick, liquidityGross,
  liquidityNet]` triples). `isCheckpointDue` moved to `state/checkpoints/due.ts`, shared by both
  families. The report gains `finalV4Checkpoints`.
- **Runner live check, v2 and v4 together** (2026-10-14, disposable copies with their checkpoints
  deleted, `runner/__tests__/runner-conformance.live.test.ts`, which replaces `v2-conformance.live`):
  two `main.ts ETH --v4 --binance-targets` processes.
  - Snapshot run (`--once`): 1,071 v2 pairs and 12,373 v4 pools at 26,190,328, no failed reads, both
    checkpoints saved; 659 requests (555 `eth_call`), 162 s.
  - Follow run: printed `v2 restored` and `v4 restored` in cycle 1, replayed from 26,190,329 and
    followed to 26,190,415 (87 blocks, 65 cycles), stopped by its 900 s budget, final checkpoints at
    26,190,415. 615 requests, 7.07 per block (`eth_getLogs` 325, `eth_getBlockByNumber` 138,
    `eth_getBlockByHash` 76, `eth_call` 73, `eth_blockNumber` 3); v2 alone measured 5.7 on
    2026-10-02.
  - At 26,190,415 (canonical before and after the reads): all 1,071 pairs equal `getReserves` (77
    changed by `Sync` after the snapshot); all 12,373 pools equal StateView band tick by band tick
    (115 changed by logs), none unread. 559 requests.
  - Failed cycles: 0 in both runs, though mevblocker and drpc answered HTTP 429 and cooled down
    several times. A v4 checkpoint of 12,373 pools is 2.8 MB of state JSON. Its write time is not
    measured.
  - 12,373 pools against 6e's 11,439: this run's whitelist is the runner's (manual list plus Binance,
    from the copy's rows); the difference is not traced.
  `data/runner-conformance.ETH.2026-10-14T11-26-11.805Z.json`. A first attempt stopped after its
  snapshot run because the copy still held the v2 checkpoints of 2026-10-02 and the run restored
  one; the test now deletes the copy's checkpoints first.
- **v3 discovery, first part** (7a, offline only): `PoolCreated` and `Initialize` on the v3
  protocol (`events`), Uniswap's decoder behind `decodePoolCreated` on the protocol (Slipstream and
  Algebra will bring their own), `decodeV3Creation` checking tier, tick spacing and CREATE2, and
  `v3:uniswap` in `discoveryDeployments`. Deploy blocks from `find-deploy-blocks.ts`: v3 factory
  12,369,621 (ETH), 8,930 (ROBINHOOD). Creation decoders are plain functions now, not factories.
- **Head discovery** (D41, offline only): `discovery/head.ts` (`HeadDiscovery`) replaces
  `runner/discovery.ts`. One `getLogs` per cycle reads every registered deployment of every family
  (all addresses, the distinct creation events), so a new protocol adds a registry entry and no
  request or runner code. Deployments at the newest common coverage end read as the tip group;
  those behind it, within `discoveryMaxLagBlocks` (new optional chain field, ETH 10,000), catch up
  in a second page read beside it; further behind they are `waiting` for `discover`. Each
  deployment commits on its own; a rejected log or a v2 count that differs (checked absolutely per
  page: `allPairsLength` = registry count, `PairCreated` counts without a gap) withholds only that
  one. The runner no longer opens `ETH.census.db`; the census is the offline tool's. Shared
  helpers: `discovery/pin.ts` (`confirmedPin`, used by the log source, the census and head
  discovery), `creation-logs/page.ts` (`decodeCreationPage`), `discovery/factory-counts.ts`
  (moved from `runner/`). The report's `lastCycle` is now `{ pin, pages, deployments }`.
  On the real `ETH.db` (coverage to 26,101,086) every deployment starts as `waiting`: each needs a
  `discover` run before the runner discovers again. `importV2Census` has no caller now and is kept.
- **`discover` takes v3** (7a, offline only): `discover ETH v3 uniswap` scans `PoolCreated` logs (no
  v3 subgraph is declared). Log scans and head discovery now flag registry discrepancies for every
  family but v2 (was v4 only); v2 keeps its count check.
- **v3 backfill and discovery catch-up** (2026-11-13, live, real `ETH.db`; backup first:
  `data/ETH.pre-v3-backfill.2026-11-13T14-15-43Z.db`):
  - v3 uniswap, 12,369,621 → 26,406,546: 74,637 pools, 0 rejected, 0 flagged; 1,963 pages, 6,020
    requests, ~28 min in two runs (the first stopped at its 5,000-request budget at 23,310,080 and
    the second resumed at the parked pin). mevblocker, the only endpoint with a 10,000-block address
    range, answered HTTP 429 dozens of times; pages averaged ~6,700 blocks, not 10,000.
  - Catch-up with `--source=logs`, from 26,101,087: v2 uniswap +4,295 (exact count 527,807 = registry),
    sushiswap +45 (4,821), pancakeswap +96 (8,120), v4 +50,571 (199,927 in the registry; all passed the
    PoolId check). 636 requests, ~4 min. Sushiswap took 68 pages against the others' 31; not traced.
  - Runner `--discovery-only --once`: pin 26,406,876, tip group v4 (1 new pool), catch-up group the
    other four in one page, nothing withheld or waiting. Discovery 5 requests; the start costs 66
    (64 parent headers for the journal), so a one-cycle check needs a budget above 50.
  `data/discovery.ETH.v3.uniswap.2026-11-13T14-*.json`, `data/discovery.ETH.{v2,v4}.*.2026-11-13T15-*.json`,
  `data/tracker.ETH.2026-11-13T15-22-36.541Z.json`.
- **7b — v3 state from logs** (D42, offline only):
  - Events, per protocol: `V3PoolEvent` (`swap`; `liquidity` with a delta, Mint +amount, Burn −amount,
    a Burn of 0 only settles fees) and `decodePoolEvent` on `V3Protocol`; Uniswap's in
    `pools/v3/protocols/uniswap/events.ts` (range checks as v4; a Mint of 0 is refused). `Initialize`,
    `Collect`, `Flash` and `SetFeeProtocol` are not read: a snapshot admits only initialized pools, and
    none of the others changes what a swap returns.
  - `src/tracker/clmm/`: the band (`TickBand`, `applyLiquidityDelta`) and its checkpoint codec, moved
    out of `v4/state/` unchanged; v4 now uses them.
  - `src/tracker/v3/state/`: `V3TrackedState` (price, tick, liquidity, `fee`, band, `inconsistent`), one
    for every fork; `v3StateEvents(chain)` builds the events and a topic0 → decoder table from the
    registry (two decoders for one topic is an error); `decodeV3Log` (the pool is the emitter);
    `applyV3Event`; codec; `createV3Poller` (one chain-wide `dense-topic` query, stream `state:v3`, a
    gap is a snapshot, as v2); `v3StreamScope` = one stream `v3` per chain.
  - Shared stream: optional `poolIdOf(log)`. Where the log alone names its pool (v2, v3: the
    emitter), a log of an untracked pool is dropped before decoding, so a stranger's malformed log
    with the same topic no longer fails the page. This also closes that exposure for v2's `Sync`
    stream. v4 decodes every log as before.
  - Density, measured 2026-11-14 (read-only, 3 requests, blocks 26,414,478–26,414,577): v3
    Swap/Mint/Burn by topic 2,341 logs (23.4 per block: 2,225 Swap, 43 Mint, 73 Burn) from 378
    emitters, 318 of them registry pools carrying 88% of the logs; v2 `Sync` 822 (8.2 per block).
    One 100-block request: 344 ms (v2: 136 ms). One request per block by hash at the tip either way.
- **7c — v3 snapshot, selection, workflow, runner** (offline only):
  - Shared with v4 now: `clmm/band-width.ts` (`bandWidth`, D36), `clmm/repairs.ts` (`planRepairs`),
    `pools/clmm/tick-bitmap.ts`, moved unchanged; v4 imports them.
  - `listPoolsByTokens` also returns `fee` (existing column, no migration).
  - `src/tracker/v3/snapshot.ts`: `readV3Snapshot`, v4's three rounds against each pool contract
    (`slot0`, `liquidity`, `tickBitmap`, `ticks`) through the head-only `V3_POOL_ABI`; the fee is the
    registry's. No code, no price yet, a failed call or a marked tick without liquidity fail the pool.
  - `src/tracker/v3/selection/`: a registry pool of a registered factory, both tokens whitelisted, and
    a protocol whose `feeMutability` is `"immutable"` (Uniswap), so the registry's tier is the pool's
    fee. No native/wrapped rule: v3 pools never hold the native currency. `updateTrackedV3Pools` as v4's.
  - `src/tracker/v3/workflow/`: `V3Workflow`, one per chain, with checkpoints as v2 and v4; a gap
    longer than `stateGapThresholdBlocks` is a new snapshot. Refuses a chain with no v3 protocol.
  - Runner: `--v3` (not with `--discovery-only`), stepped after v4; the report gains `lastV3Step` and
    `finalV3Checkpoint`. The runner's RPC fixture answers a topic-only `getLogs` with no logs.
  - How many v3 pools the whitelist selects, and what their snapshot costs, is for 7d.
- **7d — v3 live check** (2026-11-14, `src/tracker/v3/__tests__/v3-conformance.live.test.ts`, on a
  disposable copy with its checkpoints deleted, Binance's listed tokens as targets). As 6e: a
  `V3Workflow` runs in the test's process, takes its snapshot, follows for 15 minutes, and is then
  compared with each pool contract.
  - **Size**: 408 whitelisted tokens, 1,739 registry v3 pools between them, all eligible (tick
    spacing 1: 119, 10: 195, 60: 649, 200: 776). 519 hold liquidity; 16,787 band ticks in total.
  - **Passed run**: the snapshot at 26,415,209 read 1,737 pools in 125 requests and 104 s (estimate
    before tick reads: 62). Then 75 blocks to 26,415,284 in 58 cycles, none failed: 1,191 logs
    applied, 120 pools changed by them, 3 rebanded, 2 checkpoints. Following cost 393 requests, 5.2
    per block: about 3.4 for the head (shared with discovery and v2), one dense-topic `eth_getLogs`,
    and about 0.8 `eth_call` spent re-reading 2 uninitialized pools (below).
  - **Conformance**: all 1,737 pools equal `slot0`, `liquidity` and the band tick by tick at
    26,415,284, 0 mismatches, 0 unread; the block was canonical before and after; 145 requests. 20
    exact-input walks over the tracked bands of the 10 pools with the most band ticks (384 to 924),
    crossing 0 to 14 initialized ticks, about a 1% price move each way, equal QuoterV2 to the wei.
    663 requests in all. A v3 checkpoint of 1,737 pools is 1.1 MB of state JSON.
  - **First run, same day**: followed 51 polls, then failed in the comparison when the network
    dropped (HTTP 301 from 1rpc, the other endpoints unreachable). Not a tracker failure.
  - **Found**: 2 registry pools created but never initialized: BAT/WETH 0.05% (created 16,989,267)
    and DAI/`0x8292bb45…17ed` 1% (created 23,979,374); `slot0` all zeros at 26,428,962 (checked
    live 2026-11-16, 10 requests). They failed every update and were read again every block. Fixed
    by D43 (offline, 2026-11-16): `readV3Snapshot` reports them as `uninitialized`, apart from
    `failed`; `updateTrackedV3Pools` leaves out the ones it is given; `V3Workflow` keeps the set and
    reads it again only on the steps that save a checkpoint, on a snapshot and after a restore. Not
    run live since.
  - The band comparison moved to `clmm/__tests__/fixtures/band-differences.ts`, used by the v3 and
    v4 conformance fixtures.
  `data/7d-v3-conformance.ETH.2026-11-14T19-07-19.143Z.json` (passed),
  `data/7d-v3-conformance.ETH.2026-11-14T18-44-40.452Z.json` (network failure).
- **Pool-math cleanup** (2026-11-16): deleted `src/pools/v3/protocols/uniswap/chains/protocol.ts` (an
  unused copy of `chains/ethereum.ts` without its deploy block) and both `core/tick-walk.live.test.ts`
  files (written for modules and forks this repo does not have; the 6e and 7d live checks compare the
  walks with the quoters). `src/pools/v3/core/tick-walk.test.ts` loads again: its section pinned to
  recorded QuoterV2 answers is dropped, as that data is not in the repo, and its property tests run on
  a made-up pool; the rounding, word-edge and clamp tests are unchanged.
- **Runner live check, v2, v4 and v3 together** (2026-11-16, `runner/__tests__/runner-conformance.live.test.ts`
  extended to `--v3`, disposable copies with their checkpoints deleted): two `main.ts ETH --v4 --v3
  --binance-targets` processes, as on 2026-10-14.
  - Snapshot run (`--once`): 1,077 v2 pairs, 15,484 v4 pools and 1,737 v3 pools at 26,429,373 (2 v3
    pools `uninitialized`, none failed); 1,033 requests (964 `eth_call`).
  - Follow run: `v2 restored`, `v4 restored` and `v3 restored` in cycle 1, followed to 26,429,472 (99
    blocks, 67 cycles), stopped by its 900 s budget. 520 requests, 5.25 per block for all three
    families (`eth_getLogs` 298, about one per family per block; `eth_getBlockByNumber` 144,
    `eth_getBlockByHash` 75; `eth_call` 3). No failed cycles in either run.
  - At 26,429,472, canonical before and after every read: all 1,077 pairs equal `getReserves` (54
    changed by `Sync`); all 15,484 v4 pools equal StateView band tick by band tick (62 changed by
    logs); all 1,737 v3 pools equal their contracts band tick by band tick (95 changed by logs); none
    unread. The 2 eligible v3 pools the checkpoint does not hold are the 2 with no price (D43 live:
    3 `eth_call` in the whole follow run, where 7d spent about 0.8 per block on them). 968 requests
    (v2 7, v4 833, v3 128). Checkpoints: v4 3.3 MB, v3 1.1 MB of state JSON.
  - A first attempt the same day passed both runs and the checkpoint checks, then ran out of the
    900-request comparison budget: v4 has grown from 12,373 to 15,484 pools since 2026-10-14. The
    budget is now 1,500, and the test writes its report however it ends.
  `data/runner-conformance.ETH.2026-11-16T18-26-19.650Z.json`.
- **Step timings** (2026-11-16): stream metrics gain `time(label, ms)` (`timings`: count, total and
  maximum per label). The runner times discovery (`run`), each family's step in its own stream
  (labelled by the step's kind: `snapshotted`, `restored`, `polled:processed`, …), and per cycle the
  sum of the state steps against the slowest one in the `runner` stream (`steady:` when every family
  read new logs, `other:` otherwise): their difference is what stepping the families side by side
  would save.
  - Measured live (2026-11-16, `main.ts ETH --v4 --v3 --binance-targets` on a disposable copy with its
    checkpoints deleted; 25 minutes, 84 cycles, no failed cycle, 1,629 requests). Snapshots: v2 1.7 s,
    v4 216.5 s, v3 50.6 s; 268.8 s one after another, 216.5 s side by side. 83 steady cycles: average
    step v2 0.67 s, v4 0.86 s, v3 0.33 s; 1.86 s per cycle one after another, 1.20 s side by side
    (0.66 s, 36% less). The longest cycle, 35.3 s (25.5 s side by side), is the first after the
    snapshots, catching up on the ~22 blocks they took.
  - The same run found head discovery `waiting` for every deployment: the real registry was last
    caught up on 2026-11-13 (about 26,406,600) and is now more than `discoveryMaxLagBlocks` (10,000)
    behind the head, so this run and both runner live checks of 2026-11-16 discovered nothing. The
    comparisons were unaffected (they check tracked pools only).
- **Discovery catch-up before the soak** (2026-11-16): `data/ETH.db` backed up first
  (`data/ETH.pre-soak.2026-11-16T20-07-11Z.db`, integrity ok, 815,313 pools), then `discover` over
  every deployment: v2 +265 pairs (exact counts equal to the factories'), v3 +48, v4 +1,621; 75
  requests. Reports `data/discovery.ETH.*.2026-11-16T20-08-*.json`. Head discovery runs again
  instead of `waiting`.
- **Memory metric** (2026-11-16): the tracker metrics snapshot gains `memory` (`rssMb`,
  `heapUsedMb`), so the per-minute metrics lines show a long run that grows.
- **Soak run, v2, v4 and v3 together** (2026-11-16, `main.ts ETH --v4 --v3 --binance-targets
  --max-requests=5000 --max-seconds=5400` on the real `data/ETH.db`): stopped by its time budget
  after 237 cycles, 1 failed. `data/tracker.ETH.2026-11-16T20-09-00.777Z.json`.
  - The failed cycle is the Mac's idle sleep on battery (`pmset` log: 21:42 to about 22:08 local,
    minutes 33 to 59 of the run): the cycle in progress failed on every logs endpoint (mevblocker
    timed out, drpc and blastapi answered transient errors), and the next one found a 117-block gap. v2 and v3 snapshotted again (any gap past
    `stateGapThresholdBlocks`, 64), v4 replayed it (under `V4_REPLAY_LIMIT_BLOCKS`, 300); all three
    at the head in that cycle. So about 64 of the 90 minutes followed the head. A long soak runs
    under `caffeinate -i`.
  - Start: v2 restored its 2026-11-13 checkpoint and snapshotted on the gap; v4 (15,642 pools) and
    v3 (1,739) snapshotted. Snapshots: v2 1.6 s, v4 209 s, v3 40 to 54 s.
  - Awake, every family's lag 0 (at most 2 blocks) against the head its cycle saw; no reorgs. 233 steady cycles: 1.48 s one
    after another, 0.92 s for the slowest family (side by side would save 37%, as measured before).
    The longest, about 22 s, are the cycles after waking.
  - 3,730 requests; about 8 per block at the head (7.96 before the sleep, 7.7 after). mevblocker
    2,728 (29 rate-limited, nearly all during snapshots; 16 timeouts), drpc 1,000 (2 transient).
  - Checkpoints every 25 blocks, the three families on the same blocks; 3 kept each.
  - Memory: heap in use 36 to 184 MB with no trend; resident 306 MB at start, 465 MB after the
    snapshots, 536 MB at the end, growing mostly at snapshots (between them +26 MB, then +16 MB,
    flat at 533 MB for the last 12 minutes). Not long enough to rule out a slow leak.
- **Checkpoint comparison shared** (2026-11-16): `runner/__tests__/checkpoint-conformance.ts`
  compares every family's newest checkpoint with the chain at its block (v2 `getReserves`, v4
  StateView, v3 the pools' contracts, the eligible v3 pools it lacks read too) and holds the
  assertions; the runner live check uses it. A family's snapshot block defaults to the oldest block
  its states hold. The copy is opened read-write: a fresh copy of a WAL file has no `-shm`, and a
  read-only connection cannot create one.
- **Soak live check** (2026-11-18, `runner/__tests__/soak-conformance.live.test.ts`, a disposable
  copy of `data/ETH.db` after the soak, no runner run): at 26,430,334, canonical before and after
  every read, all 1,077 pairs equal `getReserves` (63 changed since the 26,430,180 snapshot), all
  15,650 v4 pools equal StateView (176 changed since 26,429,885) and all 1,739 v3 pools equal their
  contracts (116 changed since 26,430,180), band tick by band tick; none unread. The 2 eligible v3
  pools left out are the 2 with no price. 985 requests.
  `data/soak-conformance.ETH.2026-11-18T10-19-10.715Z.json` (the 2026-11-16 file is a first attempt
  that failed on opening the copy, before any request).

- **v2, v4 and v3 by default** (2026-11-18, D44): `--v4` and `--v3` are gone; the full mode steps
  every family unless `--no-v4` or `--no-v3`, and leaves out one the chain registers no deployment
  of with one log line (`runner/state-families.ts`). The runner live check now runs without family
  flags. Merging the three state queries into one was not taken: v4 would lose its address filter,
  and replaying a gap would read every v2 and v3 log on the chain. (The breakdown of requests first
  written here as measured was an estimate; the 48-hour soak below has the measured one.)
- **48-hour soak on the VPS** (2026-11-19 to 2026-11-21, checked 2026-11-23; Contabo, Germany: 6
  vCPU Intel Broadwell at 2.0 GHz, 16 GB, also running other work: load 12.4 and about 25 to 30% idle
  before the soak). The repo by git; `data/ETH.db` from a laptop backup (`data/ETH.vps.2026-11-19T15-30-30Z.db`,
  sha256 checked on arrival). Since then the VPS database is the live one; the laptop's stays at
  26,430,334 and needs a `discover` catch-up before a local run. Reports copied back to `data/`:
  `tracker.ETH.2026-11-19T*.json`, `soak.log`, `soak-conformance.ETH.2026-11-23T13-36-51.293Z.json`,
  `discovery.ETH.*.2026-11-19T15-4*.json`, `vps-baseline.{before,after}.txt`.
  - Catch-up: `discover --source=logs` for the five deployments, 57 requests (v2 +208, v3 +28, v4
    +3,426). Then a start run: `--once` only restored the old checkpoints (one cycle, then it
    stops); a second run without it snapshotted at 26,450,109 (v4 179 s, v3 30 s, v2 2.6 s, faster
    than the laptop) and stopped on its 1,500 requests.
  - Soak: `main.ts ETH --binance-targets --max-requests=150000 --max-seconds=172800` as a transient
    systemd unit (root, 4 GB memory cap, no restart). Stopped by its time budget after 48.0 h; 9,502
    cycles, 2 failed, both the head's second-endpoint confirmation (drpc and publicnode behind the
    head, 1rpc 402 then 403), recovered on the next cycle. 5 reorgs of 1 block, handled by all three
    families, the first in a long run. Lag at most 4 blocks, above 2 for 5 of 2,872 minutes, 0 at
    the end, against the head each cycle saw: cycles were 18.2 s apart (12 s of wait after the work,
    about 1.5 blocks), so the state trails the chain by up to that. 48 hourly Binance refreshes, none
    failed.
  - Requests: 103,109; 7.18 per block (2.1 for the head, 4.3 `getLogs`, 0.8 `eth_call`), 10.9 per
    cycle; no rate limit at all (the laptop's came
    during snapshots). mevblocker 93,563 (91%, 57 timeouts), drpc 9,537, publicnode 8, 1rpc 2,
    blastapi none. Its one `execution` error, like the start run's, is the budget stop itself
    (`Runner stopped:` is an execution-kind error, counted against the endpoint with a request in
    flight).
  - Steady cycle 3.87 s one family after another (laptop 1.48 s), 1.79 s for the slowest; discovery
    2.05 s per run (laptop 0.95 s). Flat over the 48 hours. CPU 13.1 h in 48 h, 27% of one core,
    about 4.95 CPU-s per cycle, discovery and other threads included. That points to CPU rather than
    the network as the reason for the slower cycle, but neither was profiled. Measured offline on the
    laptop (2026-11-30): each processed step re-selects its pools from the whole registry (v2 164 ms,
    v4 147 ms, v3 80 ms), about 390 ms per cycle; v4 and v3 also deep-copy their held state to check
    bands (19 and 6 ms). A longer token list barely changes it: 461 ms with 1,878 tokens.
  - Memory: resident 137 to 338 MB, 6-hour averages 195 to 228 MB; over hours 3 to 48 a fit gives
    +0.6 MB/h resident and +0.36 MB/h heap: no leak worth acting on. The unit's peak, 784 MiB,
    includes the page cache of `ETH.db`.
  - Live check after it (`soak-conformance.live.test.ts` on the VPS, 1,004 requests): at 26,464,528,
    canonical before and after, all 1,077 pairs equal `getReserves` (420 changed since the 26,450,109
    snapshot), all 15,765 v4 pools equal StateView (664 changed) and all 1,742 v3 pools equal their
    contracts (370 changed), band tick by band tick; none unread. The 2 eligible v3 pools left out
    are the 2 with no price.

- **CEX token source** (2026-11-30, D45): `src/sources/cex/` reads the CEX project's
  `cex:v2:chain:{EX}_{BASE}` rows over Bun's own Redis client, a connection per read with a timeout;
  `--cex-targets` adds them as targets. Offline tests run the real client against an in-process
  server (`__fixtures__/fake-redis.ts`). The row shape was read off that project's source and its
  recorded chain cache; `dex-cex-arb/src/cex-redis` was read as a check, not reused.
  - `src/tools/cex-tokens-probe.ts` on the VPS (2026-11-30, read-only): 3,827 ETH tokens from 13
    venues, 380 of today's 408 among them, 1,033 rows of closed venues left out, 6 bad addresses.
    Kraken and Phemex publish no contracts, so they add none; Kraken's rows last changed 2026-08-20.
    Pools selected from a registry that stops at 26,464,528, so the live counts are higher:

    | whitelist | tokens | v2 | v3 | v4 |
    |---|---|---|---|---|
    | manual + Binance | 408 | 1,077 | 1,744 | 15,765 |
    | manual + cex, 1+ venues | 3,828 | 4,506 | 5,979 | 47,641 |
    | manual + cex, 2+ venues | 1,411 | 2,356 | 3,919 | 36,997 |
    | manual + cex, 3+ venues | 863 | 1,561 | 2,945 | 31,310 |
    | manual + cex, 4+ venues | 601 | 1,205 | 2,371 | 26,799 |
  - Of the pools in the laptop's checkpoint at 26,430,334, 13,443 of 15,650 v4 and 1,146 of 1,739 v3
    hold no liquidity anywhere in their band.
  - First run with `--cex-targets` (VPS, 2026-11-30 16:33 UTC, 1 h): 142 cycles, none failed, no reorg,
    stopped by its time budget; final cursors 26,529,615. v4 48,412 pools, v3 5,973. Snapshots: v2
    5.1 s, v4 563.8 s, v3 62.2 s; the catch-up after them took 43.5 s and no family snapshotted
    again. 4,818 requests: mevblocker 3,076 (70 rate-limited, all during the snapshots; 4 timeouts),
    drpc 1,742. Steady state 7.3 requests per block (7.2 in the 48-hour soak with 408 tokens), steps
    6.2 s per cycle (v2 1.6, v4 3.3, v3 1.3; the soak's 3.9), discovery 2.2 s, cycles about 20 s apart.
    CPU 35% of one core, snapshots included; peak memory 510 MB; 3.1 GB written to disk, not broken
    down (a checkpoint every 25 blocks is the likely part).
  - Second start, 20:30 UTC, 884 blocks later and so past every replay limit. It read the tokens:
    3,823 of 3,827, in 11.4 s and at most 71 requests, 4 unreadable; no request failed as a whole. It
    was paused (Ctrl+Z) during the v4 snapshot, so it wrote no report and its time budget never ended it;
    it was found still paused 53 minutes later.
  - Third start, 20:35 UTC, 15 minutes: 0 tokens read, the 4 unreadable asked again in 0.9 s; v2
    replayed 26 blocks from its new checkpoint; the v4 snapshot took 797.5 s, 41% longer, with about
    2,530 `eth_call`s (mevblocker 1,460, drpc 582, blastapi 495; 60 rate-limited, 28, none; 8 timeouts
    on mevblocker): drpc's first rate limits, and the first calls blastapi answered. Its time budget
    ended it inside the v3 snapshot, so it has no steady state. The whole start would have been about 75 blocks,
    past the 64 after which v2 and v3 snapshot once more.
  - Fourth start, 21:23 UTC, 30 minutes, 249 blocks after v4's and v2's checkpoints: v4 replayed
    them in 49.4 s with 66 log pages (the last 64 blocks one page each, by hash) and about a dozen
    header reads, against a snapshot's 2,500 requests and 9 to 13 minutes. v2 snapshotted (5.3 s),
    and v3 too, 1,159 blocks behind (120.2 s). Then 60 steady cycles at 8.6 s of steps each (v2 2.0,
    v4 3.7, v3 2.9) and about 27 s apart, slower than the first run's 6.2 s and 20 s; mevblocker timed
    out 18 times (20 s each) against 4 in the whole first hour. Stopped by its time budget at
    26,530,912, all three families there.
  - The checkpoints of these pools have not been compared with the chain.

Test state at this point (2026-11-30): full suite 1,306 pass, 0 fail, 50 live tests skipped
(`bun --no-env-file test`); typecheck clean (`bunx tsc --noEmit -p .`).

### Phase 7 — New protocols, Algebra family & runner optimizations (2026-12-22, offline)
- **V2 expansion — Arbitrum Ramses V2 & Camelot V2** (D84): decoupled V2 per-pool fee readers
  (`factory-getFee`, `pool-getReserves-fee`) and discovery hooks so non-Uniswap V2 forks plug in
  cleanly; registered Ramses V2 (Solidly volatile/stable with `factory.getFee`) and Camelot V2
  (per-pool directional `stableSwap` / `token0FeePercent` / `token1FeePercent` via `getReserves`,
  quoted in the replica client under `CONTRACT_VERSION = 1`).
- **V3 mutable fees — Arbitrum Ramses V2 CL & Ramses V3 CL** (D85): fixed `findDiscoveryDeployment`
  lookup ambiguity across multi-deployment protocols, added `V3PoolFees` periodic fee polling for
  mutable-fee V3 forks (`feeMutability: "mutable"`), and registered Ramses V2 CL (`ramses-v2`) and
  Ramses V3 CL (`ramses`) on Arbitrum.
- **Shared CLMM engine & Algebra family** (D86): promoted shared tick-walk math into
  `src/pools/clmm/` supporting `stepMode: "compressed" | "raw-bitmap" | "linked-list"`; built the
  `algebra` family end-to-end (DB migration 007, discovery, state stream/poller/snapshot/selection/
  workflow, Redis `WireAlgebraPool` keeping `CONTRACT_VERSION = 1`, zero-dependency client quoter,
  runner `--no-algebra`, watcher support); registered **Camelot V3** (`v1.9`, `raw-bitmap`) and
  **Camelot V4** (`integral`, `linked-list`) on Arbitrum, and **QuickSwap V3** (`v1.8`,
  `compressed`) on Polygon.
- **Runner refactor & hot-path optimization** (D87):
  - *Step 1 / 1b*: split `src/main.ts` into `src/tracker/runner/families/{types,v2,v3,v4,algebra,index}.ts`,
    `src/tracker/runner/cycle.ts`, and `src/tracker/runner/report.ts`.
  - *Step 2*: pre-seeded `BlockLogs` with `tipEvents(config.chain)` so parallel readers share 1
    `eth_getLogs` fetch per block from cycle 1; serialized `RedisPublisher` transactions across
    concurrent families (`serialize()`); switched `cycle.ts` to concurrent `Promise.allSettled`
    across all families with per-family retryable error isolation.
  - *Step 3*: replaced serial `while` pagination in `multicallAt` (`src/tracker/providers/multicall.ts`)
    with a bounded concurrent dynamic range queue (`DEFAULT_MULTICALL_CONCURRENCY = 4`) with
    heterogeneous `maxMulticallCalls` re-slicing on failover and fail-fast abort.
  - *Step 4*: added publish-before-admit (`onProcessed(head)` after log replay before slow
    membership/reband/fee updates) paired with `RedisPublisher` `{ skipIfUnchanged: true }` delta
    writes (0 extra Redis commands when `update()` changed nothing), and moved `discovery.run()`,
    `tip.update()`, and `tokens.update()` into non-blocking `BackgroundMaintenance`
    (`src/tracker/runner/background-tasks.ts`) for continuous full mode (inline for `--once` /
    `--discovery-only`, drained cleanly before `files.close()`).
- **Status**: offline-verified (`tsc --noEmit` 0 errors; unit, Algebra, multicall, Redis publisher,
  client-closure, and 30/30 `main.test.ts` tests pass). Migration 007 + live soak / backfill on VPS
  pending.

---

## Part 2 — To execute

Order (D31): Phase 4 remaining → Phase 6 (v4) together with v3, after a design discussion → Phase 5
(Redis) → the other chains.

### Phase 4 — remaining
v2 runs on the real databases (one bounded hour so far). What is left before it runs unattended:
- **`--binance-targets` when the list cannot be read at start**: it warns and goes on with the manual
  list; the long live test guards against it with a pair-count check. Left as it is for a test-only
  flag; `--cex-targets` stops instead (D45).
- **One runner per database**: done (2026-12-02). A stopping runner saves its own cursor, and saving
  deletes every checkpoint at or after that block, so an older runner that stops late deleted the
  newer one's (met on 2026-11-30, Part 1, no checkpoint lost). The runner, `discover` and
  `reconcile-v2` now hold `data/<CHAIN>.db.lock` (`db/writer-lock.ts`: an uncommitted exclusive
  SQLite transaction, freed by the OS when the process ends, kept by a paused one); a second writer
  stops before any request. Not in `openTrackerDb`, since tests open two writers on one file on
  purpose.
- **What a restart costs with the CEX list** (Part 1): more than 10 hours off (D47; was one hour)
  means a v4 snapshot of 9 to 13 minutes. Its pages are read one after another.
- **What an endpoint's timeouts cost** (next, 2026-12-03): a timeout waits 20 s before the page goes
  to the next endpoint, pages are read one after another, and an endpoint is cooled down only after
  three failures in a row (`providers/pool.ts`). mevblocker timing out about 1 request in 15 never
  gets there. On 2026-12-02 a `--cex-targets` start on the VPS (2026-11-30: v4 snapshot 564 s, 4
  timeouts) did not finish its first cycle in 25 minutes: v2 snapshot 66 s, v4 snapshot unfinished
  after 832 `eth_call`, 59 mevblocker timeouts, about 20 minutes of waiting. Phase 5 step 3b saw the
  same in steady state: 47 timeouts, cycles of 58 s on average. To do: measure `eth_call` page times
  per endpoint on the VPS (B1, `providers/__tests__/eth-call-latency.live.test.ts`: the v4 snapshot's
  pages at 256, 1,000 and 2,000 calls, every state endpoint in turn, a 60 s timeout), then set the
  timeout from them and cool down an endpoint that is often slow (B2).
  - B1 measured (VPS, 2026-12-03, `data/eth-call-latency.ETH.2026-12-03T13-55-58.709Z.json`, 40 pages
    per endpoint and size). Answered pages, p50 / p99 / max in ms, and pages not answered:

    | Endpoint | 256 calls | 1,000 calls | 2,000 calls | Not answered (256 / 1,000 / 2,000) |
    |---|---|---|---|---|
    | mevblocker | 127 / 910 / 910 | 372 / 15,901 / 15,901 | 741 / 6,888 / 6,888 | 6 / 3 / 2 (half timeouts) |
    | drpc | 120 / 270 / 270 | 372 / 659 / 659 | 729 / 1,212 / 1,212 | 5 / 9 / 6 (all 429) |
    | blastapi | 276 / 346 / 346 | 898 / 996 / 996 | 1,816 / 1,952 / 1,952 | 0 / 1 / 1 |
    | 1rpc | 7,061 / 25,170 / 25,170 | 17,100 / 38,625 / 38,625 | 23,035 / 50,504 / 50,504 | 18 / 13 / 14 |

    - No mevblocker timeout answered within 60 s: a longer wait buys nothing.
    - With a 20 s timeout, mevblocker's 256-call page costs about 1.6 s on average. That matches the
      1.6 s per request of the 2026-12-03 soak check.
    - Time grows with the calls in a page on every endpoint, so bigger pages save little.
    - blastapi is the slowest of the three that work but never times out. It is third in the list, so
      it is asked only after both others fail.
    - 1rpc is unusable for state.
  - B2 done (D48): state reads give up after 5 s and go to the endpoint with the fewest recent
    failures first, and 1rpc no longer serves state. Checked live (VPS, 2026-12-03, 30 minutes,
    `data/tracker.ETH.2026-12-03T20-37-34.058Z.json`): v4 snapshot 899 s (unfinished after 25
    minutes before), v3 104 s, v2 16.5 s; blastapi answered 2,882 `eth_call` with 5 failures. The run
    never reached a steady cycle: mevblocker's 34 timeouts were now mostly `eth_getLogs` and
    `eth_getBlockByHash`, which still wait 20 s (v4's catch-up of 85 blocks took 170 s).
  - C1 measured (VPS, 2026-12-04, `providers/__tests__/logs-head-latency.live.test.ts`, report
    `data/logs-head-latency.ETH.2026-12-04T18-39-34.113Z.json` on the VPS). Per endpoint it timed
    the latest block, a block by number and by hash, one block's logs by hash and a 10-block range
    with the v2, v4 and v3 state filters, and mevblocker's v4 gap-replay ranges (1,000 and 3,000
    blocks). 20 rounds (30 did not fit in 45 minutes), a 60 s timeout. Answered requests mostly took
    40–160 ms:

    | Endpoint | Head | Logs |
    |---|---|---|
    | publicnode | 60 of 60 answered, the slowest in 471 ms | not a logs endpoint |
    | mevblocker | 1 timeout; 2 answers after 15 and 33 s | about 10% of reads by hash never answered within 60 s; a few answers after 7–32 s |
    | blastapi | not a head endpoint | 116 of 120 answered (4 transient), all but one within 300 ms (one after 13.6 s) |
    | drpc | 70–80% answered with a 429 | 40–60% answered with a 429 |
    | 1rpc | median 3.7–7 s, 19 of 60 failed | not a logs endpoint |

    - A late answer is rare, and another endpoint answers sooner than one is waited for.
    - The order wasted time: drpc, second for head and for logs, mostly answered with a 429, while
      the two best were asked third.
    - For later: mevblocker refused 38 of the 40 v4 ranges of 1,000 and 3,000 blocks as too many
      results (its 10,000-result cap), and the other 2 timed out, so a long v4 gap replay starts
      with pages that get halved.
  - C3 done (D50): every request gives up after 5 s, head and logs as well as state. Head order is
    publicnode → mevblocker → drpc, logs mevblocker → blastapi → drpc, and 1rpc is removed. Tests
    that took `ETHEREUM.rpcs[0]` to be mevblocker now look up the first logs (or state) endpoint.
    Wide log pages (catch-up, `discover`) were not measured; one that times out is halved and goes
    to the next endpoint (range controller), which costs requests, not the page. Checked live on
    the VPS, 2026-12-07, two 45-minute `--cex-targets` runs (`--max-seconds=2700`):
    - Before C3 (the VPS had not pulled it; D48 and D49, `data/tracker.ETH.2026-12-07T19-15-02.609Z.json`):
      a cold start 4 days behind, so v4 snapshotted (941 s) and v2 and v3 twice each. 62 cycles,
      none failed. 59 steady cycles averaged 9.1 s, the slowest 73.6 s. mevblocker had 24 timeouts
      of 20 s and 15 429s; drpc 33 429s in 145 requests. `eth_call`: blastapi 2,465, mevblocker 849,
      drpc 77. Memory 398 MB.
    - With C3 (`data/tracker.ETH.2026-12-07T20-03-37.159Z.json`), from the first run's checkpoints:
      no snapshot, v4 replayed, first cycle 4.9 s. 126 cycles, none failed. 124 steady cycles
      averaged 6.8 s (slowest family 3.9 s), the slowest 24.8 s. publicnode served the head: 317
      requests, no error. mevblocker had 11 timeouts of 5 s and no `behind-head`, so it had every
      block publicnode announced. drpc had 2 429s. `eth_call`: mevblocker 80, drpc 57, blastapi 40.
      About 1,710 requests over 244 blocks, 7.0 per block. Memory 394 MB. The time budget stopped
      it inside v3's step (its `execution` error, lag 2).
    - 3c on these checkpoints passed (`data/soak-conformance.ETH.2026-12-07T20-59-48.788Z.json`,
      VPS):
      - v2: 4,510 pairs, 297 changed, 0 mismatches.
      - v4: 49,771 pools, 330 changed, 0 mismatches, 0 unread.
      - v3: 5,970 pools, 283 changed, 0 mismatches, 0 unread, 13 never initialized.
      - 3,278 requests in 16 minutes. The check's back-to-back pages met many limits: mevblocker 94
        429s and 12 timeouts, blastapi 181 compute-unit refusals, drpc 46 429s. One page failed on
        every state endpoint, and D49's single retry 4.5 s later read it.
  - C2 done (D49), from 3c's first try: fewest failures first had put every state page on blastapi,
    whose cap is compute units per second, and a page that failed on all three endpoints ended the
    check (the runner would have lost its v4 snapshot the same way, as a failed cycle starts again).
    State reads now take turns among the endpoints with no recent failure; a request that every
    endpoint failed by a timeout, 429 or transient error waits for the first cooldown and tries them
    all once more; a failed `soak-conformance` prints and saves the one-line message, not viem's
    error with the request body (about 90,000 characters for one 256-call page). At 3c's failure
    rates (mevblocker and drpc each failed within its first 23 requests) blastapi is often the only
    clean endpoint and still takes most pages, so the retry is what saves a run; the live recheck
    shows the split in each endpoint's `eth_call` count.
- **Re-probe the ETH endpoints**, from the VPS (a separate ask: its output replaces the measured
  values in `ethereum.ts`): blastapi, publicnode and 1rpc were unusable for the probe on 2026-09-30;
  in `log-discovery.live` on 2026-10-02 drpc failed all 9 log pages over old blocks (it served
  recent ones in the long run). The 48-hour VPS soak sent 91% to mevblocker; 1rpc answered 402 and
  403; both failed cycles were the head's confirmation finding no second endpoint at the head.
  - Done 2026-12-07 23:50 UTC on the VPS, with the tracker stopped
    (`data/rpc-probe.ETH.2026-12-07T23-50-37-780Z.json` there). It confirms the roles, and
    `ethereum.ts` stays as it is:
    - mevblocker: address and sparse topic 10,000 as before; dense topic 1,000 (was 500; 2,000 hit
      the 10,000-result cap); multicall 2,000 calls (4,000 timed out).
    - blastapi: 10 blocks for every shape as before; multicall 250 (500 got its compute-units 429).
    - publicnode: no archive, by address 500, topics 1, multicall 8,000; head only, as before.
    - drpc: rate-limited from its first test, so every value came out 0 or false. Not a capability.
    - Not applied: `maxMulticallCalls` sets each endpoint's page size (`providers/multicall.ts`),
      and the probe measures the most calls answered once, not the best page; mevblocker's 2,000
      would undo D48's 256 (its 2,000-call pages took 6.9 s at p99 in B1, past the 5 s timeout).
      drpc's zeros would take it out of state and make the range controller throw. mevblocker's
      dense 1,000 would only shorten a gap replay of v2 or v3 after a restart.
- **Small, optional**: the Binance list is fetched twice at start (`WhitelistManager.start()` ticks
  at once after the awaited refresh).
- **Small, optional**: a budget or signal stop is counted as an `execution` error on the `runner`
  stream (seen 2026-12-08 on the VPS, `failure: "Runner stopped: time-budget"`), and the step it
  cut short can show one on its own stream, marked stale. Cosmetic: the stop itself is reported
  correctly.

### Connectors (4d) — D58–D60, built offline, deployed after the day-long check
- **The probe** (D58, 2026-12-09). `src/tools/connectors-probe/main.ts <CHAIN> [--db=<copy>]
  [--save=<prices file>] [--skip=<endpoint url>]`, read-only.
  - Candidates come from the registry: tokens one pool from a target and one pool from a hub, by
    the tracking rule.
  - Prices are taken at the newest block every state stream checkpointed. Tracked pools come from
    their checkpoint states (0 requests); the others are read live in chunks of 500 pools with 10 s
    pauses, 2 requests per second per endpoint (1 for mevblocker), and saved as they land, so a rerun
    reads only what is missing.
  - Depth is what a pool pays out within 2% of its price, the smaller side, in USD, across its
    ticks for v3 and v4.
  - Run at block 26,588,688 on a copy of the VPS database, mevblocker skipped after it refused (it
    bans the IP). About 600 requests for about 29,700 pools, plus about 370 lost before saving
    existed.
  - Found:
    - 3,559 of 3,823 targets have under $1k of their own depth against the hubs.
    - Routes deep enough are rare. At a $50k hub floor, K=3 and routes of $1k or more: 8 connectors
      (wstETH, cbBTC, cirBTC, EURCV, eUSD, USDR, DFiUSD, JPYdf) for 13 targets. Only 2 targets pass
      $10k that did not before: LBTC ($4 of its own, $96.7k through cbBTC) and weETH ($497, $32.7k
      through wstETH).
    - A depth gate admits junk: tokens whose v4 pools charge 99.96–100%, paired with dozens of
      popular tokens, passed up to the $50k floor, and a frozen token ("USD (Dollars)", `0xd233…`,
      whose `transfer` reverts from its holders) up to $10k.
    - No arbitrage through connector routes at that block: gaps are below fees. The only "profits"
      ran through the frozen token and a stale AMPL pair (2,441 AMPL in its reserves, 9.46 held).
  - A depth gate needs those pools read again for every reading; that cost is why D59 has none.
- **The connector source** (D59): `src/sources/auto-connector/` (D13), the `auto-connector`
  `TokenSource`.
  - A connector is a token neither whitelisted nor denied, with a pool the tracking rule would admit
    with a target and one with a hub: v2, v3, hookless v4, fee under 50% (D60). One hop: the
    source works from the whitelist without its own entries, so a connector never makes another.
  - From the registry only: 0 requests. A new pool reaches the registry through discovery
    (32 confirmations), and its connector arrives at the next refresh; the tip's pools (D53) are
    not read for this. Refresh interval: proposed 10 minutes, set in step 3.
  - Its pools come in by today's rule (D17): both tokens in the set, so pools between two connectors
    are tracked too.
  - No depth gate, no top-K, no exit threshold (P1–P3 dropped). The bot sees each route's live depth
    and decides.
  - The whitelist is not a safety list: no `unverified` flag, and the frozen token above would be
    tracked. A trust check stays open.
  - Removal: mass-removal threshold 1, as for the manual list, since the set is derived from our own
    registry and a large drop follows a change of the target lists, not an outage. An empty refresh
    is still ignored, so the last connector is never dropped. A dropped connector stays 24 h (grace).
  - Opt-in: `--connectors` on the runner, off by default.
  - Expected at block 26,588,688 (offline count on the copy): +18,613 pools for target–connector
    and connector–hub pairs with the fee rule (6,056 v2, 4,025 v3, 8,532 v4). With D60's −18,211 v4
    pools the total is about 60,800, against 60,367 today. Pools between two connectors come on top
    (about 4,000 before the fee rule). Requests per block do not change (D55: each block's logs are
    read once by topic); the new pools are snapshotted once at admission.
- **The fee rule** (D60): a pool with a fee of 50% or more is never tracked, in every family. On the
  copy that is 18,211 of the 49,873 v4 pools tracked today (37%), and none of v3's 5,984 (all 1% or
  less). v2 fees are the forks' constants (0.25–0.30%). On deploy those pools leave tracking and their
  Redis records go like any eviction.
- **Steps** (one approval each): 1. this plan; 2. the fee rule in v3 and v4 selection, with tests;
  3. the source, the flag and the connector tests; 4. an offline count on the copy against the
  numbers above, then a VPS brief after the day-long check.
  - Steps 1–3 done 2026-12-09, offline. The rule that finds connectors is one module
    (`tracker/whitelist/connector-links.ts`), used by the source and the probe alike. On the copy:
    2,539 connectors, and 60,497 pools tracked with them (11,078 v2, 10,312 v3, 39,107 v4) against
    42,156 without; v4 alone 31,662 with the fee rule, against 49,873 before it.
  - A refresh holds the runner while it reads the registry: about 1.1 s on the laptop once
    `listPoolsTouching` names its token indexes (SQLite took the `(chain, family)` index and scanned
    the whole family, 3.2–5.7 s). Twice at start, as for every source, then every 10 minutes.
  - A connector whose target leaves goes after both grace periods, the target's and its own: up to
    48 hours.
- **v4 pools with hooks** (D61, 2026-12-09, offline): hooks of class 0 and 1 tracked, v4 records
  carry `hooks`. Deployed with the connectors after the day-long check; the bot's checkout and the
  tracker update together (D57), as the client now requires `hooks` on a v4 record.
- **SushiSwap v3 on ETH** (D62, 2026-12-09, offline plus a read-only live check): registered beside
  Uniswap. Its tiers, `slot0`, events and decoders are Uniswap's own objects, so the one v3 log
  query reads both forks; only the router differs (the original SwapRouter).
  - Checked at block 26,594,663 from the laptop (mevblocker skipped): tiers 100/500/3000/10000 →
    1/10/60/200 and 2500 off; offline CREATE2 equals `getPool` for WETH/USDC, WETH/USDT and WBTC/WETH
    at 500 and 3000; position manager, quoter and router name the factory; `feeProtocol` 68; deploy
    block 16,955,547 (code there, none one block before). 69 requests counted, most of them
    blastapi and drpc 429s ridden out, plus a first run that stopped at a 429 before printing its count.
  - Depth at that block, +2% from the in-range liquidity alone (no tick crossings): WETH/USDC 0.3%
    16 WETH (~$24k), WETH/USDT 0.3% 18k USDT, WBTC/WETH 0.3% 77 WETH; the three 0.05% pools under
    0.1 of a unit, empty. Thin beside Uniswap's.
  - Registered directly, not through `V3_CANDIDATE_VENUES`: nothing in this repo reads that list,
    and the v3 conformance live test works on registry pools, which exist only once discovered.
  - Deploy, with the tracker stopped: first the deploy-block live test (one wrong "no code" answer
    under the 429s would have ended the search late, and too late loses the first pools silently);
    then `discover ETH v3 sushiswap` from 16,955,547 (head discovery leaves a deployment more than
    10,000 blocks behind `waiting`). By Uniswap's run, about 9.64M blocks, ~1,400 pages and
    ~4,100 requests, resumable past a 5,000 budget. Passes with 0 rejected, 0 flagged and the six
    pools above in the registry; nothing offline has decoded a real Sushi `PoolCreated`, and only
    five tiers were read. Then the v3 conformance live test.
- **PancakeSwap v3 on ETH** (D63, 2026-12-09, offline plus a read-only live check): registered
  beside Uniswap and Sushi. Its `Swap` carries `protocolFeesToken0/1`, so another topic0, while its
  `Mint` and `Burn` are Uniswap's; v3 protocols now decode per event (`poolEventDecoders`), so it
  shares those two decoders and brings its own `Swap`. Pools are CREATE2'd by its PoolDeployer.
  - Checked at block 26,594,849 from the laptop (mevblocker skipped):
    - tiers 100/500/2500/10000 → 1/10/50/200, 3000 off;
    - offline CREATE2 from the deployer equals `getPool` for 10 pools;
    - factory and deployer name each other; position manager, quoter and router name both and WETH;
    - `feeProtocol` 78,644,400 = 12% per side;
    - `Swap` topic0 `0x19b47279…dc83`, 10 such logs in the last 10 blocks, one of Pancake's WETH/USDC
      0.01% pool decoded;
    - deploy block 16,950,686.

    52 requests, 21 of them blastapi and drpc 429s ridden out.
  - Depth at that block, from the in-range liquidity alone: USDC/USDT 0.01% about 460k USDT per
    +0.1%; WBTC/WETH 0.25% 2.4 WETH, WETH/USDC 0.01% 1.45 WETH, WETH/USDT 0.01% 814 USDT per +2%;
    the other five probed pools empty. Thinner than Sushi's on the majors.
  - Deploy, with the tracker stopped, beside Sushi's: the deploy-block live test, then
    `discover ETH v3 pancakeswap` from 16,950,686. That is about 9.64M blocks, ~1,400 pages and
    ~4,100 requests, resumable. It passes with 0 rejected, 0 flagged and the 10 pools above in the
    registry. Then the v3 conformance live test.
- **4h — connector tests**: one hop only, hub never expands, deny beats connector, a target or hub
  listing beats connector, pools with a fee of 50% or more and v4 pools with hooks of class 2 or 3
  neither make a connector nor are tracked, a new registry pool makes its connector at the next refresh, a
  connector whose target leaves is dropped after the grace period. Sync replay, gap → resnapshot,
  rollback → resyncing → re-read and whitelist admit/evict are covered by the 4e tests.

### External token sources
The CEX token source over Redis is done (D45, Part 1).

- **Bridge token source** (D67, 2026-12-17, built offline, not deployed): `src/sources/bridges/` reads
  `bridges:v1:tokens:<CHAIN>`, which `bridges.service` of dex-cex-arb writes to the cex Redis;
  `--bridge-targets` adds the tokens as targets.
  - That project's count for ETH with these selection rules, on a copy of the database from
    2026-12-09: 1,209 tokens, 673 of them not targets yet. Pools without and with them: v2 4,510 →
    4,702, v3 5,984 → 6,608, v4 31,838 → 35,884. Connectors come on top and are not counted.
  - Deploy: `bridges:v1:tokens:ETH` must exist on 6379 first; then install the unit and restart.
    Passes when SEI, XDC, VANA and XPLA are targets in `dex:v3:tokens:ETH`. Before leaving the flag
    on, compare the number of connectors, the time of a step and the block age with the day before.

### Phase 5 — Redis publish + replica client (D46)
Our own contract, `dex:v3:*`, in its own Redis on `127.0.0.1:6381`, with no persistence and
`noeviction`: the state can always be rebuilt. 6379 is the CEX project's and 6380 the old `dex`
plane's (`dex:v2:*`, read by `dex-cex-arb/src/dex-redis`); neither is written to.
- **When**: after each family's step that read up to the head, not once per cycle or per block. Cursors
  are per state stream and one step may cover several blocks. A restored or just snapshotted stream
  is published after its next such step.
- **What changed**: the stream's current states compared with the ones last published. A state is
  replaced, never edited in place, so an unchanged pool is the same object: new pools, evictions,
  rollbacks, a replaced stream and a reconnect are all this one comparison. It needs a read of a
  stream's states that does not copy them.
- **Records**: one per pool with all that pricing it needs: tokens with decimals, fee, reserves, or
  price, tick, liquidity and the ticks with their band's bounds (outside the band is unknown, not
  empty). A v4 key holds the PoolManager, as a pool id is unique only inside it.
- **Only usable pools**: a pool without liquidity, not `synced`, or with a token of unknown decimals
  has no record. They stay tracked, so a record appears when liquidity arrives.
- **Notifications**: one Redis stream per chain, trimmed, read with plain `XREAD`; one entry per
  published step with the ids of its changed pools (several when it changes more than 500). A consumer then reads those records and never
  orders by block number, which a reorg lowers. The records of a step and its entry are written together.
- **Freshness**: a head record per state stream (block, its time, when it was written), which
  expires after 60 s and is written only while the stream stands at the head. A pool's own record changes only when the pool does, so it says nothing
  about freshness.
- **Failures**: an error from Redis never reaches the runner's loop. Reconnect = new epoch and
  everything written again; a consumer that sees a new epoch reads everything again.

Steps, one approval each:
1. Token decimals and symbols, read from the chain into the `tokens` table (`src/tracker/tokens/`):
   done, and run on the VPS with the CEX list (2026-11-30, Part 1): 4 of 3,827 tokens unreadable, and
   no contract that burns its gas failed a request.
2. Contract and publisher (`src/redis/`, `--publish`), with offline tests and a real Redis on the
   laptop: done (2026-11-30). Besides the design above: an epoch is one connection, and starting one
   clears what was there; entries carry a `seq`, so a reader sees a trimmed one is missing; a second
   publisher takes over and the first stops. Measured with the checkpoint at 26,430,334 (408 tokens,
   18,466 pools): 3,873 records, 5.2 MB of Redis, first write 0.2 s for v2, 0.1 s for v3 and 0.2 s for
   v4, a step with nothing changed about 2 ms in all. The sizes with the CEX targets come with step 4.
3. Consumer client, and a check of Redis against the chain. The first consumer is a new bot in
   `dex-cex-arb` that computes CEX-DEX spreads. No v4 tick walk was found in that project, and its
   v3 walk is an older copy of ours, so the client brings ours. The contract is proven only once this
   reader rebuilds the state from Redis: nothing should copy it before.
   - 3a, done (2026-12-02): `src/redis/client/` (`DexV3Replica`, `quoteExactInput`), relative imports
     only, Redis as one `send(command, args)`. The v3 and v4 walks take an optional `window` (the
     band): before, a walk ended at the outermost tick it was given, so a pool with only full-range
     liquidity had a record and no quote. Offline tests on a real Redis with the real publisher.
   - 3b, done (2026-12-02, `redis/__tests__/replica-conformance.live.test.ts`, from the laptop,
     `data/replica-conformance.ETH.2026-12-02T16-31-19.673Z.json`): the runner with `--publish` and
     the manual list (17 pairs, 91 of 329 v4 pools and 28 of 36 v3 pools with records), 13 cycles,
     stopped by SIGTERM after a v3 head. The followed replica equals a fresh read (36 entries, one
     reload on the first epoch's reset); every stream's last block is its final checkpoint's, every
     record equals that checkpoint's state, and the checkpoints equal the chain; 45 quotes equal
     QuoterV2 and V4Quoter, 13 of them across a band's empty part. 594 runner requests, 45 for the
     checkpoints, 58 for quotes. With Binance's list the first try never published: the v4 snapshot
     outlasted the 25-minute run while mevblocker timed out (65 times).
   - Seen in 3b for step 4: with mevblocker timing out (47 times), steady cycles took 58 s on average
     and 107 s at most, so a stream's head was rewritten up to 141 s apart and expired in between,
     and blocks were 84 s old on average when their head appeared.
   - 3c, done (2026-12-04, on the VPS, `TRACKER_TARGETS=cex`,
     `data/soak-conformance.ETH.2026-12-03T22-30-57.200Z.json`): the checkpoints of the 30-minute
     `--cex-targets` run with D48 equal the chain. v2: 4,511 pairs, 105 changed since the snapshot, 0
     mismatches. v4: 48,437 pools, 229 changed, 0 mismatches, 0 unread. v3: 5,974 pools, 8 changed, 0
     mismatches, 0 unread, 13 never initialized. 2,733 requests in 17 minutes (v4 2,440); 3 mevblocker
     timeouts, two drpc 429s. `compareNewestCheckpoints` takes the run's `targetSources`, and
     `soak-conformance` passes `TRACKER_TARGETS` (default `binance`) with a 6,000-request budget. The
     try before failed after 505 s: one v4 bitmap page failed on all three state endpoints, the last
     being blastapi's 429 ("compute units per second capacity").
4. Block-to-Redis time and head expiry, done (2026-12-07, VPS, no new code). A 45-minute
   `--cex-targets --publish` run (`data/tracker.ETH.2026-12-07T21-27-27.089Z.json`) wrote to a
   Redis started on `127.0.0.1:6381` (no persistence, `noeviction`; 6379, 6380 and the Docker
   processes left alone). It was sampled with `redis-cli` every 5 minutes and checked for head keys
   every 10 s. The run was done by a Claude session on the VPS.
   - 0 failed cycles, 0 publish failures; steady cycles 6.4 s on average, 16 s at most.
   - Block age when its head record was written:

     | Stream | Average | Worst | Write time, average / worst |
     |---|---|---|---|
     | v2 | 12.4 s | 18.9 s | 16 / 334 ms |
     | v3 | 17.3 s | 30.5 s | 32 / 179 ms |
     | v4 | 16.2 s | 50.7 s | 102 / 941 ms |

   - All three head keys were present in all 246 checks of the steady phase (42 minutes), so the
     60 s expiry stays.
   - At start, v4's first head expired once for about 40 s, because v3's 74.5 s snapshot held up the
     next cycle; that is the expiry doing its job. At stop the publisher deletes the heads
     (`connection.retire()`).
   - At the end Redis held 14,563 keys in 15 MB: 4,463 v2, 1,963 v3 and 8,135 v4 records. Memory 399 MB.
   - v3's `stale` with one `execution` error at the end is the time-budget stop cutting its last
     step, as in the C3 run.
   - `git pull` on the VPS failed for that session (`Permission denied (publickey)`); the
     checkout was already at `a419555`.
5. Latency (step 4 replaces the estimate of 14–19 s on average, 29 s at worst): 12–17 s on average,
   most of it the 12 s wait between cycles. The worst was 51 s, in v4. Running it for good is done
   (see "Running it for good on the VPS" under Phase 6).
   - Step A, head polls on ETH's slots and discovery after the state steps (D51): done, running
     on the VPS since 2026-12-08 00:39 CET. The 12 s wait after the cycle's work made cycles about
     21 s apart, and discovery ahead of the state steps delayed every publish by 2.3 s on average
     (8.9 s at worst). Measured by the VPS Claude session, the systemd run before it (52 minutes,
     averages from minute 19) against step A's first 9.3 minutes:

     | | Before | Step A |
     |---|---|---|
     | Cycles per hour | about 166 (median gap 20.6 s) | about 290 (11.5–12.5 s apart) |
     | Failed cycles | 0 | 0 |
     | Block age v2, average / max | 12.0 / 21.1 s | 6.3 / 11.9 s |
     | Block age v4 | 15.8 / 28.4 s | 9.4 / 19.4 s |
     | Block age v3 | 17.2 / 29.5 s | 10.5 / 20.4 s |
     | `head-age`, average / max | – | 4.62 / 10.16 s |
     | Head polls per cycle | – | 1.32 |
     | mevblocker timeouts / `behind-head` | 9 of 1,416 / 0 | 6 of 306 / 0 |
     | CPU, % of one core | 36.9% | 58% |

     - The maxima include the startup; step A's `head-age` maximum came in its first minutes.
     - 1.32 polls per cycle: about a third of the blocks were not out 4 s into their slot and were
       asked for again a second later. A retry is one head request, so 4 s stays.
     - No poll was too early for the confirmation or the logs: 0 failed cycles, 0 `behind-head`.
     - Load on the box was about 6 on 6 vCPUs before step A.
   - Step B, the state steps side by side: not worth it now. Before step A a cycle used about
     8.0 CPU-s (startup included) for 6.7 s of steps one after another, so the steps are bound by
     CPU, which does not overlap on one thread; the measured 0.66 s gain was computed from steps
     timed one after another. "Steady step CPU" (Phase 6) comes first.

### Phase 6 — v4 workflow, then v3
State is kept from the PoolManager's logs (D34), for hookless pools only (D35), with depth as a
price band per pair class (D36), by the tracking rule D37, run behind `--v4` (D38). 6a to 6e are
done (Part 1): v4 state and depth match the chain, and the runner with `--v4` restarted from both
families' checkpoints and matched the chain (2026-10-14). Remaining:
- **v3 afterwards** on the same state code. Discovery: decoder and head discovery done (Part 1);
  backfill and catch-up done (2026-11-13). State, snapshot, selection, workflow and `--v3` done
  (7b, 7c), and checked live (7d, 2026-11-14): 1,737 pools equal the chain, walks equal QuoterV2.
  The runner with `--v4 --v3` restarted from all three families' checkpoints and matched the chain
  (2026-11-16, Part 1).
- **Soak run** of v2, v3 and v4 together: done (2026-11-16, 1.5 h, with the discovery catch-up
  first), and its checkpoints matched the chain (2026-11-18, Part 1). Head discovery stays current
  while the runner runs at least once every 10,000 blocks (about 33 hours).
- **v4 and v3 by default**: done (D44, 2026-11-18, Part 1).
- **A longer soak**: done on the VPS (48 h, 2026-11-19 to 2026-11-21, Part 1); memory shows no leak
  worth acting on, and the checkpoints matched the chain.
- **Steady step CPU** (D52): done, on the VPS since 2026-12-08 01:35 CET. About 4.95 CPU-s per
  cycle in the 48-hour soak, about 8.0 in the systemd run of 2026-12-07 (startup included), and with
  step A (D51) 58% of one core on a box already at a load of about 6 on 6 vCPUs.
  - The VPS profile (15 minutes, `--cpu-prof-md`, 71 cycles, `data/profile/` there) put about 7 of
    the cycle's 8.5 s in three places: each step's registry query (`listPoolsByTokens`, a scan of
    the whole family: v2 541k rows, v4 202k, v3 75k) about 3.9 s; head discovery's discrepancy
    page and v2 pair count, which read every pool of a factory, about 1.9 s; v4's and v3's full
    copy of their held state to plan repairs, about 1.3 s. RPC was a small share. The profiler's
    times are wall time, with samples missing while the box was busy, so these are shares, not CPU
    seconds; the profiled process also reached 2.2 GB resident, against 400–950 MB without it.
  - On a copy of the laptop's `ETH.db`: migration 004 took 1.5 s and added 43 MB (449 to 492 MB);
    the v4 discrepancy page went from 230 ms to under 0.1 ms, the v2 pair count from 142 ms to
    20 ms; the registry version costs 4 µs.
  - Deployed with one `--migrate` run (deploy/README.md): 20 s on the VPS, `ETH.db` 551.9 to
    576.4 MB; backup `data/ETH.db.bak-2026-12-08` (552 MB, integrity checked) there. Measured by the
    VPS Claude session, steady state, startup left out: the old code 01:20–01:34 (67 cycles), the new
    code over one hour from 01:55 (about 298 cycles, 0 failed):

    | | Before | After |
    |---|---|---|
    | CPU, % of one core | about 60% (startup included) | 33.2% |
    | CPU per cycle | about 7.4 s (60% at about 290 cycles an hour) | about 4.0 s |
    | `steady:sequential` / `steady:slowest` | 5.72 / 3.13 s | 3.85 / 2.36 s |
    | Step v2 / v4 / v3 (`polled:processed`) | 1.65 / 3.02 / 1.05 s | 1.97 / 1.46 / 0.40 s |
    | Discovery `run` | 2.01 s | 0.67 s |
    | Block age v2 / v4 / v3, average | 5.94 / 9.07 / 10.16 s | 6.34 / 7.94 / 8.36 s |
    | `head-age`, average | 4.28 s | 4.37 s |

    - Half the CPU, not the 75–80% less estimated: the profile's shares were wall time on a busy
      box. The load was 8.8–9.0 on 6 vCPUs during the hour, so every timing there includes waiting
      for a CPU.
    - v2 is now the slowest step, a little slower than before, probably the same contention.
    - Cycle gap median 12.0 s, p90 17.4 s, max 33.0 s; RSS 423–493 MB.
  - Left for later: a band can only drift for a pool with a log in the step, so repairs could be
    planned for those pools alone; `whitelist.effective()` reads the whitelist rows on every
    cycle (about 1% of the profile).
- **New pools at creation** (D53). A pool between listed tokens joined its stream 32 blocks after
  its creation, when discovery committed it; now about one cycle after, and is published then.
  Expected cost: about one `getLogs` per block (by hash), and one range page over the blocks after
  discovery's coverage at start. Tests cover the read, a reorg, the merge, admission, checkpoint and
  restore, and publishing.
  - First deploy (2026-12-08, 13:54–14:52 VPS time, one hour): stable (0 failed cycles, block ages
    and CPU as before), but the tip read only at start (8 pools held in cycle 1); after that, 285
    tip runs took 0.23 ms each and `getLogs` per block stayed at 5.04 → 5.08, so 18 new pools came
    through discovery, 32 blocks late, as before. Cause: discovery's by-hash page is one block, so
    from a cycle with two new blocks on it trailed its pin by a block, and the tip read only
    deployments covered to the pin. Fixed in the tip, the user's choice over making discovery reach
    its pin: deployments within `TIP_LAG_BLOCKS` (4) of the pin are read, from their lowest coverage
    end. Discovery itself still trails its pin by a block, so it commits a pool 33 blocks late.
  - Second deploy (2026-12-08, 15:11–16:10 VPS time, one hour): 0 failed cycles; 37 pools held at
    the tip, the same 37 discovery committed about 32 blocks later; the 11 between listed tokens
    (all v4) joined their stream the next cycle, and none was counted again when discovery
    committed it. `getLogs` per block 5.08 → 6.12 (all requests 8.71 → 9.89). A tip read took
    152 ms on average (one `getLogs` round trip), 5.3 s at most (a timeout, then another
    endpoint); it runs after the state steps and publishing, so no pool's update waits for it.
    Block ages rose by 190–330 ms on average and head-moved errors from 9 to 30, in an hour with
    more timeouts (29, not 20), rate limits (4, not 2) and one outage of every head endpoint; one
    hour does not tell that apart from noise. Not checked: that a held pool reached Redis before
    discovery committed it (the pool counts were read, not Redis).
  - To watch over a day: the head-moved errors, which reads they come from, and whether they
    follow the rate-limit cooldowns (the tip's extra `getLogs` spends the endpoints' budget).
- **Fewer requests per block** (2026-12-08). The second D53 hour sent 9.89 per block: 6.12
  `getLogs`, 2.51 `getBlockByNumber` (the head and its confirmation) and 1.24 `eth_call` (mostly the
  v2 factory counts). The `getLogs` are v2, v4 and v3 by hash, the tip, and discovery twice: once
  one deployment is a block ahead of the others, its two groups each read a one-block page per run
  and the gap never closes (the laptop's last long run, 2026-11-19, ended with `pages: 2`). Two
  steps, the user's choice:
  - Step 1, the v2 factory counts every 128 blocks (D54): done, offline. Expected `eth_call` about
    1.24 → 0.25 per block.
  - Step 2, one `getLogs` per block for every reader (D55): done, offline. Each journaled block is
    read once by hash with every reader's events and filtered per reader on our side; discovery
    reuses the copy made at the head (the user's choice), so both of its groups read for free;
    range pages stay each reader's own. Expected `getLogs` about 6.1 → 1.2, about 4 requests per
    block in all.
  - Deployed together (2026-12-08, one hour from 19:50 VPS time), against the second D53 hour:
    0 failed cycles, ALERT lines or stops. Per block `getLogs` 6.12 → 1.11, `getBlockByNumber`
    2.51 → 2.30, `eth_call` 1.24 → 0.24. Discovery's `run` 774 → 17 ms and `tip` 152 → 2 ms on
    average after start-up. Block ages v2 / v4 / v3 5,167 / 6,131 / 6,440 → 4,829 / 5,446 /
    5,638 ms on average. CPU 16.8% → 12.5% of one core (start-up included); head-moved errors
    30 → 9. RSS 362 → 326 MB, but a peak of 504 MB in the metrics (577 MB in 15 s samples) against
    401 before: to watch over a day. New pools counted apart from the shared read, from mevblocker
    over the pins 26,587,335–26,587,634: 1 v2 (uniswap) and 14 v4 on chain, the same 15 in the
    registry with the same ids and blocks.
  - What reuse gives up: discovery no longer reads a block again at 32 confirmations, so a log
    missing from the one read at the head is missing for the state, the tip and the registry
    alike. v2 keeps the pair count as a cross-check; v3 and v4 creations rest on that one read.
  - To check on the VPS, against the second D53 hour. Two deploys of an hour each, or one hour
    after both: then `eth_call` per block shows step 1 and `getLogs` step 2, but block ages, RSS
    and errors cannot be told apart.
    - About 10 minutes in: `getLogs` per block about 2–3 until the copies reach discovery's pin
      (about 32 cycles), then about 1. Still about 6 means the shared read is not wired: stop.
    - Over the hour: requests per block by method; block ages (v2 now pays the block's read, v4
      and v3 wait for none); RSS (up to 65 blocks of logs are held); failed cycles and head-moved
      errors.
    - New pools, checked apart from the shared read (live RPC, the user's call): per creation
      event, one address-filtered range `getLogs` over the hour's blocks, counted against the
      registry's rows created in those blocks. The tip and discovery now filter the same copy, so
      their lines agreeing proves nothing.
  - Offline, `main.ts` and the workflows pass the shared read on by type only; the pollers' sharing
    is tested (`tip-by-hash.test.ts`).
  - Live check passed (2026-12-08, from the laptop, `logs/__tests__/block-logs.live.test.ts`,
    25.7 minutes, 3,042 requests): 97 new blocks followed at the head, each read through
    `BlockLogs` and by each reader's own request (v2 `Sync`, v3, v4 on the PoolManager, the
    creations) on the runner's pool and on mevblocker, blastapi and drpc alone; 0 differences where
    both answered. All 97 read again 32 blocks later: every copy made at the head equal to that
    read, 0 differences; no reorg in the run. Per block 9 `Sync`, 21.7 v3 and 17.1 v4 logs, 0.1
    creations (about 10 in all). mevblocker made 100 shared reads for the 97 blocks (3 to learn the
    readers' events). Under the test's doubled load blastapi refused 223 of its shared reads
    (compute units) and drpc 319 (429), so their comparisons cover fewer blocks; a failed shared
    read is tried again by the next reader, as each reader's own read was before.
- **Left for ETH** (agreed 2026-12-08), in this order: fewer requests (above); a watcher for every
  chain (below, installed); the replica client importable as it is by the user's own consumer (the
  spread bot is the user's; below, done); the day-long check of the head-moved errors and the RSS
  peak, any time; then the connectors (D58–D60, deployed after the day-long check), before any new
  chain. Later: no time budget on
  the unit (`--max-seconds` optional; today the 2,000,000 s budget restarts it about every 23 days).
- **The client for the user's bot** (D57, 2026-12-09). The bot imports `src/redis/client/index.ts`
  by path from a checkout of this repository (the user's choice, over copying the files or a
  bundle), so it always matches the tracker beside it. The quote's math reached viem and the `@/`
  alias through two files: the v2 fee and minimum-liquidity constants now sit in
  `pools/v2/core/constants.ts`, and `V4TickLiquidity` in `pools/v4/core/tick-walk.ts`, both
  re-exported where they were. A test walks every import the entry reaches, `import type`
  included, and fails on any that is not relative. Checked from a project outside the repository:
  it runs on Bun, and it type-checks with `moduleResolution` `bundler` and a runtime's globals;
  Node's `nodenext` would need file extensions on the imports.
- **The watcher** (D56, built 2026-12-08, offline). Telegram alerts after 2 minutes, the user's
  choice; the user makes the bot and keeps its token and chat id in `/etc/dex-v3-watcher.env`.
  - `src/watcher/main.ts <CHAIN>...`, its own unit (`dex-v3-watcher`), checking every 15 s. It
    reads the head records (`MGET` on a client of its own, never a `PublishConnection`, which would
    start an epoch) and discovery's coverage (the database opened read-only and closed on every
    check). It writes to neither.
  - Streams are expected from the chain's config, named through `normalizeStreamScope` and the
    publisher's `streamIdOf`. A test runs the real publisher, which caught that the v4 key holds
    the PoolManager in lower case.
  - Told after 2 minutes: nothing published, counted from the last record seen; a block 2 minutes
    old, since a head that does not move is rewritten every 30 s; discovery more than
    confirmations + 10 blocks behind the newest head; Redis, the database or a check of its own
    failing. A source it cannot read keeps its last reading, so nothing is taken as recovered
    meanwhile.
  - One message per chain per check with news (`ALERT`, `OK`, `STILL` every 30 minutes), a start
    message, and a daily one at 09:00 UTC (the user's defaults, 2026-12-08). Messages are plain
    text with no error details, and leave the outbox only once Telegram answers `ok`.
  - Not covered: the block-age limit and the discovery slack are fixed for ETH, and become per-chain
    settings with the next chain. A tracker restart shorter than 2 minutes is not told.
  - To check on the VPS: the start message arrives with three streams and discovery about 33 blocks
    behind; then the tracker stopped for about 4 minutes (the user's choice) gives one `ALERT`
    message about 2 minutes after the stop and one `OK` message after the start.
  - Installed on the VPS (2026-12-08). Forced test: tracker stopped 23:50:46; one `ALERT` for v2, v3
    and v4 at 23:52:48 ("nothing published for 2m 08s", counted from the last publish); no
    discovery `ALERT`; started 23:54:54, restored at its checkpoint, publishing from 23:55:23; `OK`
    for v2 and v4 at 23:55:33 and for v3 at 23:55:48, in a second message, as v3's first step
    after a start ends later. The hour after it: to report.
- **Running it for good on the VPS** (decided 2026-12-07).
  - Two systemd units, kept in the repo (`deploy/systemd/`, installed by copying; `deploy/README.md`):
    `dex-v3-redis` (Redis on `127.0.0.1:6381`, no persistence, `noeviction`) and `dex-v3-tracker`
    (`main.ts ETH --cex-targets --publish`).
  - The tracker runs as root from `/root/pools-events-blockchain`, the user's choice over moving it
    to `admin`.
  - A 2,000,000 s budget (about 23 days); `Restart=on-failure` after 30 s also restarts it after the
    budget stop (exit 2). Bun fires a `setTimeout` longer than 2^31 − 1 ms at once, so `--max-seconds`
    above 2,147,483 would have ended the run at its start; `runner/args.ts` now refuses it.
  - A `systemctl stop` is a clean SIGTERM stop (exit 143, declared a success).
  - Each restart is a new epoch, so consumers read everything again.
  - While it runs, `discover` and `reconcile-v2` cannot take the database lock: stop the unit first.
  - Done 2026-12-07, 23:22 CET, installed by the VPS Claude session from `deploy/README.md`.
    - First start: restored from checkpoints with no snapshot, and all 3 head records were present
      2 minutes after the start. Blocks were 14–23 s old when written, in two samples.
    - `systemctl restart`: the stop began 23:47:14.8, `Runner stopped: SIGTERM` at 23:47:17.5, the
      report was written by 23:47:27.6, "Deactivated successfully". The new process restored
      (no snapshot), and the heads were missing about 60 s in all.
    - Log volume: about 8.6 MB a day; the per-minute metrics line is about 4.8 KB, 80% of it.
    - systemd counts the page cache of `ETH.db` in the unit's memory: 637–942 MB, against the
      runner's own 399 MB resident. `MemoryMax=2G` reclaims cache before it kills anything.
    - "0 read, 4 unreadable" tokens at every start are the 4 known unreadable CEX tokens (step 1).
    - Open: `tracker-soak.service`, the 48-hour soak's transient unit of 2026-11-21 (exit 2, the
      budget stop), keeps systemd "degraded" until `systemctl reset-failed tracker-soak.service`.
- **State steps side by side**: the runner steps v2, v4 and v3 one after another on each head
  update; they share no stream, so they could step together. Measured (Part 1, step timings): 0.66 s
  less per steady cycle (1.86 s to 1.20 s) and about 50 s less at startup. Deferred to Phase 5, where
  per-block latency reaches Redis consumers; it needs a rule for a family whose step fails while the
  others succeed. Now Phase 5 step 5's step B: the steps are bound by CPU, so it waits for "Steady
  step CPU". That is done (D52), and the user wants this after the head arrival measurement below. The
  gain is at most how far v4 and v3 publish behind v2 (0.6 and 0.8 s on 2026-12-08); first measure how
  much of their steps is waiting on the network and how much is CPU.
- **When a block reaches the endpoints** (2026-12-16), to replace the provisional 4 s of
  `headPollDelayMs` (D51). `src/tools/head-arrival/` follows each slot along the runner's path: the
  head endpoint has the block (pushed over a WebSocket, and asked once a second), a second endpoint
  confirms it, its logs are read at once by hash and compared with a read five slots later. LIVE,
  read-only, no database and no Redis; an endpoint that bans is not asked again after its first
  refusal.
  - First run, from the laptop, so without mevblocker (50 slots, none missed, 402 requests,
    `data/head-arrival.ETH.2026-12-16T10-53-14-799Z.jsonl` there). publicnode had pushed 24 of the 50
    blocks by 2.0 s into their slot, 38 by 2.5 s, 46 by 3.5 s and 48 by 4.0 s. One block was not
    pushed while its slot was followed, and one was pushed 0.5 s after a poll already had it, so a
    subscription needs the polls behind it.
  - Replayed on the 49 pushed arrivals, average time to a seen head and head requests per block: today's
    4 s and 1 s retries 4.1 s and 1.06; 2.5 s and 0.5 s retries 2.8 s and 1.57; the push 2.2 s and 0.
  - drpc confirmed the block on its first try all 18 times it answered (32 times a 429). Early logs
    equalled the later read on all 9 blocks that could be compared. blastapi's first log read failed
    (`transient`) on 38 of 50 blocks, and most of its later reads too; the cause is not known, and the
    probe now keeps the error's text.
  - Not explained: on 2026-12-08 the VPS made 1.32 head polls per cycle, about a third of the blocks
    not out at 4 s, against 2 of 50 here.
  - On the VPS with mevblocker (54 blocks pushed): the 4 s is not what makes blocks late. Polls on
    publicnode had every block at 3.5 s, but mevblocker confirmed only 23 of 55 at the first try (30
    `missing`, 2 timeouts), and 6 of 55 first log reads timed out.
  - Other endpoints, from chainlist's 69 entries: a laptop shortlist, then 30 minutes on the VPS with a
    script outside the repo (2026-12-16, blocks 26,642,841–26,642,985, 145 blocks, 2,002 requests).
    From the slot's start, half / 90% / worst:

    | | Time | Late |
    |---|---|---|
    | tracker, v2 step done | 4.35 / 9.30 / 18.19 s | 38 over 5 s |
    | blockmachine HTTP, block and logs in hand | 1.92 / 3.33 / 3.58 s | 0 over 4 s |
    | blockmachine, logs asked over its WebSocket | 1.88 / 3.31 / 3.56 s | 0 over 4 s |
    | blockreq HTTP, block and logs in hand | 2.35 / 3.92 / 6.00 s | 11 over 4 s |

    mevblocker timed out 20 times in the tracker's 155 blocks of those minutes, which fits the late
    blocks. No endpoint gave another hash or other logs. Step 1, new endpoints: D66.
  - Logs over a WebSocket (laptop, 20 minutes, 96 blocks): a `logs` subscription has no mark for a
    block's last log, and 0.5 s of silence would have cut short 5 of 91 blocks on blockmachine. Asking
    for them over the socket works, but saves 0.04 s over HTTP on the VPS: not built.
  - Sockets can go silent without closing (blockmachine twice and sentio once on the laptop, none on
    the VPS), so a subscription needs a second one, a check for silence and the polls behind it.
  - Next, after D66 has run for a day: step 2, a push wakes the poll. publicnode, blockmachine and
    blockreq sockets; when two have pushed the same new hash the runner polls at once, with its checks
    and the timed poll unchanged. blockmachine then comes first for `head`, as publicnode's HTTP often
    lacks a block at its first push. Being too early is not free: a head seen but not confirmed fails
    the cycle and the next poll waits `pollIntervalMs` (12 s), which has to become a short retry.
  - Then the state steps side by side (above).

### Later
BSC / BASE / ROBINHOOD (`src/chains/*.ts` exist with measured RPCs; need `checkpointIntervalBlocks`,
`tokens.<CHAIN>.json` targets, their deployments with deploy blocks, and `maxMulticallCalls` when
re-probed); flashblocks/WSS head triggers per chain (a header subscription may trigger the same
poll, never supply logs). The remaining Phase 3 factories (RPC pool, range controller,
`createAdaptiveGetLogs`, `createGetLogsByBlockHash`, `createdPoolIdsReader`) convert when next
touched: plain functions if they hold no state, classes if they do. The one generator left,
`groupForUndo` (`state/stream/prepare.ts`), becomes an array-returning function when next touched.
Checkpoint restore, the witness reader's parent read and the head tracker keep their own header
reads; `logs/canonical.ts` can take them over when they are next touched.
The v3 and v4 repair check still copies every state once per block (`stream.snapshot()`), which is fine
on ETH and too much for a chain with sub-second blocks; `stream.states()` reads them without a copy.

**Other chains, after ETH is finished** (discussed 2026-12-07; only the order is decided):
- Wanted: BSC, BASE, ROBINHOOD, Solana; then HyperEVM, Unichain, Polygon, Arbitrum, OP, Avalanche,
  NEAR, TON, Aptos, Sui, Cronos, BRC-20, maybe more. Busy main chains every block; most others every
  5–10 s on free endpoints only, which at those rates should stay under their limits. ETH stays on
  free endpoints (mevblocker, blastapi): 12 s blocks, 7.2 requests per block measured, about 1.6M a
  month.
- One `getLogs` per block is ETH only (`tipByBlockHash`); the other chain files poll ranges every
  `pollIntervalMs`. Still per block on every chain: the head tracker reads one header per new block
  (`logs/head-tracker.ts`), and the 64-block limits (`reorgDepth`, `stateGapThresholdBlocks`) count
  blocks, not time: 6.5 s on ROBINHOOD and 29 s on BSC, so a step slower than that snapshots v2 and
  v3 again.
- Fewer requests, ideas not decided:
  - One log query per poll for every family at the head, routed locally. D44 kept the queries
    separate because of gap replays, which this does not touch.
  - Headers from a `newHeads` subscription, with today's walk as the fallback. Never logs from a
    subscription: nothing is replayed after a disconnect, and "no logs" looks the same as dropped ones.
  - On fast chains, one range page per poll, checked against the journaled hashes.
  - Discovery every few minutes instead of every block.
  - With all of them a chain costs about 2 requests per poll: about 1M a month at 5 s, 0.5M at 10 s
    (estimates).
- Creation logs: discovery already reads only registered factories (D41). It could also filter by
  target token at the RPC: the creation events index both tokens, so 2 queries per family. That keeps
  a big chain's registry, and so the per-cycle re-selection, small, but needs a history scan for each
  newly listed token. v4 hooks are not indexed: hooked pools could be dropped before they are stored
  instead of at selection. These filters save bytes, CPU and disk, not requests.
- The work grows with pool types and VMs, not with RPC or VPS:
  - EVM chains on Uniswap-style pools need config and deployments.
  - Others need new pool types (Solidly-style, Algebra, Liquidity Book, Pancake v3's own `Swap`
    event), each with a quoter in the replica client.
  - Solana, Sui, Aptos, TON and NEAR need a tracker each. For a few tokens the simplest one reads
    pool state every few seconds.
  - BRC-20 has no AMM state; it comes from marketplace APIs.
  - Chains are to be ranked by CEX target tokens per chain, but `cex-tokens-probe` knows only 4 chains.

---

## Part 3 — Decisions

### Taken
| # | Decision | Where it landed |
|---|---|---|
| D1 | Identity is `NormalizedChain` + lowercase viem `Address`; numeric chain ids only inside chain config | everywhere |
| D2 | `bun:sqlite`, WAL, migrations with consent (`--migrate`) after backup | `db/` |
| D3 | Endpoint capabilities are measured by the probe and pasted, never hand-edited | `chains/*.ts` |
| D4 | One head tracker per chain; every poller takes the same update | `runner/heads.ts`, `state/poll.ts` |
| D5 | Stream ids: v2 = `"v2"` (chain-wide Sync), v4 = PoolManager address | `state/scope.ts` |
| D6 | Pools join only at the cursor via `admit(read)`; no replay path for late joiners | `state/poll.ts` |
| D7 | Per-pool status `synced \| resyncing`, `stale` layered per stream; untracked pools have none | `state/` |
| D8 | Checkpoints keep 3, restore newest canonical, replay from N+1; cursor = checkpoint block | `checkpoints/` |
| D9 | Witnesses only within `reorgDepth` of head | `page-witnesses.ts` |
| D10 | Tip mode: logs by block hash inside the reorg window, ranges for catch-up (after a 150-block live measurement) | `logs/journal-source.ts` |
| D11 | Census re-dating via coverage reset (option A); older backups deleted | `tools/census.ts` |
| D12 | v4 discovery Uniswap-only; global v4 census implemented but not run in production | `census/` |
| D13 | Token sources live in `src/sources/` (manual in `manual/` with its JSON lists); whitelist logic in `tracker/whitelist/` | Step 0 |
| D14 | Event decoders live in `src/pools/` next to their ABIs; the tracker only maps results | 4a |
| D15 | v2 tracked state mirrors core `V2PricingState` names (`blockNumber`, not `stateAsOfBlock`) so `feeBps` completes it for `cpmm-math` | 4a |
| D16 | Multicall page size is a measured capability per endpoint (`maxMulticallCalls`), and a page is one `eth_call` (viem's own split by calldata size is switched off). 256 when unmeasured: that is what every endpoint was sent through viem's default split. No endpoint is measured yet; the probe's ladder now measures one request per rung, not re-run. 6e confirmed 256 StateView calls in one request on mevblocker, drpc and blastapi. A refused request is thrown, so the pool retries the page on another endpoint | 4b, 6b, 6e, `providers/multicall.ts` |
| D17 | **Tracking rule has no floors**: track every registry pair whose both tokens are in S. Floors only gate connector derivation | 4c |
| D18 | Re-evaluation is **event-driven** from the chain-wide Sync stream, not periodic | 4d design |
| D19 | New pairs are tracked provisionally in their creation block; registry row after 32 blocks | 4d design |
| D20 | Connector gate = hub-link depth + top-K by route depth (the "share of the target's deepest hub pool" gate dropped: fails for targets without a hub pool) | 4d design |
| D21 | Binance: `getNetworkCoinAll`, public, test-only, switched on by `--binance-targets` | 4g, `src/sources/binance/` |
| D22 | Connector probe tool deferred; policy code first with configurable gates | — |
| D23 | Code structure: stateless → plain top-level functions, stateful → class, callbacks only for a callee's own scope, no dependency-carrying factories; Phase 3 factories convert when next touched | Part 4; v2 layer |
| D24 | Checkpoint every 25 blocks on ETH (P4); `checkpointIntervalBlocks` is optional in `ChainConfig` so the other chain files stay untouched, and a workflow refuses to start without it | `chains/`, 4e |
| D25 | v2 gap policy: beyond `stateGapThresholdBlocks`, re-read reserves at head; never replay Sync | 4e |
| D26 | Stream-level `recovery-required` recovers automatically (newest canonical checkpoint, else a snapshot at head); head-tracker `recovery-required` stops the workflow | 4e |
| D27 | `getLogs.initialRange` and `stateRetentionBlocks` stay as they are, unused (P6) | — |
| D28 | Runner: full mode by default, `--discovery-only` keeps the old behaviour; one head poll per cycle feeds discovery then v2; a clean stop (signal, budget, `--once`) saves one last checkpoint | 4f |
| D29 | No generators (`async *`, `yield*`): a reader returns one page per call and the caller loops | Part 4; `logs/`, `discovery/` |
| D30 | Discovery every block (P7): pin and pin checks from the head journal, 1–2 new blocks read by hash, 3 or more by one range page; the 3 v2 factory counts in one multicall. Counted from the code: 19 requests per block → 3 | `logs/journal-source.ts`, `census/scan.ts`, `discovery/log-source.ts`, `runner/` |
| D31 | Order of work: finish and launch v2 → v4 and v3 together → Redis → the other chains. Pace: one approval per step, a step being a whole feature with its offline tests | Part 2; Part 4 |
| D32 | State-side request cost: the journal answers every header question it can (`logs/canonical.ts`); a page read by hash is not re-checked; a journaled hash no endpoint knows is a `head-moved` retry; a reorg between the head poll and a page is the next cycle's to handle; no discovery on an unchanged head. Per new block 10 requests → 6, counted from the code; 5.7 per block (6.65 per cycle) measured live over 77 blocks | `logs/canonical.ts`, `logs/journal-source.ts`, `logs/head-tracker.ts`, `state/poll.ts`, `runner/discovery-ready.ts` |
| D33 | Parked: connectors (4d, P1–P3) and tracking new pairs from their creation block (D18–D20, D22). Exchange and bridge token lists come later as token sources over Redis; the Binance HTTP source stays test-only (D21) | Part 2 |
| D34 | v4 state is kept from the PoolManager's logs; snapshots only at admit, after a long gap and for a resync. `Swap` sets price, tick and in-range liquidity. `ModifyLiquidity` changes the in-range liquidity when `tickLower ≤ tick < tickUpper`, whatever the band, and the band's ticks only for position ends inside the band. `ProtocolFeeUpdated` sets the protocol fee. A tick outside the band is unknown, not empty | 6a, `src/tracker/v4/state/` |
| D35 | Hookless v4 pools only (hooks address zero), so `lpFee` is the pool key's fee and no hook changes amounts. At the end, pools whose hooks are known not to rewrite amounts may be accepted | 6c |
| D36 | v4 depth is a price band around the current price, by pair class: −5%…+5% when both tokens are hubs with `stablecoin: true` (ticks ±513); −30%…+60% for other hub/hub pairs, such as ETH/USDC (−3,567…+4,701); −50%…+150% otherwise (−6,932…+9,164). The percentages are moves of the base token's price: the hub that is not a stablecoin, or the token that is not a hub. The pool's own price is token1 per token0, so the tick band is mirrored when the base is token1 (USDC/WETH: −4,701…+3,567). When neither token alone is the quote, the wider side is taken both ways. The band read is widened to whole bitmap words. `stablecoin` is a flag on manual-list entries. The consumer is an arbitrage scanner that needs depth for normal 5–10% gaps and for sells that push a pool to −50% for minutes. Shared with v3 since 7c (`src/tracker/clmm/band-width.ts`) | 6b, `src/tracker/clmm/band-width.ts` |
| D37 | v4 tracking rule: every registry pool of the PoolManager with no hooks contract whose both tokens are whitelisted, the native currency included. No depth floor (as D17: empty pools are tracked) and no fee cap. Pools between the native currency and its wrapped token are left out: wrapping is always 1:1 | 6c, `src/tracker/v4/selection/` |
| D38 | v4 workflow: no checkpoints until 6e has measured what a snapshot costs, so every start reads a snapshot at head (a departure from D8, for v4 only, to be decided then). A band is read again when the band asked for around the pool's current tick no longer fits inside the band held; the pool stays `synced`. v4 runs only with `--v4` until a soak run of v2, v3 and v4 together | 6d, `src/tracker/v4/workflow/`, `src/main.ts` |
| D39 | A cycle that fails on its endpoints (any `RpcError` except `stuck-stream`, `invalid-request` and `execution`) is logged, counted and tried again on the next cycle, with no limit on how many in a row. A budget or signal stop, and every error that is not an `RpcError` (a factory-count mismatch, a coverage review, a lost head chain, a page that fails validation), still end the run. Amended by D41: a factory-count mismatch or a rejected creation log now withholds only that deployment's discovery and no longer ends the run | `runner/cycle-failure.ts`, `src/main.ts` |
| D40 | After the 6e numbers: v4 saves checkpoints as v2 does (D8 holds for v4 too; this replaces the "no checkpoints" part of D38). Empty pools stay tracked (D37 unchanged; they are 9,629 of 11,439 pools and most of a snapshot's 441 requests). The gap replay limit stays at 300 blocks (3,000 since D47) | `src/tracker/v4/workflow/`, `src/tracker/v4/state/codec.ts` |
| D41 | Head discovery: one `getLogs` per cycle for every registered deployment, filtered by their addresses (topic-only would pull every fork's `PairCreated`); a tip group and a catch-up group read side by side, one page each per cycle; a deployment more than `discoveryMaxLagBlocks` behind (per chain, ETH 10,000) is `waiting` for `discover`; each deployment commits alone, and a failure withholds only it; the v2 count check is absolute per page. The runner no longer runs the census, which stays an offline tool for unknown factories. Replaces the runner part of D30 (2 requests per new block instead of 3) | `discovery/head.ts`, `src/main.ts`, `src/chains/types.ts` |
| D42 | v3 state: one stream per chain (`v3`), read by topic (`dense-topic`) across every registered v3 fork, not by an address list of tracked pools: 23.4 logs per block, 88% from registry pools (measured 2026-11-14), and a list would grow with every tracked pool. One `V3TrackedState` for every fork; each fork decodes its own logs (`decodePoolEvent`). A gap is read again as a snapshot. A log whose emitter is not tracked is dropped undecoded (`poolIdOf`, also for v2) | `src/tracker/v3/state/`, `src/tracker/state/stream/`, `src/pools/v3/protocols/` |
| D43 | A v3 registry pool created but never initialized (`slot0` price 0) is `uninitialized`, not a failed read: it is held out of the stream and read again only on the steps that save a checkpoint (every `checkpointIntervalBlocks`), on a snapshot and after a restore. A pool initialized meanwhile joins up to one interval late; a failed read is still tried on the next update. Found in 7d: 2 such pools re-read every block, about 0.8 `eth_call` per block. Watching `Initialize` instead was not taken: `poolIdOf` drops an untracked pool's logs before decoding, so it would need its own path | `src/tracker/v3/snapshot.ts`, `src/tracker/v3/selection/update-tracked-pools.ts`, `src/tracker/v3/workflow/` |
| D44 | After the soak (2026-11-16) and its live check (2026-11-18), the full mode steps v2, v4 and v3 by default; `--no-v4` and `--no-v3` leave one out, and `--v4` and `--v3` are refused. A family the chain registers no deployment of is left out with one log line, not an error, so one command fits every chain. Each family keeps its own state log query. Updates D38's "v4 runs only with `--v4`" | `src/tracker/runner/args.ts`, `src/tracker/runner/state-families.ts`, `src/main.ts` |
| D45 | Production targets come from the CEX project's Redis (`--cex-targets`): every token any of its exchanges lists with a contract on the chain, with no minimum number of venues (a token on one exchange still matters for CEX-DEX use; 2+ venues would drop 63% of them), whatever its deposits' state. Polled every 10 minutes, read-only. A bad address is skipped, not fatal; closed venues are excluded by name because their keys never go; a stale row only means an extra token tracked. If the first read does not apply, stored CEX tokens are used, and with none stored the runner stops. Binance's list stays for local test runs, not together with it. Leaving out pools with no liquidity was not taken now: it needs a way to see liquidity arrive | `src/sources/cex/`, `src/tracker/runner/whitelist.ts`, `src/tracker/runner/args.ts` |
| D46 | Redis output: a new contract, `dex:v3:*`, in its own Redis, not the old plane's `dex:v2:*`. There a pool is fresh only if rewritten within 60 s, which would mean rewriting every pool (about 58,000 with the CEX targets) every 40 s though almost none changed; here freshness belongs to the state stream. `dex-cex-arb` therefore needs a new reader. Only pools that can be priced are published; the empty ones stay tracked. Published per family step, by comparing states with what was last published | Phase 5, Part 2 |
| D47 | Gap limits after measuring long replays (2026-12-02, `state/__tests__/gap-replay.live.test.ts`, from the laptop, `data/gap-replay.ETH.2026-12-02T14-02-09.190Z.json`). v4 replays up to 3,000 blocks (about 10 h; was 300, D40): 3,001 blocks took 103 s and about 105 requests against a CEX-list snapshot of about 13 minutes and 2,500. A replay costs about the same at any length, since the last 64 blocks are one page each and the older ones a few range pages; endpoint timeouts dominate (the laptop took 87 s for 256 blocks, the VPS 49 s for 249). 10,000 v4 blocks failed on every logs endpoint, so the limit stays at what worked. v3 keeps a snapshot past 64 blocks: 1,015 blocks took 171 s (21,563 logs, the whole chain's v3 logs) against a 62–120 s snapshot, and 3,000 failed like v4's 10,000. v2 unchanged (a 5 s snapshot). A replay that fails is tried again every cycle and never falls back to a snapshot, but its read pages stay applied | `src/tracker/v4/state/poller.ts` |
| D48 | State reads after measuring each endpoint's `eth_call` pages (B1, 2026-12-03, VPS): a state request is given up after 5 s (the transport keeps 20 s for logs and head, not measured); healthy endpoints are asked for state fewest unhealthy failures in the last 10 minutes first, config order breaking ties, counted by time because a sidelined endpoint gets no requests that would push its failures out; logs keep config order, as their page size depends on the endpoint. 1rpc loses the `state` role. Page size stays 256: time grows with the calls on every endpoint. Cooldown rules unchanged | `src/tracker/providers/pool.ts`, `src/chains/ethereum.ts` |
| D49 | After Phase 5 step 3c's first try (2026-12-03, VPS) failed on one v4 page refused by all three state endpoints, the last blastapi's 429 for compute units per second. State reads take turns among the healthy endpoints with no unhealthy state failure in the last 10 minutes; those with failures follow, fewest first (D48's order). A request that failed on every endpoint, at least one failure a timeout, 429 or transient error, waits until the first cooldown ends (5 s if none is cooling, at most 30 s) and tries every endpoint once more, for every role. `behind-head` and `invalid-response` on every endpoint go straight back (an orphaned hash or a block not yet propagated, which a later head poll settles), as do capability failures (`no-archive`, `unsupported`) and caller-handled kinds. A stop can therefore come up to 30 s late. Updates D48's "fewest failures first" | `src/tracker/providers/pool.ts` |
| D50 | After timing head and log requests per endpoint (C1, 2026-12-04, VPS): every request gives up after 5 s, D48's state timeout now for every role, as a late answer (7–32 s) is rare and another endpoint answers sooner. ETH order: head publicnode → mevblocker → drpc; logs mevblocker → blastapi → drpc, mevblocker first for its long ranges; state unchanged (turns, D49). 1rpc removed. Wide log pages were not measured; one that times out is halved by the range controller. Updates D48's "the transport keeps 20 s for logs and head" | `src/tracker/providers/pool.ts`, `src/chains/ethereum.ts` |
| D51 | Head polls on a chain's slots (Phase 5 step 5, step A): with `headPollDelayMs` set (ETH 4,000 ms, provisional, as when a block reaches the endpoints is not measured), the next head poll is due at the head's timestamp + `blockTimeMs` + that delay; a head taken late is followed at once, a block not out yet is asked for every second, and a failed cycle still waits `pollIntervalMs`. There a head that has not moved (`unchanged`, `behind`, `pending-confirmation`) runs the cycle once per 30 s (`STILL_HEAD_STEP_MS`, half the head records' 60 s expiry, so a stalled chain keeps them), chosen 2026-12-08 over 12 s: as long as the slot itself, 12 s would have run a full cycle on the old head, pair selection included, for every block later than about 5 s, and published that block after it. `recovery-required` runs the cycle at once, so the steps stop the run; chains without slots run it on every poll, as before. Discovery runs after the state steps, so it delays no publish; a pool it finds joins its stream on the next step, 32 blocks after its creation as before, and discovery stays owed while a state step fails before it. New `head-age` timing on the head stream. Updates D28's and D41's order (discovery first) | `src/tracker/runner/poll-schedule.ts`, `src/main.ts`, `src/chains/types.ts`, `src/chains/ethereum.ts` |
| D52 | Steady step CPU, after a 15-minute profile on the VPS (2026-12-08) found about 7 of a cycle's 8.5 s in SQLite scans and state copies: each step's selection reads the registry again only when the whitelist's token set changed or a pool was added, seen from the highest rowid of `pools` (pools are only inserted, never deleted, and `discover` and `reconcile-v2` cannot run beside the runner); eligibility, membership and repairs still run every step, so a pool discovery adds joins on the next step as before. v4 and v3 plan repairs on `stream.states()`, the held states without a copy. Migration 004 indexes `pools (chain, family, source_address, created_block)` for head discovery's discrepancy page and v2 pair count | `src/tracker/state/registry-pools.ts`, `src/tracker/db/repositories/pools.ts`, `src/tracker/db/migrations/004-pools-created-block.ts`, `src/tracker/v{2,3,4}/selection/`, `src/tracker/v{2,3,4}/workflow/workflow.ts` |
| D53 | New pools from their creation (D19 without the connectors' candidate index): after each discovery run, `TipPools` reads the creation logs of the blocks after discovery's coverage up to the head, through discovery's own log source (a block or two by hash, a longer span as one range page), for the deployments discovery has covered to within `TIP_LAG_BLOCKS` (4) of its pin, from the lowest of their coverage ends, so the registry and the tip meet without a gap (first deployed reading only deployments covered to the pin: discovery trails its pin by a block after any cycle with two new blocks, so the tip read nothing after start). The pools are held in memory only and selection offers registry ∪ held, so a pool between listed tokens is admitted on the next step by the usual snapshot at the stream's cursor, which has reached the head they were read at. A held pool whose block no longer matches the head journal is offered no more, and is let go once discovery covers its block. A deployment whose page holds a rejected log is skipped at the tip; discovery withholds it at its pin as before; a page from an address not asked for, or one that does not cover its blocks, stops the runner as it does discovery. The Redis publisher takes a pool's facts from the tip too while the registry does not hold it (one pool id has one set of facts), and a pool whose facts it does not know yet, as after a restart before the tip is read, is tried again at the next publish rather than left out until its state changes (the user's choice, 2026-12-08). Checkpoints and restores need no registry row. Not with `--discovery-only`. No migration, no chain-file change. Updates D33 (new pairs are no longer parked) and D51's "32 blocks after its creation" | `src/tracker/discovery/tip-pools.ts`, `src/tracker/state/registry-pools.ts`, `src/tracker/db/repositories/pools.ts`, `src/redis/publisher.ts`, `src/tracker/v{2,3,4}/workflow/workflow.ts`, `src/main.ts` |
| D54 | Head discovery reads a v2 factory's `allPairsLength` (one multicall at the page's end) once 128 blocks (`PAIR_COUNT_EVERY_BLOCKS`) have passed since its count last matched the registry, not on every run (the user's choice, 2026-12-08); at start and after a failed check on every run until it matches, counted from that match, not from block numbers, so a cycle of two blocks cannot skip it. Between reads a page with `PairCreated` logs still checks their counts against the registry's, which catches a missed pair at the next one; a missed pair with none after it shows at the next read. Updates D30's per-block count | `src/tracker/discovery/head.ts` |
| D55 | One `getLogs` per block for every reader of the runner (the user's choice, 2026-12-08): `BlockLogs`, shared by the state pollers', the tip's and discovery's `JournalLogSource`, reads a journaled block once by hash, by topic alone, with every event any reader has asked for, and gives each reader what its own filter (events, addresses) would; the copy is kept by block hash while the head journal holds the block, so discovery takes its pin's page from the copy made when that block was the head instead of reading it again at 32 confirmations (the user's choice). A reader whose events a copy lacks, as on a reader's first request after a start, reads the block again with them added; a failed read is not kept; a filter a copy cannot answer (no event, indexed arguments, an empty address list) reads for itself. Range pages, and so gap replays, stay each reader's own. Page validation against the journal moves to `logs/journal-page.ts` for both. Updates D44's "each family keeps its own state log query" for blocks read by hash | `src/tracker/logs/block-logs.ts`, `src/tracker/logs/journal-page.ts`, `src/tracker/logs/journal-source.ts`, `src/tracker/state/poll.ts`, `src/tracker/v{2,3,4}/workflow/workflow.ts`, `src/main.ts` |
| D56 | A watcher apart from the tracker, alerting to Telegram (the user's choice, 2026-12-08). Every 15 s it reads each chain's head records (`MGET` only) and discovery's coverage (read-only database), and tells a problem once it has lasted 2 minutes: a stream with nothing published or with a block 2 minutes old, discovery more than `discoveryConfirmations` + 10 blocks behind the newest head, Redis or the database unreadable. The expected streams come from the config, named as the streams name themselves; a source it cannot read keeps its last reading. One plain-text message per chain per check, reminders every 30 minutes, a start message and a daily one at 09:00 UTC; a message is retried until Telegram answers `ok`. The token stays in an `EnvironmentFile` outside the repository | `src/watcher/`, `deploy/systemd/dex-v3-watcher.service`, `src/redis/publisher.ts` (`streamIdOf` exported), `src/tracker/discovery/head.ts` (`coverageEnd` exported) |
| D57 | The user's bot imports the Redis client by path from a checkout of this repository (the user's choice, 2026-12-09): `src/redis/client/index.ts` exports the contract, `DexV3Replica` and `quoteExactInput`, and everything it reaches imports only relative paths (no viem, Bun, Node or `@/` alias), held by a test that walks the imports, `import type` included. The v2 constants and `V4TickLiquidity` move out of the files that import viem, re-exported where they were | `src/redis/client/index.ts`, `src/redis/__tests__/client-closure.test.ts`, `src/pools/v2/core/constants.ts`, `src/pools/v2/core/{abi,cpmm-math}.ts`, `src/pools/v4/core/{tick-walk,types}.ts` |
| D58 | The connectors probe, built and run (2026-12-09, block 26,588,688): candidates from the registry, prices at the newest block every state stream checkpointed (tracked pools from their checkpoints, the others read live, paced and saved as they land), depth within 2% on both sides across ticks, in USD. Few targets gain a deep route (2 pass $10k that did not before), a depth gate admits 100%-fee and frozen tokens, and each reading costs about 600 requests. Updates D22 (the probe is no longer deferred) | `src/tools/connectors-probe/`, `src/tracker/db/repositories/pools.ts` (`listPoolsTouching`), `src/tracker/runner/state-families.ts` (`stateStreamScopes`, shared with the watcher) |
| D59 | Connectors without a gate (the user's choice, 2026-12-09): every token neither whitelisted nor denied with a pool the tracking rule would admit with a target and one with a hub becomes a connector, found from the registry alone (0 requests), refreshed on a timer by the `auto-connector` source, opt-in with `--connectors`. Its pools are tracked by D17's rule; the bot judges depth and trust. Mass-removal threshold 1. Updates D17 (no floors anywhere), D18 (the registry on a timer, not the Sync stream), D20 (no gate), D33 (connectors no longer parked); P1–P3 dropped | Part 2 "Connectors (4d)"; `src/sources/auto-connector/`, `src/tracker/whitelist/connector-links.ts`, `src/tracker/runner/{args,whitelist}.ts`, `src/tracker/db/repositories/pools.ts` (`listPoolsTouching` on the token indexes) |
| D60 | A pool with a fee of 50% or more is never tracked, in every family (the user's choice, 2026-12-09): 18,211 of ETH's 49,873 tracked v4 pools, no v3 pool, and no v2 fork. Updates D37's "no fee cap" | `src/tracker/clmm/fee-cap.ts`, `src/tracker/v3/selection/eligible.ts`, `src/tracker/v4/selection/eligible.ts` |
| D61 | v4 pools with hooks of class 0 (never touch the swap) or class 1 (run before or after it, cannot change amounts) are tracked, the class worked out from the hooks address and fee as the registry does (the user's choice, 2026-12-09). Class 2 (dynamic fee) stays out under D60's cap, class 3 (returned deltas) because its swaps cannot be simulated. A class 1 hook may still refuse a sender or move liquidity just before a swap, so v4 records carry `hooks` (lowercase, the zero address for none), which the consumer also needs for the pool key; the parser requires it. On the copy: of 3,050 hooked pools between whitelisted tokens, 27 class 0, 153 class 1, 193 class 2, 2,677 class 3 (one contract alone, `0x4d8a…6888`, has 600 with connectors); +176 v4 pools tracked (31,838), and with connectors 61,177 pools and 2,583 connectors. Updates D35 | `src/tracker/v4/selection/eligible.ts`, `src/redis/{contract,records,publisher}.ts` |
| D62 | SushiSwap v3 on ETH is a registered v3 protocol: Uniswap v3's code under another factory, so it reuses Uniswap's tiers, `slot0`, events and decoders as the same objects (forks sharing a topic0 must share its decoder), with the original SwapRouter (deadline in the struct, `multicall(bytes[])`). Deployment checked against the chain on 2026-12-09, deploy block 16,955,547. Registered without the candidate lane, which nothing reads | `src/pools/v3/protocols/sushiswap/`, `src/pools/v3/protocols/registry.ts` |
| D63 | v3 protocols decode pool events per event (`poolEventDecoders: {swap, mint, burn}`), not with one `decodePoolEvent`: forks sharing a topic0 must share its decoder, and PancakeSwap's `Swap` differs while its `Mint` and `Burn` are Uniswap's. PancakeSwap v3 on ETH is registered with it: its own `Swap` and tier table (2500 → 50), pools CREATE2'd by its PoolDeployer, `slot0.feeProtocol` as two uint16 shares of 10,000; everything else Uniswap's. Deployment checked against the chain on 2026-12-09, deploy block 16,950,686. Updates D42's `decodePoolEvent` | `src/pools/v3/protocols/{protocol.ts,uniswap/events.ts,pancakeswap/}`, `src/tracker/v3/state/decode-log.ts` |
| D64 | The Redis contract carries a token table per chain (the user's choice, 2026-12-11): the effective whitelist as one value (`dex:v3:tokens:<CHAIN>`), each token's role (hub, target or connector), `stablecoin`, and on address(0) the wrapped token it stands for, so a consumer needs neither our files nor RPC to tell hubs, dollars and unvouched tokens apart. A marker (`dex:v3:tokens-rev:<CHAIN>`, `{epoch, rev}`) is written with it in one transaction, and the replica reads it with the heads, so no new kind of change entry and `CONTRACT_VERSION` stays 1. The runner hands the publisher the whitelist once per cycle; the next stream publish writes it when it differs by value (the whitelist's own change signal sees roles only), before the epoch's first head, and again under a new epoch. No table, or one of another epoch, means not known yet | `src/redis/{contract,connection,publisher,records}.ts`, `src/redis/client/replica.ts` (`tokens()`), `src/main.ts` |
| D65 | A ban list written by a consumer (the user's choice, 2026-12-12; pool bans in the database, 2026-12-13): the scanner found published pools nobody can trade for reasons no record shows (a token whose every transfer reverts; a pair USDC has blacklisted; a pair its own token refuses). One consumer keeps one value at `dex:v3:bans:<CHAIN>`, the whole list every time, with two reasons only: `refuses-transfers` for a token and `token-refuses-pool` for a pool, each with the block it was checked at; at most 100 tokens and 1,000 pools, one bad entry refuses the list, a missing key changes nothing and empty arrays lift everything. The tracker reads it with `--bans`, every minute, over a connection of its own, and trusts it without a check on the chain. Tokens: a `bans` source that may deny beside the manual list, with settings of its own (no grace period, an empty set accepted, never held), and a ban never removes a hub. Pools: stored by migration 005 (`pool_bans`) so they hold through any restart, held in memory, left out by each family's selection, so a tracked one leaves Redis in the next step's `removed`, and no link for a connector. A pool short of what its liquidity owes, and a hook that refuses swaps, are not reasons yet: the first depends on the size, the second on the sender. `CONTRACT_VERSION` stays 1. Updates D59's "the bot judges trust" for these two cases | `src/redis/contract.ts`, `src/sources/bans/`, `src/tracker/whitelist/manager.ts`, `src/tracker/db/migrations/005-pool-bans.ts`, `src/tracker/db/repositories/pool-bans.ts`, `src/tracker/v{2,3,4}/selection/`, `src/tracker/v{2,3,4}/workflow/workflow.ts`, `src/tracker/whitelist/connector-links.ts`, `src/tracker/runner/{args,whitelist}.ts`, `src/main.ts`, `deploy/systemd/dex-v3-tracker.service` |
| D66 | blockmachine and blockreq confirm ETH's blocks and serve their logs (the user's choice, 2026-12-16), after mevblocker, which did both, timed out 20 times in 155 blocks on the VPS. One block's logs by hash get their own role, `block-logs`, apart from ranges (`logs`): blockmachine is fastest at the tip but serves only the last 10,000 blocks, and mevblocker's 10,000-block ranges have no second free source. ETH order: head publicnode → blockmachine → blockreq → mevblocker → drpc; block-logs blockmachine → blockreq → blastapi → drpc; logs and state unchanged. mevblocker stays fourth for `head` because old headers (backfills, long catch-ups) need an endpoint that keeps them: the two new ones promise recent blocks only, and drpc alone often refuses. Other chains: `block-logs` beside `logs` wherever logs by hash are served, same order. Both new endpoints are free and keyless with no stated daily limit, measured for 30 minutes on the VPS. Updates D50's order | `src/chains/`, `src/tracker/logs/get-logs.ts` |
| D67 | The bridges' tokens are targets (`--bridge-targets`, the user's choice, 2026-12-17): the scanner trades tokens that only a bridge ties to an exchange (SEI, XDC, VANA and XPLA on ETH), and later DEX → bridge → DEX with tokens no exchange lists. `bridges.service` of dex-cex-arb keeps the full list per chain at `bridges:v1:tokens:<CHAIN>` in the cex Redis; it is read with one `GET` before the first step and then every 10 minutes. A missing or refused list changes nothing, one bad address is skipped, and the list's age is not checked, as the last one is still good when its writer stops. Grace and removal guard are the defaults. Unlike D45's list, a failed first read with none stored only warns: the exchange tokens matter without it. Independent of `--cex-targets`; nothing changes in the `dex:v3:*` contract | `src/sources/bridges/`, `src/redis/read-key.ts` (shared with the ban list), `src/tracker/runner/{args,whitelist}.ts` |
| D68 | Chains whose blocks come too fast for a header and a log read each (Base: 5 a second) read them together, built offline 2026-12-17 and switched on by `ChainConfig.headSockets`, which no chain sets yet: ETH's path is unchanged. Sockets push the headers (15 s of silence or a loss: opened again after 5 s, doubling to 60 s). Every `pollIntervalMs`, counted from the start of a cycle, one `getLogs` from the last finished block to `latest` with every reader's events gives the head and all logs; v2, v4, v3, discovery and the tip take their blocks from it without a request. The head is the newest block with a log, as the answer gives no other block's hash, and a second operator must give the same hash: a socket of another host, or a header over HTTP. The last finished block had a log, so an answer without it is a reorg and the whole reorg window is read again. An answer speaks only for blocks below its own head while the journal holds that head; anything else is read by hash as on ETH. Plan B is the same path with no socket up: the head's header over HTTP, the others built from consecutive blocks' logs, and two requests around each block without a log. An endpoint is not asked for more blocks than its measured range; the config is refused unless one covers the window and another operator can check each head. An endpoint that stands still or follows its own fork answers without an error, so in the read after such an answer it is asked last (`EndpointSelector.last`; counted as `doubted` in the report). `poolReadsPerStep` spreads a first read over steps: tracked pools first, then new ones, then those read in vain, and the family is published once every pool was read or tried (postponed for ETH by the user, 2026-12-17). Limits that were counted in ETH's blocks became optional settings: `newPoolLagBlocks`, `pairCountEveryBlocks`, `discoverySlackBlocks`, `v4ReplayLimitBlocks`. Tested offline only | `src/chains/types.ts`, `src/tracker/logs/{head-socket,socket-feed,tip-read,tip-answers,head-tracker,block-logs,journal-source}.ts`, `src/tracker/providers/pool.ts`, `src/tracker/discovery/{head,tip-pools}.ts`, `src/tracker/state/{read-batches,plan-membership}.ts`, `src/tracker/v{2,3,4}/{selection,workflow}/`, `src/tracker/v4/state/poller.ts`, `src/tracker/runner/{tip-events,head-reached,poll-schedule}.ts`, `src/main.ts`, `src/watcher/main.ts`, `src/tools/head-arrival/endpoints.ts` |
| D69 | Base's contracts, hubs and block settings (the user's choice of hubs, 2026-12-18), from the read-only check of 2026-12-17 at head 71,632,128. The contracts listed as Uniswap v2 were SushiSwap's and moved there; Uniswap v2 (3,092,920 pairs), Uniswap v3 with its three Base-only tiers (200, 300, 400), PancakeSwap v3, SushiSwap v3 and Uniswap v4 are registered, each with its first block; pool addresses computed offline equal the chain's for 2 v2 pairs and 43 v3 pools. Hubs: WETH, USDC (stablecoin), cbBTC. Settings count 200 ms blocks: reorg window 300, discovery 150 behind, gap threshold 1,500, v4 replay 9,000, new-pool lag 50, v2 count every 1,500, retention 432,000. Endpoints from the probe of 2026-12-18 at head 72,024,974 (`data/rpc-probe.BASE.2026-12-18T12-11-02-938Z.json`, 40 requests a minute per endpoint, no ladder cut by a rate refusal) and the two-hour runs of 2026-12-17. Tip read: sentio (100 blocks a read), blockmachine (0.75 requests a second, as its 60 a minute per IP are shared with ETH), tenderly, Pocket. Catch-up ranges: tenderly, Pocket (0.8 a second). Headers over HTTP: tenderly (3 a second, from its docs), Pocket, mainnet.base.org. State: sentio, tenderly, mainnet.base.org. blockmachine has no `logs` (last 10,000 blocks only), sentio none (its answer to a long range is HTTP 429), Pocket no `state`, mainnet.base.org no logs at all (-32011). Sockets: blockmachine and sentio; tenderly's left out for its 1 GB a day. `getLogs.maxRange` 500, the full filter's limit (1,500 blocks passed viem's 10 MB), though the probe's `Sync`-only ladder measured 5,000 and 10,000; `tipByBlockHash` stays on, the setting D68's tests ran with: a journaled block the tip's copy lacks is read by its hash, at most a reorg window of them. `discoveryMaxLagBlocks` 100,000, `checkpointIntervalBlocks` 300. OPEN: `maxRange` also caps address-filtered reads at 500 where tenderly and Pocket give 10,000, so loading the history through this config (step 5) is 20 times the requests until the shapes have ceilings of their own; `poolReadsPerStep` and whether state reads on sentio delay its tip read are step 6's; tenderly's pace and ETH's 429 from it on the VPS are step 7's. The probe tool takes endpoint URLs and `--per-minute`. Checked on chain 2026-12-18 at head 72,017,651 (74 read-only requests): all six first blocks (`deploy-blocks.live.test.ts`); each v3 router's swap format equals its `routerKind`, by simulated calls and the selectors in its code; no factory has a tier beyond its table among 29,799 fees asked (every fee up to 20,000, then every multiple of 100 below 1,000,000); PancakeSwap's 206 swaps in 2,000 blocks all carry its own topic0 and decoded, one equal to its pool's state at the block, `slot0` carries the uint32 `feeProtocol` (12% per side), and the factory's first `PoolCreated` decoded to the CREATE2 address. Not seen: a PancakeSwap `Mint` (none in the window) | `src/chains/base.ts`, `src/pools/v2/protocols/{uniswap,sushiswap}/chains/base.ts`, `src/pools/v3/protocols/{uniswap,pancakeswap,sushiswap}/chains/base.ts`, `src/pools/v4/protocols/uniswap/chains/base.ts`, `src/sources/manual/tokens.BASE.json`, `src/chains/__tests__/{base,endpoints}.test.ts`, `src/tools/rpc-probe.ts` |
| D70 | Aerodrome's v2 pools on Base are registered, discovered and tracked, and not published yet. First of the Solidly kind: a pair has up to two pools (volatile `x·y=k`, stable `x³y+y³x=k`) told apart by a `stable` byte in the CREATE2 salt, pools are ERC-1167 clones, `Sync` carries `uint256` reserves and `PoolCreated` an indexed `stable`, so no topic0 is Uniswap's. From the read-only check of 2026-12-18 at pinned block 72,035,617 (203 requests): factory `0x420D…40Da`, first block 3,200,559, 30,126 pools; 12 pools of 7 pairs and one real `PoolCreated` equal the offline derivation; 23 `Sync` decoded, the last equal to `getReserves` at its block (Uniswap's `getReserves` ABI reads them). What changed: the creation decoder checks CREATE2 with the log's `stable` and every event input is named (viem gives positional args otherwise); the factory count is asked per venue (`allPoolsLength` here, measured; the factory's code has no `allPairsLength` selector, and a reverting call would fail the multicall the head shares with Uniswap and SushiSwap); a chain's `Sync` events come from its registered venues, for the tip read, the v2 query and the decoder, which refuses a topic the chain did not ask for. ETH sends what it sent: one `Sync` in a one-event filter, the same tip events. Base tracks these pools without publishing them. Not published: the fee is `factory.getFee(pool, stable)` per pool (5, 30, 100 and 200 seen; none moved in a week, no factory log in 100,000 blocks), and the publisher already skips a v2 protocol without a fixed fee. The factory's code, read once on 2026-12-18 (3,516 bytes), holds six event topics and no other: `PoolCreated`, `SetCustomFee(address,uint256)`, `SetFeeManager`, `SetPauser`, `SetPauseState`, `SetVoter`; so one pool's custom fee changes with a log, and the two defaults (`setFee(bool,uint256)`), which set the fee of every pool without a custom one (8 of the 12 measured), change with none: logs alone cannot keep the fee right. OPEN: how often the fee is read; where `stable` is kept (the registry has no column for it; the address gives it back through CREATE2, so a migration or recomputing it are both possible); the wire record has no `stable` and the client prices every v2 record as `x·y=k`, so a stable pool must not reach an old client as a plain v2 record; the tip read's volume with the two new topics is unmeasured (`Sync(uint256,uint256)` is chain-wide, every Solidly fork's), for step 6 to check against `maxRange` 500 and sentio's 100 blocks; loading history from the factories' pool lists would leave `created_block` empty, and the count check counts by it, so those rows need dating or the history comes from logs; the router's address is the scanner's, unchecked; `src/tools/connectors-probe` prices every v2 pool as `x·y=k`, wrong for a stable pool; Slipstream (three factories, a fee worked out at read time with no log, tick spacings that get added) is its own step | `src/pools/v2/protocols/aerodrome/`, `src/pools/v2/protocols/registry.ts`, `src/tracker/discovery/{factory-count-call,factory-counts,head,log-source,targets}.ts`, `src/tracker/discovery/creation-logs/v2/index.ts`, `src/tracker/v2/state/{sync-events,decode-sync-log,poller,index}.ts`, `src/tracker/runner/tip-events.ts`, `src/tools/{discover,reconcile-v2,find-deploy-blocks}.ts`, `src/tracker/README.md` |
| D71 | Aerodrome's v2 pools are published, as a record family of their own, with a fee read once a minute (the user's choice, 2026-12-18: "reading once a minute, without SetCustomFee logs"). Closes three of D70's open items. The fee: the v2 workflow holds a `FactoryFees` and reads `factory.getFee(pool, stable)` in one multicall at the stream's cursor for every tracked pool of a `factory-getFee` protocol, once a minute counted in blocks from the chain's `blockTimeMs` (300 on Base), and for a pool that has no fee yet in the step that finds it, so a new pool or a restart does not wait the minute. No fee log is followed. The fee stays out of `V2TrackedState`: codec, checkpoints and the undo journal are as they were, and after a restart the fees are read again in the first step that reads the tip. `stable` is recomputed from the pool's address (CREATE2 with either flag), no migration; an address that is neither of its pair's two gets no fee and no record, never the volatile curve by default. The wire: family `solidly` in the `v2` stream, with `stable` and `feeBps`; `CONTRACT_VERSION` stays 1 because a reader that knows only `v2` answers null for the family and skips it. The publisher compares a pool's fee object beside its state, so a fee that arrives, changes or goes rewrites or withdraws the record with no `Sync`; the record's `block` stays the block of its reserves. The client quotes it with `solidlyGetAmountOut`: 13 files now, `src/pools/v2/core/stable-math.ts` the new one (it no longer reaches viem), `src/redis/contract.ts` and `src/redis/client/quote.ts` changed. Defaults taken, not asked: a read that fails keeps the last fees, warns and is made again next step, and never fails the v2 step; one pool's call that reverts or answers 10,000 and above drops that pool's fee, so its record is withdrawn until the next read of all; a reorg below the block of the last read is not followed (the next read is at most a minute away); a fee of 0 is taken. Checked offline: the eight pools measured at block 72,035,617 (four fees, both curves, decimals 18/6/8) quote to the wei over the wire record, token0 in and token1 in. ETH has no such protocol and sends no request more. OPEN: the read's load on Base's state endpoints is unmeasured (one multicall a minute of as many calls as tracked Aerodrome pools, paged by `maxMulticallCalls`), for step 6; a fee can be up to a minute old, which a default raised by `setFee` would show as quotes too good by the difference; the scanner must take the new client files before it reads Base, or it skips these pools (`unreadableRecords` counts them); the rest of D70's open items stand (tip volume, history rows without a creation block, the router, `connectors-probe`, Slipstream) | `src/tracker/v2/fees/factory-fees.ts`, `src/tracker/v2/workflow/workflow.ts`, `src/pools/v2/protocols/{solidly-stable,aerodrome/abi}.ts`, `src/pools/v2/core/stable-math.ts`, `src/redis/{contract,records,publisher,published-pools}.ts`, `src/redis/client/quote.ts`, `src/main.ts`, `src/tracker/README.md` |
| D72 | Base subgraphs checked on 2026-12-18 at head 72,091,099 (15 gateway queries, 5 RPC requests; nothing imported, `data/BASE.db` not created). Uniswap v2: `5kQUuZHh…572ZW` is declared in the deployment: at the head, no indexing errors, `pairCount` 3,093,242 equal to `allPairsLength` at block 72,091,655, and it holds exactly the 97 pairs created in blocks 30,000,000..30,001,999; `7XBTDn8V…3jdEj` counts the same and is the spare; `4jGhpKjW…WCY9` counts 105,284 fewer and is not used (5 of its rows equal CREATE2, and it held the same 97). Uniswap v3, the user's `FUbEPQw1…drNS`: Messari's schema (4.0.1), not Uniswap's: `liquidityPools` with `inputTokens`, `fees { feePercentage }` and `createdBlockNumber` (BigInt); its protocol entity is our factory `0x3312…FDfD`, 1,886,953 pools; at the head, no errors; 10 of 10 pools (the 5 lowest ids, the 3 newest, the 2 oldest) equal CREATE2 for one of the tiers, and it holds exactly the 496 pools created in 30,000,000..30,001,999 with their fees. It needs a mapping of its own, and v3 has no on-chain count, so an import's coverage would rest on sampled windows. Uniswap v4, the user's `HNCFA9Ty…6v2R` (48 more queries the same day): Uniswap's own schema (`feeTier`, not `fee`), one indexer, `hasIndexingErrors` at its latest block; it answers only a query pinned at or before block 49,174,609 (found by bisection; the head was 72,095,965). At that block its PoolManager is ours and holds 15,095,621 pools; 102 of 102 rows equal the id of their own key, 99 of the last 100 with a hook, 14 hooks among them. A page of 1,000 rows with their tokens got no answer in 15 s, 100 rows took 4 s: about 150,000 queries for half the history, so it is not a practical source. `6UjxSFHT…zTHp` is on the same indexer with the same error and answered nothing; `2L6yxqUZ…mJUZ` has no indexer. THE FINDING THAT MATTERS: v4 on Base had 15 million pools by block 49.2M (ETH's registry holds 201,576), so its whole history by logs is over 10 GB of answers and a registry 20 times ETH's: v4 needs a narrower rule than "every pool" (`Initialize` indexes both currencies, so a read can ask for pools of listed tokens only, but nearly every pool has ETH or WETH on one side, so the filter must be the target's side), to be decided before v4 is loaded. SQD's public Portal (`portal.sqd.dev/datasets/base-mainnet`, no key; the user's suggestion, 32 requests the same day): real-time, head and finalized head served, logs filtered by address and by each topic, several filters in one request; its 19 `Initialize` logs of blocks 30,000,000..30,001,999 equal the chain's by id, block and log index. But one answer reaches only 250 to 560 blocks where blocks were 2 s (about 3,900 at block 71M), whatever the filter, and 15 of the 32 requests were refused (HTTP 529 "overloaded", `retry-after: 10`): the 2,000-block window took 8 answers and 94 s. v4's history would be about 75,000 answers, a day at one a second and ten at the pace seen, and a token filter saves none of them; so it is a source without a byte cap, not a short cut, and it would be a second kind of log reader beside viem's. Envio's HyperSync (`base.hypersync.xyz`, the user's suggestion, 2 requests the same day): `/height` answers without a token (72,108,925), `/query` refuses with HTTP 401 and asks for an API token from `app.envio.dev/api-tokens`; with the user's token (`ENVIO_TOKEN` in `.es.env`, loaded by `bun --env-file`, never read by hand) 18 more requests, none refused: its 19 `Initialize` logs of blocks 30,000,000..30,001,999 equal the chain's by id, block and log index. An answer carries about 1,000 logs (`max_num_logs: 20000` did not raise it) or stops after 10 s of scanning; a request costs 1,000 of 15,000 units a minute, so 15 a minute. Every v4 pool would be over 15,000 answers, 17 hours and about 12 GB, still not workable. With both currencies held to the listed set (native ETH, the three hubs and the two targets, as topic filters) one answer scans 0.36M to 3.7M blocks in 10 s and returns 55 to 96 logs, so the whole history is roughly 50 to 130 answers, under half an hour, against about 4,700 pages over RPC. Near the head v4 gains about 1,000 pools per 52,000 blocks. It would be a second kind of log reader beside viem's, for history only, and coverage would rest on sampled windows as v3's does. Built in D73, for v2 and v3 without a token filter. For the import: subgraph rows of v2 are held to the factory's CREATE2 as logs are (ETH's too); a subgraph may be an hour behind, counted from `blockTimeMs` (ETH 300 blocks as before, Base 18,000); `discover --max-range=<blocks>` lifts the chain's `getLogs.maxRange` for the tool's own address-filtered reads, as Base's 500 would cost 20 times the requests. The v2 subgraph import, a v3 mapping and whether to build a HyperSync reader are settled by D73 | `src/pools/v2/protocols/uniswap/chains/base.ts`, `src/tracker/discovery/flavours.ts`, `src/tools/discover.ts`, `src/tracker/README.md` |
| D73 | Base's v2 and v3 pool history is read from chain logs through HyperSync, every pool, no token filter and no subgraph (the user's choice, 2026-12-18: "I want only full-chain log", "let's first go with v2 v3"); v4 stays parked (D72: over 15 million pools). `HyperSyncLogSource` is a second `LogSource` beside the RPC one, and `discover --source=hypersync` hands it to the unchanged `LogDiscoverySource`, so envelope and CREATE2 checks, the factory-count proof on every v2 page, pin checks, resume and coverage are the same code as an RPC log run. Its pages earn discovery coverage but no log coverage (`fromIndexer`), as a subgraph's do not, so `--source=logs --rescan` still reads every block from the chain's endpoints and is the repair when a sample fails. What holds the pages to the chain meanwhile: v2's count proof, the CREATE2 check on every v3 log, and six sampled windows compared with logs read over RPC, which now run for every source other than RPC logs and decide the exit code. The token is `ENVIO_TOKEN` (in `.es.env`, ignored by git), sent in a header and cut out of errors; requests go through the tool's budgets; pace comes from the service's rate-limit headers (15 answers a minute); a refusal for pace, a 5xx or a lost connection is tried four times. Rescans stay on RPC. Only Base has a HyperSync address. Checked 2026-12-18 with the class itself (8 answers, 6 RPC reads): all 3,406 creation logs of the six factories in blocks 30,000,000..30,009,999 equal the chain's field for field. Uniswap v2's subgraph stays declared as a spare. OPEN: the runs themselves (`data/BASE.db` not created) | `src/tracker/logs/hypersync-source.ts`, `src/tracker/logs/hypersync-log.ts`, `src/tracker/discovery/run/logs.ts`, `src/tracker/discovery/run/prepare.ts`, `src/tools/discover.ts`, `.gitignore`, `src/tracker/README.md` |
| D74 | On Base, Uniswap's v2 and v3 history comes from subgraphs and the other four deployments from HyperSync (the user's choice, 2026-12-18: "for uni u do subgraphs man"); this narrows D73, whose source stays for the rest. `data/BASE.db` was created that day. From HyperSync, each run complete with six sampled windows matching the chain: SushiSwap v2 6,201 pairs (equal to the factory's count; 7 answers, 66 requests in all), Aerodrome v2 30,126 pools (equal to the count; 30 answers, 135 requests), SushiSwap v3 4,601 pools (5 answers, 43 requests; all six of its windows were empty, so they prove little), PancakeSwap v3 3,912 pools (4 answers, 41 requests). Uniswap v3 gets a `messari-v3` subgraph mapping for `FUbEPQw1…drNS`: a row gives the pool, its two tokens and the creation block, and the fee tier is the one pool key of the deployment whose CREATE2 address is the row's id, so no fee is taken on the subgraph's word and a row fitting no key is rejected; v3 has no on-chain count, so its coverage rests on the six sampled windows. The existing page query works on its `Bytes` ids unchanged (4 queries). Uniswap v2's import (`5kQUuZHh…572ZW`) runs at about 9 s a page, some 7 hours for 3,100 pages, against about 3.5 hours through HyperSync. The local v2 run was stopped by the user at 48,000 pairs (resumable; the imports move to the VPS). The v3 import's first probe failed the same evening: health and schema queries passed, then the first page of 1,000 rows timed out at the indexers six times; timed alone (7 queries), a 1,000-row page takes 0.4 s without `inputTokens` and 10 to 18 s with it, and 100- and 300-row pages with it timed out at the gateway's 20 s, so about 1,900 pages would be 7 hours or more with failed pages on the way, against about 2.5 hours through HyperSync. So Uniswap v3 goes through HyperSync after all (the user, same evening: "ok hypersync for uni v3"): the `messari-v3` mapping and the v3 subgraph declaration were taken out again, never having mapped a live row, and the deployment file says why it declares none. Only Uniswap v2 stays on a subgraph. OPEN: the two Uniswap imports on the VPS; then one log catch-up before step 6 | `src/pools/v3/protocols/uniswap/chains/base.ts` |
| D75 | Polygon and Arbitrum start with the protocols whose pool maths the tracker already has (the user's choice, 2026-12-20): on Polygon Uniswap v2, v3 and v4, SushiSwap v2 and v3, and QuickSwap v2; on Arbitrum Uniswap v2, v3 and v4, SushiSwap v2 and v3, and PancakeSwap v2 and v3. Thirteen deployments are registered, and QuickSwap v2 is a new v2 protocol: Uniswap v2's pair under another factory, with Uniswap's init code hash and 0.30%. Both chain files are for imports only (D78, D79), so no tracker starts on either and only `discover` reads these deployments yet. From a read-only check of 2026-12-20 (138 requests from the laptop; Polygon at block 99,372,694 over publicnode and drpc, Arbitrum at 535,046,335 over arb1): every v2 router names its factory and the wrapped native token, and its `getAmountsOut` equals the formula on the reserves at the same block with one fee only, 30 bps for five of them (three pairs each) and 25 for PancakeSwap (two pairs; the third was dust); every v3 position manager, quoter and router names its factory, the routers take the call format their protocol declares, and no factory has a tier beyond its table among 29,799 fees asked; v4's StateView, position manager and quoter name their PoolManager; offline CREATE2 equals `getPair` and `getPool` for the wrapped token with the chain's stablecoins. Deploy blocks: on Polygon code at the block and none one block earlier, all six; on Arbitrum no endpoint tried gave state that old (arb1, drpc, publicnode), so the four factories whose constructor emits (the three v3 and v4's manager) are proven by their first logs, from the zero-address owner, and the three v2 factories by the receipt of their creating transaction. The candidates for Uniswap's addresses and QuickSwap's router came from the projects' pages; SushiSwap's and PancakeSwap's routers, quoters and position managers came from no page and stand on the chain check alone. The init code hashes, PancakeSwap v3's deployer and the v4 pool ids also derive all 387,231 pools of these protocols in a scan made on the VPS on 2026-12-20 by another tool (`POLYGON.db` 286,064 pools of 49 factories, `ARBITRUM.db` 126,403 of 13; its v2 counts equal the factories', and its v4 fee column is signed, so the dynamic flag reads −8,388,608). Left out for now: Algebra (QuickSwap v3 with 8,104 pools, Camelot v3 with 1,539), Algebra Integral, Camelot v2 (4,461; its fee model is unchecked), Kyber, Ramses and Retro (their own tiers), the Slipstream-style factory, and Polygon's small forks: of the 639 listed tokens with a pool there, 621 have one on QuickSwap, Uniswap or SushiSwap, and 3 of those only on QuickSwap's Algebra factories. Checked on Arbitrum later the same day (8 read-only requests at head 535,130,303 over arb1, and 99,388,891 over quiknode on Polygon): PancakeSwap v3's `Swap` has ETH's topic0 (`0x19b47279…dc83`), 392 such logs of 5,000 blocks decode with every field and 391 are from 27 of the registry's 981 pools; `slot0` of `0x0bacc7a9717e70ea0da5ac075889bd87d4c81197` gives `feeProtocol` 78,644,400, a uint32 and 12% a side as on ETH, and the price and tick of that pool's last `Swap`. One read of every family's events, a Sunday evening: Arbitrum 330, 630 and 1,310 blocks are 191, 348 and 775 logs in 0.16, 0.28 and 0.67 MB, and only 299 of the 1,310 blocks have a log; Polygon 264 blocks are 875 logs in 0.70 MB, 193 of them with a log. So a reorg window fits one read on both at the placeholder depths, and Arbitrum's depth is a decision, not a size limit. OPEN: the chain files' live settings, which wait for the 24-hour endpoint soak (heads from sockets, one range read every 2 seconds, never blockmachine: its 60 requests a minute per IP are shared with ETH and Base). Arbitrum's hubs are picked (the user, 2026-12-20): WETH, USDT (`0xfd08…cbb9`), USDC, USDC.e, ARB and DAI, with 54,109, 10,249, 9,235, 3,205, 1,563 and 757 of the 119,549 pools; WBTC (976) was offered and not taken, and six tokens that pair only in Uniswap v4 (14,379 pools for the largest, `0x0000138e741416d9369b2cd9adbea8be3b1f78f2`) are not hubs; three of them are denied as fake USDT (D80). Polygon's hubs are picked (the user, 2026-12-20): WPOL, USDT0 (`0xc213…8e8f`, the chain's USDT), USDC.e, USDC, WETH and DAI, in `src/sources/manual/tokens.POLYGON.json`, the four dollar tokens flagged as stablecoins; in the six chosen protocols WPOL is on one side of 185,669 of 267,682 pools, USDT0 of 15,946, USDC.e of 10,170, USDC of 7,334, WETH of 5,914, DAI of 2,628. Arbitrum needs D68's path, unproven live until Base step 6, and an endpoint with old state for `discover`'s v2 count proof and the deploy-block live test; Polygon's reorg depth is unmeasured; the history import (the scan files have another schema, and their signed dynamic flag must become `0x800000`, or `isDynamicFee` misses it and a dynamic pool is tracked as a fixed one); the scanner must learn both chains and `quickswap`. D60's fee cap keeps out 5,467 of Polygon's 26,090 v4 pools and 29,539 of Arbitrum's 47,033 in the scan, with 543 and 1,333 tokens that have no other pool; whether it stays is the user's to decide (D76). The deploy-block live test includes all 13 since D78 and D79: 11 passed on 2026-12-20, and it skips the two on Arbitrum deployed before Nitro, where no node holds state (D80) | `src/pools/v2/protocols/quickswap/`, `src/pools/v2/protocols/{uniswap,sushiswap}/chains/{polygon,arbitrum}.ts`, `src/pools/v2/protocols/pancakeswap/chains/arbitrum.ts`, `src/pools/v2/protocols/registry.ts`, `src/pools/v3/protocols/{uniswap,sushiswap}/chains/{polygon,arbitrum}.ts`, `src/pools/v3/protocols/pancakeswap/chains/arbitrum.ts`, `src/pools/v4/protocols/uniswap/chains/{polygon,arbitrum}.ts`, `src/chains/__tests__/{polygon,arbitrum}.test.ts` |
| D76 | POSTPONED, no code changed: D60's fee cap stays. On 2026-12-20 the user said a pool with a 50% fee "can price us well when big dump or pump", had the cap lifted, and put it back the same day before any deploy: they decide when it goes, and first want to know how much liquidity such pools hold (unmeasured: the tracker keeps no state for them, so the figure needs reads of its own). What a lift would mean, worked out that day: the check leaves v3 and v4 selection and `fee-cap.ts` goes; a v4 dynamic-fee pool still stays out, by its hooks class (D61, `swapIsThePools` takes classes 0 and 1), with or without a hooks contract; a 100% fee would be tracked and quote as unfillable (`walkExactInput`), and v3 factories cannot make one; no fee range is checked anywhere in the Redis code. On ETH at the restart, uncounted: the v4 pools D60 cut come back (18,211 when the cap went in, before the connectors and the 672 bridge targets), and, as the VPS unit runs with `--connectors`, a token whose only pool with a target or a hub has such a fee becomes a connector, which brings its v2 and v3 pools too; each family reads its new pools as one batch at admission, since ETH sets no `poolReadsPerStep`, the case the postponed gradual first read is for. The scanner would see v4 records with fees up to 100%. In the VPS scan of 2026-12-20 the cap keeps out 5,467 of Polygon's 26,090 v4 pools and 29,539 of Arbitrum's 47,033 | none |
| D77 | Polygon's and Arbitrum's pool history is loaded from the VPS scan files through `discover --scan-file=<path>`, not copied by hand (the user's choice, 2026-12-20, after Polygon's recount on a second provider matched all 360 events of the 74 ranges its v2 counts did not vouch for). `ScanFileDiscoverySource` is a second block-ordered source beside the log one, not a `LogSource` as HyperSync's is: a scan row has no block hash, no transaction index and no v2 pair count, and inventing them would let the log path's proofs pass on made-up numbers. So the checks a creation log gets after decoding were split out of the three decoders (`uniV2PairRecord`, `v3PoolRecord`, `checkedPoolKey` with `v4PoolRecord`) and a row goes through the same ones; `decodeInitialize` keeps its shape for the census. A row is taken on the scan's word only for its block. Rules: rows are found by factory and family, whatever the scan names the protocol; the pin is the scan's last block (or the confirmed head when the scan is newer) and a page above it throws, since an empty page earns coverage too; a page ends with a whole block; the file is refused unless it has one coverage row for the factory, starting no later than the deploy block, with every segment across it read to its end; v4's fee, stored signed, gets 2^24 added when negative, so the dynamic flag is `0x800000` again and the pool id proves it; a hookless v4 row must carry the zero address; Solidly and tick-spacing-keyed v3 forks are refused. Records are marked `logs` as HyperSync's are, and pages earn discovery coverage only (`fromIndexer`), so a rescan over RPC stays the repair; v2 is held to the factory's count at the pin and v3 and v4 to six sampled windows. Dry run of 2026-12-20 over the real files into a registry in memory (no requests, nothing under `data/`): Polygon 267,682 pools of six deployments, Arbitrum 119,549 of seven, every row accepted, 762 and 1,913 dynamic-fee pools equal to the scans' negative fees. Polygon's real runs are done (D78), and Arbitrum's: four v3 and v4 runs (D79) and three v2 runs (D80). Arbitrum's recount came in on 2026-12-20 with no difference: the VPS re-read the 1,906 ranges (166,477,994 blocks) that no v2 count vouched for, over fastnode, pocket and xrpc in 10,250 requests, and all 36,937 creation events match `ARBITRUM.db` by transaction hash and log index, with the same factory, pool and block (ours among them: Uniswap v4 31,337, Uniswap v3 4,694, SushiSwap v3 261, PancakeSwap v3 246) | `src/tracker/discovery/scan-file-source.ts`, `src/tracker/discovery/scan-file-record.ts`, `src/tracker/db/repositories/scan-file.ts`, `src/tracker/discovery/creation-logs/{v2,v3,v4}/index.ts`, `src/tracker/discovery/creation-logs/v4/initialize.ts`, `src/tools/discover.ts`, `src/tracker/README.md` |
| D78 | Polygon has a chain file for imports only, and its pool history is in `data/POLYGON.db` on the laptop (the user's go, 2026-12-20). **The file:** `src/chains/polygon.ts` sets no `discoveryMaxLagBlocks` and no `checkpointIntervalBlocks`, so head discovery and every state workflow refuse to start on it. Block time 1.5 s is from the VPS's runs; reorg depth 256, 128 confirmations, the poll pace and the tip range are PLACEHOLDERS, not measured. **Endpoints**, from a laptop probe at head 99,377,944 (at most 50 requests each) and the VPS's runs of the same day: quiknode public first for ranges, state and heads (old state, 10,000-block ranges; it carried 9,417 requests of the VPS scan with none refused for pace); drpc for state and tip reads only (old state, but its free plan serves 100 blocks a range); pocket second for ranges (no old state; its backends refused ranges over 500 blocks 131 times in the VPS recount). blockmachine is never used here: its 60 requests a minute per IP are shared with ETH and Base. The quiknode and pocket addresses were typed from the providers' public names, not taken from the VPS table; the probe's chain id check confirmed both. **Hubs** (D75) are in `tokens.POLYGON.json`. **Import:** six `discover --scan-file` runs with `--max-range=10000`, 240 requests in all (34 for each v3 or v4 run, 46 for each v2 run; 222 to quiknode, 18 to drpc, none to pocket, no errors), 9 to 20 seconds each. All six completed at pin 99,352,826 with 0 rejected and 0 flagged: Uniswap v2 50,007, SushiSwap v2 11,133, QuickSwap v2 137,059, Uniswap v3 39,523, SushiSwap v3 3,870, Uniswap v4 26,090, in all 267,682. Each v2 factory's pair count at the pin equals its registry count; all 36 sampled windows of 10,000 blocks match the chain's logs and held 118 pools. Coverage runs from each deploy block to 99,352,826, with no log coverage and no parked pin. **For the live settings**, from 10-minute VPS runs (not a soak): publicnode's socket delivered 392 of 392 heads and was first each time, with blockreq's and drpc's behind it (101 and 144 ms at the median); quiknode served every block's logs in 399 of 399 reads, 20 ms after the head at the median. OPEN: the 24-hour soak decides the head sockets, the poll pace, the tip range and the two limits; reorg depth and confirmations need measuring; the log catch-up from block 99,352,827 is a step of its own; the deploy-block live test now includes Polygon's six, which passed later that day (D80). Closed the same day: the CEX source matches rows on the chain name and the bridge source reads `bridges:v1:tokens:<CHAIN>`, and the user confirmed the CEX project names both chains `POLYGON` and `ARBITRUM` (only `--binance-targets`, for test runs, has no network code for either); pocket also has `block-logs`, so that a reorg window (264 blocks in one read) does not rest on quiknode alone, as drpc's 100 blocks cannot hold one: it served that read once, 684 logs in 0.54 MB, on one of its backends | `src/chains/polygon.ts`, `src/chains/index.ts`, `src/chains/__tests__/polygon.test.ts`, `src/sources/manual/tokens.POLYGON.json` |
| D79 | Arbitrum has a chain file for imports only, and its v3 and v4 pool history is in `data/ARBITRUM.db` on the laptop; its v2 history followed the same day, once D80 let the tool read old state (the user's go, 2026-12-20: "use whatever you want", better without blockmachine). **The file:** `src/chains/arbitrum.ts` sets no `discoveryMaxLagBlocks` and no `checkpointIntervalBlocks`, so no tracker starts on it. Block time 0.3 s is from the VPS's run (1,983 heads in 10 minutes); the read pace is a PLACEHOLDER of one range read every 2 seconds, never one a block (the user's rule); reorg depth 1,280 and 640 confirmations are PLACEHOLDERS, not measured. **Endpoints**, from laptop probes at heads 535,112,618 and 535,114,970 (at most 50 requests each) and the VPS's runs of the same day: arb1 first for ranges, state and heads (10,000-block ranges in the probe, 31,250 on the VPS, where it carried 8,634 requests of the scan with 2 errors); fastnode second for ranges (no batch, no multicall, no state 1,000 blocks back); drpc for heads and tip reads only (100 blocks a range on its free plan, no state 1,000 blocks back). blockmachine is not in the file. pocket was probed and left out: it lands on another backend each call. **Old state:** the probe marks an endpoint `archive` by a balance read at block 1, which is before Nitro (block 22,207,817), so all four probed endpoints are marked without it, and v2 imports, the deploy-block test and every other read that asks for old state found no endpoint until D80. Direct reads of 2026-12-20 (31 requests): arb1, drpc, fastnode, daybreak, blockreq, xrpc and publicnode refuse state at the pin, about 160,000 blocks back; pocket, blastapi, both nodies hosts, sentio and nodeflare serve it; nodies and sentio serve state at block 22,300,000 too, and sentio says it serves from 22,207,817 on; pocket answered two reads before Nitro in one script and refused the same balance read in its probe. That no endpoint is found follows from the pool's filter on the `archive` mark, read in the code; no v2 import was run to show it, since it would write rows and park a pin. Of the v2 reads, one is before Nitro: SushiSwap's first sampled window ends at block 10,069. **Import:** four `discover --scan-file` runs with `--max-range=10000`, 34 requests each, 136 in all, every one to arb1, no errors, 17 to 19 seconds each. All completed at pin 534,951,823 with 0 rejected and 0 flagged: Uniswap v3 27,328, SushiSwap v3 1,390, PancakeSwap v3 981, Uniswap v4 47,033, in all 76,732. All 24 sampled windows of 10,000 blocks match the chain's logs, the first of Uniswap v3's among blocks before Nitro, but they held only 12 pools: completeness rests on the VPS scan and its recount (D77). **v2, not imported in this step (done in D80):** the factories' pair counts at the pin, read directly from nodies and sentio, equal the scan's rows for all three (Uniswap 8,910, SushiSwap 33,049, PancakeSwap 858, 42,817 in all), and SushiSwap's 1,047 at block 22,300,000 equals the scan's too; the tool could not make that check itself while no endpoint carried the mark. **For the live settings**, from 10-minute VPS runs (not a soak): blockreq's socket was first for 1,243 of 1,983 heads and drpc's for 922; publicnode's stalled 29 seconds once; drpc read each block's logs in 1,952 of 1,959 requests, 48 ms after the head at the median, and every second block's in 1,099 of 1,102; the VPS used blockmachine as its fallback there, which the user's rule excludes. OPEN: the 24-hour soak for the live settings; reorg depth and confirmations; the log catch-up from block 534,951,824; the symbols of the three v4-only tokens that are neither hubs nor denied, not read | `src/chains/arbitrum.ts`, `src/chains/index.ts`, `src/chains/__tests__/arbitrum.test.ts`, `src/sources/manual/tokens.ARBITRUM.json` |
| D80 | A chain file may say where state history starts, and "old state" means state from that block (the user's choice, 2026-12-20: "go with A: state history starts at"). `ChainConfig.stateHistoryFromBlock` is optional and unset means block 1, so no other chain changes. Arbitrum sets 22,207,817, Nitro's first block: the blocks before it belong to the earlier system, whose logs nodes serve and whose state they do not. **What reads it:** the probe tests `archive` with a balance read at that block instead of block 1; a v2 import's sampled windows start one block after it when the factory is older, because a v2 window is held to the factory's count one block before it, and `discover` prints the blocks no window covers (v3 and v4 windows compare logs alone and are unchanged); the deploy-block live test skips, by name and with the reason, a deployment at or before it, since it reads code one block before the deploy block: SushiSwap v2 (block 70) and Uniswap v3 (block 165) on Arbitrum. `find-deploy-blocks` and `reconcile-v2` are unchanged and cannot read before that block either. **Endpoint:** nodies' public Arbitrum endpoint, probed with the new test at head 535,121,926 (at most 50 requests), serves state at block 22,207,817 and is the one endpoint in the file with the mark; it has `state` only (50 blocks a log range on its plan) at a guessed 1 request a second. arb1, fastnode and drpc keep the marks of their first probe, which direct reads at the pin confirm. One endpoint with old state is a single point of failure for every v2 count at a past block, the log catch-up's included; sentio served the same reads and is not in the file. **v2 imports:** three `discover --scan-file` runs, 139 requests (46, 46 and 47; 102 to arb1, 37 to nodies, no errors), 17 to 19 seconds each, all completed at pin 534,951,823 with 0 rejected: PancakeSwap v2 858, Uniswap v2 8,910, SushiSwap v2 33,049, each equal to its factory's count at the pin. All 18 sampled windows match and held 2 pools. SushiSwap's windows start at block 22,207,818, so its 1,045 pairs from before Nitro rest on the count at the pin alone. **The registry** now holds all seven deployments: 119,549 pools, coverage from each deploy block to 534,951,823, no log coverage, no parked pin; the seven runs took 275 requests. **Deny list** (the user, 2026-12-20, "fake usdt"): `0xad88b13ad32c099c75fa18b8f0700cde8bcd3aad`, `0x4a765ed3f58df05ed13a06adbef1408f5f1ca888` and `0x8660937b811cd410789c4ef62e6a34637265ab8b` are denied in `tokens.ARBITRUM.json`; their 4,366, 2,689 and 1,338 pools, all Uniswap v4, stay in the registry and are never tracked. **Checked the same day** (the user's go): the deploy-block live test, run for these two chains only, passed for 11 deployments (Polygon's six, Arbitrum's five from Nitro on; 22 requests) and skipped the two from before Nitro; and the hubs' symbol notes were read from the chain (2 requests) and three corrected to what the contracts say, as the live token-list test demands: the bridged USDC.e is `USDC` on both chains, so each file has two `USDC` notes told apart by address, and Arbitrum's USDT is `USD₮0`. Later the same day (the user's go): sentio is the second endpoint with old state, `state` only, from a probe run at head 535,132,158 (state at Nitro's first block and 1,000 blocks back, batches, an 8,000-call multicall; 100-block log ranges, and 500 got HTTP 429), so head discovery's pair counts and the catch-up no longer rest on nodies alone; fastnode also has `block-logs`, having served the 1,310 blocks of a reorg window in one read (978 logs, 0.87 MB), where arb1 was the only one wide enough. OPEN: Base asks sentio from the same VPS, and whether its limit is counted per IP across chains is unknown until the chains run together; the live token-list test itself has not been run | `src/chains/types.ts`, `src/tracker/providers/probe.ts`, `src/tools/rpc-probe.ts`, `src/tracker/discovery/spot-check.ts`, `src/tools/discover.ts`, `src/tracker/providers/__tests__/deploy-blocks.live.test.ts`, `src/chains/arbitrum.ts`, `src/sources/manual/tokens.ARBITRUM.json` |
| D81 | The connector search leaves out a token on more of the chain's pools than `ChainConfig.connectorMaxPoolsPerToken`, set on Base alone, to 100,000 (the user's number "for the beginning", 2026-12-20); unset means no cap, so no other chain changes. Why: D59's search reads every pool of each target, then every pool of each unlisted token across from one, every 10 minutes on the runner's thread, and `data/BASE.db` of that day (20,762,455 pools, 13.2 GB) has WETH on 7,977,192 pools, USDC on 4,362,900, `0x1111111111166b7fe7bd91427724b487980afc69` on 1,384,989, the native coin on 326,194 and `0x000000000d564d5be76f7f0d28fe52605afc7cf8` on 157,935; the next has 48,145, and 156 tokens are on 5,000 to 100,000 a side. The cap holds for both lookups: a target over it is not searched and stays tracked through its pools with listed tokens; an unlisted token over it never becomes a connector. The count is one query for the whole list, each side in its token index alone and no further than the cap (`tokensOnMorePoolsThan`: 0.2 s for the five, under 0.1 s for 50,000 light tokens); the source says which tokens it left out when that set changes. **THE CAP ALONE DOES NOT STOP THE STALL**, measured read-only on a laptop with that file: the five over the cap cost 15 ms, but 600 targets picked by pool count, 50 to 5,000 a side (the real CEX list is on the VPS alone), took 57 to 109 s over four runs (298,097 pools of theirs in 10 s, the rest the pools of the tokens across; 3,413 connectors), ten targets on 5,000 to 100,000 pools 94 s, and one target on 48,145 pools 25 and 34 s inside that long script and 2 s in a process of its own, three times. A second measurement, each list in a process of its own, twice: one target 7.9 and 6.7 s (390 MB at its peak), ten 19.1 and 23.7 s (714 MB), the 600 93.4 and 91.6 s (1.2 GB), with 17 s of the 92 on the processor and the rest waiting for reads. So for the 600 the search itself is that long on this file, on a laptop with little memory free: its disk's figures, not the VPS's. The one target is still not explained: 7 to 8 s alone, 2 s when the same list had just run, 25 and 34 s inside the long script, and the runner is a long-lived process like that script. Of the 92 s, 71 are the pools of the 290,137 tokens across, read once per family (20, 25 and 26 s) though a token index names every family's rows: one read for all three would be the first thing to try. ETH's whole search is 1.1 s (D59). DECIDED (the user, 2026-12-20: "go with next steps"): Base's first proof runs without `--connectors`. OPEN: the search off the runner's thread, or shorter (D82); whether the CEX list names any of the five on Base is unchecked; the connectors probe's own lookup of a target's pools is not capped | `src/chains/types.ts`, `src/chains/base.ts`, `src/tracker/db/repositories/pools.ts`, `src/tracker/whitelist/connector-links.ts`, `src/sources/auto-connector/index.ts`, `src/sources/__tests__/auto-connector.test.ts` |
| D82 | STEPS 1 TO 3 BUILT, SET ON BASE, THE RENAME ON THE VPS NOT DONE YET: Base's database becomes a small file the runner works in and the full registry beside it (the user's wish, 2026-12-20: a "small DB hot file that will be constantly reused and this big COLD one so we do not got freezed or late"). Why: the search for pools between listed tokens walks the whole family (`pools_source_block`; the comment that it uses the token indexes is wrong), 11 s for Base's v2 and 20 s for its v4 with three hubs on a laptop, once per family each time the token set changes, on the runner's thread; forcing the token index was slower (28 and 31 s), WETH being `token0` of 5.7M pools. The file's size stalls nothing by itself, the reads that walk it do, so the split comes with one rule: a token-set change reads the full file for the new tokens alone, through the token indexes (one ordinary token's 2,074 pools counted in 5 ms). **Layout:** cold `data/BASE.registry.db`, every pool with discovery's coverage and pins, written by `discover`, the repair tools and head discovery (pools and their coverage in one transaction, as today); hot `data/BASE.db`, the whitelist, tokens, bans, checkpoints, cursors and the pools between listed tokens. **Reads:** each cycle's pool search and the publisher's `listPoolsByIds` from the hot file; a new token's pools, the connector search (D81) and the v2 pair count (0.16 s warm for 3,093,294 pairs, on a new pair and every 1,500 blocks) from the cold one. A pool found at the head goes to the cold file first, then to the hot one if both tokens are listed: no transaction spans two files, and a crash in between is caught up by the rows-since read. The first fill is the runner's first start, which walks once (step 2). A chain without a registry file keeps its one file, with no migration (ETH); the tools keep the full registry. D81's second measurement backs a second rule to decide: reads of the cold file off the runner's thread, as they wait for the disk. Steps, each with its own go: 1 the lookup of new tokens' pools; 2 the two files behind a chain-file field; 3 the field on BASE and the rename on the VPS (no fill tool, see step 2); then Base's 30-minute proof. **Step 1, built 2026-12-20 (the user's go):** `RegistryPools` walks the family for its first token set alone. After it a change of the set reads the pools of the tokens newly in it (`listPoolsBetween`, each side through its token index, the other side required in the set), lets go of the pools of the tokens that left, and still reads the rows added since; a new token on more than 100,000 of the chain's pools (`WALK_ABOVE_POOLS`) has the family walked again. THIS IS EVERY CHAIN'S PATH, ETH's too from its next restart: the class is shared, and what stays as it was for ETH is its one file. Proven the same as a fresh walk after every change: in a test over tokens in, out and back with rows added between, and read-only on `data/ARBITRUM.db`, 15 comparisons over three families (first set, 50 tokens in, 40 out and 50 in, WETH in with its 54,109 pools, back to the first set). On `data/BASE.db` a token on 2,074 pools joined in 43, 4 and 3 ms (v2, v3, v4) and one on 48,145 pools in 470, 66 and 86 ms, the same answer as walks of 7.9, 1.8 and 16.1 s; one on 1,384,989 pools is over the limit and cost the walks, 8.3, 1.8 and 17.2 s. NOT CHANGED by step 1: Base's first search at start, which still walks (11.4, 1.9 and 17.5 s with three hubs). **Step 2, built 2026-12-21 (the user's go), set on no chain:** `ChainConfig.separateRegistry` puts the registry in `data/<CHAIN>.registry.db` (`db/paths.ts`); unset, a chain keeps its one file, so ETH, Polygon and Arbitrum are as they were. The runner opens, locks and migrates both files (`db/chain-files.ts`) and refuses to start when the registry's file is missing, before it creates anything: an empty registry would follow nothing and look healthy. Head discovery and the connector search use the registry's file; the whitelist, tokens, bans, checkpoints and the publisher the tracker's; `discover`, `reconcile-v2`, the two probes' pool reads and the watcher's coverage the registry's. The tracker's file keeps a copy of the pools each family follows, whole rows, and what the copy covers (migration 006): the token set, a row per token, and the registry's MAX(rowid) it was read up to, with the pool at that row, as a VACUUM renumbers rows and the version alone would then miss pools; another pool at that row has the registry walked again, with a warning. `RegistryPools` starts from the copy, reads from the registry only what changed since, and saves what it newly follows with each step that changes it, before it moves, so a failed save fails the step and leaves both as they were. Nothing is deleted from the copy. NO FILL TOOL: the first start walks the registry once and fills the copy. Measured read-only on the laptop's `data/BASE.db` (immutable, 2026-12-21), five manual hubs and 300 tokens paired with WETH, then 50 more: the first start 16.8, 2.3 and 21.8 s (v2, v3, v4; walk and copy), every restart under 5 ms, the 50 joining in 0.02 s at most, each answer the same as a walk (6.0, 0.6 and 19.1 s); the copy 1.8 MB. MIGRATION 006 IS PENDING FOR EVERY CHAIN'S FILE FROM THE PULL ON: ETH's unit (`Restart=on-failure`, no `--migrate`) would refuse every restart after it, so the pull is followed at once by `deploy/README.md`'s `--migrate` run, and the Polygon and Arbitrum files get theirs before their next run; `reconcile-v2` refuses an unmigrated file. NOT CHANGED by step 2: head discovery still writes the registry's file on the runner's thread. **Step 3, 2026-12-21 (the user's go):** `separateRegistry: true` in `src/chains/base.ts`, pulled with step 2. On the VPS `data/BASE.db` becomes `data/BASE.registry.db` in the same session, before any Base tool runs: until then `discover` would create an empty registry file and read from the deploy blocks, and the tracker refuses to start. The tracker's `data/BASE.db` is made by its first start. The laptop's `data/BASE.db` is the registry too and needs the same rename before a local Base run. OPEN: `connectors-probe --db=<copy>` on a chain with `separateRegistry` reads pools from that one copy, which holds only the followed ones, and says nothing of it; for the proof, what the publisher does with a pool in neither the tracker's file nor the tip (none is expected: a step copies before it publishes), so its pass rules add "published records equal followed pools"; a hub or other heavy token listed later costs the walk; the limit is a token's, so many tokens joining at once may cost more than the walk (D81's lesson); each family's instance reads every family's pools of a new token; nothing was run on ETH's own registry; the VPS's memory and memory limit are unknown | `src/tracker/db/repositories/pools.ts`, `src/tracker/state/registry-pools.ts`, `src/tracker/state/__tests__/registry-pools.test.ts`, `src/tracker/README.md`; step 2: `src/chains/types.ts`, `src/tracker/db/{paths,chain-files}.ts`, `src/tracker/db/migrations/006-registry-copies.ts`, `src/tracker/db/repositories/registry-copies.ts`, `src/main.ts`, `src/tracker/{v2,v3,v4}/workflow/workflow.ts`, `src/tracker/runner/whitelist.ts`, `src/sources/auto-connector/index.ts`, `src/tools/{discover,reconcile-v2,cex-tokens-probe}.ts`, `src/tools/connectors-probe/main.ts`, `src/watcher/main.ts`, `src/tracker/db/__tests__/chain-files.test.ts`, `src/tracker/runner/__tests__/{main.test,rpc-fixture}.ts`; step 3: `src/chains/base.ts`, `src/chains/__tests__/base.test.ts` |
| D83 | RAN 2 HOURS ON THE VPS, ARBITRUM'S MEMORY GROWS (see the end): Polygon's and Arbitrum's chain files carry live settings and are read as D68 describes (the user's go, 2026-12-20), which ends the import-only state of D78 and D79. **Heads:** sockets without a key, Polygon's from publicnode, blockreq and drpc, Arbitrum's from blockreq and drpc. In the VPS's 10-minute runs publicnode pushed all 392 Polygon heads first; on Arbitrum blockreq was first on 1,243 of 1,983 and drpc on 922, and publicnode's socket stalled once for 29 s, so it is left out. From a laptop no socket was lost in a minute through `HeadSocket`: of Polygon's 41 heads publicnode pushed 41, blockreq 40 and drpc 40; of Arbitrum's 200 blockreq pushed 198 and drpc 200. **Pace:** one range read every 2 s on both; Arbitrum must never read a block at a time (the user's rule: 3.3 requests a second), and its test now requires sockets. **Depth, DECISIONS NOT MEASUREMENTS:** Arbitrum's `reorgDepth` goes from 1,280 to 300 with 150 confirmations (90 s and 45 s where Base has 60 s and 30 s; only Base's reasoning for a chain with one sequencer is copied, and size was never the limit: 1,310 blocks were 0.67 MB); Polygon keeps 256 and 128 (6.4 and 3.2 minutes). No reorg has been measured on either. **Lag limit:** about 8.3 hours on both (20,000 and 100,000 blocks), longer than Base's 5.6. **The rest by wall clock, as on Base:** checkpoint a minute (40 and 200), new-pool lag about 10 s (7 and 35 blocks, 10.5 s), pair count every 5 minutes (200 and 1,000), discovery slack 30 s (20 and 100), v4 replay 30 minutes (1,200 and 6,000). **Widest log read:** 500 blocks on Polygon and 2,000 on Arbitrum, from the Sunday-evening sizes (264 Polygon blocks 0.70 MB; 1,310 Arbitrum blocks 0.87 MB at most); every `logs` endpoint was measured to serve more. **Multicall size, FOUND ON THE VPS's FIRST RUN:** drpc on Polygon refused 4,000 and 7,508 `getReserves` in one call with "out of gas" and served 2,000 (0.9 s), where quiknode served 8,000 (2.8 s); its `maxMulticallCalls` is hand-set to 2,000 (the user's go). Two causes, NOT FIXED: the probe passes a multicall rung on the number of answers, and viem answers a refused call with one failure per call, so every `maxMulticallCalls: 8000` from it is unproven (Polygon, Arbitrum, Base); and the pool classes "out of gas" as a revert, which it hands to the caller with no other endpoint tried. **The 2-hour run (VPS, 2026-12-20, 20:11–22:36 UTC, both beside ETH's service, with `--cex-targets --bridge-targets --connectors --publish`):** the first live run of D68's socket path on any chain. Catch-up by `discover` log runs first, all 13 deployments exit 0 with 0 flagged (Polygon 25 requests a v2 run and 18 a v3 or v4 run; Arbitrum 89 and 66). Polygon: 3,435 cycles, 0 failed; 4,190 requests (quiknode 3,821, drpc 369, pocket 0), no refusal; 4,784 heads from each socket with one 15 s silence each; of 3,435 tip reads 2,454 confirmed by a socket, 190 over HTTP, 51 doubted; head age median 2.1 s, worst 6.1 s; first moving cursor after 1 min 50 s; 15,508 v2, 11,561 v3 and 6,180 v4 pools; heap flat near 150 MB. Arbitrum: 3,131 cycles, 0 failed; 4,671 requests (arb1 3,631, sentio 488, nodies 433 with 64 HTTP 403, fastnode 111, drpc 8); blockreq 23,772 heads and 1 loss, drpc 23,738 and 3; of 3,131 tip reads 2,194 confirmed by a socket, 2 over HTTP, 130 doubted; head age median 3.3 s, worst 6.9 s; first moving cursor after 8 to 11 minutes; 1,390 v2, 6,053 v3 and 7,895 v4 pools. ETH beside them: 9 HTTP 429 cooldowns (8 on drpc) against 4 the hour before, 0 failed cycles. The multicall sizes were hand-lowered for the run (Polygon drpc 1,000; Arbitrum arb1 2,000, the rest 500). **ARBITRUM'S HEAP GREW ABOUT 16 MB A MINUTE FOR THE WHOLE RUN,** to 1,775 MB, at the unit's 2 GB limit; CAUSE NOT FOUND. Read and found pruned by the reorg depth: the socket feed's headers, the head journal, the kept tip answers, the block-log copies, the undo journals, the tip's read blocks. OPEN: that growth, which rules out a 24-hour run on Arbitrum; nodies' 403 on about 15% of its calls; the two unfixed multicall causes above; pocket's `archive: false` on Polygon's `logs` role; Polygon's three kept checkpoints span 120 blocks, less than its 256-block depth (ETH's span 75 of 64, Base's 900 of 300), so a restart after a reorg deeper than 3 minutes finds none canonical and reads every pool again, which is slow and not wrong; whether drpc, pocket, sentio and the two socket operators count one limit per IP across the chains the VPS runs; the joint 1–2 hour run and the 24-hour soak | `src/chains/polygon.ts`, `src/chains/arbitrum.ts`, `src/chains/index.ts`, `src/chains/__tests__/polygon.test.ts`, `src/chains/__tests__/arbitrum.test.ts` |
| D84 | V2 protocol fee/discovery decoupling + Arbitrum **Ramses V2** and **Camelot V2** (2026-12-22, offline): generalized V2 dynamic fee readers beyond Aerodrome (`FactoryFees` handles Solidly `factory.getFee` and Camelot per-pool directional fees from `getReserves` / `stableSwap`), added Camelot V2 directional fee quoting in the zero-dep replica client (keeping `CONTRACT_VERSION = 1`), and registered both protocols on Arbitrum | `src/pools/v2/protocols/{ramses,camelot}/`, `src/pools/v2/protocols/registry.ts`, `src/tracker/v2/fees/`, `src/redis/{contract,records,client/quote}.ts` |
| D85 | V3 mutable-fee polling + Arbitrum **Ramses V2 CL** (`ramses-v2`) and **Ramses V3 CL** (`ramses`) (2026-12-22, offline): fixed `findDiscoveryDeployment` ambiguity when a chain has multiple V3 deployments, added `V3PoolFees` periodic fee polling for `feeMutability: "mutable"` forks (same pattern as V2 `FactoryFees`, wired into `V3Workflow` and `RedisPublisher.publishV3`), and registered both Ramses CL deployments on Arbitrum | `src/pools/v3/protocols/{ramses,ramses-v2}/`, `src/tracker/v3/fees/`, `src/tracker/v3/workflow/workflow.ts`, `src/tracker/discovery/targets.ts`, `src/redis/publisher.ts` |
| D86 | Shared CLMM math + **Algebra** pool family (`v1.8`, `v1.9`, `integral`) + Arbitrum **Camelot V3 / V4** & Polygon **QuickSwap V3** (2026-12-22, offline): promoted shared tick-walk math into `src/pools/clmm/` (`stepMode: "compressed" \| "raw-bitmap" \| "linked-list"`), built the `algebra` family end-to-end with migration 007, discovery, state stream/poller/snapshot/selection/workflow, Redis `WireAlgebraPool` (`CONTRACT_VERSION = 1`), zero-dep client quoter, runner (`--no-algebra`), and watcher support; registered Camelot V3 (`v1.9`, `raw-bitmap`) & Camelot V4 (`integral`, `linked-list`) on Arbitrum and QuickSwap V3 (`v1.8`, `compressed`, 7-field `globalState()`, `Fee(uint16)`) on Polygon. Migration 007 pending on existing DBs | `src/pools/clmm/`, `src/pools/algebra/`, `src/tracker/db/migrations/007-algebra-family.ts`, `src/tracker/algebra/`, `src/redis/{contract,records,publisher,client/}.ts`, `src/tracker/runner/`, `src/watcher/` |
| D87 | Runner modularization + 4-step hot-path optimization (2026-12-22, offline): (1) split `src/main.ts` into `runner/families/{types,v2,v3,v4,algebra,index}.ts`, `runner/cycle.ts`, and `runner/report.ts`; (2) pre-seeded `BlockLogs` with `tipEvents(config.chain)`, serialized `RedisPublisher` socket transactions (`serialize()`), and switched `cycle.ts` to concurrent `Promise.allSettled` across all families with per-family retryable error isolation; (3) added bounded concurrent dynamic page queue (`DEFAULT_MULTICALL_CONCURRENCY = 4`, heterogeneous `maxMulticallCalls` re-slicing on failover, fail-fast abort) to `multicallAt`; (4) added publish-before-admit (`onProcessed(head)` right after log replay, before `this.update()`) + `RedisPublisher` `{ skipIfUnchanged: true }` delta writes (0 Redis commands on unchanged post-update pass) and decoupled `discovery.run()`, `tip.update()`, and `tokens.update()` into non-blocking `BackgroundMaintenance` for continuous full mode (inline for `--once`/`--discovery-only`, drained before `files.close()`). Updates Phase 5 step 5 "Step B, state steps side by side" | `src/main.ts`, `src/tracker/runner/{cycle,report,background-tasks,head-reached}.ts`, `src/tracker/runner/families/`, `src/tracker/logs/block-logs.ts`, `src/tracker/providers/multicall.ts`, `src/redis/publisher.ts`, `src/tracker/{v2,v3,v4,algebra}/workflow/workflow.ts` |
| D88 | BASE RAN ON THE VPS, 2 HOURS AND A 30-MINUTE PROOF (2026-12-21), WITH THREE FIXES BETWEEN THEM; updates D82, whose rename and proof are done. **The 2-hour soak (12:49–14:49 UTC, beside ETH's service; the registry in `data/BASE.registry.db`, 13.23 GB, and `data/BASE.db` made by the start):** 3,227 cycles, 0 failed, 4,948 requests, 0 reorgs. The first cycle took 7 min 02 s (registry walk, copy and v2 snapshot 2 min 02 s, v4 snapshot 3 min 46 s, v3 51 s) and all three cursors moved after 9 min 04 s. It left a gap of 2,104 blocks, over the limit of 1,500, so cycle 2 read every v2 and v3 pool again and v4 replayed the gap in one step of 55 s; a discovery run of 19 s and the worst head age (7.9 s) belong to the same start. After 13:01 UTC the head stayed fast: of 3,227 tip reads 3,204 were confirmed by a socket, 9 over HTTP, 2 doubted; head age 648 ms on average. Sockets: blockmachine 34,944 heads and 2 losses, sentio 30,530 and 104. Endpoints: sentio 3,747 requests (2 timeouts), mainnet.base.org 929 (1 timeout), Pocket 232 with 98 empty answers, tenderly 32 and HTTP 429 to each, blockmachine 8. Heap a flat saw-tooth, peak 614 MB (RSS 788 MB). Published at the end: 2,043 v2, 1,343 v3 and 2,003 v4 pools, 1,208 tokens. ETH beside it: 0 failed cycles, 3 HTTP 429, none from blockmachine. Measured there for the page sizes: sentio caps a call at 10M gas (about 1,190 `getReserves`, 750 v4 `getTickInfo` or 600 v3 `ticks`; set to 500), and mainnet.base.org served 8,000 of each read, v3 `ticks` in 6.4 s and v4 `getTickInfo` in 4.8 s. **Fix A (the user's go):** `WhitelistManager.stop()` stops it for good, and a refresh whose source answers or fails after it applies nothing and logs nothing. The soak's stop had logged "Cannot use a closed database": the timers were stopped by then, and a refresh waiting on its network read came back after the close. **Fix B (the user's go):** the publisher counts the pools it leaves out, per stream, by the first reason that stops each (`leftOut`: resyncing, unpriceable, noFacts, noDecimals, incomplete), in the end report, so published plus left out equals the stream's pools. `noFacts` at 0 does not prove the copy complete: an empty pool is never looked up. **Fix C (the user's go, `base.ts`):** mainnet.base.org is first for headers, before Pocket, and its page is 4,000 calls, as 8,000 v3 `ticks` took longer than the pool's 5 s deadline and a timeout benches it for headers too; `stateGapThresholdBlocks` is 3,000 (10 minutes) where it was 1,500, so a first cycle under 10 minutes is caught up from logs. **D, OFFERED, NOT BUILT:** the tracker's line prints why a step was taken ("gap"). **The proof (17:29–17:59 UTC, on A, B and C, 2 h 40 min after the soak by the two runs' times, where the VPS's report says 4 h 40 min):** cycle 1 restored, cycle 2 snapshotted all three families (6 min 41 s; the gap was 48,000 blocks), every cycle from 3 on polled, and all cursors had moved after 7 min 10 s. 453 cycles, 1 failed (cycle 3: Pocket answered empty and tenderly HTTP 429 to the gap's log read; the next cycle went through). From cycle 6 a cycle took 2.9 s on average and 8.1 s at most; head age 235–897 ms a minute, 1.8 s at worst; heap 107 to 363 MB with no trend; no closed-database line. Published plus left out equalled the followed pools on every stream, and Redis 6381 held as many records as were published: v2 2,043 and 12 unpriceable, v3 1,342 and 2,628, v4 2,001 and 11,218; the other four reasons 0. ETH beside it: 0 failed cycles, 0 HTTP 429. **Tenderly removed from Base (the user's go), after the proof:** HTTP 429 to every request from the VPS, 32 of 32 and 6 of 6; Pocket is alone in `logs`, so an empty answer to a catch-up or a gap's replay fails that cycle. A, B and C are in commit `cbc6390`, the removal in `6a710f2`. OPEN: "every tracked pool equals its contract" is unchecked, and no tool does it; one steady step took 5.9 s in the soak, against the plan's rule of 5 s; a second `logs` endpoint for Base needs a live probe; a cold start still takes about 7 minutes, most of it v4's snapshot, of whose 13,219 pools 11,218 are then left out as unpriceable; sentio's socket keeps closing (104 and 26 losses), so blockmachine carries the heads; Base has not run 24 hours | `src/tracker/whitelist/manager.ts`, `src/tracker/whitelist/__tests__/manager.test.ts`, `src/redis/{publisher,published-pools}.ts`, `src/redis/__tests__/publisher.test.ts`, `src/chains/base.ts`, `src/chains/__tests__/{base,endpoints}.test.ts` |
| D89 | Writers move the WAL into the file before they close (fix E, the user's go, 2026-12-21). Found at Base's two stops (D88): `data/BASE.db-wal` stayed beside the file at 19,376,392 bytes with no process holding it, while the registry's file closed clean. **Cause, reproduced on a scratch file:** Bun 1.3.14 keeps about 20 prepared queries per handle, and the ones it drops live until garbage collection, so `close()` does not really close the file and SQLite never checkpoints. A handle that ran 19 distinct queries left an empty WAL; one that ran 20 or more left its data in the WAL and the file without it. No data is lost: the next open replays the WAL. **The fix:** `closeTrackerDb` (`db/open.ts`) runs `PRAGMA wal_checkpoint(TRUNCATE)` and then closes; the runner's `ChainFiles` and the writing tools (`discover`, `census`, `reconcile-v2`) use it, read-only handles do not. It always closes: a checkpoint that fails, or that a reader blocks (it waits out the 5 s busy timeout), is one warning and no throw, as a throw would skip the second file, the locks and the end report. **Confirmed on the VPS:** at the stops of 2026-12-21 22:35 UTC (SIGTERM) Polygon's WAL was 0 bytes and Arbitrum's was gone; at the stops of the 24-hour runs (D90) neither chain had a `-wal` or `-shm`. NOT YET SEEN on Base or ETH: on 2026-12-22 `data/BASE.db-wal` was still the proof's 19,376,392 bytes, Base not having run since, and ETH has it from its next restart. Commit `6a710f2` | `src/tracker/db/{open,chain-files}.ts`, `src/tools/{discover,census,reconcile-v2}.ts`, `src/tracker/db/db.test.ts`, `src/tracker/db/__tests__/chain-files.test.ts` |
| D90 | POLYGON AND ARBITRUM RAN 24 HOURS ON THE VPS (2026-12-22 00:03 to 2026-12-23 00:03 UTC), ON THE CODE BEFORE D84–D87, beside ETH's service; updates D83, whose 24-hour soak is done. Both stopped on their time limit (exit 2), and no stop rule was met. **Arbitrum's growth of 2026-12-20 never came back, CAUSE STILL NOT FOUND:** the heap stayed flat in runs of 30 minutes (run A, that same night, 77–153 MB), 60 minutes (run D, 82 MB at the end), 2 hours (75–182 MB; the unit's peak 405 MB, where the 20th had 2.0 GB and 2.4 GB of swap) and 75 minutes. Which code each of them ran is not recorded, so neither the code nor that night's conditions are ruled out. **Memory in the 24 hours (the ranges are of hours 12 to 24, the first twelve not seen here):** Arbitrum's heap after a forced collection ran between 83 and 588 MB, 181 MB at the end, the unit's peak 1.4 GB; Polygon's between 108 and 301 MB, 111 MB at the end, peak 625 MB; no swap; the low point of each 4-hour window stayed between 74 and 136 MB, so no leak. The VPS names the undo journal copying tick bands as the cause of the peaks and kept a snapshot taken at 400 MB (ITS STATEMENT, NOT CHECKED HERE). **Cycles:** Polygon 41,512 with 1 failed (09:46 UTC: every head endpoint failed while drpc was behind the tip; the next went through), 0.53 s on average and 8.9 s at worst; Arbitrum 36,269 with 0 failed, 0.62 s and 25.1 s. **Requests and errors:** Polygon quiknode 44,552 and 0, drpc 3,922 and 4, pocket no request; Arbitrum arb1 38,810 and 94, nodies 1,048 and 24 (20 "unsupported", at the start's snapshot), sentio 1,037 and 4, fastnode 477 and 5, drpc 16 and 0. **Heads:** Polygon 41,513 tip reads, 34,395 confirmed by a socket, 2,530 over HTTP, 127 doubted, head age 1.15 s on average and 10.1 s at worst, socket losses publicnode 21, blockreq 20, drpc 17; Arbitrum 36,269, 30,150, 5 and 458, 2.41 s and 15.2 s, blockreq 19 and drpc 12. **Published (the key counts in Redis 6381 equal the report on both):** Polygon v2 15,117 with 386 unpriceable and 5 without decimals, v3 3,546 with 8,014 and 1, v4 1,727 with 4,469; Arbitrum v2 1,352 with 38, v3 2,144 with 3,908 and 9, v4 2,524 with 5,402; none left out for missing facts or an incomplete fee. **CPU:** Polygon 8 h 42 min, Arbitrum 19 h 13 min of the 24, about 80% of a core. **Not explained by the report:** Redis 6381 gave no answer within 5 s twice (Polygon 16:23, Arbitrum 22:24 UTC; each time one publisher failure, a republish under a new epoch and no failed cycle), and the box's load average reached 13.6 about 22:17–22:25 UTC, when ETH lost its CEX Redis connection and Arbitrum had its cycle of 25 s. **The stop rule, changed after 2026-12-21 (the user's go):** that evening both runs were stopped at 22:35 UTC, Polygon after 4 h 16 min (7,470 cycles, 0 failed) and Arbitrum after 75 minutes, for one failed ETH cycle that went through 16 s later, which the tracker is built to ride out. Since then one failed ETH cycle is reported, and the runs stop on three in ten minutes or on a watcher alarm (D91). ETH in the 24 hours: 0 failed cycles, no watcher alarm. OPEN: the growth's cause; the box's overload, to be understood before Base runs as a fourth tracker; a few pools left out for missing decimals; the nodies HTTP 403 of D83, which this report does not list; the seven streams of D84–D86, which have not run live | — |
| D91 | ETH's own state endpoints are its weak point, and the other chains' runs are not shown to be the cause of its failed cycle (the VPS's read of ETH's journal for 2026-12-15 to 21; no request sent). **HTTP 429 per day from drpc and from blastapi:** 17 and 7, 26 and 3, 40 and 6, 27 and 5, 10 and 6, 24 and 1, 31 and 8. mevblocker never refused, and timed out 821, 457, 79, 68, 49, 58 and 65 times. **Two failed cycles in the week,** each "every state endpoint failed" (mevblocker timing out, the other two refusing or transient) and each followed by a good cycle: 2026-12-17 14:51 UTC, 5 minutes after a restart and with no other chain running, and 2026-12-21 22:34 UTC, beside Polygon and Arbitrum. **Why not the soaks:** drpc refused none of Polygon's 96 to 180 requests an hour on the 21st, and in the 22:00 hour it refused 8 of ETH's 19; blastapi, which ETH alone uses, refused at the same instants; the days before any Polygon or Arbitrum run had as many refusals; the soaks' load on drpc was steady from 18:18 UTC and ETH's refusals rose from 21:00, the hour in which ETH itself sent these three endpoints 187 requests where the 19th had 49. The evening hours do show about 1 refusal an hour on quiet days against 4.5 with a Polygon or Arbitrum tracker running, so a small effect is not ruled out. **In the 24 hours of D90, hours 12 to 23 UTC (the first twelve were not seen here):** drpc refused 43 of 189 requests, mevblocker timed out on 48 of 288, and blastapi served 433 with 1 refusal; the VPS reports 0 failed cycles for the whole day. OPEN: a fourth state endpoint for ETH (blockreq is the candidate; it needs the user's OK for `ethereum.ts` and a live probe); why ETH sent four times more state requests on the evening of the 21st; ETH's last two stops ended in SIGKILL (2026-12-19 and 21), so it does not exit in time; P5 below | — |
| D92 | At most one state read and one range-log read in flight per process, which supersedes D87's four multicall pages at once (the user's choice, 2026-12-22: "keep the queue, default 1"). Why: since D87 the families step side by side and `multicallAt` sent 4 pages at once, so a start or a jump of the token set could put 16 or more state requests in flight where the code before sent one. Every endpoint's page size and rate were measured one request at a time; the rate limiter spaces the STARTS of requests and does not count the unanswered ones; each refusal doubled its endpoint's cooldown (by arithmetic, six on their way together make 5 s into 5 minutes; not observed); and ETH's three state endpoints are its weak point (D91). **The gate:** `InFlightGate`, first come first served, one for `state` and one for `logs`, both sized by `ChainConfig.maxReadsInFlight` (set on no chain: 1), per process, so a `discover` run has its own. `head` and `block-logs` are not held: one read a block, already shared. `pool.use` takes the place once per round BEFORE it chooses the endpoint, so a read that waited never goes to one that began to cool meanwhile, and gives it up however the round ends and before the pause that precedes the second round. A read keeps its place for all its requests on one endpoint (a range read that shrinks its span), as it was before D87. **The cooldown rule:** each attempt carries the number of cooldowns its endpoint had begun when it was chosen (`cooldownsBegun`; a count and not a time, as a test clock or two failures in one millisecond would tie). A failure whose number differs from the endpoint's is counted in `errorsByKind` and is no strike and no longer cooldown: the cooldown begun since is the answer to it. **The multicall:** `DEFAULT_MULTICALL_CONCURRENCY` is 1; the queue stays, as class `MulticallPages`, and its `concurrency` does nothing above `maxReadsInFlight`. Phase 7's text and D87 still say 4. **Cost:** a start is no faster than before D87. The steady gain stays: most cycles read logs only, and each family publishes when it is done. Head discovery's two log groups now go one after the other. **Tests:** 9 for the pool (never more than the limit in flight, `state` and `logs` counted apart, `head` never held, the place given up on every ending, the endpoint chosen at the read's turn, the late refusal) and 3 for the multicall; 10 of them were red on the code before. NOT DONE: no chain raises the number, and none should before that chain's endpoints are measured side by side. Commit `fdb0b73` | `src/tracker/providers/{in-flight-gate,pool,multicall}.ts`, `src/chains/types.ts`, `src/tracker/providers/__tests__/{pool,multicall}.test.ts` |
| D93 | Migration 007 stays a rebuild of its three tables: the stored CHECK cannot be edited in place under Bun (the user's choice, 2026-12-22: "the plain rebuild"). Asked because 007 copies `pools`, `checkpoint_batches` and `registry_copies` to let `'algebra'` into their family CHECK, and Base's registry is 13.23 GB. **The probe on the VPS (read-only but for one temp file):** Bun 1.3.14's SQLite 3.53.0 takes `PRAGMA writable_schema = ON` and reads it back as 0, as the laptop's does, so the text in `sqlite_schema` cannot be changed. `ETH.db`, `POLYGON.db`, `ARBITRUM.db` and `BASE.db` are at migration 6, with the old CHECK in all three tables. The box has 308 GB free of 387 and 15.9 GB of memory; the system's `sqlite3` is 3.45.1. **Measured on a scratch copy of the laptop's `data/POLYGON.db` (267,682 pools):** 007 took 1.5 s; the rows, their row numbers, the columns and the four indexes were the same after it; `integrity_check` ok; the file grew from 155 to 254 MB (×1.64), with no VACUUM. By that ratio Base's registry becomes about 22 GB, in minutes. Its level was not read (below), and no file on the VPS is migrated yet. No table under `src/tracker/db/` has a foreign key, so the rename and the drop cascade to nothing. **THE TRAP, as with 006 (D82):** ETH's unit has no `--migrate` and `Restart=on-failure`, so once ETH's folder is pulled any restart refuses to start, every 30 s, until `deploy/README.md`'s `--migrate` run. **Tests:** 005's test reads its ids from `MIGRATIONS` (it listed them by hand and went red with 007); a new one runs 007 on rows in all three tables and checks the rows, their row numbers and the indexes, `algebra` let in and another family refused on the same handle. Corrects D86: the file is `007-algebra-family.ts`. **Found by the probe, NOT FIXED:** Bun on Linux refused to open a file named `file:<path>?immutable=1` ("unable to open database file"), which Bun on the laptop opens. `src/tools/connectors-probe/main.ts`, one test in `db.test.ts` and the README's `--scan-file` example use that form and were not tried there. OPEN: the rollout's order on the VPS (Polygon's file first, as the first real run of 007; ETH by the README; Base's registry last, after a new backup). Commit `fdb0b73`, whose message names D92 alone | `src/tracker/db/db.test.ts`; unchanged: `src/tracker/db/migrations/007-algebra-family.ts` |
| D94 | The end report says how often each family missed a cycle, and the family runners are classes (the user's go for each, 2026-12-22/23). **Why the count:** since D87 a family that fails with a retryable error while another goes through is logged ("cycle N: `<id>` failed, retries next cycle") and the cycle is no failed cycle, so `failedCycles` does not see it; a stream's metrics count its errors by kind only. `CycleState.familyFailures` counts such steps per family id and `lastFamilyError` keeps the last one; both are in the end report after `lastCycleError`, written at exit only. Until then a soak's stop rules read the log line, and must match the family's id, as discovery's and the tokens' lines end with the same words. **Classes:** `V2Runner`, `V3Runner`, `AlgebraRunner`, `V4Runner` (one per PoolManager) and `ActiveFamilyRunners` replace the `create*Runner` factories and `createFamilyRunners` (Part 4's rule); `CreateFamilyRunnersOptions` is now `FamilyRunnersOptions`; `FamilyRunner` and `FamilyRunners` stay interfaces. No behaviour changed; v4's final checkpoint is a field of each runner where it was one shared list. Eight comments that said what the code says were removed in the files D87 touched. `AlgebraRunner` is type-checked only: the runner's tests use ETH, which has no Algebra venue. **FOUND, NOT FIXED:** (1) functions of several lines inside functions, from D87 and against the same rule: in `cycle.ts` the per-family step callback, on the hot path, with `onProcessed` inside it, and a `forEach`; in `background-tasks.ts` two inline `async` blocks; in `redis/publisher.ts` two `serialize` callbacks. (2) D68's test "takes the head and every family's logs from one read a cycle" fails now and then with one read more in the report than in the audit: `tip-read.ts` counts a read before `pool.use`, and the runtime checks the time budget before it sends, so a stop in between leaves a counted read unsent. It failed 2 times in about 9 runs here and 0 in 4 on the code before, too few to say the rate changed; that path has no gate (D92). (3) `polygon.test.ts` expects 2,000 calls a page on drpc where `polygon.ts` has the 1,000 set for the 2-hour run (D83), red since. Commit `fdb0b73`, whose message names D92 alone | `src/tracker/runner/cycle.ts`, `src/main.ts`, `src/tracker/runner/families/{v2,v3,v4,algebra,index,types}.ts`, `src/tracker/runner/{report,background-tasks}.ts`, `src/tracker/runner/__tests__/{cycle,main}.test.ts` |
| D95 | Quiet chains run the SAME tracker, several chains in one host process, and not a light poller; CHZ is built and ran 30 minutes on a laptop (the user's choices, 2026-12-25). Replaces the open item "Sleepy-chain Light Poller". **The choices:** CHZ, Mantle and KUB; each chain keeps its own `data/<CHAIN>.db` and RPC pool; spreads, quotes and alerts stay in the user's bot, and dex-v3 only publishes state to Redis 6381; only DEXs that hold real liquidity are registered (CHZ: Kayen v3 and v2; Mantle: Agni and Fluxion; KUB: one or two, after a probe); Merchant Moe's Liquidity Book comes last and blocks nothing; KUB's single RPC operator gets a per-chain setting (the user's example: `minHeadOperators: 1`), not a workaround in the head check; Fluxion's wrapped xStocks go in by a manual alias map. **Why not the poller:** `RedisPublisher` takes the state streams, the `pools` rows and the token catalog, so a poller would be a second writer of the `dex:v3` contract; its rule "re-read ticks only when the tick or the liquidity changes" misses a Mint or Burn outside the current range; and `main()` keeps all its state in locals, so several chains fit one process. **Order, each a step of its own:** CHZ, Mantle, the host process, KUB, Liquidity Book. **CHZ, read from the chain before any file was written (head 40,484,075):** the research files disagree, and the chain settled it. The FanX v3 factory `0xfc19…` and the second WCHZ `0x678c…` have NO code. Kayen v2 (factory `0xE291…fdD3`): 515 pairs, its `pairCodeHash()` derives the pairs `getPair` returns, 30 bps, and the last `Sync` equals `getReserves`. Kayen v3 (factory `0x4bC8…bb3C`) is Uniswap-shaped (`poolDeployer()` reverts, a 7-word `slot0`, Uniswap's event topics, tiers 100/500/3000/10000 with spacings 1/10/60/200) BUT ITS POOLS ARE NOT DERIVED BY UNISWAP'S INIT CODE HASH: its own, `0xcb96…ce7e`, is a constant in its quoter, position manager and router and derives both pools tried; the last `Swap` of two pools equals `slot0` and `liquidity` at its block. Deploy blocks by `find-deploy-blocks`: v2 12,098,248, v3 32,422,506. **Endpoints (`rpc-probe`):** rpc.chiliz.com, which the research does not list, serves everything, with 10,000-block log ranges and old state; ankr the same with 1,000-block ranges; publicnode gives heads only (no log filter without an address, no state at a past block); thirdweb refused at one request a second; chiliz.drpc.org is HTTP 404. Blocks are 3 s apart, exactly, over 10,000 blocks. **Registry, from HyperSync (`chiliz.hypersync.xyz`, added to `discover`'s table):** 515 v2 pairs, which is the factory's own count, and 113 v3 pools; all sampled windows matched the RPC, but v3's six held no creation, so they prove little. For the tracked set the factory was asked itself: `getPool` for all 760 (pair, tier) slots of the 20 whitelist tokens returns 26 pools, the registry's 26 rows for those tokens and the 26 the tracker follows. **Tokens:** `tokens.CHZ.json` has WCHZ as hub and 18 targets (17 fan tokens and PEPPER), each read from the chain as 18 decimals with its symbol, which leaves the 0-decimal `*OLD` addresses out; each fan token has a Kayen v3 0.3% pool holding 119k–837k WCHZ. The spec's CITY pool address is wrong (the pool is `0xEBEF…D90B`), and USDT has only a dust pair. **A QUIET CHAIN CANNOT USE D68'S RANGE READ, which corrects what was proposed that day.** With `headSockets: []` the head is the last block WITH A LOG, which holds on Base, where every block has one. On CHZ the cursor stood at one block for 22 cycles (66 s) while the chain made 22 blocks, and a reorg window without a log (3.2 minutes) is an error to that read, so the cycles after it fail until a log comes (read from `tip-read.ts`, not seen: that run was stopped after 3 minutes with 0 failed). `chiliz.ts` therefore sets no `headSockets` and is read as ETH is: the head, its confirmation by a second operator, and that block's logs by hash. **The run (30 minutes, a laptop, no `--publish`):** 590 cycles, 0 failed, no endpoint error, no reorg; 586 of 588 cursor steps were one block; 1,959 requests with the start's catch-up of 88 blocks (rpc.chiliz.com 1,366, ankr 593, publicnode none), and 3 a block once caught up, which is 86,400 a day; the head 1.2 s old on average when taken and 3.7 s at worst; a cycle 0.15 s on average, but for the second, which read the 88 blocks since the run before one by one at the pool's 5 requests a second and took 17.6 s; 157 MB. The newest v2 and v3 checkpoints, read against the chain at their block (40,485,020, canonical before and after): 18 pairs and 26 pools, all 26 eligible pools tracked, no mismatch, band tick by band tick. WEAK: in those 38 minutes the tracked pools had 4 v3 swaps on 3 pools, no v2 change and no Mint or Burn, so the v2 result and the bands' ticks test the snapshot, not the logs. **Tests:** 13 in `chiliz.test.ts` (deploy blocks, both derivations, the endpoint roles, no `headSockets`, the token list) and CHZ in `endpoints.test.ts`. NOT DONE: no run on the VPS and none with `--publish`; the host process; whether the CEX Redis has rows for CHZ (`cex-tokens-probe CHZ`, VPS only); a check of the WHOLE v3 registry by the chain's own logs (`discover CHZ v3 kayen --source=logs --rescan`, about 800 requests), which matters once the token list grows; rpc.chiliz.com and ankr's keyless endpoint have not been asked from the VPS's IP; `checkpoint-conformance.ts` is tied to ETH, so the comparison was a scratch script built from the same functions. OPEN, the user's call: "every 5+ blocks" for quiet chains (2026-12-07) is not a setting today, as the head tracker reads a header per skipped block and the logs go block by block, so a longer poll interval saves little; at 1 request a second on two free endpoints it may not be needed | `src/chains/{chiliz,index}.ts`, `src/pools/{v2,v3}/protocols/kayen/`, `src/pools/{v2,v3}/protocols/registry.ts`, `src/sources/manual/tokens.CHZ.json`, `src/tools/discover.ts`, `src/chains/__tests__/{chiliz,endpoints}.test.ts` |
| D96 | MANTLE is registered and discovered, and CANNOT RUN YET: the runner steps v2 on every chain, and Mantle gets no v2 DEX (D95's step 2, the user's go, 2026-12-25; nothing ran but read-only checks and discovery). **The blocker:** `v2SyncEvents` throws "No v2 protocol is registered for MANTLE", and `tipEvents`, the v2 poller and the v2 stream all call it; `ActiveFamilyRunners` always builds a `V2Runner`, where v3, v4 and algebra are each optional. A test pins it. THE USER'S CALL: make v2 optional in the runner (a step of its own, in code ETH runs), or register a small v2 DEX here against D95's "only DEXs with real liquidity" (Merchant Moe's factory `0x5bEf…BEdEc` had 72 of the 79 `Sync` logs of 3,000 blocks, 231 pairs, NOT verified). KUB may meet the same wall. **Read mode: per block, as CHZ.** Only 125 of 3,000 blocks held a v3 pool log of ANY factory and the longest run without one was 314 blocks (10 minutes), so D68's range read is out; 2 s blocks exactly, over 100,000; 3 requests a block make 129,600 a day. **Agni** (factory `0x2578…2035`, deployer `0xe982…4d03`) is PancakeSwap v3's shape with its own init code hash `0xaf9b…4d9a`: Pancake's four tiers and no other among 29,799 fees; the hash is a constant in its router, quoter and position manager and derives all 32 Agni pools that logged in 20,000 blocks; `slot0` ends in Pancake's uint32 (34% a side); `Swap` has Pancake's topic0 and the last one equals `slot0` and `liquidity` at its block; a `Mint` raised `ticks(lower).liquidityNet` by its amount. Its periphery answers `WMNT()` and reverts on `WETH9()`, and its router is the ORIGINAL SwapRouter, so `agni` spreads `PANCAKESWAP_V3` with `routerKind: "swap-router"`. **Fluxion** (factory `0xF883…737C`) is Uniswap v3's shape WITH Uniswap's hash, three tiers (500, 3000, 10000; no 100, a `poolKeyTable` on the deployment), the original SwapRouter too. Its router, position manager and quoter were found on chain: the factory's creator made them at its next three nonces (Fluxion's docs name the same position manager). The same `Swap` and `Burn` checks passed. Deploy blocks, by `find-deploy-blocks`: Agni 110,692 (2023-07-24, before the move to the OP Stack), Fluxion 87,630,777 (2025-11-17). **Endpoints, in the order a new block reached them (`latest` 4 times a second for 16 s):** publicnode (0.8–0.9 s after the block's timestamp; head and one block's logs by hash, which it serves with topics and no address; no range without an address, no state 10,000 blocks back), tenderly's keyless gateway (0.02–0.13 s; everything but state from before the OP Stack; ranges to 5,000), rpc.mantle.xyz (everything, but 1.2–1.7 s and 241 ms a request). Left out: drpc (every `getLogs` of the probe timed out "on the free plan", and ETH, Polygon and Arbitrum already lean on it, D91); ankr, blastapi, nodies, 1rpc and onfinality failed. `rpc-probe` cannot run here, as it aims at a registered v2 factory: the same `probeEndpoint` was aimed at FusionX's v2 factory by a scratch script; multicalls of 500 ran out of gas on all three, so 250 is a real cap. **Registry, from HyperSync (`mantle.hypersync.xyz`):** 475 Agni and 141 Fluxion pools, none rejected; the sample windows matched but 11 of the 12 held no creation. For the list's tokens the factories were asked themselves: `getPool` for all 760 and 570 (pair, tier) slots returns 75 and 34 pools, the registry's rows exactly; 74 have liquidity in range. **Tokens (`tokens.MANTLE.json`):** hubs WMNT, WETH, USDT0, USDT, USDC, USDe; targets FBTC, mETH, cmETH, BSB, ELSA, USDY, VOOI and seven wrapped xStocks (wHOODx, wCRCLx, wMSTRx, wNVDAx, wTSLAx, wAAPLx, wMETAx); each address is a token of a registered pool, read from the chain with its symbol and decimals, and matches the research's 8-hex prefix where it gives one. **THE WRAPPED xSTOCKS ARE NOT 1:1, against the research:** each is a vault (`asset()` names the raw xStock, e.g. wHOODx → HOODx `0xE138…4015`) and `convertToAssets(1e18)` answered 1.0000 for four of the seven and 1.0018 (wAAPLx), 1.0017 (wMETAx) and 1.0028 (wNVDAx); wSPYx, not listed, is at 1.0072. A spread against the raw token's price needs that rate. Seventeen such wrappers have a Fluxion pool; TWO OTHER "wTSLAx" on Agni answer no `asset()`, and a second token calls itself WMNT: a symbol proves nothing here. The alias map of D95 is therefore the list of wrapped addresses: the manual file has no alias field, and the tracker's `aliasOf` means the native coin, whose tokens selection skips. NOT LISTED, the user's call: COOK (`0x9F0C…b94D`, found by symbol alone), CATI (no pool on these two DEXs), the ten other wrappers (wGOOGLx, wSPYx, wQQQx, wANTx, wSPCXx, wSHEINx, wSKHYx, wJMKEx, wBSPx, wUSPXx), USD1, XAUt, SCOR, KII. **Seen beside them:** FusionX's v3 factory `0x530d…AD71` had 231 of the 406 v3 logs in 3,000 blocks from 15 pools, more than Agni's 140, where the research calls it minor; a Uniswap-shaped factory `0xEECa…2644` had 9. Neither is registered. **Tests:** 16 in `mantle.test.ts` and MANTLE in `endpoints.test.ts`; the list's live check passed. NOT DONE: any run, so no checkpoint was compared with the chain; no endpoint asked from the VPS's IP; whether the CEX Redis has rows for MANTLE; Merchant Moe's Liquidity Book | `src/chains/{mantle,index}.ts`, `src/pools/v3/protocols/{agni,fluxion}/`, `src/pools/v3/protocols/registry.ts`, `src/sources/manual/tokens.MANTLE.json`, `src/tools/discover.ts`, `src/chains/__tests__/{mantle,endpoints}.test.ts` |
| D97 | A chain with no v2 DEX is not stepped for v2, and MANTLE ran 30 minutes on a laptop with its checkpoint equal to the chain (the user's choice of D96's two, 2026-12-25: "make v2 optional in the runner"). Corrects D96's "cannot run yet". **The change:** `stateFamilies` returns `v2`, true when a v2 venue is registered for the chain, and names "v2" in `missing` otherwise; `ActiveFamilyRunners` builds a `V2Runner` only then; `stateStreamScopes` leaves the v2 scope out; `tipEvents` takes `Sync` only then, and THROWS "No protocol is registered for `<chain>`" on an empty list, because viem sends an empty event list as `topics: [[]]`, which geth reads as any topic, so the block read would take every log. v2 still has no opt-out flag: a chain that has a v2 DEX always tracks it. `v2SyncEvents` keeps its own throw. **Side effect:** `stateStreamScopes` also feeds the watcher's expected streams and the connectors probe's checkpoint, which for a v3-only chain now expect no v2 stream; nothing changes for a chain with a v2 DEX (ETH, BSC, Base, Polygon, Arbitrum, Robinhood, CHZ). The Redis replica builds its stream list from what it has seen, so it expects none either. **Tests:** `state-families` (MANTLE; XRP, which has nothing registered, now reports v2 missing too), `tip-events` (no `Sync` on MANTLE; the refusal on XRP), `mantle.test.ts` (the pinned "cannot run" test replaced). NOT TESTED directly: that `ActiveFamilyRunners` holds no v2 runner for MANTLE; the run shows it. **Mantle's run (no `--publish`, 1,800 s, head 105,049,968 at the end):** 109 pools (75 Agni, 34 Fluxion), first snapshot 8.6 s, 859 cycles, the cursor from 105,049,083 to the head (885 blocks in 858 state steps: one a cycle, and the cycle after a failed one took the blocks it had missed) with no lag at the end, no reorg, 2,987 requests (publicnode 1,953: the head and the block's logs; tenderly 943: the confirmation; rpc.mantle.xyz 91), 181 MB. Head age 1.19 s on average, 3.24 s at worst. **26 OF THE 859 CYCLES FAILED AND WERE RETRIED, none lost a block:** each time both confirming endpoints answered that they did not hold the block publicnode had just given (tenderly 57 times in 874 header reads, rpc.mantle.xyz 28 in 70), in clusters. Why tenderly, which saw new blocks first when measured (D96), is behind here was NOT found. `headPollDelayMs` stays 1,000: a later poll would add its delay to every block to spare 3% of them one cycle. A second try of the confirmation inside the cycle would be a head-tracker change, in code ETH runs: not proposed yet. **Checkpoint against the chain** (scratch script built from `checkpoint-conformance.ts`'s functions, as that tool is tied to ETH; checkpoint 105,049,968, 12 blocks behind the head, canonical before and after): 109 pools and 2,801 ticks, no difference; 19 pools had been moved by logs, 144 `Swap` (115 with PancakeSwap's topic, 29 with Uniswap's). NO `Mint` OR `Burn` fell in the window, so tick liquidity moved by logs was not exercised. **Corrects D96 on the multicall cap:** a page of 500 `ticks()` reads was served by tenderly and by rpc.mantle.xyz, so "250 is a real cap" holds for the probe's `getReserves` page only (why that one ran out of gas was not found); the file keeps 250. NOT DONE: a run on the VPS or with `--publish`; a longer run | `src/tracker/runner/{state-families,tip-events}.ts`, `src/tracker/runner/families/index.ts`, `src/tracker/runner/__tests__/{state-families,tip-events}.test.ts`, `src/chains/__tests__/mantle.test.ts` |
| D98 | KUB is registered with KublerX v3 alone and ran 30 minutes and then 2 hours on a laptop without a failed cycle; no log reached the first run, one `Swap` the second, applied and equal to the chain (the user, 2026-12-25: "finish up until we have 3 chains"). `KUB` (chain id 96) is new in `NormalizedChain`. **Three facts about the chain shape everything:** (1) ONE OPERATOR: rpc.kubchain.io, rpc.bitkubchain.io and the two dataseed hosts are all Bitkub's and answer alike; drpc, publicnode and ankr do not serve it, thirdweb rate-limits after ten requests, HyperSync has no host for it, and KUB's docs name no other provider and no archive. (2) THE NODES HOLD STATE FOR ABOUT 890 BLOCKS (45 minutes), a window that moves with the head (bisected four times: 893 to 905 behind), and no old receipts. (3) It is quiet: 32 v3 `Swap` in 24 of 10,000 blocks. **What follows from (2): no v2 DEX can be registered here as the code stands.** v2 discovery and head discovery ask a factory's pair count at a past block (`needsArchive`), which no KUB node answers; `find-deploy-blocks` cannot run either. That keeps out Ponder and Udon, each about as deep as KublerX by the research. v3 discovery reads logs alone and works. JunoSwap v3 and Diamon were not looked at further. **What follows from (1): D95's `minHeadOperators` setting was NOT added, because it would switch nothing.** The per-block path refuses no chain for having one operator (only D68's `tip-read.ts` does, and a quiet chain does not use it): it asks another URL for each head, which here is Bitkub asked twice. `kub.ts` says so. The user's call whether a setting should exist to make that an explicit choice. **KublerX, verified on chain (factory `0xD679…0942`):** Uniswap v3's shape (`poolDeployer()` reverts, a 7-word `slot0`, Uniswap's topics, tiers 100/500/3000/10000 with spacings 1/10/60/200 and no other among 29,799 fees) WITH ITS OWN INIT CODE HASH `0x9546…ef31`, a constant in its router and quoter, which derives both live pools; the router is the original SwapRouter and the quoter QuoterV2, both answering `factory()` and `WETH9()` = KKUB; the last `Swap` of USDT/KKUB equals `slot0` and `liquidity` at its block. NOT CHECKED: a `Mint` or `Burn` against `ticks()`. **`deployBlock` 31,936,260 is the explorer's, not a search:** kubscan gives the creation transaction, the block's body holds it, CREATE(sender, nonce 2) gives the factory, and the factory has no log in the 100,000 blocks before. **`measured` has three values set by hand against the probe, each explained in `kub.ts`:** `archive` false (the probe asks block 1, which is genesis and answers), `recentState` true (the probe asks 1,000 blocks back, outside the window; no multicall takes an endpoint without it), `maxMulticallCalls` 250 (500 `ticks()` reads were answered HTTP 403). The probe misreports any chain that prunes inside 1,000 blocks: NOT FIXED. Ranges are capped at 10,000: from block 0 the operator's proxy cut four of five factories' filters at 6 s. **Registry, by RPC logs:** 627 pages of 10,000 blocks, 1,885 requests in two runs (the first ran out of its budget and the second resumed), 27 pools, none rejected. **Tokens (`tokens.KUB.json`):** hubs KKUB, USDT and USDC.e, no target. Of the 27 pools two hold real liquidity, both at 0.05%: USDT/KKUB (279,558 USDT and 713,437 KKUB) and USDC.e/KKUB (6,309 and 16,287); the deepest of the rest holds 6,327 KKUB against a meme token. The tracker follows the 8 pools of those two pairs. **The run (no `--publish`, 1,800 s):** 594 cycles, none failed, one block a cycle, no lag at the end, 1,895 requests (3.2 a block), head age 1.62 s on average and 3.34 s at worst, first snapshot 1.3 s, 138 MB. The checkpoint 2 blocks behind the head equals the chain for the 8 pools, a thin check (2 ticks in all, as six pools are empty) WHICH PROVES THE SNAPSHOT ONLY: no v3 log of any pool was in those 594 blocks (the two live pools logged 20 times in the 10,000 blocks before, none in three of those hours). **What was shown in its place:** block 38,196,655, which holds the last `Swap` of USDT/KKUB, was read on each host by the tracker's own by-hash read (`createGetLogsByBlockHash`) with the tracker's own filter (`tipEvents("KUB")`): both returned that one `Swap`, decoded, with the tick and liquidity the pool had at that block. So the hosts do serve a block's logs by hash with topics alone; the step that applies a Uniswap-shaped `Swap` is the one Mantle's run exercised on Fluxion (D97). **The 2-hour run that followed (20:56–22:56 UTC, no `--publish`) applied a log on KUB itself:** it restored from the first run's checkpoint, 1,818 cycles, none failed, 6,302 requests, and one `Swap` of USDT/KKUB (block 38,199,866) reached it and was applied; the checkpoint one block behind the head then equals the chain for the 8 pools, that pool among them. Twice both hosts failed one read together (7 timeouts and 1 transient error in all) and the pool's second round answered. The cursor jumped several times by 20 to 97 blocks, which were replayed from logs, and once by 250, past `stateGapThresholdBlocks`, where the family took a new snapshot as designed (cycle 1,068); head age reached 68 s. The pauses were most likely the laptop sleeping, NOT confirmed: the metrics lines count 60 minutes in the first 75 of wall time. **Tests:** 13 in `kub.test.ts`, one of which keeps `stateGapThresholdBlocks + reorgDepth` under the 890 blocks; KUB in `endpoints.test.ts`; the list's live check passed. NOT DONE: a run on the VPS or with `--publish`; any endpoint asked from the VPS's IP; a restart after more than 45 minutes down, which must take a new snapshot and was not tried | `src/types/chains.ts`, `src/chains/{kub,index}.ts`, `src/pools/v3/protocols/kublerx/`, `src/pools/v3/protocols/registry.ts`, `src/sources/manual/tokens.KUB.json`, `src/chains/__tests__/{kub,endpoints}.test.ts` |
| D99 | Quiet chains have a runner of their own, `src/quiet/main.ts <CHAIN> [<CHAIN> ...]`, which runs several chains in one process and reads each every 10 or 15 seconds instead of every block; CHZ, MANTLE and KUB ran in it together on a laptop, publishing to a test Redis, with every checkpoint equal to the chain (the user, 2026-12-26: "separate quiet runner beside main, importing existing building blocks without touching big chains", "per chain poll interval", then "go with the header filter, run the larger check first"). **Why:** the user plans 10 to 20 quiet chains, and D95–D98 ran each as a process of `src/main.ts` at about 3 requests a block. **Nothing the big chains run was edited:** `src/quiet/` is new files only; it imports `HeadTracker`, `BlockLogs`, `TipAnswers`, the families, the publisher and the runtime as they are. `run-chain.ts` is a copy of `src/main.ts`'s wiring, so a change to that wiring has to be made in both. **How a read works (`interval-read.ts`):** every `pollIntervalMs` one head endpoint gives `latest` and the header of every block since the last read, by number, and the blocks must link by parent hash or the endpoint is refused (`behind-head`) and the next one is asked. Each header's `logsBloom` is tested for the tracker's event topics (`bloom.ts`; viem has no helper). Only a block whose bloom holds one has its logs read, by hash. The answers go into D68's `TipAnswers`, so `BlockLogs` serves the cycle's pages from them without a request, and the head goes to `HeadTracker` WITHOUT its header, so another endpoint confirms it as on the per-block path. A gap longer than `reorgDepth` (a restart after downtime) gives the head alone and the tracker's own catch-up reads the range. **The cost, corrected:** the proposal the user first chose said "about 4 requests a read". That was wrong and they were told before choosing: the head journal is contiguous, so every block's header is needed, which makes the floor about one request a block for any reader that leaves `HeadTracker` alone. Measured: 6.1 requests a read of 5 blocks, which is about 35,000 a day for CHZ and for KUB against 86,400 per block, and about 53,000 for MANTLE against 129,600. So 40% of the per-block requests, not a tenth. One process held the three chains in 142 MB, where each per-block process took 136 to 181 MB. **How stale:** state is at most one interval plus the read behind (the head was 2.3 s old on average and 4.2 s at worst when read), and nothing is skipped: every block is judged and every block with a log is applied in order. **The table (`chains.ts`):** CHZ 15 s, MANTLE 10 s, KUB 15 s, each 5 blocks a read. A chain is refused if it sets `headSockets`, if its interval is under one block time or over 20 s (a third of the Redis head's 60 s life), if two intervals of blocks reach `reorgDepth`, or if no `block-logs` endpoint reads logs by hash. A chain is listed only after its blooms were checked. **The bloom check (the "larger check", before anything was built):** on EVERY head endpoint, every block with a log of the tracker's events in a window had to be flagged by its header, and 300 blocks without one were counted for false flags. CHZ 20,000 blocks, 1,323 logs, 3 endpoints; MANTLE 20,000 blocks, 2,316 logs, 3 endpoints (rpc.mantle.xyz 2,315: one block timed out); KUB 200,000 blocks, 947 logs, 2 hosts. No log was hidden and no empty block was flagged. **The audit, because a header that hides a log would lose it silently:** every `auditEvery` reads (about 10 minutes) one range read on a `logs` endpoint covers the blocks judged since the last one; a log in a block that was judged empty throws `BloomMissError`, which is not an `RpcError`, so the run stops. A failed audit read keeps its blocks for the next one (up to 1,000, then counted in `blocksNotAudited`). **The host (`host.ts`):** each chain keeps its own `data/<CHAIN>.db`, RPC pool, request budget and report. A chain that fails is started again after 30 s, doubling to 10 minutes, without touching the others. NOT started again: a chain stopped by a signal or `--once`, and a chain stopped by a bloom miss, which stays down and logs `[quiet] ALERT` until a person looks (its head in Redis then expires and the watcher reports it, if the watcher is given the chain; the process and the other chains go on, so systemd shows nothing). A failed read is retried after 2 s, doubling up to the interval. **A budget that ends one chain ends the host (found in review, after the first runs):** each run counts `--max-seconds` and `--max-requests` from its own start, so after one restart inside the host the chains no longer run out together, and a chain that stopped alone on its budget would have stayed down while the others lived. Now the host gives every run a stop signal; on a budget stop the others end before their next read with their checkpoints saved and the process exits 2, which the unit restarts. **A quiet start restores nothing (found while writing the restart instructions; NOT asked for, the user's to veto):** checkpoints are saved every 20 or 30 blocks and the audit comes every 200 or 300, and which blocks still await an audit is known to the running process alone. So after ANY stop, a deploy or a crash as much as a bloom miss, the newest checkpoints may hold state no audit confirmed, and a restart would have restored one and replayed only what came after; discovery's coverage would have counted a hidden pool creation as read for good. Now every start of a quiet chain removes its saved checkpoints and takes a new snapshot (`tainted-checkpoints.ts`; 8 to 109 pools, a few seconds), and cuts the last 1,200 or 1,300 blocks off discovery's coverage (`tainted-coverage.ts`: the audit's list of 1,000 and one more wait), which discovery then reads again as pages of logs. A bloom miss, where the block is known, cuts the coverage below that block as well. Both files hold their own `DELETE`/`UPDATE` on those tables, since the repositories offer neither and may not be edited here. Seen live on CHZ and MANTLE: 6 and 3 checkpoints removed, 4 coverage ranges cut on each, `snapshotted` at the first cycle, coverage whole again at the confirmation distance. The final checkpoint is still saved at a clean stop, for the checks that compare one with the chain. A chain stopped by a miss stays down only while the process lives: any restart of the service brings it back, from whole state but reading by the same blooms; whether it should start again by itself, or need a flag to come back, is the user's call. **Each audit leaves a line** (`[quiet] <CHAIN> audits: N passed, …`), as the counts were otherwise only in the exit report. **Run 1 (CHZ and KUB, 15 minutes, no `--publish`):** 60 reads each, none failed, 487 and 446 requests with startup, one audit each, both checkpoints equal to the chain. **Run 2 (all three, 15 minutes, `--publish` to a Redis started for it on the laptop's port 6381 and stopped after):** CHZ 60 reads and 490 requests, KUB 60 and 455, MANTLE 90 and 713 (it began with a new snapshot of 109 pools after four hours down). One MANTLE cycle failed, both confirming endpoints behind the head as in D97, and the retry answered. Nothing failed to publish. Read back with the repo's client: CHZ `v2` 18 pools and `v3` 19, MANTLE `v3` 77, KUB `v3` 2, every head usable and moving, token lists of 20, 21 and 4; this is the first publish of a chain with no v2 stream. In the 60 s the reader listened no pool changed, so a fourth run did it longer (CHZ and MANTLE, `--publish`, the reader listening 600 s): CHZ 80 change entries and 1 pool changed, MANTLE 61 entries and 3 pools changed, heads usable throughout, one audit line for each chain, and a SIGTERM with the publisher open exited 143 at once. KUB was left out of that run and has not been seen changing a pool through Redis. Checkpoints against the chain after the run, no mismatch: CHZ v2 18 pairs (1 moved by logs) and v3 26 pools (3 moved by 5 `Swap`), MANTLE 109 pools and 2,801 ticks (1 moved by a `Swap`), KUB 8 pools (no log occurred, so KUB has applied no log through this runner; its blooms were the longest checked). **Stop:** a SIGTERM after 75 s stopped the three, saved their checkpoints and exited 143, the code the tracker's unit counts as success. **The host's restart, live (the real host and the real run, KUB and CHZ, KUB's first run ended after 20 s and handed to the host as a failure):** KUB's second run in the same process restored the checkpoint the first had saved; CHZ's 60-second budget then ended KUB's second run too, 11 s later, and the process exited 2; the signal listeners were back to none. With a 120-second restart wait, a SIGTERM during the wait ended the process in under a second with 143. **A miss, forced live (CHZ and MANTLE in the real host, the bloom test replaced by one that never sees a log):** each chain's first audit, ten minutes in, found a `Swap` in a block judged empty, the error passed through the real cycle and stopped that chain alone, the host said `ALERT <CHAIN> stays down`, and the coverage was cut to end below the block (MANTLE 4 ranges; CHZ's discovery had not reached its block yet). A normal start after it took new snapshots, and both checkpoints equal the chain: MANTLE 109 pools and 2,801 ticks with 4 pools moved by 14 `Swap`, CHZ 18 pairs and 26 pools. **KUB from a database older than its nodes keep state (D98's untried case):** started 52 minutes and 1,045 blocks after its last checkpoint, it removed the 3 saved checkpoints, took its snapshot at the first cycle, discovery read its cut 1,200 blocks again from logs, and the checkpoint 4 blocks behind the head equals the chain for the 8 pools (no log occurred). **Tests:** 40 in `src/quiet/__tests__/` (a real KUB bloom as fixture; reads, reorg, fail-over, long gap, audit pass, miss and retry; the table's refusals; the host's restart and budget rules; the checkpoints removed and the coverage cut, on a migrated database), typecheck clean; the whole suite 1 fail, the Polygon one that was there before. **For the VPS:** `deploy/systemd/dex-v3-quiet.service`, the tracker's unit with the quiet runner's command and `--publish` alone, and a section in `deploy/README.md`; neither is installed anywhere. **Not built, by the user's choice:** an onboarding CLI (not now and likely never), and the logs-first variant that would drop the per-block headers. NOT DONE: anything on the VPS; any endpoint asked from the VPS's IP; the watcher run against a quiet chain (its unit names ETH alone, and its discovery-lag rule was not tried against a head that moves five blocks at a time); a real bloom miss (none has occurred in any check or run); a reorg, a `Mint` or a `Burn` through this runner on a live chain; the flags `--cex-targets`, `--bridge-targets`, `--connectors` and `--bans` on a quiet chain; Merchant Moe's Liquidity Book (phase 2) | `src/quiet/{main,args,host,run-chain,chains,interval-read,bloom,tainted-checkpoints,tainted-coverage}.ts`, `src/quiet/__tests__/`, `deploy/systemd/dex-v3-quiet.service`, `deploy/README.md` |
| D100 | BASE RAN 24 HOURS ON THE NEW VPS (2026-12-24 19:14 to 2026-12-25 19:14 server time), beside ETH, Polygon and Arbitrum, with no failed cycle, no family failure and no stop rule met; it stopped on its time limit (exit 2). SINCE THEN BASE RUNS AS A PERMANENT SERVICE AND THE WATCHER COVERS EVERY CHAIN ON THE BOX (the user, 2026-12-26; the unit's flags, its start time and whether discovery needed a catch-up first are not reported here). Updates D88 and D89. **Before the run:** tenderly is back in Base's list, first in `logs` (the user's OK, 2026-12-24), because the new box's IP is answered where the old one was refused (450 of 450 in the probe). Migration 007 took 23 minutes on both Base files and left the registry at 22.3 GB. Discovery was 1.3 million blocks behind (from 73,427,815) and was caught up from HyperSync for all seven deployments, every sampled window equal, and the three v2 factory counts equal the registry's (Uniswap 3,096,712, SushiSwap 6,204, Aerodrome 30,149). **The run** (a transient unit, `--cex-targets --bridge-targets --bans --publish`, no `--connectors`, 3 GB limit): the snapshot cycle took 108 s (6 min 41 s on the old box) and the next cycle replayed 542 blocks. 42,882 cycles, the family steps 0.17 s on average. After minute 15 about 21 steps took over 5 s, 18 of them in a minute with a sentio timeout, the slowest 9.1 s; end to end 112 cycles (0.26%) took over 5 s. Tip reads: 38,626 confirmed by a socket, 3,563 over HTTP, 137 doubted. Head age 0.63 s on average and 16.2 s at worst as recorded; the head also stood still for 14 to 18 s several times and then jumped about 90 blocks, which the metric does not record, CAUSE NOT FOUND. Published v2 2,043, v3 1,343, v4 2,037; left out as unpriceable 12, 2,631 and 11,356. Own memory 962 MB at its peak, heap 699 MB, no growth. **Endpoints:** sentio is the weak one and was covered every time: 42,998 requests with 1,081 temporary errors, 83 timeouts (about 58 tip reads, 24 multicalls) and 1,360 socket losses; mainnet.base.org 12,234 with 2 behind the head; blockmachine 3,894 and 1 socket loss; tenderly 26, all in the first hour, none refused; Pocket none. No 429 on Base. **D89 is now seen on Base:** `BASE.db-wal` was left at 0 bytes and the registry has none (the old box left 19,376,392 bytes), which is the outcome D89 records for Polygon. **The other chains:** ETH 7,121 cycles, Polygon 43,129 with 2 failed (drpc did not have the block yet), Arbitrum 42,542; no memory limit reached. ETH had 143 HTTP 429 and 142 timeouts in the day, NOT YET COMPARED with the day before, and twice a v4 step failed with "every state endpoint failed" (D91's pattern). **ETH's checkpoints grew slower late in the run, CAUSE NOT SHOWN:** v2, v3 and v4 held the process 183, 319 and 696 ms in the hour before, v4 still 702 ms in hours 6 to 12 with Base running, and 232, 402 and 925 ms in the last hour, every part (copy, encode, rows, commit) slower and the state no larger. The user's arb scanners started on the box on 24 Dec 16:53 and 25 Dec 15:23, but the hour to 15:49 already measured 972 ms. NOT DONE: the reboot test with four chains, the pool-id comparison before the switch, `--connectors` on Base | none (a VPS run) |

### Proposed, awaiting your numbers ("defaults" accepts them)
| # | Item | Proposal |
|---|---|---|
| P5 | mevblocker `maxRequestsPerSecond` | 4 (measured 429s just under 5) — not applied |

### Open (no proposal yet)
- Trust check for tokens (fee-on-transfer, rebasing, frozen): the probe's simulated `transfer` from a holding pool found the frozen token of D58. The tracker tracks; until a check exists, the bot judges, and bans what it finds through D65's list. Its verdict joins D64's token table as an optional field.
- Which endpoints other chains use for head triggers (WSS/flashblocks) — after ETH.
- RPC head + events latency (deferred until VPS soak data is in): wake `runtime.wait()` on `SocketFeed` `newHeads` (with a `minPollIntervalMs` throttle + short debounce so HTTP `block-logs` stays in phase with block production and maximizes `confirmedBySocket`), and either enable `headSockets`+`TipRead` on ETH/BSC or parallelize head confirmation with `eth_getLogs`.
- Quiet chains (D95, which replaced the "Sleepy-chain Light Poller" proposed here: the same tracker in one host process, no second pipeline). CHZ (D95), Mantle (D96, D97) and KUB (D98) are built, and since D99 they run together in the quiet runner (`src/quiet/main.ts`), one process, each read every 10 or 15 seconds; on a laptop only, with `--publish` to a test Redis. Next, each a step of its own: the three on the VPS (the unit `dex-v3-quiet` installed, the three databases copied there, the endpoints asked from its IP, a soak, the watcher given the three chains); then Merchant Moe's Liquidity Book, a new family, phase 2 by the user's word. No onboarding CLI (the user, 2026-12-26: not now and likely never). The user's calls from the runs: KUB's v2 DEXs (Ponder, Udon), which need v2 discovery to do without a past-block pair count; JunoSwap v3 on KUB; whether a one-operator chain should have to say so in its config (D98); a second try of the head's confirmation inside a cycle (D97: 3% of Mantle's cycles were retried); the probe's state tests on a chain that prunes inside 1,000 blocks. Decided in D99: quiet chains are read every few blocks by a runner of their own, with no change to the head tracker; what it still costs is one header a block, and the variant that drops those (logs first, headers only for blocks with logs) was set aside by the user. Not decided: the non-EVM quiet chains (ADA, XLM, TON, SUI, APTOS), which the replaced proposal gave thin pollers of their own. Kept from that proposal: its other candidate chains (Morph, Linea, Ronin, Worldchain, zkSync), and its idea for v4 discovery on a chain with few tokens, `Initialize` logs filtered by token (`topics: [INIT, null, tokens, tokens]`, with `address(0)` for native) instead of the whole history.

---

## Part 4 — Working rules
- No git commits or pushes; the user commits.
- No sub-agents.
- One approval per step. A step is a whole feature with its offline tests, proposed as problem →
  change → files → side effects before its first edit; the approval covers that step only. Inside a
  step, still stop for a new decision and for anything in the next rule.
- Ask before side effects: installs, migrations, live RPC/subgraph/HTTP, writes under `data/`, edits
  to chain files.
- Never open `.env`; never leak the subgraph URL or key.
- viem actions only; no hand-rolled JSON-RPC, hex or log decoding.
- Reuse `core/` math; reusable code, never a second way of doing the same thing. Helpers that belong
  together live in one file, and once a helper exists every site calls it: no inline copy beside it,
  no wrapper that forwards to it under another name.
- Large modules become folders, re-exported from `index.ts`.
- No helper functions defined inside other functions. Stateless logic is plain top-level functions
  with explicit arguments, one per file. Something that owns mutable state is a class (private
  fields, methods), not a `createX` factory returning closures. Callbacks only where the callee must
  run the code inside its own scope (`pool.use` failover, `poller.admit` held cursor,
  `db.transaction`) and for one-line array/predicate lambdas; no factory or function parameter whose
  only job is to carry dependencies. Existing Phase 3 factories change when next touched, not in a
  rewrite.
- No generators (`function*`, `async *`, `yield*`). A reader returns one page per call; the caller
  writes the loop (`let next = from; while (next <= to) { const page = await x.page(…); …; next = page.to + 1n; }`).
- Comments only for WHY and traps; none on self-explanatory fields.
- Chain identity = `NormalizedChain` + viem `Address`.
- Do not edit the user's chain files (`bsc.ts`, `base.ts`, `robinhood.ts`).
- Leave v3 test/typecheck failures alone until v3 work.
- Live tests gated by `TRACKER_LIVE=1`, run with `./` path prefix and `bun --no-env-file`.
