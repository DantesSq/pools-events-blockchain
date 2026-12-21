# Tracker: Phase 3

Phase 3 implementation and validation are complete. On 2026-09-21, checkpoint migration 002
was applied to ETH.db and one approved discovery cycle completed. V4 production discovery
remains Uniswap-only. The optional global v4 census is implemented and tested, but its
production migration and full scan were declined. See `data/phase3-completion.ETH.2026-09-21.json`
for counts, coverage, migration status and validation evidence.

Log data comes through `LogSource.page(request)`, one page per call; the caller loops from the
previous page's `to + 1` (readers use no generators). `RangeLogSource` reads adaptive ranges
(`getLogsPage`); `JournalLogSource` reads the same way for catch-up and, with
`getLogs.tipByBlockHash` (ETH: on), one `getLogs({ blockHash })` per block for every block whose
hash the head journal holds. A hash query answers for exactly that block or fails loudly; a
range query near the head can be answered by a lagging or forked backend with an empty page.
The F7 run (`data/f7-tip-mode.*`) measured both modes for 150 blocks: no silent losses either
way, and hash mode costs one request per block where the paired range check costs two.
State streams read every journaled block by hash. Discovery, 32 blocks behind the head, sets
`maxBlocksByHash: 2`: a cycle's one or two new blocks go by hash, a longer catch-up by one range page.
Discovery takes one page a run and a page read by hash is one block, so after a cycle with two new
blocks it trails its pin by a block until a longer span goes by range; with a head polled on the
slots that can last for good (seen on the VPS, 2026-12-08). The tip read starts from its coverage (D53).
The runner's readers share one read per block (D55, `logs/block-logs.ts`): the first reader of a
journaled block reads it by topic alone with every event any reader has asked for, each reader gets
what its own filter would, and the copy is kept while the journal holds the block. So the state
streams, the tip and discovery, whose pin was the head 32 blocks earlier, cost one `getLogs` per
block together, and discovery trailing its pin costs nothing more. After a start, a reader's first
request with events the copies lack reads the block again with them added. Range pages stay each
reader's own. A page read by hash needs no further check. A range page is pinned to block numbers, so the state
poller re-reads its end header and the head before applying it. When no endpoint knows a journaled
hash (the block was orphaned after the head poll, or has not reached them), the page fails as
`head-moved` and the poller retries after the next head poll.

A chain with `headSockets` (D68, none yet) reads no block on its own. `logs/tip-read.ts` asks once a
cycle for every reader's events from the last finished block to `latest`; `logs/tip-answers.ts` keeps
the answers while the journal holds their last block, and `BlockLogs.held` gives a reader all the
blocks they cover as one page. The headers come from the sockets (`logs/socket-feed.ts`), and over
HTTP only for those nobody pushed, so the same path runs without any socket.

Header questions go to the head journal first (`logs/canonical.ts`: `canonicalHeader`, `checkPin`).
The journal is the chain as the cycle's head poll verified it; a reorg after that poll is handled by
the next cycle, through a rollback. The network is asked for a height the journal does not hold, and
for what is pinned to a block number: a range page, a snapshot batch, a restored checkpoint.
A timer triggers polling. A header subscription supplies headers only: it neither supplies logs nor
advances processing on its own.

## Responsibilities

- `providers/`: viem clients, measured endpoint capabilities, rate limits and failover.
- `logs/`: adaptive ranges and the bounded canonical-header journal.
- `discovery/`: registered-deployment creation decoders, resumable registry discovery (`discover`)
  and head discovery for the runner (`discovery/head.ts`).
- `census/`: creation candidates from all emitters, stored separately per chain; the `census.ts`
  tool's alone, the runner does not use it.
- `state/`: page validation, atomic state application, memory-only undo, freshness and checkpoints.
- `whitelist/`: the effective token set, merged from the `TokenSource`s in `src/sources/`
  (manual lists `src/sources/manual/tokens.<CHAIN>.json`; `cex/`, the CEX project's exchanges over
  Redis; `binance/` for test runs only; bridge lists later) with roles and guards.
- `tokens/`: decimals and symbol of every whitelisted token, read from the token once and kept in
  the `tokens` table.
- `v2/`: the v2 family: `Sync` state, reserve snapshots, pair selection, the fees a factory sets per
  pool (`fees/`), and the workflow that runs them once per head update.
- `v4/`: PoolManager state kept from `Swap`, `ModifyLiquidity` and `ProtocolFeeUpdated` logs, with
  a tick band per pool; the StateView snapshot reader, the band rule, pool selection, and the
  workflow that runs them once per head update. It runs unless `--no-v4`.
- `v3/`: v3 pool state kept from each pool's own `Swap`, `Mint` and `Burn` logs, with a tick band
  per pool read from the pool contract; it runs unless `--no-v3`.
- `src/redis/` (beside this folder): the `dex:v3` contract, and the publisher that keeps Redis equal
  to the state streams with `--publish`.
- `metrics/`: per-stream counters and a JSON line every 60 seconds.
- `runner/`: discovery cycles, head observations, request/time budgets and shutdown.

The runner owns writes to `data/<CHAIN>.db`; `data/<CHAIN>.census.db` belongs to `census.ts`.
A chain with `separateRegistry` (D82) keeps its registry, every pool with discovery's coverage and
pins, in `data/<CHAIN>.registry.db`, which `discover`, `reconcile-v2`, head discovery, the connector
search and the watcher use; `data/<CHAIN>.db` keeps the whitelist, tokens, bans, checkpoints and a
copy of the pools the runner follows. The runner holds both files' locks (`db/chain-files.ts`) and
refuses to start if the registry's file is missing. `db/paths.ts` names both.
One process at a time writes `data/<CHAIN>.db`: the runner, `discover` and `reconcile-v2` each hold
`data/<CHAIN>.db.lock` (the registry's file's lock on a chain with `separateRegistry`) while they run
(`db/writer-lock.ts`). One started meanwhile stops before any
request: the runner and `discover` with exit code 2 and a report, `reconcile-v2` with exit code 1.
A stopping runner deletes every checkpoint at or after its own block, so a second one would undo the
first's. A paused process (Ctrl+Z) keeps the lock; the OS frees it when the process ends, `kill -9`
included. Readers do not take it.

## Durable positions and recovery

Discovery coverage records scanned creation ranges. State recovery instead uses a complete
checkpoint at block N, including N's hash and the exact set of tracked pool states and statuses.
The processing cursor and undo journal are memory-only.

A state stream is one log query. v2's `Sync` is read once for the whole chain, so its stream is
`v2`; a v4 stream is its PoolManager address. One head tracker per chain serves discovery and
every stream: each cycle starts with one poll, and the same update goes to each poller. On a chain
with slots, the polls repeated while a block is late start no cycle (D51).

Pools join a running stream through `poller.admit(read)`: the poller holds its cursor, `read`
takes snapshots pinned to exactly that block (multicall, in pages), and the batch is admitted.
`evict` removes pools; `markResyncing` flags state that is no longer trusted. Each tracked pool
is `synced`, `resyncing` (awaiting a new snapshot; a rollback below its admit block does this)
or `stale` (the whole stream is behind or in recovery). Untracked registry pools have no status.
Each step selects its pools again, but reads the registry only when the whitelist's tokens
changed or a pool was added (`state/registry-pools.ts`, D52). The first read walks every pool of
the family; after it a change reads what moved (D82): the pools of the tokens newly listed, through
the token indexes, and the rows added since. A new token on more than 100,000 pools has the family
walked again. On a chain with `separateRegistry` the tracker's file keeps a copy of the pools it
follows and what that copy covers (`db/repositories/registry-copies.ts`), saved with each step that
changes it, so even a start reads the copy and only what changed since; the first start walks and
fills it. v4 and v3 plan their repairs on the held states themselves (`stream.states()`), not a copy.
Selection also offers the pools `TipPools` holds (`discovery/tip-pools.ts`, D53): created after
discovery's pin, read at the head after each discovery run, kept in memory until discovery commits
them, and offered no more once their block leaves the head journal. A new pool between listed tokens
thus joins its stream on the next step, by the same snapshot at the cursor; the Redis publisher
takes its facts from the tip until the registry holds it.

Saving a checkpoint atomically writes its batch header and all pool rows. An empty pool set
still gets a header. Retain the newest three versions per chain/family/stream.
After a restart, select the newest checkpoint whose hash remains canonical and replay N+1 onward.
An RPC failure is not evidence of an orphan; corrupt canonical checkpoints fail restoration.
When no checkpoint is usable, the caller must obtain a new pinned snapshot.

Migration 004 indexes pools by factory and creation block for head discovery's checks (D52).
Migration 003 keys checkpoints by stream and stores each pool's status. The v2 workflow
(`v2/workflow/`) saves one after every snapshot, every `checkpointIntervalBlocks` (ETH: 25), and at
once when a rollback removes the last saved block. The v4 workflow (`v4/workflow/`) saves on the
same schedule.

## Discovery and census

The runner discovers pools with `HeadDiscovery` (D41). One `run()` per cycle covers every
deployment the protocol registries list for the chain, whatever its family, in one `getLogs`:
every factory and PoolManager address, every distinct creation event. Each deployment's coverage
end decides its place:

- at or past the pin: `up-to-date`, nothing read;
- more than `discoveryMaxLagBlocks` behind the pin (per chain; ETH 10,000): `waiting`, nothing read,
  and the runner's cycle line names it. Catch it up with `discover`;
- otherwise read: those at the newest common end (the tip group) in one page, those behind them
  (the catch-up group) in one more page read side by side, one page per group per cycle.

Each deployment commits its part of the page on its own: records, both coverage streams and, for
v2, the check that the `PairCreated` counts run without a gap up to the registry's count to the
page's end. A factory's own count at the page's end (`allPairsLength`, or a Solidly factory's
`allPoolsLength`) must equal that count too; it is read
once 128 blocks have passed since it last matched, so at start and after a failed check on every
cycle until it matches (D54). A rejected log or a failed check withholds only
that deployment (`incomplete`, read again next cycle); the others commit and the runner goes on.
An endpoint error fails the cycle and it is tried again (D39). A deployment with no coverage
counts as covered to the block before its deploy block, so one deployed within the lag needs no
backfill.

V2 census stores factory, pair, token0, token1 and the creation position (block, log index),
plus scanned ranges. It finds factories nobody registered; it no longer feeds the registry.
`importV2Census` (projecting a completed census into a registered factory) is kept but has no
caller since D41. Rows collected before positions were stored are undated until
`census.ts <CHAIN> v2 --redate` re-reads the chain. Unknown factories stay in the census; coverage
and parseable events do not verify their deployments.

V4 census separately stores
manager, PoolId, currencies, fee, tick spacing, hooks and derived hook metadata. Both reuse the
same Initialize decoder and core PoolId derivation, verifying the ID against `topics[1]`.
Neither census stores raw logs; the v4 census stores no creation position yet. Chain identity
comes from its database file.
The census lower bound is the earliest registered deployment of that family; it does not claim
to include unknown emitters predating that block.

The first valid unknown-emitter candidate wins. Repeated/conflicting claims are skipped and
logged. Invalid known-emitter events and page-integrity failures leave the page uncovered.
An interrupted scan resumes gaps at its parked pin; a changed pin stops for investigation.

## Commands

These commands perform live RPC calls and write databases. A new database is initialised on
startup; one that already holds data refuses to start while migrations are pending. Back up
the file, then pass `--migrate` (runner, `discover`, `census`) to apply them.
All commands avoid automatic `.env` loading.

```sh
bun --no-env-file src/main.ts ETH --once --max-requests=200 --max-seconds=120
bun --no-env-file src/main.ts ETH --discovery-only --once --max-requests=120 --max-seconds=120
bun --no-env-file src/main.ts ETH --binance-targets --max-requests=2000 --max-seconds=900
bun --no-env-file src/main.ts ETH --cex-targets --max-requests=6000 --max-seconds=3600
bun --no-env-file src/main.ts ETH --cex-targets --publish --max-requests=6000 --max-seconds=3600
bun --no-env-file src/main.ts ETH --cex-targets --connectors --publish --max-requests=6000 --max-seconds=3600
bun --no-env-file src/main.ts ETH --cex-targets --connectors --bans --publish --max-requests=6000 --max-seconds=3600
bun --no-env-file src/main.ts ETH --cex-targets --bridge-targets --connectors --bans --publish --max-requests=6000 --max-seconds=3600
bun --no-env-file src/tools/cex-tokens-probe.ts ETH
bun --no-env-file src/tools/connectors-probe/main.ts ETH --db=<copy of the database> --save=<prices file>
bun --no-env-file src/tools/census.ts ETH v4 --max-requests=1800 --max-seconds=900
bun --no-env-file src/tools/discover.ts ETH v3 uniswap --max-requests=5000 --max-seconds=3600
bun --no-env-file src/tools/discover.ts ETH v3 sushiswap --max-requests=5000 --max-seconds=3600
bun --no-env-file src/tools/discover.ts ETH v3 pancakeswap --max-requests=5000 --max-seconds=3600
bun --no-env-file src/tools/discover.ts ETH v2 uniswap --source=logs --max-requests=300 --max-seconds=600
```

`discover` catches up one deployment the runner reports as `waiting`. v3 has no subgraph, so it
reads `PoolCreated` logs; a deployment that declares one needs `--source=logs` for a log catch-up.
`--max-range=<blocks>` replaces the chain's `getLogs.maxRange` for this run's log pages: Base's is
500, sized for every family's events at once, while one factory's creation events come 10,000
blocks at a time. An endpoint's measured range for an address filter still caps each page.

`--source=hypersync` is for a long history (D73): the same log scan, with its pages read from
Envio's HyperSync, which answers with about a thousand creation logs at a time however many blocks
they span. It needs a free API token in `ENVIO_TOKEN` (kept in `.es.env`, so the command starts
with `bun --env-file=.es.env`) and serves 15 answers a minute. The chain still decides: every v2
page is held to the factory's count, and six sampled windows are compared with logs read over RPC,
so give those windows their range with `--max-range`. Its pages earn no log coverage: a later
`--source=logs --rescan` reads every block from the chain's endpoints, which is the repair when a
sampled window disagrees.

```sh
bun --env-file=.es.env src/tools/discover.ts BASE v3 uniswap --source=hypersync --max-range=10000 --max-requests=8000 --max-seconds=14400
```

`--scan-file=<path>` loads a deployment's pools from a scan another tool already made (D77): a
SQLite file with `pools`, `coverage` and `segments` tables, opened read-only. It is a source of its
own, so it takes no `--source` and no `--rescan`. Rows are found by factory and family, whatever
the scan calls the protocol, and each passes the checks a creation log does (CREATE2 for v2 and v3,
the tier's tick spacing, the pool id of the key for v4); a rejected row stops the run. The run pins
the block the scan reached, never the head, and refuses a file whose segments were not all read.
Like HyperSync's, its pages earn no log coverage, a v2 import is held to the factory's count at the
pin (which needs an endpoint with state that old), and six sampled windows are compared with logs
read over RPC. A `--source=logs` run afterwards reads only the blocks since the scan.

```sh
bun --no-env-file src/tools/discover.ts POLYGON v4 uniswap --scan-file=POLYGON.db --max-range=10000 --max-requests=90 --max-seconds=600
```

On a chain that sets `stateHistoryFromBlock` (ARBITRUM, D80), a v2 factory older than that block has
its windows start one block after it, and the run prints the blocks no window covers: those pairs
rest on the count at the pin alone.

Polygon's six imports of 2026-12-20 took 34 requests for a v3 or v4 run and 46 for a v2 run (D78).
`--migrate` creates the registry on a chain's first run. Those runs gave the file as
`'--scan-file=file:/abs/path/POLYGON.db?immutable=1'`, quoted for the shell: the bare path above was
refused on that laptop ("unable to open database file", cause not found) and is untried elsewhere.

`--cex-targets` adds, as targets, every token an exchange of the CEX project lists with a contract
on this chain, whatever its deposits' state (D45). They are read from that project's Redis on the
same machine (`cex:v2:chain:*`, `CEX_REDIS_URL`, by default `redis://127.0.0.1:6379`), before the
first step and then every 10 minutes, with `SCAN` and `MGET` only. A bad address is skipped, and the
venues that project closed are left out by name, since their keys stay forever. When the first read
fails or answers nothing, the runner starts with the tokens stored before, and with none stored it
stops. It may not be combined with `--binance-targets`. `cex-tokens-probe.ts` prints what that Redis
holds per venue and how many pools it would track; it writes nothing.

`--bridge-targets` adds, as targets, every token the bridges of that project carry on this chain,
whether or not an exchange lists it there (D67). `bridges.service` keeps them as one value,
`bridges:v1:tokens:<CHAIN>`, in the same Redis (`CEX_REDIS_URL`); it is read with one `GET` before
the first step and then every 10 minutes. A missing key or a list of another version, chain or shape
changes nothing, so the tokens stored before stay; a bad address is skipped and counted in the log.
With none stored the runner warns and goes on without them. It works with and without the other
target flags.

`--binance-targets` is for test runs without that Redis. It adds every token Binance lists with a contract on this
chain as a target (about 400 on ETH), so the runner tracks far more pairs than the manual list
gives. It adds live calls outside the request budget: a GET of Binance's public coin list (about
2 MB, no key), twice at start (before the first step, then the background timer's first tick) and
then hourly. If that list cannot be read, the runner logs a warning and goes on with the tokens it
has. Without the flag the source is not enabled, and rows it stored on an earlier run are ignored.

`--connectors` adds, as connectors, every token neither listed nor denied that has a pool the
tracking rule would admit with a target and one with a hub (D59), so its routes' pools are tracked;
a connector never makes another, and nothing about depth or trust is judged. They are worked out
from the registry alone, with no request: after the other lists before the first step, then every
10 minutes. Each refresh holds the runner for about a second on ETH (1.1 s on the laptop,
2026-12-09: 2,539 connectors, 60,497 pools tracked with them against 42,156 without). On a chain
that sets `connectorMaxPoolsPerToken` (Base: 100,000, D81) a token on more pools than that is not
searched and never becomes a connector; the source names those it left out. That cap does not make
Base's search short: on its 13 GB registry a list of 600 tokens picked by pool count took one to two
minutes on a laptop, for a reason not yet found (D81). A connector
whose target leaves goes after both grace periods, up to 48 hours. The connectors probe
(`tools/connectors-probe/`, D58) measures how deep their routes are at one block; it reads untracked
pools live, paced, and saves as it goes.

`--bans` reads the ban list (D65): one value a consumer keeps at `dex:v3:bans:<CHAIN>` in the dex
Redis (`DEX_V3_REDIS_URL`), with the tokens whose every transfer reverts and the pools one of whose
tokens refuses the pool's address. Nobody can trade those, whoever sends, and no pool record shows
it. `src/redis/contract.ts` gives the format and `parseBanList`, which says why a list is refused.
- It is read before the first step and then every minute, over a connection of its own. The list is
  trusted: nothing is checked against the chain.
- A banned token is denied like one of the manual list, so it has no pools, makes no connector and
  leaves the token table. A ban on a hub is ignored, with a warning: only the manual list can deny a
  quote asset.
- A banned pool is not tracked: a tracked one is evicted at the next step and leaves Redis in that
  step's `removed`, and it is no link for a connector. Pool bans are stored (`pool_bans`, migration
  005) and held in memory for selection.
- Leaving a ban out of the next list lifts it at that read; empty arrays lift them all. A missing or
  refused list changes nothing, so the stored bans hold through a restart of Redis or the tracker.
- Without the flag the stored bans are ignored, as any source's rows are.

The full mode tracks v2, v4 and v3 (D44). `--no-v4` and `--no-v3` leave a family out; a family the
chain registers no deployment of is left out with one log line (`no v4 deployment is registered,
not tracked`), so the same command runs on every chain.

v4: one stream per PoolManager of the chain, stepped after v2 on the same head update. It holds every registry pool whose both tokens are whitelisted, whose fee is under 50% (D60, as in v3), and whose hooks, if any, never touch the swap or only run beside it (class 0 or 1, D61; the record carries `hooks`, since such a hook may still refuse a swap),
each with a tick band around its price. It saves checkpoints on v2's schedule, so a start restores
the newest canonical one and replays the logs after it; with none, it reads a snapshot of those
pools at head. A gap of up to 3,000 blocks (`V4_REPLAY_LIMIT_BLOCKS`, about 10 hours) is replayed,
a longer one read again as a snapshot; v2 and v3 snapshot past `stateGapThresholdBlocks` (D47). After that it costs one more log read per block, plus a re-read of a pool whose
price has left its band. The report lists its last step under `lastV4Steps` and its last saves
under `finalV4Checkpoints`.

v3: one stream for every v3 fork of the chain (D42), stepped after v4 on the same head update. It holds every registry pool of a registered factory whose both tokens are
whitelisted and whose protocol's fee cannot move (Uniswap, SushiSwap and PancakeSwap on ETH, D62–D63), each with a tick band read from
the pool contract itself. Its logs are one query by topic; a log of a pool it does not hold is
dropped undecoded. Checkpoints follow v2's schedule; a gap longer than `stateGapThresholdBlocks` is
read again as a snapshot. The report lists its last step under `lastV3Step` and its last save
under `finalV3Checkpoint`. A v3 pool created but never initialized is held out and read again only
when a checkpoint is due (D43).

A live check on 2026-10-13 (`v4/__tests__/v4-conformance.live.test.ts`, the workflow in a test
process, Binance's tokens as targets) tracked 11,439 pools: the snapshot took 441 requests and
100 s, 73 blocks were followed, every pool then equalled StateView band tick by band tick, and 20
swaps simulated over tracked bands equalled V4Quoter to the wei. On 2026-10-14
(`runner/__tests__/runner-conformance.live.test.ts`) the runner with `--v4 --binance-targets`
snapshotted 1,071 v2 pairs and 12,373 v4 pools (659 requests, 162 s); a restart restored both
checkpoints and followed 87 blocks at 7.07 requests per block, after which every pair equalled
`getReserves` and every pool equalled StateView. A v4 checkpoint of those pools is 2.8 MB. v3 was
checked the same way on 2026-11-14 (`v3/__tests__/v3-conformance.live.test.ts`: 1,737 pools equal
their contracts, walks equal QuoterV2) and with v2 and v4 in the runner on 2026-11-16. A soak of
all three on the real database (2026-11-16, 1.5 h) ended with every checkpoint equal to the chain
(`runner/__tests__/soak-conformance.live.test.ts`), after which they became the default.

Token metadata: at the end of a cycle, after the state steps, the runner reads `decimals` and `symbol`
of the whitelisted tokens it does not know, 128 per request, and stores each request's tokens before
the next. A contract without the function may burn all the gas of the request, so a request that
fails as a whole is split, a token that fails beside others is asked again alone, and only one that
fails alone is unreadable; it is asked again at the next start. An old token's `bytes32` symbol is
read too, and a token without a symbol is kept. The native currency takes its wrapped token's. A
failed request fails the cycle, as any other does. The report lists the counts under `tokens`.

Redis output (D46): with `--publish` each family is written to the Redis at `DEX_V3_REDIS_URL` (by
default `redis://127.0.0.1:6381`, the tracker's own; `DEX_REDIS_URL` is the old plane's) right after
its step, when that step read up to the head; a restored or just snapshotted stream waits for its next
such step, so `--once` publishes nothing. `src/redis/contract.ts` says what is written and how to read
it; it imports nothing, so a consumer copies it.
- Only a pool that can be priced has a record: `synced`, with liquidity, of a known fee, and with both
  tokens' decimals known. The others stay tracked and get one when that changes.
- A pool whose fee the factory sets per pool (Aerodrome's v2 on Base, D71) is written as family
  `solidly`, in the `v2` stream, with its curve (`stable`) and `feeBps`. The v2 workflow reads
  `factory.getFee(pool, stable)` for all of them once a minute (`src/tracker/v2/fees/factory-fees.ts`),
  and for a new pool in the step that first reads it; no fee log is followed. A changed fee rewrites
  the record with no `Sync`; a pool whose fee could not be read has no record until it is. A failed
  read keeps the last fees and does not fail the step. A chain without such a protocol sends nothing.
- What changed is found by comparing the held states with the ones last written: an unchanged pool is
  the same object (`stream.states()`). With 18,466 pools and a local Redis, a step in which nothing
  changed cost about 2 ms for all three families.
- A step's records, its entry in the changes stream and its head record are one transaction. A first
  publish or a replaced stream takes several, of up to 500 records, with the head in the last.
- One connection is one epoch. After any error the connection is closed and the runner goes on; at
  most every 10 s it tries again, with a new epoch that clears what was there and writes everything.
- A second publisher for the same chain takes over, and the first stops publishing for good.
- A clean stop withdraws the heads; after a crash they expire in 60 s.
- The token table (D64) is the effective whitelist: each token's role, `stablecoin`, and on address(0)
  the wrapped token it stands for. The runner hands it to the publisher once per cycle, and the next
  publish writes it when it differs by value, as one value with its marker in one transaction, before
  the epoch's first head and again under a new epoch. Nothing is written from the whitelist's timers:
  the connection's transactions would interleave.
- Metrics: streams `redis:<stream>` with `publish` (ms of one write) and `block-age` (from the block's
  own time to its write). The report lists epoch, failures, records and the token table's `rev` and
  count under `published`.
- The watcher (`src/watcher/`, D56) reads these head records and discovery's coverage from outside,
  and alerts to Telegram when a stream goes quiet or stuck, or discovery stops, for 2 minutes
  (`deploy/README.md`).

The client, `src/redis/client/index.ts`, is what a consumer imports, by path from a checkout of this
repository, so it is always the version the tracker beside it runs (the user's choice, 2026-12-09). It
exports the contract, `DexV3Replica` and `quoteExactInput`. Everything it reaches, 13 files of
`src/redis/` and `src/pools/v{2,3,4}/core/`, imports only relative paths: no viem, nothing of Bun or
Node, no `@/` alias, which `src/redis/__tests__/client-closure.test.ts` holds to.
- It runs as TypeScript source on Bun, or on Node 17+ through tsx. A consumer that type-checks it
  needs `moduleResolution` `bundler`, since the imports have no file extensions, and a runtime's
  globals (`structuredClone`).
- It only reads Redis. It takes Redis as one `send(command, args)` function: Bun's `client.send`, or
  ioredis's `(name, args) => redis.call(name, ...args)`, over RESP2 or RESP3 (ioredis 6's default,
  which answers `XREAD` as one flat list). An `XREAD` reply of any other shape fails `update()` rather
  than read as "nothing new". Give it a connection of its own, since `XREAD BLOCK` holds the connection
  while it waits.

  ```ts
  import { RedisClient } from "bun";
  import { DexV3Replica, quoteExactInput } from "/root/pools-events-blockchain/src/redis/client";

  const redis = new RedisClient("redis://127.0.0.1:6381");
  const replica = new DexV3Replica((command, args) => redis.send(command, args), "ETH");
  while (true) {
    await replica.update();
    for (const stream of replica.streamIds()) {
      if (!replica.usable(stream)) continue;
      for (const pool of replica.pools(stream).values()) quoteExactInput(pool, pool.token0.address, 10n ** 18n);
    }
  }
  ```

`DexV3Replica` reads everything in the contract's order, then follows the changes
stream one entry at a time; it reads everything again on a `reset`, a new epoch or a missing `seq`,
and reads the heads again after each wait of at most `blockMs`. `update()` also returns `changed`:
each stream an applied step moved, with the pools those steps changed or removed, so a caller
recomputes only what they touch; after `reloaded`, any pool may have changed. A stream is `usable` while its head
stood at the last read, names the epoch and is younger than 60 s. `quoteExactInput(record, tokenIn,
amountIn)` gives the pool's own answer to the wei, or `beyond-band` when the swap would leave the
band: the v3 and v4 walks take the band as their `window`, so a pool whose liquidity has no
initialized tick inside its band (a full-range position) is quoted too. `tokens()` is the token
table by lowercase address, as pool records name tokens: read with everything else, and again when
its marker, read with the heads, names another `rev`; each new read is another map, so a caller that
derives its hubs from it can tell when to derive them again. It is empty while the epoch has none, or
when the table cannot be read, and for up to one cycle after the whitelist changed a pool may name a
token it does not list yet, or no longer lists.

Contract reads at a block go through `providers/multicall.ts`: one `eth_call` per page, sized by
the endpoint's measured `maxMulticallCalls` (256 when unmeasured). A refused request is the
endpoint's failure and the page is read from another endpoint; only a call the contract itself
fails is reported as a failed pool. Every request is given up after 5 s, not the transport's 20 s:
no slower state page ever answered when measured, and a head or log request that answers late (7–32
s when measured) is answered sooner by another endpoint (D48, D50). State reads take turns among the
endpoints with no failure in the last 10 minutes; those with failures follow, fewest first, so one
that often fails, but never three times in a row, stops being asked without being cooled down (D49).
When only one endpoint is clean it still takes every page. Head and logs keep the config's order,
set from measured latency (D50). One block's logs by its hash have their own role, `block-logs`, as the
endpoint that is fastest at the tip is not the one with the long ranges (D66). A request that failed
on every endpoint, one of them by a timeout, 429 or transient error, waits for the first cooldown to
end (at most 30 s) and tries them all once more before the error reaches the caller; a block no
endpoint has, or a page every endpoint answers wrongly, goes straight back (D49).

Each runner cycle takes one head observation and hands it, unless `--discovery-only`, to the state
workflows and then, when the head moved, to discovery, so discovery delays no publish (D51). The
cycle's reads are the head (the block and its confirmation on a second endpoint), discovery (one `getLogs` for every deployment, and every 128 blocks
one multicall of the v2 factory counts), one for the creation logs after discovery's pin (D53) and one log query per
state family (v2 `Sync`, v4 PoolManager, v3 pools), by hash or by range. More registered protocols
add no discovery request. The 48-hour soak of all three
families measured 7.18 requests per block: 2.1 for the head, 4.3 `getLogs`, 0.8 `eth_call`; per
cycle 10.9, as a cycle covered about 1.5 blocks. Keeping the three state queries apart was chosen
over one merged query: v4 keeps its address filter, so replaying a gap reads only the PoolManager's
logs, not every v2 and v3 log on the chain. That holds for range pages; a block read by hash is
read once for every reader (D55, above), so with ETH's slots a new block costs one `getLogs` in
all. A cycle that finds no new block sends one.
The runner waited `pollIntervalMs` after a cycle's work, so in that soak cycles were 18.2 s apart.
A chain with `headPollDelayMs` (ETH 4 s) now polls that long after the next block's slot starts
and every second while that block is late; a head that has not moved runs the cycle once per 30 s,
to keep the Redis head records from expiring, and a failed cycle waits `pollIntervalMs` (D51,
`runner/poll-schedule.ts`). Other chains still wait `pollIntervalMs` after each cycle and run it on
every poll.
The lag in the metrics is against the head the cycle saw: 0 means caught up with that head, not
with the chain, which the state trails by up to one such cycle. Endpoint stats in the report and
the metrics line count requests per method. `census.ts` and `discover` have no head tracker and check
pins over the network. The full mode applies its token lists before its
first step and writes whitelist rows and v2 checkpoints to `data/<CHAIN>.db`; a clean stop (a
signal, a budget or `--once`) saves one last checkpoint, so a restart replays from exactly there.
Omit `--once` to repeat cycles until a signal or budget stops them. Reports are saved under
`data/`. Exit codes: 0 completed, 1 invalid invocation/setup, 2 failed/incomplete/budget stop,
130 SIGINT, 143 SIGTERM. A stuck stream raises an alert at the runner/tool boundary.
A cycle that fails on its endpoints (rate limits, timeouts, lagging nodes) does not end the run:
it is logged, counted in the report (`failedCycles`, `lastCycleError`) and tried again on the next
cycle. What still ends the run is a budget or a signal, a stuck stream, and any error that is not
about an endpoint, such as a reorg beyond discovery's horizon. A factory-count mismatch or a
rejected creation log withholds only that deployment's discovery (D41).
Head movement during head verification retries on the next poll without endpoint penalties.
Reorgs beyond discovery's confirmation horizon stop the runner for coverage review.

## Validation and scope

```sh
TRACKER_LIVE=0 bun --no-env-file test src/tracker src/sources src/tools/__tests__
TRACKER_LIVE=1 bun --no-env-file test src/tracker/runner/__tests__/main.live.test.ts
TRACKER_LIVE=1 bun --no-env-file test ./src/tracker/runner/__tests__/runner-conformance.live.test.ts
TRACKER_LIVE=1 bun --no-env-file test src/tracker/census/__tests__/v4.live.test.ts
```

Live tests are gated, budgeted and use temporary storage. The runner live test requires the
existing ETH registry as a read-only source for a disposable copy. JSON measurements
are saved in `data/`. Simulated forks test rollback/reorg behavior; short live samples do not
establish a reliable long-term reorg frequency.

Phase 4 still needs the v2 pool-selection thresholds, K, reserve floor, re-evaluation interval
and Binance endpoint. Phase 5's publisher is tested against a real `redis-server` on a free port (the
tests are skipped where there is none) and has not run on the VPS yet.
Phase 6 supplies the v4 snapshot/tick workflow and real gap policy. V3 work remains parked.
