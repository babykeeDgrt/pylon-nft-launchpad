import { describe, expect, it, vi } from "vitest";
import {
  PARANO1D_PROTOCOL_VERSION,
  PARANOID_TIP_CHANGED_CODE,
  PYLON_RPC_ERROR_CODES,
  type HealthResponse,
  type MediaPublishRequest,
} from "@pylon-launchpad/shared";
import {
  callRpc,
  fetchHealth,
  getMediaImageUrl,
  getMediaMetadataUrl,
  MediaPublishHttpError,
  publishMedia,
  RpcCallError,
} from "./api";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("api client", () => {
  it("fetchHealth returns readiness flags from GET /api/health", async () => {
    const expected: HealthResponse = {
      ok: true,
      service: "pylon-nft-launchpad-server",
      protocolVersion: PARANO1D_PROTOCOL_VERSION,
      pylonConfigured: true,
      mediaConfigured: true,
      mediaOrigin: "https://tradedata.parano1d.org",
    };

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(expected));
    const result = await fetchHealth(mockFetch);

    expect(result).toEqual(expected);
    expect(mockFetch).toHaveBeenCalledWith("/api/health", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  });

  it("fetchHealth throws descriptive error on non-2xx status", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "Upstream unavailable" }, 503));

    await expect(fetchHealth(mockFetch)).rejects.toThrow("Upstream unavailable");
  });

  it("callRpc sends JSON-RPC 2.0 POST and returns typed result", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ jsonrpc: "2.0", result: { height: 279370 }, id: 7 }));

    const result = await callRpc<{ height: number }>(
      "paranoid_getChainInfo",
      [],
      7,
      mockFetch,
    );

    expect(result).toEqual({ height: 279370 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe("/api/rpc");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      jsonrpc: "2.0",
      method: "paranoid_getChainInfo",
      params: [],
      id: 7,
    });
  });

  it("callRpc classifies HTTP 200 -32041 as tip_changed", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        {
          jsonrpc: "2.0",
          error: {
            code: PARANOID_TIP_CHANGED_CODE,
            message: "native planning State changed; prepare the operation again",
            data: { height: 279371, block_hash: "ab".repeat(32) },
          },
          id: 1,
        },
        200,
      ),
    );

    let caught: unknown;
    try {
      await callRpc("paranoid_prepareNativeIntent", ["o1test", {}, "cd".repeat(32)], 1, mockFetch);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RpcCallError);
    const rpcErr = caught as RpcCallError;
    expect(rpcErr.httpStatus).toBe(200);
    expect(rpcErr.classified.kind).toBe("tip_changed");
    expect(rpcErr.classified.code).toBe(-32041);
  });

  it("callRpc classifies HTTP 403 -32094 as pylon_gateway ORIGIN_DENIED", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        {
          jsonrpc: "2.0",
          error: {
            code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED,
            message: "Origin not allowed for this API key",
          },
          id: 1,
        },
        403,
      ),
    );

    let caught: unknown;
    try {
      await callRpc("paranoid_blockCount", [], 1, mockFetch);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RpcCallError);
    const rpcErr = caught as RpcCallError;
    expect(rpcErr.httpStatus).toBe(403);
    expect(rpcErr.classified.kind).toBe("pylon_gateway");
    expect(rpcErr.classified.code).toBe(-32094);
    expect(rpcErr.classified.pylonErrorKey).toBe("ORIGIN_DENIED");
  });

  it("callRpc does NOT classify HTTP 200 -32094 as pylon_gateway", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        {
          jsonrpc: "2.0",
          error: {
            code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED,
            message: "upstream custom error reusing -32094",
          },
          id: 1,
        },
        200,
      ),
    );

    let caught: unknown;
    try {
      await callRpc("paranoid_blockCount", [], 1, mockFetch);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RpcCallError);
    const rpcErr = caught as RpcCallError;
    expect(rpcErr.httpStatus).toBe(200);
    expect(rpcErr.classified.kind).toBe("upstream_rpc");
    expect(rpcErr.classified.code).toBe(-32094);
    expect(rpcErr.classified.pylonErrorKey).toBeUndefined();
  });

  it("publishMedia posts schema-1 JSON to /api/media/publish and returns 200 success", async () => {
    const req: MediaPublishRequest = {
      schema: 1,
      metadata_hash: "aa".repeat(32),
      manifest_hex: "7b7d0a",
      image_hex: "89504e47",
      receipt_hex: "00112233",
    };

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({ status: "published", metadata_hash: req.metadata_hash, deduplicated: false }, 200),
    );

    const result = await publishMedia(req, mockFetch);
    expect(result).toEqual({
      status: 200,
      ok: true,
      body: { status: "published", metadata_hash: req.metadata_hash, deduplicated: false },
      deduplicated: false,
    });
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe("/api/media/publish");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(req);
  });

  it("publishMedia treats HTTP 409 identical-hash conflict as idempotent deduplicated success", async () => {
    const req: MediaPublishRequest = {
      schema: 1,
      metadata_hash: "bb".repeat(32),
      manifest_hex: "7b7d0a",
      receipt_hex: "deadbeef",
    };

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({ status: "already_published", metadata_hash: req.metadata_hash }, 409),
    );

    const result = await publishMedia(req, mockFetch);
    expect(result.status).toBe(409);
    expect(result.ok).toBe(true);
    expect(result.deduplicated).toBe(true);
  });

  it("publishMedia throws retryable MediaPublishHttpError on 503 and non-retryable on 400", async () => {
    const req: MediaPublishRequest = {
      schema: 1,
      metadata_hash: "cc".repeat(32),
      manifest_hex: "7b7d0a",
      receipt_hex: "01020304",
    };

    const mock503 = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "Media service unavailable" }, 503));

    let caught503: unknown;
    try {
      await publishMedia(req, mock503);
    } catch (err) {
      caught503 = err;
    }
    expect(caught503).toBeInstanceOf(MediaPublishHttpError);
    expect((caught503 as MediaPublishHttpError).status).toBe(503);
    expect((caught503 as MediaPublishHttpError).retryable).toBe(true);

    const mock400 = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "Invalid manifest hash" }, 400));

    let caught400: unknown;
    try {
      await publishMedia(req, mock400);
    } catch (err) {
      caught400 = err;
    }
    expect(caught400).toBeInstanceOf(MediaPublishHttpError);
    expect((caught400 as MediaPublishHttpError).status).toBe(400);
    expect((caught400 as MediaPublishHttpError).retryable).toBe(false);
  });

  it("formats native parano1d-media proxy URLs deterministically", () => {
    const hash = "AB".repeat(32);
    expect(getMediaMetadataUrl(hash)).toBe(`/api/media/metadata/${"ab".repeat(32)}.json`);
    expect(getMediaImageUrl(hash)).toBe(`/api/media/images/${"ab".repeat(32)}.png`);
  });
});
