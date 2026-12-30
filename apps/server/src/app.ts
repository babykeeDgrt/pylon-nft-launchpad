import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Hono } from "hono";
import {
  DOMAIN_NATIVE_IMAGE_HASH,
  DOMAIN_NATIVE_METADATA_HASH,
  JSON_RPC_ERROR_CODES,
  MAX_IMAGE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_RPC_BATCH_SIZE,
  MAX_RPC_BODY_BYTES,
  PARANO1D_MEDIA_MAX_BODY_BYTES,
  PARANO1D_PROTOCOL_VERSION,
  PYLON_RPC_ERROR_CODES,
  isBlockedRpcMethod,
  isLowerHex64,
  validateMediaPublishPayload,
  type HealthResponse,
} from "@pylon-launchpad/shared";
import { loadConfig, type ServerConfig } from "./config.js";
import { registerDropsRoutes } from "./drops.js";
import { SupabaseDropsStore, type DropsStore } from "./drops-store.js";
import { SupabaseClient } from "./supabase.js";

export interface CreateAppOptions {
  config?: ServerConfig;
  fetchImpl?: typeof fetch;
  dropsStore?: DropsStore;
}

const MEDIA_PUBLISH_TIMEOUT_MS = 60_000;
const MEDIA_PUBLISH_RESPONSE_MAX_BYTES = 65_536;
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

function computeDomainBlake3Hex(domain: string, bytes: Uint8Array): string {
  const domainBytes = UTF8_ENCODER.encode(domain);
  const input = new Uint8Array(domainBytes.byteLength + bytes.byteLength);
  input.set(domainBytes, 0);
  input.set(bytes, domainBytes.byteLength);
  return bytesToHex(blake3(input));
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id,
    }),
    {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    },
  );
}

function normalizeRpcId(rawId: unknown): string | number | null {
  if (typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId))) {
    return rawId;
  }
  return null;
}

function scrubSecrets(text: string, config: ServerConfig): string {
  let out = text;
  for (const secret of [
    config.pylonApiKey,
    config.pylonRpcUrl,
    config.supabaseSecretKey ?? "",
    config.supabasePublishableKey ?? "",
    config.supabaseUrl ?? "",
  ]) {
    if (secret) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function parseOriginUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function resolveAllowedCorsOrigin(
  requestOrigin: string | undefined,
  configuredOrigin: string,
): string | null {
  if (!requestOrigin) {
    return null;
  }
  const reqUrl = parseOriginUrl(requestOrigin);
  if (!reqUrl) {
    return null;
  }

  if (configuredOrigin) {
    const allowedUrl = parseOriginUrl(configuredOrigin);
    if (!allowedUrl) {
      return null;
    }
    if (reqUrl.origin === allowedUrl.origin) {
      return reqUrl.origin;
    }
    if (
      isLoopbackHost(allowedUrl.hostname) &&
      isLoopbackHost(reqUrl.hostname) &&
      reqUrl.protocol === allowedUrl.protocol &&
      reqUrl.port === allowedUrl.port
    ) {
      return reqUrl.origin;
    }
    return null;
  }

  return isLoopbackHost(reqUrl.hostname) ? reqUrl.origin : null;
}

async function readStreamWithLimit(
  source: Request | Response,
  maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; bytes: Uint8Array }> {
  const contentLengthHeader = source.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return { tooLarge: true };
    }
  }

  if (!source.body) {
    const buffer = await source.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      return { tooLarge: true };
    }
    return { tooLarge: false, bytes: new Uint8Array(buffer) };
  }

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, bytes: merged };
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function stripSuffix(raw: string, suffix: string): string {
  return raw.toLowerCase().endsWith(suffix) ? raw.slice(0, -suffix.length) : raw;
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const config = options.config ?? loadConfig();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const dropsStore: DropsStore | null =
    options.dropsStore ??
    (config.supabaseUrl && config.supabaseSecretKey
      ? new SupabaseDropsStore(
          new SupabaseClient({
            url: config.supabaseUrl,
            secretKey: config.supabaseSecretKey,
            fetchImpl,
            timeoutMs: config.rpcTimeoutMs,
            secretsToScrub: [
              config.pylonApiKey,
              config.pylonRpcUrl,
              config.supabasePublishableKey ?? "",
            ],
          }),
        )
      : null);

  const app = new Hono();

  app.onError((_err, c) => {
    return c.json({ error: "Internal server error" }, 500);
  });

  app.use("/api/*", async (c, next) => {
    const allowedOrigin = resolveAllowedCorsOrigin(
      c.req.header("origin"),
      config.allowedWebOrigin,
    );

    if (c.req.method === "OPTIONS") {
      if (allowedOrigin) {
        c.header("Access-Control-Allow-Origin", allowedOrigin);
        c.header("Vary", "Origin");
        c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        c.header("Access-Control-Allow-Headers", "Content-Type, X-Creator-Token");
        c.header("Access-Control-Max-Age", "86400");
      }
      return c.body(null, 204);
    }

    await next();

    if (allowedOrigin) {
      c.res.headers.set("Access-Control-Allow-Origin", allowedOrigin);
      c.res.headers.append("Vary", "Origin");
    }
  });

  app.get("/api/health", (c) => {
    const body: HealthResponse = {
      ok: true,
      service: "pylon-nft-launchpad-server",
      protocolVersion: PARANO1D_PROTOCOL_VERSION,
      pylonConfigured: Boolean(config.pylonRpcUrl && config.pylonApiKey),
      mediaConfigured: Boolean(config.mediaUrl && config.mediaOrigin),
      dropsConfigured: Boolean(dropsStore),
      ...(config.mediaOrigin ? { mediaOrigin: config.mediaOrigin } : {}),
    };
    return c.json(body, 200);
  });

  registerDropsRoutes(app, {
    store: dropsStore,
    config,
    fetchImpl,
  });

  app.post("/api/rpc", async (c) => {
    const bodyRead = await readStreamWithLimit(c.req.raw, MAX_RPC_BODY_BYTES);
    if (bodyRead.tooLarge) {
      return jsonRpcErrorResponse(
        413,
        PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
        "RPC request body exceeds limit",
      );
    }

    if (!config.pylonRpcUrl || !config.pylonApiKey) {
      return jsonRpcErrorResponse(
        503,
        PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE,
        "Pylon RPC is not configured on the server",
      );
    }

    let parsed: unknown;
    try {
      const text = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
      parsed = JSON.parse(text);
    } catch {
      return jsonRpcErrorResponse(400, JSON_RPC_ERROR_CODES.PARSE_ERROR, "Invalid JSON");
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return jsonRpcErrorResponse(
          400,
          JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          "Empty batch request",
        );
      }
      if (parsed.length > MAX_RPC_BATCH_SIZE) {
        return jsonRpcErrorResponse(
          400,
          JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          `Batch size exceeds limit of ${MAX_RPC_BATCH_SIZE}`,
        );
      }
      for (const item of parsed) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return jsonRpcErrorResponse(
            400,
            JSON_RPC_ERROR_CODES.INVALID_REQUEST,
            "Invalid JSON-RPC request in batch",
          );
        }
        const entry = item as { method?: unknown; id?: unknown };
        if (typeof entry.method === "string" && isBlockedRpcMethod(entry.method)) {
          return jsonRpcErrorResponse(
            403,
            PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
            "RPC method is blocked",
            normalizeRpcId(entry.id),
          );
        }
      }
    } else if (parsed && typeof parsed === "object") {
      const entry = parsed as { method?: unknown; id?: unknown };
      if (typeof entry.method === "string" && isBlockedRpcMethod(entry.method)) {
        return jsonRpcErrorResponse(
          403,
          PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
          "RPC method is blocked",
          normalizeRpcId(entry.id),
        );
      }
    } else {
      return jsonRpcErrorResponse(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        "Invalid JSON-RPC request",
      );
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(config.pylonRpcUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.pylonApiKey}`,
        },
        body: toArrayBufferCopy(bodyRead.bytes),
        signal: AbortSignal.timeout(config.rpcTimeoutMs),
      });
    } catch (err) {
      if (isTimeoutError(err)) {
        return jsonRpcErrorResponse(
          504,
          PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT,
          "Pylon RPC upstream request timed out",
        );
      }
      return jsonRpcErrorResponse(
        502,
        PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
        "Failed to reach Pylon RPC upstream",
      );
    }

    const upstreamBody = await upstreamRes.arrayBuffer();
    const contentType = upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8";

    return new Response(upstreamBody, {
      status: upstreamRes.status,
      headers: {
        "Content-Type": contentType,
      },
    });
  });

  app.post("/api/media/publish", async (c) => {
    const bodyRead = await readStreamWithLimit(c.req.raw, PARANO1D_MEDIA_MAX_BODY_BYTES);
    if (bodyRead.tooLarge) {
      return c.json(
        { error: `Publish request body exceeds limit of ${PARANO1D_MEDIA_MAX_BODY_BYTES} bytes` },
        413,
      );
    }

    let rawJson: unknown;
    try {
      const text = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
      rawJson = JSON.parse(text);
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const validation = validateMediaPublishPayload(rawJson);
    if (!validation.ok) {
      return c.json({ error: validation.error }, 400);
    }

    // Cryptographically verify domain-separated BLAKE3 hashes before forwarding.
    const computedMetadataHash = computeDomainBlake3Hex(
      DOMAIN_NATIVE_METADATA_HASH,
      validation.manifestBytes,
    );
    if (computedMetadataHash !== validation.payload.metadata_hash) {
      return c.json(
        { error: "metadata_hash does not match BLAKE3 hash of canonical manifest_hex" },
        400,
      );
    }

    if (validation.imageBytes && validation.manifest.image) {
      const computedImageHash = computeDomainBlake3Hex(
        DOMAIN_NATIVE_IMAGE_HASH,
        validation.imageBytes,
      );
      if (computedImageHash !== validation.manifest.image.hash) {
        return c.json(
          { error: "manifest.image.hash does not match BLAKE3 hash of image_hex" },
          400,
        );
      }
    }

    if (!config.mediaUrl) {
      return c.json(
        {
          error: config.mediaConfigError
            ? `Invalid PARANO1D_MEDIA_URL configuration: ${config.mediaConfigError}`
            : "parano1d-media is not configured on the server",
        },
        503,
      );
    }

    const outgoingBytes = UTF8_ENCODER.encode(JSON.stringify(validation.payload));
    const upstreamUrl = `${config.mediaUrl}publish`;

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(upstreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(outgoingBytes.byteLength),
        },
        body: toArrayBufferCopy(outgoingBytes),
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(config.rpcTimeoutMs, MEDIA_PUBLISH_TIMEOUT_MS)),
      });
    } catch (err) {
      if (isTimeoutError(err)) {
        return c.json({ error: "parano1d-media publish request timed out" }, 504);
      }
      return c.json({ error: "Failed to reach parano1d-media upstream" }, 502);
    }

    if (isRedirectStatus(upstreamRes.status)) {
      return c.json(
        { error: "parano1d-media upstream attempted a disallowed redirect" },
        502,
      );
    }

    const respRead = await readStreamWithLimit(upstreamRes, MEDIA_PUBLISH_RESPONSE_MAX_BYTES);
    if (respRead.tooLarge) {
      return c.json({ error: "parano1d-media response exceeded maximum size" }, 502);
    }

    let respText = "";
    try {
      respText = UTF8_FATAL_DECODER.decode(respRead.bytes);
    } catch {
      return c.json({ error: "parano1d-media returned invalid UTF-8" }, 502);
    }

    let parsedResp: Record<string, unknown> | null = null;
    if (respText.trim()) {
      try {
        const candidate = JSON.parse(respText) as unknown;
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsedResp = candidate as Record<string, unknown>;
        }
      } catch {
        parsedResp = null;
      }
    }

    if (upstreamRes.status === 409) {
      if (parsedResp?.metadata_hash !== undefined) {
        if (
          typeof parsedResp.metadata_hash !== "string" ||
          parsedResp.metadata_hash.toLowerCase() !== validation.payload.metadata_hash
        ) {
          return c.json(
            { error: "parano1d-media returned missing or mismatched metadata_hash" },
            502,
          );
        }
      }
      return new Response(
        JSON.stringify({
          ...(parsedResp ?? { error: scrubSecrets(respText.trim(), config).slice(0, 240) || "Already published" }),
          deduplicated: true,
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        },
      );
    }

    if (upstreamRes.ok) {
      if (
        !parsedResp ||
        typeof parsedResp.metadata_hash !== "string" ||
        parsedResp.metadata_hash.toLowerCase() !== validation.payload.metadata_hash
      ) {
        return c.json(
          { error: "parano1d-media returned missing or mismatched metadata_hash" },
          502,
        );
      }
    }

    if (parsedResp) {
      const statusField = typeof parsedResp.status === "string" ? parsedResp.status.toLowerCase() : "";
      const isDeduplicated =
        parsedResp.deduplicated === true ||
        statusField === "already_published" ||
        statusField === "duplicate";

      const responseBody = isDeduplicated
        ? { ...parsedResp, deduplicated: true }
        : parsedResp;

      return new Response(JSON.stringify(responseBody), {
        status: upstreamRes.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    const scrubbed = scrubSecrets(respText.trim(), config).slice(0, 240);
    return new Response(
      JSON.stringify({
        error: scrubbed || `parano1d-media returned HTTP ${upstreamRes.status}`,
      }),
      {
        status: upstreamRes.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    );
  });

  app.get("/api/media/metadata/:hash", async (c) => {
    const hash = stripSuffix(c.req.param("hash"), ".json");
    if (!isLowerHex64(hash)) {
      return c.json(
        { error: "Invalid metadata hash; expected 64 lowercase hexadecimal characters" },
        400,
      );
    }

    if (!config.mediaUrl) {
      return c.json(
        {
          error: config.mediaConfigError
            ? `Invalid PARANO1D_MEDIA_URL configuration: ${config.mediaConfigError}`
            : "parano1d-media is not configured on the server",
        },
        503,
      );
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(`${config.mediaUrl}metadata/${hash}.json`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(config.rpcTimeoutMs),
      });
    } catch (err) {
      if (isTimeoutError(err)) {
        return c.json({ error: "parano1d-media metadata request timed out" }, 504);
      }
      return c.json({ error: "Failed to reach parano1d-media upstream" }, 502);
    }

    if (isRedirectStatus(upstreamRes.status)) {
      return c.json(
        { error: "parano1d-media upstream attempted a disallowed redirect" },
        502,
      );
    }

    const respRead = await readStreamWithLimit(upstreamRes, MAX_MANIFEST_BYTES);
    if (respRead.tooLarge) {
      return c.json({ error: "Metadata response exceeds maximum manifest size" }, 502);
    }

    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
    if (upstreamRes.status === 200) {
      headers.set(
        "Cache-Control",
        upstreamRes.headers.get("cache-control") ?? IMMUTABLE_CACHE_CONTROL,
      );
    }

    return new Response(toArrayBufferCopy(respRead.bytes), {
      status: upstreamRes.status,
      headers,
    });
  });

  app.get("/api/media/images/:hash", async (c) => {
    const hash = stripSuffix(c.req.param("hash"), ".png");
    if (!isLowerHex64(hash)) {
      return c.json(
        { error: "Invalid image hash; expected 64 lowercase hexadecimal characters" },
        400,
      );
    }

    if (!config.mediaUrl) {
      return c.json(
        {
          error: config.mediaConfigError
            ? `Invalid PARANO1D_MEDIA_URL configuration: ${config.mediaConfigError}`
            : "parano1d-media is not configured on the server",
        },
        503,
      );
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(`${config.mediaUrl}images/${hash}.png`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(config.rpcTimeoutMs),
      });
    } catch (err) {
      if (isTimeoutError(err)) {
        return c.json({ error: "parano1d-media image request timed out" }, 504);
      }
      return c.json({ error: "Failed to reach parano1d-media upstream" }, 502);
    }

    if (isRedirectStatus(upstreamRes.status)) {
      return c.json(
        { error: "parano1d-media upstream attempted a disallowed redirect" },
        502,
      );
    }

    const respRead = await readStreamWithLimit(upstreamRes, MAX_IMAGE_BYTES);
    if (respRead.tooLarge) {
      return c.json({ error: "Image response exceeds maximum image size" }, 502);
    }

    const headers = new Headers({
      "Content-Type": "image/png",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
    if (upstreamRes.status === 200) {
      headers.set(
        "Cache-Control",
        upstreamRes.headers.get("cache-control") ?? IMMUTABLE_CACHE_CONTROL,
      );
    }

    return new Response(toArrayBufferCopy(respRead.bytes), {
      status: upstreamRes.status,
      headers,
    });
  });

  return app;
}
