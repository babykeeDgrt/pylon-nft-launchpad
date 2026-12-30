export interface SupabaseClientOptions {
  url: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  secretsToScrub?: string[];
}

export class SupabaseError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "SupabaseError";
    this.status = status;
    this.code = code;
  }
}

export interface SupabaseQueryOptions {
  select?: string;
  filters?: Record<string, string>;
  order?: string;
  limit?: number;
  offset?: number;
}

const DEFAULT_SUPABASE_TIMEOUT_MS = 15_000;
const MAX_ERROR_MESSAGE_CHARS = 240;

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function scrubText(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

function isJwtKey(key: string): boolean {
  return !key.startsWith("sb_secret_") && key.split(".").length === 3;
}

/**
 * Minimal, zero-dependency PostgREST v1 client for server-side Supabase access.
 * Supports modern `sb_secret_...` keys via `apikey` and legacy JWT `service_role` keys.
 */
export class SupabaseClient {
  private readonly baseUrl: string;
  private readonly secretKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly secrets: string[];

  constructor(options: SupabaseClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.secretKey = options.secretKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SUPABASE_TIMEOUT_MS;
    this.secrets = [
      this.secretKey,
      this.baseUrl,
      ...(options.secretsToScrub ?? []),
    ].filter(Boolean);
  }

  private buildHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers({
      apikey: this.secretKey,
      Accept: "application/json",
      ...extra,
    });
    // Modern `sb_secret_...` keys authenticate via `apikey` only; legacy JWT keys also send Bearer.
    if (isJwtKey(this.secretKey)) {
      headers.set("Authorization", `Bearer ${this.secretKey}`);
    }
    return headers;
  }

  private buildTableUrl(table: string, query: SupabaseQueryOptions = {}): string {
    const params = new URLSearchParams();
    if (query.select) {
      params.set("select", query.select);
    }
    if (query.filters) {
      for (const [k, v] of Object.entries(query.filters)) {
        params.set(k, v);
      }
    }
    if (query.order) {
      params.set("order", query.order);
    }
    if (query.limit !== undefined) {
      params.set("limit", String(query.limit));
    }
    if (query.offset !== undefined) {
      params.set("offset", String(query.offset));
    }
    const qs = params.toString();
    return `${this.baseUrl}/rest/v1/${encodeURIComponent(table)}${qs ? `?${qs}` : ""}`;
  }

  private async request<T>(
    url: string,
    init: RequestInit & { headers: Headers },
  ): Promise<{ data: T; response: Response }> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err: unknown) {
      if (isTimeoutError(err)) {
        throw new SupabaseError("Supabase request timed out", 504, "TIMEOUT");
      }
      const msg = err instanceof Error ? err.message : "Network error";
      throw new SupabaseError(
        `Failed to reach Supabase: ${scrubText(msg, this.secrets).slice(0, MAX_ERROR_MESSAGE_CHARS)}`,
        502,
        "NETWORK_ERROR",
      );
    }

    if (isRedirectStatus(res.status)) {
      throw new SupabaseError("Supabase upstream attempted a disallowed redirect", 502, "REDIRECT");
    }

    const rawText = await res.text();
    let parsed: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      let message = `Supabase returned HTTP ${res.status}`;
      let code: string | null = null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.message === "string" && rec.message.trim()) {
          message = rec.message.trim();
        } else if (typeof rec.error === "string" && rec.error.trim()) {
          message = rec.error.trim();
        }
        if (typeof rec.code === "string" && rec.code.trim()) {
          code = rec.code.trim();
        }
      } else if (rawText.trim()) {
        message = rawText.trim();
      }
      throw new SupabaseError(
        scrubText(message, this.secrets).slice(0, MAX_ERROR_MESSAGE_CHARS),
        res.status,
        code,
      );
    }

    return { data: parsed as T, response: res };
  }

  async select<T>(table: string, query: SupabaseQueryOptions = {}): Promise<T[]> {
    const url = this.buildTableUrl(table, query);
    const { data } = await this.request<T[]>(url, {
      method: "GET",
      headers: this.buildHeaders(),
    });
    return Array.isArray(data) ? data : [];
  }

  async count(table: string, filters: Record<string, string> = {}): Promise<number> {
    const url = this.buildTableUrl(table, {
      select: "*",
      filters,
      limit: 0,
    });
    const { response } = await this.request<unknown>(url, {
      method: "GET",
      headers: this.buildHeaders({ Prefer: "count=exact" }),
    });
    const contentRange = response.headers.get("content-range") ?? "";
    const slashIdx = contentRange.lastIndexOf("/");
    if (slashIdx >= 0) {
      const total = Number.parseInt(contentRange.slice(slashIdx + 1), 10);
      if (Number.isFinite(total) && total >= 0) {
        return total;
      }
    }
    return 0;
  }

  async insert<T>(
    table: string,
    body: Record<string, unknown> | Array<Record<string, unknown>>,
    options: { returning?: boolean } = {},
  ): Promise<T[]> {
    const url = this.buildTableUrl(table);
    const prefer = options.returning === false ? "return=minimal" : "return=representation";
    const { data } = await this.request<T[] | null>(url, {
      method: "POST",
      headers: this.buildHeaders({
        "Content-Type": "application/json",
        Prefer: prefer,
      }),
      body: JSON.stringify(body),
    });
    return Array.isArray(data) ? data : [];
  }

  async upsert<T>(
    table: string,
    body: Record<string, unknown> | Array<Record<string, unknown>>,
    onConflict: string,
    options: { returning?: boolean } = {},
  ): Promise<T[]> {
    const params = new URLSearchParams({ on_conflict: onConflict });
    const url = `${this.baseUrl}/rest/v1/${encodeURIComponent(table)}?${params.toString()}`;
    const prefer =
      options.returning === false
        ? "resolution=merge-duplicates,return=minimal"
        : "resolution=merge-duplicates,return=representation";
    const { data } = await this.request<T[] | null>(url, {
      method: "POST",
      headers: this.buildHeaders({
        "Content-Type": "application/json",
        Prefer: prefer,
      }),
      body: JSON.stringify(body),
    });
    return Array.isArray(data) ? data : [];
  }

  async update<T>(
    table: string,
    filters: Record<string, string>,
    body: Record<string, unknown>,
    options: { returning?: boolean } = {},
  ): Promise<T[]> {
    const url = this.buildTableUrl(table, { filters });
    const prefer = options.returning === false ? "return=minimal" : "return=representation";
    const { data } = await this.request<T[] | null>(url, {
      method: "PATCH",
      headers: this.buildHeaders({
        "Content-Type": "application/json",
        Prefer: prefer,
      }),
      body: JSON.stringify(body),
    });
    return Array.isArray(data) ? data : [];
  }

  async delete(table: string, filters: Record<string, string>): Promise<void> {
    const url = this.buildTableUrl(table, { filters });
    await this.request<unknown>(url, {
      method: "DELETE",
      headers: this.buildHeaders({ Prefer: "return=minimal" }),
    });
  }

  async rpc<T>(fnName: string, params: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}/rest/v1/rpc/${encodeURIComponent(fnName)}`;
    const { data } = await this.request<T>(url, {
      method: "POST",
      headers: this.buildHeaders({
        "Content-Type": "application/json",
      }),
      body: JSON.stringify(params),
    });
    return data;
  }
}
