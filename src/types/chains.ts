export type EthL2Chain =
  | "SCROLL" | "TAIKO" | "ZKSYNCERA" | "POLYGONZKEVM" | "STARKNET" | "ETHERLINK" | "AVAX" | "OPTIMISM"
  | "ASSETHUB" | "ETHW" | "EVA" | "ETHS" | "MANTA" | "MODE" | "MANTLE" | "SONEIUM"
  | "BLAST" | "ZKLINK" | "FUEL" | "MINT" | "ABSTRACT" | "AIHI" | "CARFI" | "BOB";

export type NormalizedChain =
  "BSC" | "ETH" | "ARBITRUM" | "BASE" | "TRX" | "LINEA" | "SOL" | "POLYGON" | "TON"
  | EthL2Chain | "SEIEVM" | "SEI_COSMOS" | "0G" | "GNOSIS" | "CELO" | "SONIC" | "RONIN" | "APTOS"
  | "ALGO" | "BERA" | "XLAYER" | "WORLDCHAIN" | "MONAD" | "HYPE" | "HYPEREVM" | "INJ"
  | "NEAR" | "FANTOM" | "KAIA" | "SUI" | "GLMR" | "OSMOSIS" | "UNICHAIN" | "INK"
  | "MEZO" | "FOGO" | "CONVERGE" | "PLUME" | "XRPLEVM" | "PLASMA" | "CREDITCOIN"
  | "STACKS" | "MOCA" | "MEGAETH" | "XRPL" | "HYPERCORE" | "CITREA" | "ROBINHOOD"
  | "ATOM" | "EVMOS" | "KUJIRA" | "NEUTRON" | "TIA" | "STARGAZE" | "SEDA"
  | "DYMENSION" | "PROVENANCE" | "NOBLE" | "PYTHNET" | "CHZ" | "ADA" | "XLM"
  | "FIL" | "FILEVM" | "OKTC" | "NEO3" | "XRP" | "IOTA" | "ONT" | "MANTRA" | "VANRY" | "BCH"
  | "DOT" | "WARDEN" | "MAPO" | "KUB";
