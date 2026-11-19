import type { Address } from "viem";
import type { EffectiveWhitelist } from "../../whitelist/manager";

export function trackedTokens(whitelist: EffectiveWhitelist): Set<Address> {
  const tokens = new Set<Address>();
  for (const token of whitelist.tokens.values()) {
    // address(0) stands in for WETH in v4 pools; no v2 pair holds it
    if (token.aliasOf) continue
    tokens.add(token.address);
  }
  return tokens;
}
