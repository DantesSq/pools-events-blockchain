import { describe, expect, test } from "bun:test";
import { decodeFunctionData, parseEther, parseGwei, parseTransaction, type Address, type Hash, type Hex, type PublicClient, type TransactionSerialized } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getSqrtRatioAtTick } from "@/pools/clmm/tick-math";
import { PullBot } from "./bot";
import type { Broadcaster } from "./broadcaster";
import { DEXES, NFPM_ABI } from "./constants";
import type { Notifier } from "./notifier";
import { soldHeldAt, sqrtPriceAt } from "./positions";
import type { Config, PendingTx, Position } from "./types";

const SELLER: Address = "0xe657de2a804f9986db232706933c5b9d48a7a510";
const STRANGER: Address = "0x1111111111111111111111111111111111111111";
const ROUTER: Address = "0x2222222222222222222222222222222222222222";
const POOL: Address = "0x5854b550482dc2785c9c4ecdb235076b5e1d75b7";
const CHAIN_NONCE = 9;
const WXDC = { address: "0x951857744785e80e2de051c32ee7b25f9c458c42", symbol: "WXDC", decimals: 18 } as const;
const USDC = { address: "0xfa2958cb79b0491cc627c1557f441ef849ca8eb1", symbol: "USDC", decimals: 6 } as const;

/** The $1 XSwap position #6212: range 0.0100–0.0200, trigger at half of it, late floor at a quarter. */
function position(): Position {
  const priced = { soldIsToken0: true, sold: WXDC, quote: USDC };
  const sized = { soldIsToken0: true, sqrtLowerX96: getSqrtRatioAtTick(-322380), sqrtUpperX96: getSqrtRatioAtTick(-315420), liquidity: 24028836465591n };
  return {
    key: "xswap:6212", dex: "xswap", tokenId: 6212n, nfpm: DEXES.xswap.nfpm, pool: POOL, ...priced, ...sized, feeTier: 3000,
    rangeHigh: 0.02, rangeLow: 0.01, triggerPrice: 0.015, lateFloorPrice: 0.0175,
    triggerGuard: (soldHeldAt(sized, sqrtPriceAt(priced, 0.015)) * 99n) / 100n,
    lateGuard: (soldHeldAt(sized, sqrtPriceAt(priced, 0.0175)) * 99n) / 100n,
    gasLimit: 500_000n, state: "armed", attempts: [], latePullsReverted: 0,
  };
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    dryRun: false, positionSpecs: [], wssUrl: "wss://unused", rpcUrl: "https://unused", extraBroadcastRpcs: [], broadcastPaidOnly: false, testNoPriceGuard: false,
    watchedSenders: [SELLER], followTransfers: true, fireOnValueWei: parseEther("250000"), triggerCrossedPct: 50, lateFloorCrossedPct: 25,
    lateBudgetWei: parseEther("1"), lookupSockets: 0, txpoolPollMs: 0, pricePollMs: 1000, ...overrides,
  };
}

class FakeChain {
  price = 0.025;
  blockNumber = 100n;
  latestNonce = CHAIN_NONCE;
  receipts = new Map<Hash, { status: "success" | "reverted"; blockNumber: bigint; transactionIndex: number }>();

  getTransactionCount = async () => this.latestNonce;
  getBalance = async () => parseEther("180");
  getBlockNumber = async () => this.blockNumber;
  priceByPool = new Map<Address, number>();
  readContract = async ({ address }: { address: Address }) => [sqrtPriceAt({ soldIsToken0: true, sold: WXDC, quote: USDC }, this.priceByPool.get(address) ?? this.price), 0, 0, 0, 0, 0, true];
  getTransactionReceipt = async ({ hash }: { hash: Hash }) => {
    const receipt = this.receipts.get(hash);
    if (!receipt) throw new Error("not found");
    return { ...receipt, transactionHash: hash, gasUsed: 200_000n, effectiveGasPrice: parseGwei("15"), logs: [] };
  };
}

class FakeBroadcaster {
  sent: Hex[] = [];
  refuse = false;
  send = async (serialized: Hex) => {
    if (this.refuse) throw new AggregateError([{ details: "insufficient funds" }]);
    this.sent.push(serialized);
    return "fake route";
  };
}

class FakeNotifier {
  titles: string[] = [];
  send = (title: string) => void this.titles.push(title);
}

const OKU_POOL: Address = "0x29f804974da123e8e48acb107be76b9f2ce1b408";

function okuPosition(): Position {
  return { ...position(), key: "oku:1700", dex: "oku", tokenId: 1700n, nfpm: DEXES.oku.nfpm, pool: OKU_POOL };
}

function setUp(overrides: Partial<Config> = {}, positions: Position[] = [position()]) {
  const chain = new FakeChain();
  const broadcaster = new FakeBroadcaster();
  const notifier = new FakeNotifier();
  const bot = new PullBot(config(overrides), positions, privateKeyToAccount(generatePrivateKey()), chain as unknown as PublicClient, broadcaster as unknown as Broadcaster, notifier as unknown as Notifier);
  return { chain, broadcaster, notifier, held: positions[0]!, bot, reader: chain as unknown as PublicClient };
}

function pending(overrides: Partial<PendingTx> = {}): PendingTx {
  return { hash: `0x${"ab".repeat(32)}`, from: SELLER, to: ROUTER, value: parseEther("2949469"), input: "0x3593564c", fees: { type: "legacy", gasPrice: parseGwei("15") }, ...overrides };
}

function decoded(serialized: Hex) {
  const tx = parseTransaction(serialized as TransactionSerialized);
  const multicall = decodeFunctionData({ abi: NFPM_ABI, data: tx.data! });
  const decrease = decodeFunctionData({ abi: NFPM_ABI, data: (multicall.args![0] as Hex[])[0]! });
  return { tx, soldMin: (decrease.args![0] as { amount0Min: bigint }).amount0Min };
}

const settle = () => Bun.sleep(30);

describe("blind pull behind a pending transaction", () => {
  test("copies a legacy gas price to the wei and guards at the trigger", async () => {
    const { bot, broadcaster, held } = setUp();
    await bot.start();
    bot.onPendingTransaction(pending({ fees: { type: "legacy", gasPrice: 627_064_613_163n } }), "test");
    await settle();
    const { tx, soldMin } = decoded(broadcaster.sent[0]!);
    expect(tx.type).toBe("legacy");
    expect(tx.gasPrice).toBe(627_064_613_163n);
    expect(tx.nonce).toBe(CHAIN_NONCE);
    expect(tx.to?.toLowerCase()).toBe(DEXES.xswap.nfpm);
    expect(tx.chainId).toBe(50);
    expect(soldMin).toBe(held.triggerGuard);
  });

  test("the test switch sends the blind pull with a zero minimum and leaves the late pull guarded", async () => {
    const blind = setUp({ testNoPriceGuard: true });
    await blind.bot.start();
    blind.bot.onPendingTransaction(pending(), "test");
    await settle();
    expect(decoded(blind.broadcaster.sent[0]!).soldMin).toBe(0n);

    const late = setUp({ testNoPriceGuard: true });
    await late.bot.start();
    late.chain.price = 0.012;
    await late.bot.review(late.reader, "test");
    await settle();
    expect(decoded(late.broadcaster.sent[0]!).soldMin).toBe(late.held.lateGuard);
  });

  test("copies cap and tip of a type-2 transaction", async () => {
    const { bot, broadcaster } = setUp();
    await bot.start();
    bot.onPendingTransaction(pending({ fees: { type: "eip1559", maxFeePerGas: 18_125_000_004n, maxPriorityFeePerGas: 1_250_000_004n } }), "test");
    await settle();
    const { tx } = decoded(broadcaster.sent[0]!);
    expect(tx.maxFeePerGas).toBe(18_125_000_004n);
    expect(tx.maxPriorityFeePerGas).toBe(1_250_000_004n);
  });

  test("the same hash from a second source fires once; a second transaction takes the next nonce", async () => {
    const { bot, broadcaster } = setUp();
    await bot.start();
    bot.onPendingTransaction(pending(), "socket");
    bot.onPendingTransaction(pending(), "txpool poll");
    bot.onPendingTransaction(pending({ hash: `0x${"cd".repeat(32)}` }), "socket");
    await settle();
    expect(broadcaster.sent.map((raw) => decoded(raw).tx.nonce)).toEqual([CHAIN_NONCE, CHAIN_NONCE + 1]);
  });

  test("a stranger's small call is ignored, a stranger's call carrying the threshold fires, a plain send never does", async () => {
    const { bot, broadcaster } = setUp();
    await bot.start();
    bot.onPendingTransaction(pending({ from: STRANGER, value: parseEther("1000") }), "test");
    bot.onPendingTransaction(pending({ from: STRANGER, hash: `0x${"01".repeat(32)}`, input: "0x" }), "test");
    await settle();
    expect(broadcaster.sent.length).toBe(0);
    bot.onPendingTransaction(pending({ from: STRANGER, hash: `0x${"02".repeat(32)}` }), "test");
    await settle();
    expect(broadcaster.sent.length).toBe(1);
  });

  test("a watched sender's transfer sends no pull and puts the recipient on the watch list", async () => {
    const { bot, broadcaster } = setUp();
    await bot.start();
    bot.onPendingTransaction(pending({ to: STRANGER, input: "0x" }), "test");
    await settle();
    expect(broadcaster.sent.length).toBe(0);
    bot.onPendingTransaction(pending({ from: STRANGER, hash: `0x${"03".repeat(32)}`, value: 0n }), "test");
    await settle();
    expect(broadcaster.sent.length).toBe(1);
  });

  test("a refused send frees its nonce", async () => {
    const { bot, broadcaster, held } = setUp();
    await bot.start();
    broadcaster.refuse = true;
    bot.onPendingTransaction(pending(), "test");
    await settle();
    expect(held.attempts.length).toBe(0);
    broadcaster.refuse = false;
    bot.onPendingTransaction(pending({ hash: `0x${"04".repeat(32)}` }), "test");
    await settle();
    expect(decoded(broadcaster.sent[0]!).tx.nonce).toBe(CHAIN_NONCE);
  });

  test("the wallet's nonce is followed while no pull is open", async () => {
    const { bot, broadcaster, chain, reader } = setUp();
    await bot.start();
    chain.latestNonce = CHAIN_NONCE + 3;
    await bot.review(reader, "test");
    bot.onPendingTransaction(pending(), "test");
    await settle();
    expect(decoded(broadcaster.sent[0]!).tx.nonce).toBe(CHAIN_NONCE + 3);
  });

  test("two positions: one pending transaction fires two nonces, and only the pool that crossed gets its own nonce replaced", async () => {
    const xswap = position();
    const oku = okuPosition();
    const { bot, broadcaster, chain, reader } = setUp({}, [xswap, oku]);
    await bot.start();
    bot.onPendingTransaction(pending(), "test");
    await settle();
    const blind = broadcaster.sent.map((raw) => decoded(raw).tx);
    expect(blind.map((tx) => tx.nonce)).toEqual([CHAIN_NONCE, CHAIN_NONCE + 1]);
    expect(blind.map((tx) => tx.to?.toLowerCase())).toEqual([DEXES.xswap.nfpm, DEXES.oku.nfpm]);

    chain.priceByPool.set(OKU_POOL, 0.012);
    await bot.review(reader, "test");
    await settle();
    expect(broadcaster.sent.length).toBe(3);
    const replacement = decoded(broadcaster.sent[2]!).tx;
    expect(replacement.nonce).toBe(CHAIN_NONCE + 1);
    expect(replacement.to?.toLowerCase()).toBe(DEXES.oku.nfpm);
    expect(xswap.attempts[0]!.late).toBe(false);
    expect(oku.attempts[0]!.late).toBe(true);
  });

  test("dry run sends nothing", async () => {
    const { bot, broadcaster } = setUp({ dryRun: true });
    await bot.start();
    bot.onPendingTransaction(pending(), "test");
    await settle();
    expect(broadcaster.sent.length).toBe(0);
  });
});

describe("after the block", () => {
  test("a mined pull marks the position pulled and nothing more is sent", async () => {
    const { bot, broadcaster, chain, held, reader } = setUp();
    await bot.start();
    bot.onPendingTransaction(pending(), "test");
    await settle();
    chain.price = 0.008;
    chain.latestNonce = CHAIN_NONCE + 1;
    chain.receipts.set(held.attempts[0]!.hashes[0]!, { status: "success", blockNumber: 101n, transactionIndex: 5 });
    await bot.review(reader, "test");
    await settle();
    expect(held.state).toBe("pulled");
    expect(held.attempts.length).toBe(0);
    expect(broadcaster.sent.length).toBe(1);
  });

  test("a blind pull still pending when the price has crossed is replaced: same nonce, top cap, tip up 10%, late floor as guard", async () => {
    const { bot, broadcaster, chain, held, reader } = setUp();
    await bot.start();
    bot.onPendingTransaction(pending({ fees: { type: "legacy", gasPrice: parseGwei("15") } }), "test");
    await settle();
    chain.price = 0.012;
    await bot.review(reader, "test");
    await settle();
    expect(broadcaster.sent.length).toBe(2);
    const { tx, soldMin } = decoded(broadcaster.sent[1]!);
    expect(tx.nonce).toBe(CHAIN_NONCE);
    expect(tx.maxFeePerGas).toBe(parseEther("1") / 500_000n);
    expect(tx.maxPriorityFeePerGas).toBe((parseGwei("15") * 110n) / 100n + 1n);
    expect(soldMin).toBe(held.lateGuard);
    await bot.review(reader, "test");
    await settle();
    expect(broadcaster.sent.length).toBe(2);
  });

  test("a sale nobody saw pending gets a late pull once the price is past the trigger, not before", async () => {
    const { bot, broadcaster, chain, reader } = setUp();
    await bot.start();
    chain.price = 0.016;
    await bot.review(reader, "test");
    await settle();
    expect(broadcaster.sent.length).toBe(0);
    chain.price = 0.0149;
    await bot.review(reader, "test");
    await settle();
    expect(broadcaster.sent.length).toBe(1);
    expect(decoded(broadcaster.sent[0]!).tx.nonce).toBe(CHAIN_NONCE);
  });

  test("between late floor and trigger: a late pull only in the blocks right after a blind one", async () => {
    const { bot, broadcaster, chain, held, reader } = setUp();
    await bot.start();
    bot.onHead(100n);
    bot.onPendingTransaction(pending(), "test");
    await settle();
    chain.latestNonce = CHAIN_NONCE + 1;
    chain.receipts.set(held.attempts[0]!.hashes[0]!, { status: "reverted", blockNumber: 101n, transactionIndex: 3 });
    chain.blockNumber = 101n;
    chain.price = 0.0165;
    await bot.review(reader, "test");
    await settle();
    expect(broadcaster.sent.length).toBe(2);
    expect(decoded(broadcaster.sent[1]!).tx.nonce).toBe(CHAIN_NONCE + 1);

    const quiet = setUp();
    await quiet.bot.start();
    quiet.chain.price = 0.0165;
    await quiet.bot.review(quiet.reader, "test");
    await settle();
    expect(quiet.broadcaster.sent.length).toBe(0);
  });

  test("late pulls that keep reverting stop after five", async () => {
    const { bot, broadcaster, chain, held, reader } = setUp();
    await bot.start();
    chain.price = 0.012;
    for (let round = 0; round < 8; round++) {
      await bot.review(reader, "test");
      await settle();
      const attempt = held.attempts[0];
      if (attempt) {
        chain.latestNonce = attempt.nonce + 1;
        chain.receipts.set(attempt.hashes[0]!, { status: "reverted", blockNumber: 101n + BigInt(round), transactionIndex: 0 });
      }
    }
    expect(broadcaster.sent.length).toBe(5);
    expect(held.state).toBe("armed");
  });
});
