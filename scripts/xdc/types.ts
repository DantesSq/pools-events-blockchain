import type { Address, Hash, Hex } from "viem";
import type { DexKey } from "./constants";

export type FeeFields =
  | { type: "legacy"; gasPrice: bigint }
  | { type: "eip1559"; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

export interface PendingTx {
  hash: Hash;
  from: Address;
  to: Address | null;
  value: bigint;
  input: Hex;
  fees: FeeFields;
}

export interface PositionSpec {
  dex: DexKey;
  tokenId: bigint;
  triggerPrice?: number;
  triggerCrossedPct?: number;
}

export interface Token {
  address: Address;
  symbol: string;
  decimals: number;
}

/** One nonce of the bot's wallet carrying a pull. A replacement keeps the nonce and adds a hash. */
export interface Attempt {
  nonce: number;
  hashes: Hash[];
  fees: FeeFields;
  late: boolean;
  replacementsRefused: number;
  /** the pending transaction this pull was sent to land behind */
  behind?: Hash;
  sentAtMs: number;
}

export interface Position {
  key: string;
  dex: DexKey;
  tokenId: bigint;
  nfpm: Address;
  pool: Address;
  sold: Token;
  quote: Token;
  soldIsToken0: boolean;
  feeTier: number;
  sqrtLowerX96: bigint;
  sqrtUpperX96: bigint;
  liquidity: bigint;
  /** Prices are quote per sold token, so a sale always moves them down, whichever token is token0. */
  rangeHigh: number;
  rangeLow: number;
  triggerPrice: number;
  lateFloorPrice: number;
  /** Sold-token amounts the position holds at those two prices, less the margin: the on-chain minimums. */
  triggerGuard: bigint;
  lateGuard: bigint;
  gasLimit: bigint;
  state: "armed" | "pulled";
  attempts: Attempt[];
  blindFiredAtBlock?: bigint;
  latePullsReverted: number;
  lastSeenPrice?: number;
}

export interface Config {
  dryRun: boolean;
  mnemonic?: { phrase: string; addressIndex: number };
  owner?: Address;
  positionSpecs: PositionSpec[];
  wssUrl: string;
  rpcUrl: string;
  extraBroadcastRpcs: string[];
  broadcastPaidOnly: boolean;
  /** Tests only: a blind pull carries a zero minimum, so it removes the position at any price. */
  testNoPriceGuard: boolean;
  watchedSenders: Address[];
  followTransfers: boolean;
  fireOnValueWei: bigint;
  triggerCrossedPct: number;
  lateFloorCrossedPct: number;
  lateBudgetWei: bigint;
  lookupSockets: number;
  txpoolPollMs: number;
  pricePollMs: number;
  telegram?: { token: string; chatId: string };
  pushover?: { token: string; user: string };
}

export interface ChainListener {
  onPendingTransaction(tx: PendingTx, source: string): void;
  onHead(blockNumber: bigint): void;
  onTrouble(what: string): void;
}
