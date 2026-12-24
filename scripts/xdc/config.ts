import { getAddress, isAddress, parseEther, type Address } from "viem";
import { english } from "viem/accounts";
import { DEFAULT_WATCHED_SENDER, DEXES, type DexKey } from "./constants";
import type { Config, PositionSpec } from "./types";

function numberFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) throw new Error(`Invalid ${name}="${raw}" (a number of at least ${min})`);
  return value;
}

function listFromEnv(name: string): string[] {
  return (process.env[name] ?? "").split(",").map((part) => part.trim()).filter(Boolean);
}

function addressesFromEnv(name: string, fallback: Address[]): Address[] {
  const raw = listFromEnv(name);
  if (raw.length === 0) return fallback;
  for (const entry of raw) if (!isAddress(entry)) throw new Error(`Invalid address in ${name}: ${entry}`);
  return raw.map((entry) => getAddress(entry));
}

/** "oku:1670", "oku:1670@0.0165" (trigger price, quote per sold token) or "xswap:6212@40%" (share of the range crossed). */
function parsePositionSpecs(raw: string[]): PositionSpec[] {
  const specs: PositionSpec[] = [];
  for (const entry of raw) {
    const [idPart = "", triggerPart] = entry.split("@");
    const [dex = "", tokenId = ""] = idPart.split(":");
    if (!(dex in DEXES)) throw new Error(`Unknown DEX in POSITIONS entry "${entry}" (known: ${Object.keys(DEXES).join(", ")})`);
    if (!/^\d+$/.test(tokenId)) throw new Error(`Invalid token id in POSITIONS entry "${entry}"`);
    const spec: PositionSpec = { dex: dex as DexKey, tokenId: BigInt(tokenId) };
    if (triggerPart?.endsWith("%")) {
      const pct = Number(triggerPart.slice(0, -1));
      if (!(pct > 0 && pct <= 100)) throw new Error(`Invalid share in POSITIONS entry "${entry}" (above 0%, up to 100%)`);
      spec.triggerCrossedPct = pct;
    } else if (triggerPart) {
      const price = Number(triggerPart);
      if (!(price > 0)) throw new Error(`Invalid trigger price in POSITIONS entry "${entry}"`);
      spec.triggerPrice = price;
    }
    specs.push(spec);
  }
  return specs;
}

/** The wallet is the address at m/44'/60'/0'/0/MNEMONIC_INDEX. The phrase never appears in an error. */
function mnemonicFromEnv(): Config["mnemonic"] {
  const phrase = process.env.MNEMONIC?.trim().split(/\s+/).join(" ");
  if (!phrase) return undefined;
  const words = phrase.split(" ");
  if (![12, 15, 18, 21, 24].includes(words.length)) throw new Error("Invalid MNEMONIC (a BIP-39 phrase of 12, 15, 18, 21 or 24 words)");
  // viem derives an address from any words without complaint, and it exposes no checksum check.
  // A phrase that passes here but is wrong is caught by OWNER and by the positions' ownership check.
  const unknownAt = words.findIndex((word) => !english.includes(word));
  if (unknownAt !== -1) throw new Error(`Invalid MNEMONIC: word ${unknownAt + 1} is not in the English BIP-39 list`);
  const addressIndex = numberFromEnv("MNEMONIC_INDEX", 0, 0);
  if (!Number.isInteger(addressIndex)) throw new Error("Invalid MNEMONIC_INDEX (a whole number)");
  return { phrase, addressIndex };
}

export function loadConfig(): Config {
  const dryRun = process.argv.includes("--dry-run");
  const mnemonic = mnemonicFromEnv();
  const owner = addressesFromEnv("OWNER", [])[0];
  if (!mnemonic && !dryRun) throw new Error("MNEMONIC is required unless --dry-run is given");
  if (!mnemonic && !owner) throw new Error("A dry run without MNEMONIC needs OWNER=0x… to find the positions");

  const wssUrl = process.env.WSS_URL?.trim();
  if (!wssUrl) throw new Error("WSS_URL is required (the socket that pushes heads and pending hashes)");

  const testNoPriceGuard = process.env.TEST_NO_PRICE_GUARD === "1";
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const telegramChat = process.env.TELEGRAM_CHAT_ID?.trim();
  const pushoverToken = process.env.PUSHOVER_TOKEN?.trim();
  const pushoverUser = process.env.PUSHOVER_USER?.trim();

  return {
    dryRun,
    mnemonic,
    owner,
    positionSpecs: parsePositionSpecs(listFromEnv("POSITIONS")),
    wssUrl,
    rpcUrl: process.env.RPC_URL?.trim() || "https://rpc.ankr.com/xdc",
    extraBroadcastRpcs: listFromEnv("BROADCAST_RPCS"),
    broadcastPaidOnly: process.env.BROADCAST_PAID_ONLY === "1",
    testNoPriceGuard,
    watchedSenders: addressesFromEnv("WATCH_SENDERS", [DEFAULT_WATCHED_SENDER]),
    followTransfers: process.env.FOLLOW_TRANSFERS !== "0",
    // Without the guard a stranger's large call would remove the positions for real, so only watched senders fire in that mode.
    fireOnValueWei: testNoPriceGuard ? 0n : parseEther(String(numberFromEnv("FIRE_ON_VALUE_XDC", 250_000, 0))),
    triggerCrossedPct: numberFromEnv("TRIGGER_CROSSED_PCT", 50, 1),
    lateFloorCrossedPct: numberFromEnv("LATE_FLOOR_CROSSED_PCT", 25, 1),
    lateBudgetWei: parseEther(String(numberFromEnv("LATE_BUDGET_XDC", 1, 0.01))),
    lookupSockets: numberFromEnv("LOOKUP_SOCKETS", 6, 0),
    txpoolPollMs: numberFromEnv("TXPOOL_POLL_MS", 500, 0),
    pricePollMs: numberFromEnv("PRICE_POLL_MS", 1_000, 250),
    telegram: telegramToken && telegramChat ? { token: telegramToken, chatId: telegramChat } : undefined,
    pushover: pushoverToken && pushoverUser ? { token: pushoverToken, user: pushoverUser } : undefined,
  };
}
