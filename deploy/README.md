# Running the tracker on the VPS

Three systemd units keep the ETH tracker running and watched, as root, from
`/root/pools-events-blockchain`:

- `dex-v3-redis`: Redis on `127.0.0.1:6381` for the `dex:v3:*` contract, with no persistence and
  `noeviction`. 6379 and 6380 belong to other projects; never write to them.
- `dex-v3-tracker`: `src/main.ts ETH --cex-targets --bridge-targets --connectors --bans --publish`. A
  failure, or the time budget about every 23 days, restarts it 30 s later.
  - `--bridge-targets` reads the list `bridges.service` of dex-cex-arb keeps on 6379. Before the first
    start with the flag, `redis-cli -p 6379 EXISTS bridges:v1:tokens:ETH` must answer 1; without the
    list, the tracker warns every 10 minutes and tracks as before.
  - `--bans` reads the ban list a consumer keeps at `dex:v3:bans:ETH` in `dex-v3-redis`; until it is
    written, the tracker warns once a minute and tracks as before.
- `dex-v3-watcher`: `src/watcher/main.ts ETH`, which sends Telegram alerts (see "The watcher").

## Install or update

The units are copied, not linked, so a `git pull` cannot change a running service until they are
installed again.

```
cd /root/pools-events-blockchain && git pull
install -m 644 deploy/systemd/dex-v3-redis.service deploy/systemd/dex-v3-tracker.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now dex-v3-redis dex-v3-tracker
```

Before the first start, nothing else may hold the port or the database:
- shut down a Redis started by hand on 6381 (`redis-cli -p 6381 SHUTDOWN NOSAVE`);
- stop any tracker process (`pgrep -af src/main.ts`).

After a code change, run `git pull && systemctl restart dex-v3-tracker dex-v3-watcher`. The watcher
reads the chain's deployments when it starts, so it is restarted with the tracker.

A change that adds a database migration (`src/tracker/db/migrations/`) needs one run by hand with
`--migrate` first: the unit does not pass it, and the tracker refuses to start while one is pending.

```
systemctl stop dex-v3-tracker
sqlite3 data/ETH.db ".backup data/ETH.db.bak-$(date +%F)"
bun --no-env-file src/main.ts ETH --migrate --discovery-only --once --max-requests=200 --max-seconds=300
systemctl start dex-v3-tracker
```

## Operate

- Logs: `journalctl -u dex-v3-tracker -f`. The tracker writes a metrics line every minute.
- Stopping: `systemctl stop dex-v3-tracker` saves the checkpoints. `discover` and `reconcile-v2`
  need the database lock, so stop the tracker before running them and start it again after.
- Restarts: every restart, of the tracker or of Redis, starts a new epoch, and consumers read
  everything again. After more than about 10 hours off, the first cycle snapshots v4 (about 15
  minutes), and the head records are missing until it ends.
- Freshness: there should be three head records (v2, v3, v4). `publishedAt − blockTime×1000` is how
  old the block was when written: 12–17 s on average on 2026-12-07. A missing record means that
  stream is not fresh.

  ```
  for k in $(redis-cli -p 6381 --scan --pattern 'dex:v3:head:ETH:*'); do echo "$k $(redis-cli -p 6381 GET $k) ttl=$(redis-cli -p 6381 PTTL $k)"; done; date +%s%3N
  ```

## Quiet chains

`dex-v3-quiet` runs `src/quiet/main.ts CHZ MANTLE KUB --publish`: one process for the chains with
little trading, each read every 10 or 15 seconds and not every block (PLAN.md D99). It has its own
unit and its own code under `src/quiet/`, and shares only `dex-v3-redis` with `dex-v3-tracker`.
Each chain keeps its own `data/<CHAIN>.db`, which must be there before the first start.

```
install -m 644 deploy/systemd/dex-v3-quiet.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now dex-v3-quiet
```

- Logs: `journalctl -u dex-v3-quiet -f`. Lines carry the chain's name. `[quiet] <CHAIN> audits: ...`
  comes about every 10 minutes for each chain: the count that passed should grow, and the other two
  should stay 0.
- A chain that fails is started again inside the process after 30 s, doubling to 10 minutes; the
  others go on. The time budget of any chain ends the process, and systemd starts all of them again.
- `[quiet] ALERT <CHAIN> stays down` means a block held a log that its header's bloom filter did
  not show. That chain is NOT started again inside the process, because a restart would read the
  same way. The other chains go on and the service stays active, so only the journal and the
  chain's missing head records show it. After looking at the endpoint, `systemctl restart
  dex-v3-quiet` brings it back from whole state; so does any other restart of the service. That
  restart is a new epoch for the other chains too.
- Every start of a chain takes a new snapshot and reads the last 1,200 or 1,300 blocks of
  discovery again (`[quiet] <CHAIN> starts from a new snapshot ...`). It does not restore a saved
  checkpoint as `dex-v3-tracker` does: what a quiet run saved last may rest on bloom filters no
  audit had confirmed yet.
- A database whose discovery is more than 10,000 blocks behind the head (15,000 on MANTLE, about
  8 hours on each) is not caught up by the runner: its pools are tracked, new ones are not found,
  and the watcher reports the lag. Run `src/tools/discover.ts` for each of the chain's DEXs first.
- The watcher covers a quiet chain only if the chain is among its arguments.

## The watcher

`src/watcher/main.ts <CHAIN>...` checks every 15 s from outside the tracker. It reads the head
records in Redis (`MGET` only) and discovery's coverage in `data/<CHAIN>.db`, opened read-only. It
writes to neither. The streams it expects come from the chain's config, so a stopped tracker shows
as streams missing, not as nothing to check.

A problem is told once it has lasted 2 minutes:

- a stream with nothing published for 2 minutes, counted from its last record;
- a stream whose block is 2 minutes old. The tracker rewrites a head that does not move every
  30 s, so only the block's own time shows a stuck view;
- a discovery deployment more than `discoveryConfirmations` + 10 blocks behind the newest head:
  a withheld page (`incomplete`) or one too far behind to read (`waiting`);
- Redis not answering, the database not readable, or a check of the watcher's own failing.

Each chain's news goes in one message: `ALERT` lines, `OK` lines when a problem is gone, and
`STILL` lines every 30 minutes while one lasts. The watcher also sends a message when it starts,
and a "still watching" message every day at 09:00 UTC, so a watcher that has stopped is noticed.
Messages are plain text and hold only chains, streams, blocks and durations. Error details go to
the journal only.

Telegram's bot token and chat id are kept in a file outside the repository, which the unit reads.
Make it by hand once:

```
install -m 600 /dev/null /etc/dex-v3-watcher.env
# then put in it, with your editor:
#   TELEGRAM_BOT_TOKEN=...
#   TELEGRAM_CHAT_ID=...
install -m 644 deploy/systemd/dex-v3-watcher.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now dex-v3-watcher
```

Logs: `journalctl -u dex-v3-watcher -f`, with each message sent and each failure to read or send. A
message Telegram did not take is sent again at the next check, up to 50 kept.
