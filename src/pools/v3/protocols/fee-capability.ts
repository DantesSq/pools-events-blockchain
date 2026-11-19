import { venuePoolKeys, venueTickSpacingFor, type V3Protocol, type V3Venue } from "./protocol";

/**
 * The fee CAPABILITY seam: how often `fee()` must be read, and what has to be true before a
 * deployment is allowed to say "not every block".
 *
 * Two decisions live here and they are deliberately not the same decision:
 *
 *   READ CADENCE      `feeReadCadence(protocol)` — "static" stops issuing `fee()` on every state
 *                     wave; "dynamic" keeps issuing it, block-coherent with slot0/liquidity/window.
 *   ADMISSION         `feeAdmission(...)` — whether a specific pool may be admitted to the exact
 *                     path at all, given what it actually reported.
 *
 * NEITHER IS DERIVED FROM `V3Protocol.feeIsDynamic`. That flag is about whether the fee is the pool
 * KEY. Reading it as a read-cadence answer retires the always-read-fee guard for every fork the
 * registry has not classified, which is precisely the population that guard exists to protect —
 * `cache/sources.ts` says the same thing from the other end, and the split is load-bearing on both
 * sides. The two flags agreeing on today's four protocols is a coincidence of this registry's
 * contents, not a fact about v3 forks.
 *
 * WHY A STATIC FEE NEEDS AN ADMISSION CHECK AT ALL. "Immutable" is a claim about deployed bytecode,
 * and admission is where this system turns claims about bytecode into per-pool evidence — the same
 * discipline `factory()` gets. A pool that reports a fee its protocol does not enable, or a
 * fee/tickSpacing pair that is not on that protocol's ladder, is not a pool this descriptor
 * describes. Caching its fee forever off the strength of a factory address would be the one silent
 * failure this whole plane is built to prevent: ticks exact, price exact, every step mispriced.
 */

/** What the tick cache should do about `fee()`, in its own vocabulary. */
export type FeeReadCadence = "static" | "dynamic";

/**
 * How often `fee()` must cross the wire for this deployment.
 *
 * `unclassified` maps to `"dynamic"`, not to a throw: reading the fee every block is always sound
 * and never cheaper, so an unclassified fork degrades to today's behaviour rather than failing. It
 * is `feeAdmission` that refuses it the exact path — the refusal belongs where a pool is
 * classified, not where a call list is built.
 */
export function feeReadCadence(protocol: V3Protocol): FeeReadCadence {
  return protocol.feeMutability === "immutable" ? "static" : "dynamic";
}

export type FeeAdmission =
  /** the pool may be quoted exactly, with `cadence` deciding whether `fee()` rides every wave */
  | { readonly ok: true; readonly cadence: FeeReadCadence }
  /** it may not — `reason` is the verdict, and the caller must quarantine rather than guess */
  | { readonly ok: false; readonly reason: FeeAdmissionFailure; readonly detail: string };

export type FeeAdmissionFailure =
  /** the protocol descriptor makes no claim about the fee's mutability */
  | "unclassified-fee-semantics"
  /** an immutable-fee protocol whose pool would not report its fee — nothing to cache, nothing to check */
  | "fee-unreadable"
  /** the live fee is not one of this protocol's enabled tiers */
  | "fee-not-a-tier"
  /** the live fee and the pool's own tickSpacing are not a pair this protocol deploys */
  | "fee-spacing-mismatch";

/**
 * May this pool enter the exact path, and at what fee cadence?
 *
 * `observedFee` / `observedTickSpacing` are what the POOL reported — `fee()` and `tickSpacing()`,
 * both already read by `pool-prober`, so this costs no extra call. `undefined` means the call did
 * not answer, which is not the same as a zero.
 *
 * THE CHECK ONLY BINDS AN IMMUTABLE-FEE PROTOCOL. On a mutable-fee fork the live fee is expected to
 * disagree with any tier ladder — that is what mutable means — so demanding agreement there would
 * reject every Slipstream pool. What protects those is the read itself: `fee()` on every wave, and a
 * failed read blocking the composite.
 *
 * TAKES A VENUE, NOT A PROTOCOL. The ladder that binds is the DEPLOYMENT's: a sibling factory can
 * enable a different key set (`V3Deployment.poolKeyTable`), and admitting a pool against another
 * deployment's ladder either rejects a legitimate tier or accepts one this factory never deploys.
 * Mutability itself stays protocol-level — no deployment has diverged on it — so `feeReadCadence`
 * still takes the protocol.
 */
export function feeAdmission(
  venue: V3Venue,
  observed: { fee?: number; tickSpacing?: number }
): FeeAdmission {
  const { protocol } = venue;
  if (protocol.feeMutability === "unclassified") {
    return {
      ok: false,
      reason: "unclassified-fee-semantics",
      detail:
        `${protocol.id} declares no fee mutability. A fee cadence cannot be inferred from ` +
        `poolKeyKind or feeIsDynamic, so the pool stays out of the exact path (shadow) until the ` +
        `descriptor says which it is.`,
    };
  }

  if (protocol.feeMutability === "mutable") {
    // Nothing to verify: the live fee is authoritative and is re-read every block.
    return { ok: true, cadence: "dynamic" };
  }

  const { fee, tickSpacing } = observed;
  if (fee === undefined || !Number.isFinite(fee)) {
    return {
      ok: false,
      reason: "fee-unreadable",
      detail:
        `${protocol.id} claims an immutable fee, and the pool did not report one. There is no ` +
        `value to cache and no way to check the claim, so it is not admitted.`,
    };
  }

  const ladder = venuePoolKeys(venue);
  if (!ladder.includes(fee)) {
    return {
      ok: false,
      reason: "fee-not-a-tier",
      detail:
        `pool reports fee ${fee}, which is not an enabled tier of ${protocol.id} deployment ` +
        `${venue.deployment.factory} (${ladder.join(", ")}). A fee-keyed pool outside the ladder ` +
        `is not this deployment's pool, whatever its factory answered.`,
    };
  }

  if (tickSpacing !== undefined) {
    let expected: number;
    try {
      expected = venueTickSpacingFor(venue, fee);
    } catch (err) {
      return {
        ok: false,
        reason: "fee-not-a-tier",
        detail: `${protocol.id} tickSpacingFor(${fee}): ${err instanceof Error ? err.message : err}`,
      };
    }
    if (expected !== tickSpacing) {
      return {
        ok: false,
        reason: "fee-spacing-mismatch",
        detail:
          `pool reports fee ${fee} with tickSpacing ${tickSpacing}, but ${protocol.id} pairs ` +
          `${fee} with ${expected}. The two disagreeing means the pool is not on this fork's ` +
          `ladder — Pancake pairs 2500 with 50 where Uniswap pairs 3000 with 60, so the wrong ` +
          `descriptor produces exactly this shape.`,
      };
    }
  }

  return { ok: true, cadence: "static" };
}
