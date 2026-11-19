import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { ETHEREUM } from "@/chains/ethereum";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { createEndpointClient, type EndpointClient, type RequestInstrument } from "../endpoint-client";
import { RpcError } from "../errors";
import { createRpcPool } from "../pool";
import { DEFAULT_MULTICALL_SIZES, DEFAULT_RANGES, probeEndpoint, type EndpointReport, type ProbeSpec } from "../probe";

const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

maybe("endpoint capabilities — live", () => {
  it("measures batch support with the shared probe and saves the evidence", async () => {
    const startedAt = new Date().toISOString();
    const deadline = Date.now() + 210_000;
    const requestLimit = 200;
    let sent = 0;
    let exhausted = false;
    let status = "failed";
    const reports: EndpointReport[] = [];
    const venue = allV2Venues().find((entry) => entry.deployment.chain === ETHEREUM.chain && entry.protocol.flavor === "univ2")!;
    const spec: ProbeSpec = {
      chainId: ETHEREUM.chainId,
      emitter: venue.deployment.factory,
      sparseEvent: venue.protocol.events.pairCreated,
      denseEvent: venue.protocol.events.sync,
      ranges: DEFAULT_RANGES,
      multicall3: ETHEREUM.multicall3,
      multicallSizes: DEFAULT_MULTICALL_SIZES,
    };

    try {
      for (const rpc of ETHEREUM.rpcs) {
        let singles!: EndpointClient;
        const pool = createRpcPool({
          config: { ...ETHEREUM, rpcs: [{ ...rpc, roles: ["head"] }] },
          log: { warn: () => {} },
          createClient: (url, instrument) => {
            const budgeted: RequestInstrument = (method, send) => instrument(method, () => {
              if (sent >= requestLimit || Date.now() >= deadline) {
                exhausted = true;
                throw new RpcError("Probe budget exhausted", { method, knownKind: "execution" });
              }
              sent += 1;
              return send();
            });
            singles = createEndpointClient(url, { instrument: budgeted, supportsBatch: false });
            return createEndpointClient(url, { instrument: budgeted, supportsBatch: true });
          },
        });
        const report = await pool.use({ role: "head" }, async (batched, endpoint) => {
          const issue = () => endpoint.together(2, () => Promise.allSettled([batched.getBlockNumber({ cacheTime: 0 }), batched.getChainId()]));
          let pair: ReturnType<typeof issue> | undefined;
          const result = () => pair ??= issue();
          return probeEndpoint(singles, rpc.url, spec, {
            getBlockNumber: async () => {
              const [head] = await result();
              if (head.status === "rejected") throw head.reason;
              return head.value;
            },
            getChainId: async () => {
              const [, chain] = await result();
              if (chain.status === "rejected") throw chain.reason;
              return chain.value;
            },
          });
        });
        reports.push(report);
        console.log(`[3c probe] ${new URL(rpc.url).hostname}: batch=${String(report.supportsBatch)}, usable=${report.usable}`);
      }
      expect(exhausted).toBe(false);
      expect(reports).toHaveLength(ETHEREUM.rpcs.length);
      expect(reports.some((report) => report.supportsBatch === true)).toBe(true);
      status = "passed";
    } finally {
      const path = `data/rpc-probe.${ETHEREUM.chain}.${startedAt.replace(/[:.]/g, "-")}.json`;
      await mkdir("data", { recursive: true });
      await writeFile(path, JSON.stringify({ chain: ETHEREUM.chain, measuredAt: startedAt, finishedAt: new Date().toISOString(), batchSize: 2, status, sent, requestLimit, reports }, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
      console.log(`[3c probe] ${status}; ${sent}/${requestLimit} requests; report: ${path}`);
    }
  }, 240_000);
});
