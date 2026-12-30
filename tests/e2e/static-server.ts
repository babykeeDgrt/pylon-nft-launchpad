import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createApp } from "../../apps/server/dist/app.js";
import type { ServerConfig } from "../../apps/server/dist/config.js";
import type { DropsStore } from "../../apps/server/dist/drops-store.js";

const WEB_DIST_DIR = path.resolve(process.cwd(), "apps/web/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export interface E2eAppServer {
  readonly baseUrl: string;
  readonly port: number;
  readonly apiRequests: Array<{ method: string; url: string; rawBody: string }>;
  readonly apiResponses: Array<{ url: string; status: number; rawBody: string }>;
  close: () => Promise<void>;
}

export async function startE2eAppServer(
  config: ServerConfig,
  options?: { dropsStore?: DropsStore },
): Promise<E2eAppServer> {
  const honoApp = createApp({
    config,
    ...(options?.dropsStore ? { dropsStore: options.dropsStore } : {}),
  });
  const apiRequests: Array<{ method: string; url: string; rawBody: string }> = [];
  const apiResponses: Array<{ url: string; status: number; rawBody: string }> = [];

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (reqUrl.pathname.startsWith("/api/")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBuffer = Buffer.concat(chunks);
      const rawBody = bodyBuffer.toString("utf8");
      apiRequests.push({
        method: req.method || "GET",
        url: reqUrl.pathname + reqUrl.search,
        rawBody,
      });

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const v of value) headers.append(key, v);
        } else {
          headers.set(key, value);
        }
      }

      const webRequest = new Request(`http://127.0.0.1${reqUrl.pathname}${reqUrl.search}`, {
        method: req.method || "GET",
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuffer,
      });

      const response = await honoApp.fetch(webRequest);
      const respBytes = Buffer.from(await response.arrayBuffer());
      apiResponses.push({
        url: reqUrl.pathname,
        status: response.status,
        rawBody: respBytes.toString("utf8"),
      });

      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      res.end(respBytes);
      return;
    }

    // Serve built apps/web/dist with strict MIME types (including application/wasm).
    const requestedPath = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname;
    const candidate = path.resolve(WEB_DIST_DIR, `.${requestedPath}`);
    if (!candidate.startsWith(WEB_DIST_DIR + path.sep) && candidate !== WEB_DIST_DIR) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    try {
      const content = await readFile(candidate);
      const ext = path.extname(candidate).toLowerCase();
      res.statusCode = 200;
      res.setHeader("Content-Type", MIME_TYPES[ext] || "application/octet-stream");
      res.end(content);
    } catch {
      // SPA fallback to index.html for extensionless routes.
      if (!path.extname(requestedPath)) {
        const indexHtml = await readFile(path.join(WEB_DIST_DIR, "index.html"));
        res.statusCode = 200;
        res.setHeader("Content-Type", MIME_TYPES[".html"]);
        res.end(indexHtml);
        return;
      }
      res.statusCode = 404;
      res.end("Not found");
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    apiRequests,
    apiResponses,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
