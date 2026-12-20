import { Database } from "bun:sqlite";
import { zeroAddress } from "viem";
import type { DiscoveryDeployment } from "../targets";

/** The scan tool's own schema, as its files have it. */
const SCAN_SCHEMA = `
  CREATE TABLE pools (protocol TEXT NOT NULL, family TEXT NOT NULL, factory TEXT NOT NULL, pool TEXT NOT NULL,
    token0 TEXT, token1 TEXT, fee INTEGER, tick_spacing INTEGER, hooks TEXT, extra TEXT,
    block INTEGER NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL, PRIMARY KEY (protocol, pool));
  CREATE INDEX pools_block ON pools(protocol, block);
  CREATE TABLE coverage (protocol TEXT PRIMARY KEY, family TEXT, factory TEXT, from_block INTEGER, scanned_to INTEGER, updated TEXT);
  CREATE TABLE segments (id INTEGER PRIMARY KEY, from_block INTEGER, to_block INTEGER, scanned_to INTEGER);
`;

export type ScanFixtureRow = {
  pool: string; token0: unknown; token1: unknown; block: number; logIndex: number;
  fee?: unknown; tickSpacing?: unknown; hooks?: unknown; family?: string; factory?: string;
};

const WMATIC = "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270";
const USDC = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359";
const USDC_E = "0x2791bca1f2de4661ed88a30c99a7a9449aa84174";
const WETH = "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619";

/** Rows copied from the scans of 2026-12-20 (`POLYGON.db`, `ARBITRUM.db`), so the derivations run against the registered deployments. */
export const SCANNED = {
  quickswapV2: { pool: "0xd899e25f21222abe4e6212a7adb26190b5976268", token0: "0x55bee1bd3eb9986f6d2d963278de09ee92a3ef1d",
    token1: "0xf6ad3ccf71abb3e12becf6b3d2a74c963859adcd", block: 5_024_576, logIndex: 0 },
  uniswapV2: { pool: "0x1f0c5400a3c7e357cc7c9a3d2f7fe6ddf629d868", token0: WMATIC, token1: USDC, block: 53_479_266, logIndex: 253 },
  sushiswapV2: { pool: "0xc4e595acdd7d12fec385e5da5d43160e8a0bac0e", token0: WMATIC, token1: WETH, block: 11_333_973, logIndex: 13 },
  uniswapV3: { pool: "0x6bad0f9a89ca403bb91d253d385cec1a2b6eca97", token0: WETH, token1: "0x8f3cf7ad23cd3cadbd9735aff958023239c6a063",
    fee: 3000, tickSpacing: 60, block: 22_757_913, logIndex: 99 },
  sushiswapV3: { pool: "0x21988c9cfd08db3b5793c2c6782271dc94749251", token0: WMATIC, token1: USDC_E,
    fee: 500, tickSpacing: 10, block: 41_117_439, logIndex: 231 },
  pancakeswapV2Arbitrum: { pool: "0x0d39d54ce32eb8690c9eb2c76ea092897e478e9b", token0: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    token1: "0x912ce59144191c1204e64559fe8253a0e49e6548", block: 120_027_762, logIndex: 0 },
  pancakeswapV3Arbitrum: { pool: "0x097ed118c1690c26bd30eebccfe3c334bd41463d", token0: "0x47b2286a76acf9a99b30c8d8261ef6eb066dafc7",
    token1: "0xf6024fa6cfbd03675b68befea86e49cf382bd1b2", fee: 500, tickSpacing: 10, block: 101_036_145, logIndex: 0 },
} satisfies Record<string, ScanFixtureRow>;

const HOOKS_IN_ONE_BLOCK = "0x39b5340e05879b8980406737bd1f449844e38088";
const TOKEN_A = "0x5c2ed810328349100a66b82b78a1791b101c9d61";
const TOKEN_B = "0xdbf31df14b66535af65aac99c32e9ea844e14501";
const TOKEN_C = "0xf8a57c1d3b9629b77b6726a042ca48990a84fb49";

/** Polygon's v4 rows in chain order: two without hooks, one with the dynamic-fee flag as the scan stores it, three of one block. */
export const SCANNED_V4 = {
  first: { pool: "0x15484bc239f7554e7ead77c45834c722d3f74a9b20826fdf21bbb1b026444286", token0: WMATIC, token1: USDC,
    fee: 500, tickSpacing: 10, hooks: zeroAddress, block: 67_012_640, logIndex: 182 },
  second: { pool: "0xaa4c2e1b91918d9628923aaac4c1bfb4e90ce2a3506c08a6d9d76c0405a2d0eb", token0: USDC,
    token1: "0xc2132d05d31c914a87c6611c10748aeb04b58e8f", fee: 3000, tickSpacing: 60, hooks: zeroAddress, block: 67_059_630, logIndex: 369 },
  dynamic: { pool: "0x8c990268b2272dcabb6652b25f67b1eea5fbdaa3e7602af346d653dd9cd983e5", token0: zeroAddress, token1: USDC,
    fee: -8_388_608, tickSpacing: 60, hooks: "0x12a8746e179fcd6e4dc04d1bb87c564ccc299080", block: 73_617_141, logIndex: 222 },
  sameBlock: [
    { pool: "0x4ab374723b7c36f16513af29449fd338e6bc652901371991bbe1852783e05edf", token0: TOKEN_A, token1: TOKEN_C,
      fee: 0, tickSpacing: 10, hooks: HOOKS_IN_ONE_BLOCK, block: 87_832_727, logIndex: 920 },
    { pool: "0xa3f7243a0867e6e2fd98a87ca21db60fb77482ce954db47b124742a1ae1187fe", token0: TOKEN_B, token1: TOKEN_C,
      fee: 0, tickSpacing: 10, hooks: HOOKS_IN_ONE_BLOCK, block: 87_832_727, logIndex: 921 },
    { pool: "0x97da6dfb3cfde435e94f8abac992170e47ee1961fd3fb2531587e14cf936286b", token0: TOKEN_A, token1: TOKEN_B,
      fee: 0, tickSpacing: 10, hooks: HOOKS_IN_ONE_BLOCK, block: 87_832_727, logIndex: 922 },
  ],
} satisfies Record<string, ScanFixtureRow | ScanFixtureRow[]>;

/**
 * A scan file, in memory unless given a `path`, holding `rows` for one deployment, read from its
 * first block to `scannedTo` in one finished segment unless `segments` says otherwise.
 */
export function scanFile(deployment: DiscoveryDeployment, rows: readonly ScanFixtureRow[], options: {
  scannedTo: bigint; fromBlock?: bigint; protocol?: string; segments?: { from: bigint; to: bigint; scannedTo: bigint }[]; path?: string;
}): Database {
  const { target, deployBlock } = deployment;
  const protocol = options.protocol ?? `${target.protocol}-${target.family}`;
  const fromBlock = options.fromBlock ?? deployBlock;
  const file = new Database(options.path ?? ":memory:");
  file.exec(SCAN_SCHEMA);
  file.query("INSERT INTO coverage VALUES (?, ?, ?, ?, ?, 'now')").run(protocol, target.family, target.sourceAddress, fromBlock, options.scannedTo);
  for (const segment of options.segments ?? [{ from: fromBlock, to: options.scannedTo, scannedTo: options.scannedTo }]) {
    file.query("INSERT INTO segments (from_block, to_block, scanned_to) VALUES (?, ?, ?)").run(segment.from, segment.to, segment.scannedTo);
  }
  const insert = file.query("INSERT INTO pools VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)");
  for (const row of rows) {
    insert.run(protocol, row.family ?? target.family, row.factory ?? target.sourceAddress, row.pool, row.token0 as string, row.token1 as string,
      (row.fee ?? null) as number | null, (row.tickSpacing ?? null) as number | null, (row.hooks ?? null) as string | null,
      row.block, `0xtx${row.block}`, row.logIndex);
  }
  return file;
}
