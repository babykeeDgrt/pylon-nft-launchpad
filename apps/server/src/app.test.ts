import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vitest";
import {
  DOMAIN_NATIVE_IMAGE_HASH,
  DOMAIN_NATIVE_METADATA_HASH,
  MAX_RPC_BODY_BYTES,
  PARANO1D_MEDIA_MAX_BODY_BYTES,
  PARANO1D_PROTOCOL_VERSION,
  PYLON_RPC_ERROR_CODES,
  serializeCanonicalManifest,
  type MediaManifest,
} from "@pylon-launchpad/shared";
import { createApp } from "./app.js";
import type { ServerConfig } from "./config.js";

const TEST_PYLON_KEY = "pyl_sk_super_secret_test_key_12345";
const TEST_MEDIA_ORIGIN = "https://tradedata.parano1d.org";
const TEST_MEDIA_URL = `${TEST_MEDIA_ORIGIN}/`;
const VALID_RECEIPT_HEX = "aa".repeat(64);
const UTF8_ENCODER = new TextEncoder();

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 3001,
    pylonRpcUrl: "https://api.pylon.example/v1/rpc",
    pylonApiKey: TEST_PYLON_KEY,
    mediaUrl: TEST_MEDIA_URL,
    mediaOrigin: TEST_MEDIA_ORIGIN,
    mediaConfigError: null,
    allowedWebOrigin: "http://localhost:5173",
    rpcTimeoutMs: 5_000,
    ...overrides,
  };
}

function makePngBytes(width = 16, height = 16): Uint8Array {
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  buf[24] = 8;
  buf[25] = 6;
  buf[26] = 0;
  buf[27] = 0;
  buf[28] = 0;
  view.setUint32(29, 0, false);
  return buf;
}

function domainBlake3(domain: string, bytes: Uint8Array): string {
  const domainBytes = UTF8_ENCODER.encode(domain);
  const input = new Uint8Array(domainBytes.byteLength + bytes.byteLength);
  input.set(domainBytes, 0);
  input.set(bytes, domainBytes.byteLength);
  return bytesToHex(blake3(input));
}

function buildValidNftPublishBody(
  opts: { width?: number; height?: number; includeImage?: boolean } = {},
) {
  const width = opts.width ?? 16;
  const height = opts.height ?? 16;
  const pngBytes = makePngBytes(width, height);
  const imageHash = domainBlake3(DOMAIN_NATIVE_IMAGE_HASH, pngBytes);
  const manifest: MediaManifest = {
    schema: 1,
    kind: "nft",
    name: "Genesis #1",
    description: "First edition",
    image: {
      hash: imageHash,
      media_type: "image/png",
      width,
      height,
      bytes: pngBytes.byteLength,
    },
  };
  const manifestText = serializeCanonicalManifest(manifest);
  const manifestBytes = UTF8_ENCODER.encode(manifestText);
  const metadataHash = domainBlake3(DOMAIN_NATIVE_METADATA_HASH, manifestBytes);

  return {
    metadataHash,
    imageHash,
    manifestBytes,
    pngBytes,
    body: {
      schema: 1 as const,
      metadata_hash: metadataHash,
      manifest_hex: bytesToHex(manifestBytes),
      ...(opts.includeImage === false ? {} : { image_hex: bytesToHex(pngBytes) }),
      receipt_hex: VALID_RECEIPT_HEX,
    },
  };
}

function buildValidCollectionPublishBody(opts: { width?: number; height?: number } = {}) {
  const width = opts.width ?? 512;
  const height = opts.height ?? 512;
  const pngBytes = makePngBytes(width, height);
  const imageHash = domainBlake3(DOMAIN_NATIVE_IMAGE_HASH, pngBytes);
  const manifest: MediaManifest = {
    schema: 1,
    kind: "collection",
    name: "Genesis Collection",
    image: {
      hash: imageHash,
      media_type: "image/png",
      width,
      height,
      bytes: pngBytes.byteLength,
    },
  };
  const manifestBytes = UTF8_ENCODER.encode(serializeCanonicalManifest(manifest));
  const metadataHash = domainBlake3(DOMAIN_NATIVE_METADATA_HASH, manifestBytes);

  return {
    metadataHash,
    imageHash,
    body: {
      schema: 1 as const,
      metadata_hash: metadataHash,
      manifest_hex: bytesToHex(manifestBytes),
      image_hex: bytesToHex(pngBytes),
      receipt_hex: VALID_RECEIPT_HEX,
    },
  };
}

describe("GET /api/health", () => {
  it("returns media origin & booleans only and never leaks Pylon secrets", async () => {
    const app = createApp({ config: makeConfig() });
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(TEST_PYLON_KEY);
    expect(text).not.toContain("api.pylon.example");
    expect(JSON.parse(text)).toEqual({
      ok: true,
      service: "pylon-nft-launchpad-server",
      protocolVersion: PARANO1D_PROTOCOL_VERSION,
      pylonConfigured: true,
      mediaConfigured: true,
      dropsConfigured: false,
      mediaOrigin: TEST_MEDIA_ORIGIN,
    });
  });

  it("reports false flags when env vars are missing or invalid", async () => {
    const app = createApp({
      config: makeConfig({
        pylonRpcUrl: "",
        pylonApiKey: "",
        mediaUrl: null,
        mediaOrigin: null,
        mediaConfigError: "Non-loopback media origins must use https://",
      }),
    });
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      service: "pylon-nft-launchpad-server",
      protocolVersion: PARANO1D_PROTOCOL_VERSION,
      pylonConfigured: false,
      mediaConfigured: false,
      dropsConfigured: false,
    });
  });
});

describe("POST /api/rpc", () => {
  it("forwards raw body verbatim preserving huge u64 integers and attaches Bearer auth", async () => {
    const rawRequestBody =
      '{"jsonrpc":"2.0","id":7,"method":"paranoid_getNativeCatalog","params":[18446744073709551615,1]}';
    const rawUpstreamBody =
      '{"jsonrpc":"2.0","id":7,"result":{"max_u64":18446744073709551615}}';

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(input).toBe("https://api.pylon.example/v1/rpc");
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${TEST_PYLON_KEY}`);
      expect(headers.get("content-type")).toBe("application/json");
      const forwardedBody = new TextDecoder().decode(init?.body as ArrayBuffer);
      expect(forwardedBody).toBe(rawRequestBody);

      return new Response(rawUpstreamBody, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:5173",
      },
      body: rawRequestBody,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(await res.text()).toBe(rawUpstreamBody);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("enforces MAX_RPC_BODY_BYTES with HTTP 413 and -32095", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createApp({ config: makeConfig(), fetchImpl });
    const oversized = "x".repeat(MAX_RPC_BODY_BYTES + 1);

    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversized,
    });

    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("blocks forbidden RPC methods with HTTP 403 and -32093", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createApp({ config: makeConfig(), fetchImpl });

    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "paranoid_stop", params: [] }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
        message: "RPC method is blocked",
      },
      id: 9,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves HTTP 200 upstream noid_rpc -32041 error verbatim", async () => {
    const hash = "a".repeat(64);
    const upstream = `{"jsonrpc":"2.0","id":3,"error":{"code":-32041,"message":"native planning State changed; prepare the operation again","data":{"height":279400,"block_hash":"${hash}"}}}`;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(upstream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "paranoid_prepareNativeIntent",
        params: [],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(upstream);
  });

  it.each([
    [403, PYLON_RPC_ERROR_CODES.ORIGIN_DENIED, "Origin not allowed for this API key"],
    [429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, "Rate limit exceeded"],
    [503, PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE, "Node unavailable"],
  ])("preserves HTTP %i Pylon gateway error %i verbatim", async (status, code, message) => {
    const upstream = JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code, message },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(upstream, {
        status,
        headers: { "Content-Type": "application/json" },
      });
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "paranoid_blockCount", params: [] }),
    });

    expect(res.status).toBe(status);
    expect(await res.text()).toBe(upstream);
  });

  it("maps upstream timeout to HTTP 504 -32099", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new DOMException("Timed out", "TimeoutError");
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "paranoid_blockCount", params: [] }),
    });

    expect(res.status).toBe(504);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT);
  });

  it("maps upstream network failure to HTTP 502 -32098 without leaking secrets", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError(`connect failed for ${TEST_PYLON_KEY}`);
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "paranoid_blockCount", params: [] }),
    });

    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(TEST_PYLON_KEY);
    expect((JSON.parse(text) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );
  });

  it("returns HTTP 503 -32097 when Pylon RPC is unconfigured", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createApp({
      config: makeConfig({ pylonRpcUrl: "", pylonApiKey: "" }),
      fetchImpl,
    });
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "paranoid_blockCount", params: [] }),
    });

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("POST /api/media/publish", () => {
  it("verifies BLAKE3 hashes and forwards strict schema 1 JSON with fixed Content-Length and redirect manual", async () => {
    const fixture = buildValidNftPublishBody();
    const expectedJson = JSON.stringify(fixture.body);

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(input).toBe(`${TEST_MEDIA_URL}publish`);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("manual");
      const headers = new Headers(init?.headers);
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("content-length")).toBe(String(UTF8_ENCODER.encode(expectedJson).byteLength));
      const forwarded = new TextDecoder().decode(init?.body as ArrayBuffer);
      expect(forwarded).toBe(expectedJson);
      expect(Object.keys(JSON.parse(forwarded))).toEqual([
        "schema",
        "metadata_hash",
        "manifest_hex",
        "image_hex",
        "receipt_hex",
      ]);

      return new Response(
        JSON.stringify({
          status: "published",
          metadata_hash: fixture.metadataHash,
          image_hash: fixture.imageHash,
        }),
        {
          status: 201,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      status: "published",
      metadata_hash: fixture.metadataHash,
      image_hash: fixture.imageHash,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects unknown fields in publish payload", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const fixture = buildValidNftPublishBody();
    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...fixture.body, extra: true }),
    });
    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects request body exceeding PARANO1D_MEDIA_MAX_BODY_BYTES with 413", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(PARANO1D_MEDIA_MAX_BODY_BYTES + 1),
      },
      body: "{}",
    });
    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects mismatched metadata_hash BLAKE3 digest", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const fixture = buildValidNftPublishBody();
    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...fixture.body, metadata_hash: "f".repeat(64) }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("metadata_hash");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects mismatched manifest.image.hash BLAKE3 digest", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const pngBytes = makePngBytes(16, 16);
    const badManifest: MediaManifest = {
      schema: 1,
      kind: "nft",
      name: "Bad Hash",
      image: {
        hash: "b".repeat(64),
        media_type: "image/png",
        width: 16,
        height: 16,
        bytes: pngBytes.byteLength,
      },
    };
    const manifestBytes = UTF8_ENCODER.encode(serializeCanonicalManifest(badManifest));
    const metadataHash = domainBlake3(DOMAIN_NATIVE_METADATA_HASH, manifestBytes);

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema: 1,
        metadata_hash: metadataHash,
        manifest_hex: bytesToHex(manifestBytes),
        image_hex: bytesToHex(pngBytes),
        receipt_hex: VALID_RECEIPT_HEX,
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("image.hash");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects collection PNG > 512px and NFT PNG > 2048px", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createApp({ config: makeConfig(), fetchImpl });

    const bigCol = buildValidCollectionPublishBody({ width: 513, height: 512 });
    const colRes = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bigCol.body),
    });
    expect(colRes.status).toBe(400);

    const bigNft = buildValidNftPublishBody({ width: 2049, height: 2048 });
    const nftRes = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bigNft.body),
    });
    expect(nftRes.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects symbol on non-token manifest and invalid receipt_hex", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createApp({ config: makeConfig(), fetchImpl });

    const rawSym = UTF8_ENCODER.encode(
      `${JSON.stringify({ schema: 1, kind: "collection", name: "Col", symbol: "COL" })}\n`,
    );
    const symRes = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema: 1,
        metadata_hash: domainBlake3(DOMAIN_NATIVE_METADATA_HASH, rawSym),
        manifest_hex: bytesToHex(rawSym),
        receipt_hex: VALID_RECEIPT_HEX,
      }),
    });
    expect(symRes.status).toBe(400);

    const fixture = buildValidNftPublishBody();
    const badReceiptRes = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...fixture.body, receipt_hex: "not-hex!" }),
    });
    expect(badReceiptRes.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("marks upstream 409 response as deduplicated: true", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({ error: "Already published", metadata_hash: fixture.metadataHash }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Already published",
      metadata_hash: fixture.metadataHash,
      deduplicated: true,
    });
  });

  it("marks upstream 200 already_published response as deduplicated: true", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({ status: "already_published", metadata_hash: fixture.metadataHash }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "already_published",
      metadata_hash: fixture.metadataHash,
      deduplicated: true,
    });
  });

  it("rejects upstream 3xx redirect with HTTP 502", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example/publish" },
      });
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(502);
  });

  it("passes through upstream 503 error cleanly", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ error: "Service unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    });

    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Service unavailable" });
  });

  it("rejects upstream 200/201 with mismatched metadata_hash as HTTP 502", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({ status: "published", metadata_hash: "0".repeat(64) }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });
    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("metadata_hash");
  });

  it("rejects upstream 200/201 missing metadata_hash as HTTP 502", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ status: "published" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("metadata_hash");
  });

  it("rejects upstream non-JSON 200 as HTTP 502", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response("OK", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    });
    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("metadata_hash");
  });

  it("rejects upstream 409 with mismatched metadata_hash as HTTP 502", async () => {
    const fixture = buildValidNftPublishBody();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({ error: "Already published", metadata_hash: "d".repeat(64) }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    });
    const app = createApp({ config: makeConfig(), fetchImpl });
    const res = await app.request("/api/media/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fixture.body),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("metadata_hash");
  });
});

describe("GET /api/media/metadata/:hash and /api/media/images/:hash", () => {
  const hash = "c".repeat(64);

  it.each([hash, `${hash}.json`])(
    "proxies metadata %s with nosniff, CSP, and immutable cache header",
    async (param) => {
      const payload = '{"schema":1,"kind":"collection","name":"Test"}\n';
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        expect(input).toBe(`${TEST_MEDIA_URL}metadata/${hash}.json`);
        expect(init?.redirect).toBe("manual");
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      });

      const app = createApp({ config: makeConfig(), fetchImpl });
      const res = await app.request(`/api/media/metadata/${param}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(await res.text()).toBe(payload);
    },
  );

  it.each([hash, `${hash}.png`])(
    "proxies image %s with fixed image/png, nosniff, and CSP",
    async (param) => {
      const png = makePngBytes(16, 16);
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        expect(input).toBe(`${TEST_MEDIA_URL}images/${hash}.png`);
        expect(init?.redirect).toBe("manual");
        return new Response(png.buffer.slice(0) as ArrayBuffer, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      });

      const app = createApp({ config: makeConfig(), fetchImpl });
      const res = await app.request(`/api/media/images/${param}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    },
  );

  it("rejects invalid hashes with HTTP 400", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createApp({ config: makeConfig(), fetchImpl });

    expect((await app.request("/api/media/metadata/not-a-hash")).status).toBe(400);
    expect((await app.request(`/api/media/metadata/${"A".repeat(64)}`)).status).toBe(400);
    expect((await app.request("/api/media/images/..%2Fsecret")).status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects 3xx redirects with HTTP 502 and passes through 404", async () => {
    const redirectFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, { status: 301, headers: { Location: "https://evil.example/x" } });
    });
    const appRedirect = createApp({ config: makeConfig(), fetchImpl: redirectFetch });
    expect((await appRedirect.request(`/api/media/metadata/${hash}.json`)).status).toBe(502);
    expect((await appRedirect.request(`/api/media/images/${hash}.png`)).status).toBe(502);

    const notFoundFetch = vi.fn<typeof fetch>(async () => {
      return new Response('{"error":"not found"}', { status: 404 });
    });
    const appNotFound = createApp({ config: makeConfig(), fetchImpl: notFoundFetch });
    const meta404 = await appNotFound.request(`/api/media/metadata/${hash}`);
    expect(meta404.status).toBe(404);
    expect(meta404.headers.get("x-content-type-options")).toBe("nosniff");
    const img404 = await appNotFound.request(`/api/media/images/${hash}`);
    expect(img404.status).toBe(404);
    expect(img404.headers.get("content-security-policy")).toBe("default-src 'none'");
  });
});
