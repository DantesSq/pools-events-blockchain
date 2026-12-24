# XDC liquidity puller

Pulls your Uniswap-v3-style range positions (Oku, XSwap) on XDC right after a large sale has pushed the pool's price into them, before anyone buys the cheap tokens back.

## How it works

Each position has a **trigger price** (quote tokens per sold token, for example USDC per WXDC). By default it is the middle of the position's own range, so every position can have a different one.

1. **Blind pull.** The bot sees a pending transaction from a watched sender, or any contract call carrying at least `FIRE_ON_VALUE_XDC`. It at once sends one pull per position with **that transaction's exact fee fields**. XDC orders a block by fee cap and then by arrival, so the pull lands behind the sale.
2. **Price guard.** Every pull carries a minimum amount of the sold token. The position manager reverts it ("Price slippage check") unless the pool's price is at or below the trigger. A pull behind a transaction that was not the sale costs a fraction of a cent, and the position stays armed.
3. **Late pull.** Every new head, and a 1-second poll of XinFin's public nodes, reads the pools. A position past its trigger with no pull mined gets one at the highest fee cap the budget allows (it replaces a blind pull that is still pending). In the 5 blocks after a blind pull this uses the looser **late floor** (a quarter of the range crossed), because bots may already have bought part back.
   - With the default 1 XDC budget the cap is about 2,000 gwei. That sorts above ordinary bidders (65–630 gwei seen) but below the bots that send through a node with a raised fee guard (49,524 gwei seen). Only a higher `LATE_BUDGET_XDC`, through an endpoint that accepts it, gets ahead of those.
4. **Transfers.** If a watched sender moves funds with a plain transfer, no pull is sent and the recipient joins the watch list.

Pending transactions come from two sources at once: the paid socket (hash push plus one lookup per hash, about 50 ms) and `txpool_content` polled on XinFin's free nodes (about 0.5 s slower; it keeps working if the socket drops).

## Setup

`.env.xdc` in the repo root (`.env.*` is gitignored):

```dotenv
MNEMONIC="word1 word2 ..."                         # seed phrase of the wallet that owns the LP NFTs
MNEMONIC_INDEX=0                                   # which address of the phrase (m/44'/60'/0'/0/N); 0 is the first
OWNER=0xf4a4...                                    # optional check: the bot refuses to start if the phrase gives another address
WSS_URL=wss://rpc.ankr.com/xdc/ws/YOUR_KEY
RPC_URL=https://rpc.ankr.com/xdc/YOUR_KEY
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
PUSHOVER_TOKEN=...
PUSHOVER_USER=...
```

Optional, with defaults:

| variable | default | meaning |
|---|---|---|
| `POSITIONS` | every position of the wallet with liquidity | `oku:1670,xswap:6212@0.0165,oku:1671@40%`: a trigger price, or the share of the range crossed |
| `WATCH_SENDERS` | `0xe657…a510` | comma-separated addresses whose pending transactions fire a blind pull |
| `FOLLOW_TRANSFERS` | `1` | `0` stops adding transfer recipients to the watch list |
| `FIRE_ON_VALUE_XDC` | `250000` | a contract call from anyone carrying this much XDC fires too; `0` turns it off |
| `TRIGGER_CROSSED_PCT` | `50` | default trigger, as the share of the range (by price) the sale must cross |
| `LATE_FLOOR_CROSSED_PCT` | `25` | the looser floor for late pulls right after a blind one |
| `LATE_BUDGET_XDC` | `1` | fee cap × gas limit of a late pull. Default nodes refuse more than 1 XDC. The wallet must hold this per position; the fee actually paid is base fee plus 2.5 gwei |
| `LOOKUP_SOCKETS` | `6` | sockets used for pending lookups; `0` turns the paid lookups off (about 1.1 million requests a day) and leaves the free polling |
| `TXPOOL_POLL_MS` | `500` | pace of the free `txpool_content` polling; `0` turns it off |
| `PRICE_POLL_MS` | `1000` | pace of the public price poll |
| `BROADCAST_PAID_ONLY` | off | `1` sends pulls only through the paid endpoint, for comparing routes |
| `BROADCAST_RPCS` | none | extra HTTPS endpoints to send pulls through |
| `TEST_NO_PRICE_GUARD` | off | **tests only.** `1` sends blind pulls with a zero minimum: the next transaction from a watched sender, even an approve, removes every armed position at any price. Strangers' large calls do not fire in this mode; late pulls keep their guard |

## Run

```bash
# Dry run: watches the live chain, sends nothing. Without a key, name the wallet.
OWNER=0xf4a4... WSS_URL=... RPC_URL=... bun scripts/xdc/index.ts --dry-run
bun --env-file=.env.xdc scripts/xdc/index.ts --dry-run

# Live
bun --env-file=.env.xdc scripts/xdc/index.ts

# Logic tests (fake chain, no network)
bun test scripts/xdc
```

At startup it simulates each position as its owner: an unguarded pull must pass, and a guarded one must be refused at the current price. It exits when every position is pulled.

- Liquidity added to or removed from a watched position is picked up within 30 seconds. A newly minted position is not: restart the bot.
- Don't send other transactions from the bot's wallet while one of its pulls is pending: they would compete for the same nonce.

## Live test with a small position

1. Keep a small position below the price (the $1 XSwap position #6212 will do) and start the bot with `WATCH_SENDERS=<your second wallet>`.
2. From the second wallet, send any transaction. The bot fires a blind pull behind it; the guard refuses it, and the "pull reverted" message says where it landed relative to your transaction ("same block, 1 place behind"). Repeat about 20 times, with and without `BROADCAST_PAID_ONLY=1`.
3. To see a real pull, set the trigger just under the current price (`POSITIONS=xswap:6212@<price>`) in a pool small enough that your second wallet's sale crosses it.
4. Raise `LATE_BUDGET_XDC` step by step to find the highest fee cap each endpoint accepts.
5. To see a real removal behind a transaction that moves no price (an approve), run once with `TEST_NO_PRICE_GUARD=1` and `POSITIONS` naming only the small test position. Remove the line afterwards.

## Files

| file | role |
|---|---|
| `index.ts` | wiring and the status line |
| `bot.ts` | `PullBot`: when to fire, nonces, replacement, settling receipts |
| `chain-feed.ts` | `ChainFeed`: paid socket, heads and pending lookups, watchdog |
| `public-watch.ts` | `PublicNodeWatch`: free txpool and price polling |
| `broadcaster.ts` | `Broadcaster`: one signed transaction down every route |
| `positions.ts` | reading positions, trigger and guard amounts, prices |
| `pull-tx.ts` | pull calldata and late-pull fees |
| `pending-tx.ts` | fee fields and transfer recipient of a pending transaction |
| `notifier.ts` | console, Telegram, Pushover |
| `config.ts`, `constants.ts`, `types.ts` | environment, addresses and ABIs, shared types |
| `probe-info-source.ts` | read-only measurement: pending details from Ankr lookups against XinFin's free nodes. `WSS_URL=wss://... bun scripts/xdc/probe-info-source.ts 420` |
