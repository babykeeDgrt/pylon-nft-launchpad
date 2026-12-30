import {
  classifyRpcError,
  type ClassifiedRpcError,
  type HealthResponse,
  type JsonRpcId,
  type JsonRpcRequest,
  type MediaPublishRequest,
  type MediaPublishResponse,
} from "@pylon-launchpad/shared";
import { RpcClientError } from "./launch/rpc";

const RETRYABLE_MEDIA_STATUSES = new Set([429, 502, 503, 504]);

export class MediaPublishHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly retryable: boolean;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "MediaPublishHttpError";
    this.status = status;
    this.body = body;
    this.retryable = RETRYABLE_MEDIA_STATUSES.has(status);
  }
}

export interface MediaPublishResult {
  status: number;
  ok: boolean;
  body: MediaPublishResponse | Record<string, unknown> | null;
  deduplicated: boolean;
}

export class RpcCallError extends Error {
  readonly classified: ClassifiedRpcError;
  readonly httpStatus: number;

  constructor(classified: ClassifiedRpcError) {
    super(classified.message);
    this.name = "RpcCallError";
    this.classified = classified;
    this.httpStatus = classified.httpStatus;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Fetches server configuration readiness flags from GET /api/health.
 * Returns booleans only; no secrets are ever transmitted to the browser.
 */
export async function fetchHealth(
  fetchImpl: typeof fetch = fetch,
): Promise<HealthResponse> {
  const response = await fetchImpl("/api/health", {
    method: "GET",
    headers: { Accept: "application/json" },
  });

  const payload = await readJsonSafe(response);
  if (!response.ok) {
    const serverMessage =
      isRecord(payload) && typeof payload.error === "string"
        ? payload.error
        : `Health check failed with HTTP ${response.status}`;
    throw new Error(serverMessage);
  }

  if (!isRecord(payload) || payload.ok !== true) {
    throw new Error("Invalid health response payload from /api/health");
  }

  return payload as unknown as HealthResponse;
}

/**
 * Sends a single JSON-RPC 2.0 request to POST /api/rpc.
 * Classifies errors via `classifyRpcError(httpStatus, payload)` so Pylon gateway
 * codes (-32091..-32099 with HTTP >= 400), TipChanged (HTTP 200 -32041), and
 * upstream noid_rpc errors are cleanly typed.
 */
export async function callRpc<TResult = unknown>(
  method: string,
  params?: unknown,
  id: JsonRpcId = 1,
  fetchImpl: typeof fetch = fetch,
): Promise<TResult> {
  const body: JsonRpcRequest = {
    jsonrpc: "2.0",
    method,
    ...(params !== undefined ? { params } : {}),
    id,
  };

  const response = await fetchImpl("/api/rpc", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });

  const payload = await readJsonSafe(response);

  if (!response.ok || (isRecord(payload) && "error" in payload)) {
    throw new RpcCallError(classifyRpcError(response.status, payload));
  }

  if (!isRecord(payload) || !("result" in payload)) {
    throw new RpcCallError(classifyRpcError(response.status, payload));
  }

  return payload.result as TResult;
}

/**
 * Same as `callRpc`, but throws `RpcClientError` from `lib/launch` so
 * `fetchChainStatus` and `runLaunchQueue` can inspect `classified.kind` directly.
 */
export async function callRpcOrThrow<TResult = unknown>(
  method: string,
  params?: unknown,
  id: JsonRpcId = 1,
  fetchImpl: typeof fetch = fetch,
): Promise<TResult> {
  try {
    return await callRpc<TResult>(method, params, id, fetchImpl);
  } catch (err: unknown) {
    if (err instanceof RpcCallError) {
      throw new RpcClientError(err.classified);
    }
    throw err;
  }
}

/**
 * Publishes a strict schema-1 manifest (+ optional PNG) with a verified native
 * receipt to POST /api/media/publish. Treats identical-hash HTTP 409 / duplicate
 * responses as idempotent success (`deduplicated: true`) and throws
 * `MediaPublishHttpError` with `retryable` set for 429/502/503/504.
 */
export async function publishMedia(
  payload: MediaPublishRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<MediaPublishResult> {
  const response = await fetchImpl("/api/media/publish", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });

  const body = await readJsonSafe(response);
  const recordBody = isRecord(body) ? (body as MediaPublishResponse) : null;

  const indicatesDuplicate = Boolean(
    recordBody &&
      (recordBody.deduplicated === true ||
        recordBody.status === "already_published" ||
        recordBody.status === "duplicate"),
  );

  if (response.status === 409 && recordBody?.deduplicated !== false) {
    return {
      status: 409,
      ok: true,
      body: recordBody,
      deduplicated: true,
    };
  }

  if (!response.ok) {
    const message =
      recordBody && typeof recordBody.error === "string"
        ? recordBody.error
        : recordBody && typeof recordBody.message === "string"
          ? recordBody.message
          : `Media publish failed with HTTP ${response.status}`;
    throw new MediaPublishHttpError(message, response.status, body);
  }

  return {
    status: response.status,
    ok: true,
    body: recordBody,
    deduplicated: indicatesDuplicate,
  };
}

/**
 * Returns the proxied native parano1d-media metadata URL for a 64-hex BLAKE3 hash.
 */
export function getMediaMetadataUrl(hash: string): string {
  return `/api/media/metadata/${encodeURIComponent(hash.trim().toLowerCase())}.json`;
}

/**
 * Returns the proxied native parano1d-media PNG image URL for a 64-hex BLAKE3 hash.
 */
export function getMediaImageUrl(hash: string): string {
  return `/api/media/images/${encodeURIComponent(hash.trim().toLowerCase())}.png`;
}
