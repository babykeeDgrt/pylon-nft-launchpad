export const PARANO1D_PROTOCOL_VERSION = "2.1.0";
export const OWNER_AUTHORIZATION_VERSION = 4;

export const MAX_RPC_BODY_BYTES = 2_237_632;
export const MAX_RPC_BATCH_SIZE = 20;
export const RPC_UPSTREAM_TIMEOUT_MS = 30_000;

export const NOID_DECIMALS = 6;
export const MICRONOID_PER_NOID = 1_000_000n;
export const MAX_U64 = 18_446_744_073_709_551_615n;

// --- Native parano1d-media service & canonical media limits ---
export const DEFAULT_PARANO1D_MEDIA_URL = "https://tradedata.parano1d.org/";
export const PARANO1D_MEDIA_MAX_BODY_BYTES = 10_518_528;

export const MAX_IMAGE_BYTES = 4_194_304;
export const MAX_MANIFEST_BYTES = 8_192;
export const MAX_PNG_DIMENSION_COLLECTION = 512;
export const MAX_PNG_DIMENSION_TOKEN = 512;
export const MAX_PNG_DIMENSION_NFT = 2_048;
export const MAX_PNG_IMPORT_DIMENSION = 4_096;
export const PNG_MAX_DIM_COLLECTION = MAX_PNG_DIMENSION_COLLECTION;
export const PNG_MAX_DIM_NFT = MAX_PNG_DIMENSION_NFT;

export const MAX_RECEIPT_BYTES = 131_072;

export const MAX_MANIFEST_NAME_BYTES = 256;
export const MAX_MANIFEST_NAME_CHARS = 64;
export const MAX_MANIFEST_DESC_BYTES = 4_096;
export const MAX_MANIFEST_DESC_CHARS = 1_000;
export const MAX_MANIFEST_WEBSITE_BYTES = 2_048;

export const DOMAIN_NATIVE_METADATA_HASH = "Parano1d/native-metadata/v1\0";
export const DOMAIN_NATIVE_IMAGE_HASH = "Parano1d/native-image/v1\0";

export const MAX_CLIENT_REQUEST_BYTES = 32_768;
export const MAX_TX_INTENT_BYTES_GLOBAL = 303_495;
export const MAX_PAGED_SPEND_INPUTS = 1_020;

export const NFT_BATCH_LIMIT = 128;
export const MAX_ADDRESS_INDEX = 99_999;

export const NFT_FEE_CREDIT_MICRONOID = 100_000n;
export const MIN_LISTING_PRICE_MICRONOID = 1n;
export const LISTING_MAX_ASK_MICRONOID = 9_223_372_036_854_775_807n - 200_000n;
export const DEFAULT_DROP_RESERVATION_TTL_SECONDS = 120;
export const ESTIMATED_BLOCK_TIME_SECONDS = 10;
export const MAX_DROP_ALLOWLIST_ENTRIES = 10_000;

export const NOIDIUM_NFTS_URL = "https://noidium.com/#/nfts";

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcErrorCode =
  (typeof JSON_RPC_ERROR_CODES)[keyof typeof JSON_RPC_ERROR_CODES];

export const PYLON_RPC_ERROR_CODES = {
  UNAUTHORIZED: -32091,
  PAYMENT_REQUIRED: -32092,
  FORBIDDEN_METHOD: -32093,
  ORIGIN_DENIED: -32094,
  PAYLOAD_TOO_LARGE: -32095,
  RATE_LIMITED: -32096,
  NODE_UNAVAILABLE: -32097,
  UPSTREAM_ERROR: -32098,
  UPSTREAM_TIMEOUT: -32099,
} as const;

export type PylonRpcErrorKey = keyof typeof PYLON_RPC_ERROR_CODES;
export type PylonRpcErrorCode = (typeof PYLON_RPC_ERROR_CODES)[PylonRpcErrorKey];

export const PYLON_RPC_HTTP_STATUS: Record<PylonRpcErrorCode, number> = {
  [PYLON_RPC_ERROR_CODES.UNAUTHORIZED]: 401,
  [PYLON_RPC_ERROR_CODES.PAYMENT_REQUIRED]: 402,
  [PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD]: 403,
  [PYLON_RPC_ERROR_CODES.ORIGIN_DENIED]: 403,
  [PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE]: 413,
  [PYLON_RPC_ERROR_CODES.RATE_LIMITED]: 429,
  [PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE]: 503,
  [PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR]: 502,
  [PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT]: 504,
};

export const PARANOID_TIP_CHANGED_CODE = -32041;
export const PARANOID_INPUT_LIMIT_CODE = -32011;

export const BLOCKED_RPC_METHODS = [
  "stop",
  "paranoid_stop",
  "getBlockTemplate",
  "submitBlock",
  "paranoid_getBlockTemplate",
  "paranoid_submitBlock",
] as const;

export type BlockedRpcMethod = (typeof BLOCKED_RPC_METHODS)[number];

export const SHARED_RPC_ALLOWLIST = [
  "paranoid_blockCount",
  "paranoid_getChainInfo",
  "paranoid_getBlockHash",
  "paranoid_getBlockHeader",
  "paranoid_getBlockHeaderByHash",
  "paranoid_getHeaderByHeight",
  "paranoid_getHeaderByHash",
  "paranoid_getHistoryStepTerminal",
  "paranoid_getSlotsByOwner",
  "paranoid_getActiveSlotCount",
  "paranoid_getStateInfo",
  "paranoid_getStateMap",
  "paranoid_getTx",
  "paranoid_getBlock",
  "paranoid_getBlockDetails",
  "paranoid_getRecentTransactions",
  "paranoid_getMiningInfo",
  "paranoid_getPeerCount",
  "paranoid_getNodeStatus",
  "paranoid_estimateFee",
  "paranoid_estimateFeeDetailed",
  "paranoid_validateAddress",
  "paranoid_getSlotHints",
  "paranoid_getSlotHintsSalted",
  "paranoid_getEpochAnchor",
  "paranoid_getMempoolInfo",
  "paranoid_getMempoolSize",
  "paranoid_getMempoolStats",
  "paranoid_getMempoolEntry",
  "paranoid_verifyReceipt",
  "paranoid_getNativeProtocol",
  "paranoid_getNativeCatalog",
  "paranoid_getNativeMarket",
  "paranoid_getNativeHoldings",
  "paranoid_getContractProtocol",
  "paranoid_previewObjectCall",
  "paranoid_createObject",
  "paranoid_getObjectStatus",
  "paranoid_getObjectInstances",
  "paranoid_verifyObjectReceipt",
  "paranoid_prepareNativeIntent",
  "paranoid_submitTxIntent",
] as const;

export type SharedRpcAllowedMethod = (typeof SHARED_RPC_ALLOWLIST)[number];
