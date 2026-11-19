import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import { V2_PROTOCOLS } from "./registry";

/**
 * "Which registered v2 fork owns this factory, on this chain?"
 *
 * The v2 twin of `pools/v3/generic/probe.ts:buildFactoryIndex`, and it exists for the same reason:
 * FACTORY IDENTITY BEATS dexId. A pool arrives labelled by whatever discovery called it — a
 * DexScreener `dexId`, a config string, a guess — and none of those is authoritative. The pair's own
 * `factory()` is: it is set in the constructor by the contract that deployed it and cannot change.
 *
 * THE INDEX IS KEYED ON (chain, factory) AND NEVER ON THE BARE ADDRESS. That is measured in this
 * repo, twice over, not a hygiene rule:
 *
 *  - Uniswap v2's factory is the SAME ADDRESS on BASE and BSC —
 *    `0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6` (`uniswap/chains/base.ts`, `uniswap/chains/bsc.ts`).
 *    Same deployer, same nonce; the two deployments are identical down to the router, so there is
 *    nothing in the ADDRESS that tells them apart and the chain is the only discriminator that
 *    exists. An address-keyed index answers "uniswap" for both — including for a chain where that
 *    address is not Uniswap at all, because a hit on ETH would be served from the BASE entry.
 *  - SushiSwap's BASE **v3** factory is byte-identical to its BSC **v2** factory —
 *    `0xc35DADB65012eC5796536bD9864eD8773aBc74C4` (same deployer, same nonce, different chain). That
 *    one crosses families: an address-keyed lookup hands a constant-product pair to a
 *    concentrated-liquidity reader, or the reverse.
 *
 * THERE IS NO `deployer` ROLE, and its absence is deliberate rather than an oversight. `V2Deployment`
 * has no `deployer` field because every v2 fork observed deploys pairs directly from its factory —
 * see the note on `V2Deployment`. v3's index carries both roles because PancakeSwap v3 deploys from a
 * dedicated PoolDeployer and a pool there reports the deployer, not the factory. If a v2 fork ever
 * does the same, the CREATE2 round-trip in the conformance suite fails loudly first, and the field
 * gets added to `V2Deployment` before it gets added here.
 *
 * THE REGISTRY IS READ, NEVER WRITTEN. Nothing here mutates `V2_PROTOCOLS`. A pair whose factory is
 * absent from this index is an UNREGISTERED fork; admitting it is the caller's decision and adding a
 * protocol is a deliberate act with a conformance suite attached.
 *
 * KNOWN ASYMMETRY WITH THE V3 TWIN, deliberate and recorded. The v3 plane went deployment-aware —
 * `V3Protocol.chains` holds a non-empty LIST per chain, `FactoryIndexEntry` carries the matched
 * `venue`, and resolution runs by canonical factory (`v3VenueBySourceId`) because Aerodrome ships
 * multiple sanctioned Slipstream factories on BASE. This v2 plane keeps one deployment per
 * (protocol, chain) and no `venue` on its entries, because no observed v2 fork has shipped a second
 * same-chain generation. The day one does, this same refactor applies verbatim — and the
 * conformance suite's CREATE2 round-trip fails loudly first, exactly as it did for v3.
 */

export interface V2FactoryIndexEntry {
  /** key of `V2_PROTOCOLS` — the repo's dexId vocabulary */
  protocolId: string;
  chain: NormalizedChain;
  /** the factory as recorded in the deployment, checksummed */
  address: Address;
  /**
   * Always `"factory"`. Present so this entry is shape-compatible with v3's `FactoryIndexEntry`,
   * whose `role` distinguishes a factory from a pool deployer — a distinction v2 does not have and a
   * caller handling both families should not have to special-case.
   */
  role: "factory";
}

const indexKey = (chain: NormalizedChain, address: Address | string) =>
  `${chain}:${address.toLowerCase()}`;

/**
 * Every (chain, factory) the v2 registry knows, built fresh from `V2_PROTOCOLS`.
 *
 * Built on demand rather than cached at module load, exactly as v3's is: a test can then exercise the
 * lookup without depending on import order, and there is no stale copy to invalidate. It is eleven
 * entries; the cost is noise.
 */
export function buildV2FactoryIndex(): Map<string, V2FactoryIndexEntry> {
  const index = new Map<string, V2FactoryIndexEntry>();
  for (const protocol of Object.values(V2_PROTOCOLS)) {
    for (const deployment of Object.values(protocol.chains)) {
      index.set(indexKey(deployment.chain, deployment.factory), {
        protocolId: protocol.id,
        chain: deployment.chain,
        address: deployment.factory,
        role: "factory",
      });
    }
  }
  return index;
}

/** The registered v2 protocol that owns this factory ON THIS CHAIN, or null. */
export function lookupRegisteredV2Factory(
  chain: NormalizedChain,
  factory: Address
): V2FactoryIndexEntry | null {
  return buildV2FactoryIndex().get(indexKey(chain, factory)) ?? null;
}
