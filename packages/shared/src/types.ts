import type { PylonRpcErrorKey } from "./constants.js";

// --- JSON-RPC Types ---

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest<TParams = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: TParams;
  id?: JsonRpcId;
}

export interface JsonRpcSuccess<TResult = unknown> {
  jsonrpc: "2.0";
  result: TResult;
  id: JsonRpcId;
}

export interface JsonRpcErrorObject<TData = unknown> {
  code: number;
  message: string;
  data?: TData;
}

export interface JsonRpcErrorResponse<TData = unknown> {
  jsonrpc: "2.0";
  error: JsonRpcErrorObject<TData>;
  id: JsonRpcId;
}

export type JsonRpcResponse<TResult = unknown, TData = unknown> =
  | JsonRpcSuccess<TResult>
  | JsonRpcErrorResponse<TData>;

export type ClassifiedRpcErrorKind =
  | "pylon_gateway"
  | "tip_changed"
  | "upstream_rpc"
  | "http_error"
  | "invalid_response";

export interface ClassifiedRpcError {
  kind: ClassifiedRpcErrorKind;
  httpStatus: number;
  code: number | null;
  message: string;
  data?: unknown;
  pylonErrorKey?: PylonRpcErrorKey;
}

// --- Server API Contracts ---

export interface HealthResponse {
  ok: true;
  service: "pylon-nft-launchpad-server";
  protocolVersion: string;
  pylonConfigured: boolean;
  mediaConfigured: boolean;
  mediaOrigin?: string;
  dropsConfigured?: boolean;
}

// --- Native parano1d-media Service Contracts ---

/**
 * Strict schema 1 payload accepted by `parano1d-media` `POST /publish`.
 */
export interface MediaPublishRequest {
  schema: 1;
  metadata_hash: string;
  manifest_hex: string;
  image_hex?: string;
  receipt_hex: string;
}

export interface MediaPublishResponse {
  status?: string;
  metadata_hash?: string;
  image_hash?: string;
  deduplicated?: boolean;
  checked_height?: number;
  [key: string]: unknown;
}

// --- Receipt & Chain Lookup Types (docs.parano1d.org/reference/rpc) ---

export interface ReceiptInputInfo {
  slot_index: number;
  owner: string;
}

export interface ReceiptOutputInfo {
  slot_index: number;
  owner: string;
  amount_micronoid: number | string;
}

export interface ReceiptNftInfo {
  collection_id: string;
  serial: number;
  owner: string;
  metadata_hash: string;
  unlock_height: number;
  listed: boolean;
  ask_micronoid: number | string | null;
  expiry_height: number | null;
}

export interface ReceiptNoidInfo {
  owner: string;
  amount_micronoid: number | string;
}

export interface ReceiptCreatedInfo {
  kind: string;
  id: string;
  metadata_hash: string;
  supply_or_maximum: number | string;
}

export interface ReceiptNativeInfo {
  operation: string;
  authority: string;
  token_inputs: unknown[];
  token_outputs: unknown[];
  nft_inputs: ReceiptNftInfo[];
  nft_outputs: ReceiptNftInfo[];
  noid_inputs: ReceiptNoidInfo[];
  noid_outputs: ReceiptNoidInfo[];
  reserves: unknown[];
  created: ReceiptCreatedInfo[];
}

export interface ReceiptSummaryInfo {
  txid: string;
  claimed_height: number;
  confirmed_unix: number | null;
  tx_index: number;
  tx_count: number;
  fee_micronoid: number | string;
  inputs: ReceiptInputInfo[];
  outputs: ReceiptOutputInfo[];
  native?: ReceiptNativeInfo | null;
}

export interface ReceiptVerifyResult {
  merkle_valid: boolean;
  canonical: boolean;
  confirmed: boolean;
  error: string | null;
  authenticated_summary?: ReceiptSummaryInfo | null;
}

export interface TxInfo {
  tx_hash: string;
  height: number;
  block_hash: string;
  tx_position: number;
}

export interface BlockTransactionInfo {
  tx_hash: string;
  tx_position: number;
  fee_micronoid: string;
  input_sum_micronoid: string;
  output_sum_micronoid: string;
  input_count: number;
  output_count: number;
  intent_hex?: string;
  [key: string]: unknown;
}

export interface RetainedBlockInfo {
  hash: string;
  height: number;
  prev_hash: string;
  timestamp: number;
  tx_hashes: string[];
  [key: string]: unknown;
}

export interface BlockDetailsInfo {
  hash: string;
  height: number;
  prev_hash: string;
  timestamp: number;
  total_fees_micronoid: string;
  input_sum_micronoid: string;
  output_sum_micronoid: string;
  transactions: BlockTransactionInfo[];
  [key: string]: unknown;
}

// --- Studio / Project / Trait / Collection Types ---

export type StudioMode = "freehand" | "pixel";

export interface TraitVariant {
  id: string;
  categoryId: string;
  name: string;
  weight: number;
  dataUrl: string;
  width: number;
  height: number;
}

export interface TraitCategory {
  id: string;
  name: string;
  zIndex: number;
  required: boolean;
  variants: TraitVariant[];
}

export interface ExclusionRule {
  id: string;
  sourceVariantId: string;
  targetVariantId: string;
  reason?: string;
}

export interface CollectionConfig {
  name: string;
  symbol?: string;
  description?: string;
  website?: string;
  supply: number;
  canvasWidth: number;
  canvasHeight: number;
  mode: StudioMode;
}

export interface StudioProject {
  id: string;
  config: CollectionConfig;
  categories: TraitCategory[];
  exclusions: ExclusionRule[];
  seed: string;
  updatedAt: string;
}

export interface GeneratedEdition {
  edition: number;
  name: string;
  traitSelection: Record<string, string>;
  dna: string;
  imagePath: string;
  manifestPath: string;
  imageHash?: string;
  metadataHash?: string;
}

// --- Parano1d v2.1.0 MediaManifest ---

/**
 * Matches `parano1d_authorization::media::Kind`.
 */
export type MediaKind = "token" | "collection" | "nft";

/**
 * Matches `parano1d_authorization::media::Image` (`#[serde(deny_unknown_fields)]`).
 * `hash` must be 64 lowercase hexadecimal characters (`[0-9a-f]{64}`).
 */
export interface MediaImage {
  hash: string;
  media_type: "image/png";
  width: number;
  height: number;
  bytes: number;
}

/**
 * Matches `parano1d_authorization::media::Manifest` (`#[serde(deny_unknown_fields)]`).
 * Field order (`schema`, `kind`, `name`, `symbol`, `description`, `website`, `image`)
 * matters for canonical serialization (`serde_json::to_vec` output plus trailing `\n`).
 */
export interface MediaManifest {
  schema: 1;
  kind: MediaKind;
  name: string;
  symbol?: string;
  description?: string;
  website?: string;
  image?: MediaImage;
}

// --- Parano1d v2.1.0 Native Request Types ---

export interface CreateCollectionRequest {
  action: "create_collection";
  maximum_items: string;
  metadata_hash: string;
}

export interface MintNftRequest {
  action: "mint_nft";
  collection_id: string;
  metadata_hash: string;
}

export interface MintNftsRequest {
  action: "mint_nfts";
  collection_id: string;
  metadata_hashes: string[];
}

export interface ListNftRequest {
  action: "list_nft";
  collection_id: string;
  serial: string;
  ask_micronoid: string;
  expiry_height: number;
}

export interface TransferTokenRequest {
  action: "transfer_token";
  asset_id: string;
  units: string;
  recipient: string;
}

export interface BurnTokenRequest {
  action: "burn_token";
  asset_id: string;
  units: string;
}

export interface TradeRequest {
  action: "trade";
  asset_id: string;
  buy: boolean;
  gross_input: string;
  minimum_output: string | null;
  slippage_bps: number | null;
  valid_until: number | null;
}

export interface CreateTokenRequest {
  action: "create_token";
  whole_tokens: string;
  metadata_hash: string;
  initial_buy_units?: string;
}

export interface TransferNftRequest {
  action: "transfer_nft";
  collection_id: string;
  serial: string;
  recipient: string;
}

export interface BurnNftRequest {
  action: "burn_nft";
  collection_id: string;
  serial: string;
}

export interface BuyNftRequest {
  action: "buy_nft";
  collection_id: string;
  serial: string;
  maximum_ask_micronoid: string;
}

export interface CancelListingRequest {
  action: "cancel_listing";
  collection_id: string;
  serial: string;
}

/**
 * Matches all 12 variants of `parano1d_authorization::native::types::NativeWalletRequest`
 * (`#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]`).
 */
export type NativeWalletRequest =
  | TransferTokenRequest
  | BurnTokenRequest
  | TradeRequest
  | CreateTokenRequest
  | CreateCollectionRequest
  | MintNftRequest
  | MintNftsRequest
  | TransferNftRequest
  | BurnNftRequest
  | ListNftRequest
  | BuyNftRequest
  | CancelListingRequest;
