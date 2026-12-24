import { formatEther, formatUnits, isAddressEqual, keccak256, parseEventLogs, type Address, type Hash, type LocalAccount, type PublicClient, type TransactionReceipt } from "viem";
import type { Broadcaster } from "./broadcaster";
import { NFPM_ABI, xdc } from "./constants";
import type { Notifier } from "./notifier";
import { transferRecipient } from "./pending-tx";
import { describePosition, formatPrice, guardAmounts, humanPriceAt, readLiquidity, readPoolPrices, soldHeldAt } from "./positions";
import { buildPullData, describeFees, lateFees } from "./pull-tx";
import type { Attempt, ChainListener, Config, FeeFields, PendingTx, Position } from "./types";

/** After a blind pull, the next heads use the looser late floor: bots may already have bought part of the sale back. */
const LATE_WINDOW_BLOCKS = 5n;
const MAX_ATTEMPTS_PER_POSITION = 4;
const MAX_LATE_REVERTS = 5;
const MAX_REPLACEMENTS_REFUSED = 3;
const LOST_ATTEMPT_MS = 30_000;

function failureReason(error: unknown): string {
  const causes = error instanceof AggregateError ? error.errors : [error];
  // `details` is the node's own text; the full message is never used because viem puts the endpoint URL, key included, in it.
  const reasons = causes.map((cause) => {
    const viemError = cause as { details?: string; shortMessage?: string };
    return viemError.details ?? viemError.shortMessage ?? String(cause).split("\n")[0]!;
  });
  return [...new Set(reasons)].join("; ").slice(0, 400);
}

/**
 * Two ways to a pull.
 *
 * Blind: a pending transaction from a watched sender (or any call carrying a lot of XDC) fires one
 * pull per armed position with that transaction's exact fee fields, so the block producer, who
 * orders by fee cap and then by arrival, puts it right behind. The on-chain minimum makes it revert
 * for a fraction of a cent unless the sale really pushed that pool past the position's trigger.
 *
 * Late: every head and every public poll reads the pools. A position past its trigger with no pull
 * mined gets one at the highest fee cap the budget allows, replacing a blind pull that is still
 * pending. With the default 1 XDC budget that cap is about 2,000 gwei: above ordinary bidders, below
 * the bots that send through a node with a raised fee guard (49,524 gwei seen).
 */
export class PullBot implements ChainListener {
  private readonly handled = new Set<Hash>();
  private readonly watched: Set<string>;
  private readonly dryRunReported = new Set<string>();
  private chainNonce = 0;
  private latestBlock = 0n;
  private headReviewInFlight = false;
  private headArrivedDuringReview = false;
  private blindFires = 0;

  constructor(
    private readonly config: Config,
    private readonly positions: Position[],
    private readonly account: LocalAccount | null,
    private readonly reader: PublicClient,
    private readonly broadcaster: Broadcaster,
    private readonly notifier: Notifier,
  ) {
    this.watched = new Set(config.watchedSenders.map((sender) => sender.toLowerCase()));
  }

  async start(): Promise<void> {
    if (!this.account) return;
    const [pendingNonce, balance] = await Promise.all([
      this.reader.getTransactionCount({ address: this.account.address, blockTag: "pending" }),
      this.reader.getBalance({ address: this.account.address }),
    ]);
    this.chainNonce = pendingNonce;
    // A node only takes a transaction whose fee cap × gas limit the wallet can pay, so each late pull needs its whole budget in the wallet.
    const needed = this.config.lateBudgetWei * BigInt(this.positions.length);
    if (balance < needed) {
      this.notifier.send("XDC puller: wallet too low for late pulls", `${formatEther(balance)} XDC held, ${formatEther(needed)} XDC needed (${formatEther(this.config.lateBudgetWei)} per position)`, true);
    }
  }

  summary(): string {
    return this.positions.map(describePosition).join("\n");
  }

  statusLine(): string {
    const prices = this.positions.map((position) => `${position.key} ${position.lastSeenPrice === undefined ? "?" : formatPrice(position.lastSeenPrice)}/${formatPrice(position.triggerPrice)} ${position.state}`);
    return `block ${this.latestBlock} | ${prices.join(" | ")} | ${this.watched.size} watched sender(s), ${this.blindFires} blind fire(s)`;
  }

  finished(): boolean {
    return this.positions.every((position) => position.state === "pulled");
  }

  onTrouble(what: string): void {
    this.notifier.send("XDC puller: feed trouble", what);
  }

  onHead(blockNumber: bigint): void {
    if (blockNumber > this.latestBlock) this.latestBlock = blockNumber;
    if (this.headReviewInFlight) {
      this.headArrivedDuringReview = true;
      return;
    }
    this.headReviewInFlight = true;
    void this.reviewAtHead();
  }

  /**
   * Picks up liquidity added to, or removed from, a position outside the bot. The pull names an exact
   * liquidity and the guards are sized from it, so stale numbers would leave the top-up behind.
   */
  async refreshLiquidity(): Promise<void> {
    for (const position of this.positions) {
      if (position.state !== "armed" || position.attempts.length > 0) continue;
      const liquidity = await readLiquidity(this.reader, position).catch(() => position.liquidity);
      if (liquidity === position.liquidity || position.state !== "armed" || position.attempts.length > 0) continue;
      if (liquidity === 0n) {
        position.state = "pulled";
        this.notifier.send(`${position.key} has no liquidity any more`, "It was removed outside the bot; the bot stops watching it.");
        continue;
      }
      position.liquidity = liquidity;
      Object.assign(position, guardAmounts(position));
      this.notifier.send(`${position.key}: liquidity changed outside the bot`, describePosition(position));
    }
  }

  onPendingTransaction(tx: PendingTx, source: string): void {
    if (this.handled.has(tx.hash)) return;
    if (this.account && isAddressEqual(tx.from, this.account.address)) return;
    const fromWatched = this.watched.has(tx.from.toLowerCase());
    // A plain XDC send has no calldata and cannot touch a pool; a call carrying this much XDC can be the sale from an address nobody listed.
    const carriesSale = this.config.fireOnValueWei > 0n && tx.value >= this.config.fireOnValueWei && tx.input !== "0x";
    if (!fromWatched && !carriesSale) return;
    this.handled.add(tx.hash);

    const recipient = fromWatched ? transferRecipient(tx) : null;
    if (recipient) {
      this.followTransfer(tx, recipient);
      return;
    }
    this.fireBehind(tx, fromWatched ? `watched sender ${tx.from}` : `call carrying ${formatEther(tx.value)} XDC from ${tx.from}`, source, fromWatched);
  }

  /** Settles pulls that were mined, then fires a late pull for every position past its trigger. Never throws. */
  async review(client: PublicClient, source: string): Promise<void> {
    try {
      await this.settleAttempts(client);
      await this.checkCrossings(client, source);
    } catch {
      // One failed read; the next head or poll reads again.
    }
  }

  private async reviewAtHead(): Promise<void> {
    do {
      this.headArrivedDuringReview = false;
      await this.review(this.reader, "head");
    } while (this.headArrivedDuringReview);
    this.headReviewInFlight = false;
  }

  private followTransfer(tx: PendingTx, recipient: Address): void {
    const follows = this.config.followTransfers && !this.watched.has(recipient.toLowerCase());
    if (follows) this.watched.add(recipient.toLowerCase());
    this.notifier.send(
      `Watched sender ${tx.from} is moving funds`,
      `${tx.hash}\nto ${recipient}, ${formatEther(tx.value)} XDC attached\n${follows ? "The recipient is now watched too." : "No pull sent: a transfer cannot move a pool."}`,
      true,
    );
  }

  private fireBehind(tx: PendingTx, reason: string, source: string, urgent: boolean): void {
    const targets = this.positions.filter((position) => position.state === "armed" && position.attempts.length < MAX_ATTEMPTS_PER_POSITION);
    for (const position of targets) {
      position.blindFiredAtBlock = this.latestBlock;
      void this.sendPull(position, this.config.testNoPriceGuard ? 0n : position.triggerGuard, tx.fees, false, tx.hash);
    }
    this.blindFires++;
    this.notifier.send(
      `Pending tx from ${reason}`,
      `${tx.hash}\nto ${tx.to ?? "contract creation"} | ${formatEther(tx.value)} XDC | ${describeFees(tx.fees)} | seen on ${source}\n` +
        `${targets.length} pull(s) ${this.canSend() ? "sent" : "would be sent (dry run)"} behind it with the same fees` +
        (this.config.testNoPriceGuard ? "\nTEST MODE: no price guard, the pull removes the position at any price" : ""),
      urgent,
    );
  }

  private fireLate(position: Position, source: string): void {
    if (position.attempts.some((attempt) => attempt.late) || position.latePullsReverted >= MAX_LATE_REVERTS) return;
    const price = formatPrice(position.lastSeenPrice!);
    if (!this.canSend()) {
      if (this.dryRunReported.has(position.key)) return;
      this.dryRunReported.add(position.key);
      this.notifier.send(`${position.key} is past its trigger (dry run)`, `price ${price}, seen on ${source}; a late pull would be sent`);
      return;
    }
    const replacing = position.attempts.length > 0 ? position.attempts.reduce((lowest, attempt) => (attempt.nonce < lowest.nonce ? attempt : lowest)) : undefined;
    if (replacing && replacing.replacementsRefused >= MAX_REPLACEMENTS_REFUSED) return;
    const fees = lateFees(this.config.lateBudgetWei, position.gasLimit, replacing?.fees);
    if (!fees) {
      console.warn(`  ${position.key}: the late budget cannot outbid its pending pull (${describeFees(replacing!.fees)}); leaving that one`);
      return;
    }
    void this.sendPull(position, position.lateGuard, fees, true, undefined, replacing);
    this.notifier.send(
      `${position.key} is past its trigger`,
      `price ${price}, seen on ${source}\nlate pull ${replacing ? `replaces the pending one (nonce ${replacing.nonce})` : "sent"} at ${describeFees(fees)}`,
      true,
    );
  }

  private canSend(): boolean {
    return this.account !== null && !this.config.dryRun;
  }

  /** The lowest nonce the chain has not used and no pending pull holds, so a nonce whose send failed is taken again. */
  private allocateNonce(): number {
    const held = new Set(this.positions.flatMap((position) => position.attempts.map((attempt) => attempt.nonce)));
    let nonce = this.chainNonce;
    while (held.has(nonce)) nonce++;
    return nonce;
  }

  /** Everything before the first `await` runs in the caller's turn, so two triggers in a row can never share a nonce. */
  private async sendPull(position: Position, soldMin: bigint, fees: FeeFields, late: boolean, behind?: Hash, replacing?: Attempt): Promise<void> {
    if (!this.account || this.config.dryRun) return;
    const attempt: Attempt = replacing ?? { nonce: this.allocateNonce(), hashes: [], fees, late, replacementsRefused: 0, behind, sentAtMs: Date.now() };
    if (replacing) replacing.late = late;
    else position.attempts.push(attempt);

    const startedAt = performance.now();
    try {
      const serialized = await this.account.signTransaction({
        chainId: xdc.id,
        to: position.nfpm,
        data: buildPullData(position, soldMin, this.account.address),
        nonce: attempt.nonce,
        gas: position.gasLimit,
        value: 0n,
        ...fees,
      });
      const hash = keccak256(serialized);
      attempt.hashes.push(hash);
      const acceptedBy = await this.broadcaster.send(serialized);
      attempt.fees = fees;
      console.log(`  ${position.key}: ${late ? "late" : "blind"} pull ${hash} (nonce ${attempt.nonce}, ${describeFees(fees)}) accepted by ${acceptedBy} after ${Math.round(performance.now() - startedAt)} ms`);
    } catch (error) {
      this.onSendFailure(position, attempt, replacing !== undefined, failureReason(error));
    }
  }

  private onSendFailure(position: Position, attempt: Attempt, wasReplacement: boolean, reason: string): void {
    if (wasReplacement) {
      // Usually "nonce too low": the pull it meant to replace was mined in the same block. The next review may try again.
      attempt.late = false;
      attempt.replacementsRefused++;
      console.warn(`  ${position.key}: replacement for nonce ${attempt.nonce} refused: ${reason}`);
      return;
    }
    position.attempts = position.attempts.filter((other) => other !== attempt);
    this.notifier.send(`Pull NOT sent for ${position.key}`, `nonce ${attempt.nonce}: ${reason}`, true);
  }

  private async settleAttempts(client: PublicClient): Promise<void> {
    if (!this.account) return;
    const open = this.positions.flatMap((position) => position.attempts.map((attempt) => ({ position, attempt })));
    if (open.length === 0) return;
    const hashes = open.flatMap(({ attempt }) => attempt.hashes);
    const [latestNonce, receipts] = await Promise.all([
      client.getTransactionCount({ address: this.account.address, blockTag: "latest" }),
      Promise.all(hashes.map((hash) => client.getTransactionReceipt({ hash }).catch(() => null))),
    ]);
    if (latestNonce > this.chainNonce) this.chainNonce = latestNonce;
    const receiptByHash = new Map(hashes.map((hash, index) => [hash, receipts[index]!]));

    for (const { position, attempt } of open) {
      // Head and poll reviews overlap; whichever sees the receipt first takes the attempt off the list.
      if (!position.attempts.includes(attempt)) continue;
      const receipt = attempt.hashes.map((hash) => receiptByHash.get(hash)).find((found) => found != null);
      if (receipt) {
        position.attempts = position.attempts.filter((other) => other !== attempt);
        if (attempt.nonce >= this.chainNonce) this.chainNonce = attempt.nonce + 1;
        const alreadyPulled = position.state === "pulled";
        if (receipt.status === "success") position.state = "pulled";
        else if (attempt.late) position.latePullsReverted++;
        void this.reportSettled(client, position, attempt, receipt, alreadyPulled);
      } else if (latestNonce > attempt.nonce && Date.now() - attempt.sentAtMs > LOST_ATTEMPT_MS) {
        position.attempts = position.attempts.filter((other) => other !== attempt);
        this.notifier.send(`${position.key}: a pull was dropped`, `Nonce ${attempt.nonce} was used by another transaction; none of ${attempt.hashes.join(", ")} was mined.`);
      }
    }
  }

  private async reportSettled(client: PublicClient, position: Position, attempt: Attempt, receipt: TransactionReceipt, alreadyPulled: boolean): Promise<void> {
    const kind = attempt.late ? "late" : "blind";
    const feePaid = `${formatEther(receipt.gasUsed * receipt.effectiveGasPrice)} XDC fee`;
    const where = `block ${receipt.blockNumber}, place ${receipt.transactionIndex}`;
    const landing = attempt.behind ? `\n${await this.describeLanding(client, attempt.behind, receipt)}` : "";
    const link = `https://xdcscan.com/tx/${receipt.transactionHash}`;

    if (receipt.status === "success") {
      const collected = parseEventLogs({ abi: NFPM_ABI, eventName: "Collect", logs: receipt.logs }).find((log) => log.args.tokenId === position.tokenId)?.args;
      const sold = collected ? formatUnits(position.soldIsToken0 ? collected.amount0 : collected.amount1, position.sold.decimals) : "?";
      const quote = collected ? formatUnits(position.soldIsToken0 ? collected.amount1 : collected.amount0, position.quote.decimals) : "?";
      this.notifier.send(`PULLED ${position.key} (${kind})`, `got ${sold} ${position.sold.symbol} + ${quote} ${position.quote.symbol}\n${where}, ${feePaid}${landing}\n${link}`, true);
      return;
    }
    if (alreadyPulled) {
      console.log(`  ${position.key}: a spare ${kind} pull reverted after the position was pulled (${feePaid})`);
      return;
    }
    const givingUp = position.latePullsReverted >= MAX_LATE_REVERTS ? `\n${MAX_LATE_REVERTS} late pulls reverted: no more will be sent for this position. Check it by hand.` : "";
    this.notifier.send(
      `${position.key}: ${kind} pull reverted`,
      `The price guard refused it (the pool was not past the ${attempt.late ? "late floor" : "trigger"} when it ran). The position stays armed.\n${where}, ${feePaid}${landing}${givingUp}\n${link}`,
      givingUp !== "",
    );
  }

  private async describeLanding(client: PublicClient, target: Hash, pull: TransactionReceipt): Promise<string> {
    const targetReceipt = await client.getTransactionReceipt({ hash: target }).catch(() => null);
    if (!targetReceipt) return `ran before its target ${target}, which is not mined yet`;
    if (targetReceipt.blockNumber === pull.blockNumber) {
      const placesBehind = pull.transactionIndex - targetReceipt.transactionIndex;
      return placesBehind > 0 ? `same block as its target, ${placesBehind} place(s) behind it` : `same block as its target but ${-placesBehind} place(s) AHEAD of it`;
    }
    return pull.blockNumber > targetReceipt.blockNumber
      ? `${pull.blockNumber - targetReceipt.blockNumber} block(s) after its target`
      : `${targetReceipt.blockNumber - pull.blockNumber} block(s) BEFORE its target`;
  }

  private async checkCrossings(client: PublicClient, source: string): Promise<void> {
    const armed = this.positions.filter((position) => position.state === "armed");
    if (armed.length === 0) return;
    const pools = [...new Set(armed.map((position) => position.pool))];
    // The wallet's nonce is read every time: the owner may use the wallet between pulls, and a stale nonce would make every pull "nonce too low".
    const [blockNumber, prices, walletNonce] = await Promise.all([
      client.getBlockNumber(),
      readPoolPrices(client, pools),
      this.account ? client.getTransactionCount({ address: this.account.address, blockTag: "latest" }) : 0,
    ]);
    if (blockNumber > this.latestBlock) this.latestBlock = blockNumber;
    if (walletNonce > this.chainNonce) this.chainNonce = walletNonce;

    for (const position of armed) {
      const sqrtPriceX96 = prices.get(position.pool);
      // The state is read again: a concurrent review may have settled this position during the read above.
      if (sqrtPriceX96 === undefined || position.state !== "armed") continue;
      position.lastSeenPrice = humanPriceAt(position, sqrtPriceX96);
      const justFiredBlind = position.blindFiredAtBlock !== undefined && this.latestBlock - position.blindFiredAtBlock <= LATE_WINDOW_BLOCKS;
      if (soldHeldAt(position, sqrtPriceX96) < (justFiredBlind ? position.lateGuard : position.triggerGuard)) continue;
      this.fireLate(position, source);
    }
  }
}
