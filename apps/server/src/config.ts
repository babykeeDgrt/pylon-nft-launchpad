import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PARANO1D_MEDIA_URL,
  RPC_UPSTREAM_TIMEOUT_MS,
  validateMediaOrigin,
} from "@pylon-launchpad/shared";

export const DEFAULT_SERVER_PORT = 3001;

export interface ServerConfig {
  port: number;
  pylonRpcUrl: string;
  pylonApiKey: string;
  mediaUrl: string | null;
  mediaOrigin: string | null;
  mediaConfigError: string | null;
  allowedWebOrigin: string;
  rpcTimeoutMs: number;
  supabaseUrl?: string;
  supabasePublishableKey?: string;
  supabaseSecretKey?: string;
}

function parseDotEnvLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }

  const normalized = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
  const equalsIndex = normalized.indexOf("=");
  if (equalsIndex <= 0) {
    return null;
  }

  const key = normalized.slice(0, equalsIndex).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return null;
  }

  let value = normalized.slice(equalsIndex + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }

  return [key, value];
}

/**
 * Loads key=value pairs from candidate `.env` files into `process.env` without
 * overwriting existing variables. Missing or unreadable files are ignored.
 */
export function loadDotEnvIfPresent(paths?: string[]): void {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = paths ?? [
    path.resolve(process.cwd(), ".env"),
    path.resolve(moduleDir, "../../../.env"),
  ];

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);

    let raw: string;
    try {
      raw = readFileSync(resolved, "utf8");
    } catch {
      continue;
    }

    for (const line of raw.split(/\r?\n/)) {
      const entry = parseDotEnvLine(line);
      if (!entry) {
        continue;
      }
      const [key, value] = entry;
      if (!(key in process.env)) {
        process.env[key] = value;
      }
    }
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number, max?: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  if (max !== undefined && parsed > max) {
    return fallback;
  }
  return parsed;
}

export function normalizeSupabaseUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return "";
  }
  try {
    const parsed = new URL(trimmed);
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    if (parsed.protocol !== "https:" && !(isLoopback && parsed.protocol === "http:")) {
      return "";
    }
    if (parsed.username || parsed.password) {
      return "";
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawMediaUrl = (env.PARANO1D_MEDIA_URL ?? "").trim() || DEFAULT_PARANO1D_MEDIA_URL;
  const mediaCheck = validateMediaOrigin(rawMediaUrl);

  return {
    port: parsePositiveInt(env.PORT, DEFAULT_SERVER_PORT, 65_535),
    pylonRpcUrl: (env.PYLON_RPC_URL ?? "").trim(),
    pylonApiKey: (env.PYLON_API_KEY ?? "").trim(),
    mediaUrl: mediaCheck.ok ? mediaCheck.url : null,
    mediaOrigin: mediaCheck.ok ? mediaCheck.origin : null,
    mediaConfigError: mediaCheck.ok ? null : mediaCheck.error,
    allowedWebOrigin: (env.ALLOWED_WEB_ORIGIN ?? "").trim(),
    rpcTimeoutMs: parsePositiveInt(env.RPC_UPSTREAM_TIMEOUT_MS, RPC_UPSTREAM_TIMEOUT_MS),
    supabaseUrl: normalizeSupabaseUrl(env.SUPABASE_URL),
    supabasePublishableKey: (env.SUPABASE_PUBLISHABLE_KEY ?? "").trim(),
    supabaseSecretKey: (env.SUPABASE_SECRET_KEY ?? "").trim(),
  };
}
