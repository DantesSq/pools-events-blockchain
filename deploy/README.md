# Running the tracker on the VPS

Two systemd units keep the ETH tracker running, as root, from `/root/pools-events-blockchain`:

- `dex-v3-redis`: Redis on `127.0.0.1:6381` for the `dex:v3:*` contract, with no persistence and
  `noeviction`. 6379 and 6380 belong to other projects; never write to them.
- `dex-v3-tracker`: `src/main.ts ETH --cex-targets --publish`. A failure, or the time budget about
  every 23 days, restarts it 30 s later.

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

After a code change, run `git pull && systemctl restart dex-v3-tracker`.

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
