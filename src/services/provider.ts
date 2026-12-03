import { Blockfrost } from "@lucid-evolution/lucid";
import { DEX_CONSTANTS } from "../config/dex";
import {
  AppSettings,
  NetworkProviderConfig,
  NetworkType,
  ProviderPreset,
} from "../types";

export interface ResolvedProviderEndpoint {
  preset: ProviderPreset;
  baseUrl: string;
  apiKey: string;
  authHeader: "dmtr-api-key" | "project_id";
  isLegacyBlockfrost: boolean;
  isDemeter: boolean;
  label: string;
}

export interface ProviderFetchOptions {
  maxRetries?: number;
  timeoutMs?: number;
  rawFetchImpl?: typeof fetch;
  retryDelaysMs?: number[];
  skipPacing?: boolean;
}

export interface ProviderConnectionTestResult {
  ok: boolean;
  epoch?: number;
  latencyMs: number;
  status?: number;
  error?: string;
}

const DEFAULT_RETRY_DELAYS_MS = [1500, 3000, 6000, 12000, 20000, 25000];
const RETRYABLE_STATUS_CODES = new Set([
  408, 429, 500, 502, 503, 504, 520, 522, 524,
]);
// Demeter free tier enforces both a short burst ceiling (~20 req / 10s) and a
// ~30 req / 60s sliding window, so keep default pacing <= 2 req/s and adapt up
// to ~28.5 req/min once 429s occur.
const DEMETER_BURST_TOKENS = 2;
const DEMETER_REFILL_MS = 500;
const DEMETER_MAX_REFILL_MS = 2100;

const FETCH_PATCHED_SYMBOL = Symbol.for("genius-zero.fetchPatched");
const RAW_FETCH_SYMBOL = Symbol.for("genius-zero.rawFetch");

interface OriginRateState {
  queue: Promise<void>;
  tokens: number;
  lastRefillAt: number;
  cooldownUntil: number;
  refillMs: number;
}

const registeredEndpoints = new Map<string, ResolvedProviderEndpoint>();
const originRateStates = new Map<string, OriginRateState>();

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHostnameLower(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    try {
      return new URL(`https://${trimmed}`).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
}

/**
 * Normalizes a Blockfrost-compatible base URL by trimming whitespace and
 * removing trailing slashes only. Preserves `/api/v0` when supplied because
 * Lucid Evolution's Blockfrost provider does not append `/api/v0` itself.
 */
export function normalizeEndpointUrl(rawUrl: string): string {
  return (rawUrl || "").trim().replace(/\/+$/, "");
}

export function isDemeterUrl(url: string): boolean {
  const host = getHostnameLower(url);
  return host === "dmtr.host" || host.endsWith(".dmtr.host");
}

export function isAuthenticatedDemeterUrl(url: string): boolean {
  const host = getHostnameLower(url);
  return /^[^.]+\.cardano-(mainnet|preprod|preview)\.blockfrost-[^.]+\.dmtr\.host$/i.test(
    host
  );
}

export function isLegacyBlockfrostUrl(url: string): boolean {
  const host = getHostnameLower(url);
  return host === "blockfrost.io" || host.endsWith(".blockfrost.io");
}

/**
 * Redacts an embedded Demeter host key (`https://<key>.cardano-...dmtr.host`)
 * and any URL userinfo before logging or displaying diagnostics.
 */
export function maskEndpointForLogs(url: string): string {
  const normalized = normalizeEndpointUrl(url);
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "redacted" : "";
      parsed.password = "";
    }
    if (isAuthenticatedDemeterUrl(parsed.toString())) {
      const firstDot = parsed.hostname.indexOf(".");
      if (firstDot > 0) {
        parsed.hostname = `redacted${parsed.hostname.slice(firstDot)}`;
      }
    }
    return normalizeEndpointUrl(parsed.toString());
  } catch {
    return normalized;
  }
}

export function defaultNetworkProviderConfig(
  network: NetworkType
): NetworkProviderConfig {
  return {
    preset: "demeter",
    url: DEX_CONSTANTS[network].demeterBlockfrostUrl,
    apiKey: "",
  };
}

/**
 * Normalizes user form inputs into a `NetworkProviderConfig`.
 * If the user pasted an `http(s)://...` URL (such as Demeter's Authenticated
 * Host URL) into the API key field, moves it into `url` and clears `apiKey`.
 */
export function parseUserInputToProviderConfig(
  preset: ProviderPreset,
  rawUrl: string,
  rawKey: string,
  network: NetworkType
): NetworkProviderConfig {
  const keyTrimmed = (rawKey || "").trim();
  const urlTrimmed = normalizeEndpointUrl(rawUrl);

  if (/^https?:\/\//i.test(keyTrimmed)) {
    return {
      preset,
      url: normalizeEndpointUrl(keyTrimmed),
      apiKey: "",
    };
  }

  let resolvedUrl = urlTrimmed;
  if (!resolvedUrl) {
    if (preset === "demeter") {
      resolvedUrl = DEX_CONSTANTS[network].demeterBlockfrostUrl;
    } else if (preset === "blockfrost") {
      resolvedUrl = DEX_CONSTANTS[network].blockfrostUrl;
    }
  }

  return {
    preset,
    url: resolvedUrl,
    apiKey: keyTrimmed,
  };
}

export function resolveNetworkProviderConfig(
  cfg: NetworkProviderConfig,
  network: NetworkType
): ResolvedProviderEndpoint | null {
  const apiKey = (cfg.apiKey || "").trim();

  if (cfg.preset === "demeter") {
    const baseUrl = normalizeEndpointUrl(
      cfg.url || DEX_CONSTANTS[network].demeterBlockfrostUrl
    );
    if (!/^https?:\/\//i.test(baseUrl)) {
      return null;
    }
    if (!apiKey && !isAuthenticatedDemeterUrl(baseUrl)) {
      return null;
    }
    return {
      preset: "demeter",
      baseUrl,
      apiKey,
      authHeader: "dmtr-api-key",
      isLegacyBlockfrost: false,
      isDemeter: true,
      label: "Demeter",
    };
  }

  if (cfg.preset === "custom") {
    const baseUrl = normalizeEndpointUrl(cfg.url);
    if (!/^https?:\/\//i.test(baseUrl)) {
      return null;
    }
    const demeter = isDemeterUrl(baseUrl);
    return {
      preset: "custom",
      baseUrl,
      apiKey,
      authHeader: demeter ? "dmtr-api-key" : "project_id",
      isLegacyBlockfrost: isLegacyBlockfrostUrl(baseUrl),
      isDemeter: demeter,
      label: demeter ? "Demeter" : "Custom Endpoint",
    };
  }

  // Legacy Blockfrost preset
  if (!apiKey) {
    return null;
  }
  return {
    preset: "blockfrost",
    baseUrl: DEX_CONSTANTS[network].blockfrostUrl,
    apiKey,
    authHeader: "project_id",
    isLegacyBlockfrost: true,
    isDemeter: false,
    label: "Blockfrost (Legacy)",
  };
}

export function deriveLegacyProviderConfig(
  rawValue: string | undefined,
  network: NetworkType
): NetworkProviderConfig | null {
  const val = (rawValue || "").trim();
  if (!val) return null;

  if (/^https?:\/\//i.test(val)) {
    const url = normalizeEndpointUrl(val);
    return {
      preset: isDemeterUrl(url) ? "demeter" : "custom",
      url,
      apiKey: "",
    };
  }

  if (val.startsWith("dmtr_")) {
    return {
      preset: "demeter",
      url: DEX_CONSTANTS[network].demeterBlockfrostUrl,
      apiKey: val,
    };
  }

  return {
    preset: "blockfrost",
    url: DEX_CONSTANTS[network].blockfrostUrl,
    apiKey: val,
  };
}

export function getNetworkProviderConfig(
  settings: AppSettings,
  network?: NetworkType
): NetworkProviderConfig {
  const net = network || settings.network || "mainnet";
  const explicit =
    net === "mainnet" ? settings.providerMainnet : settings.providerPreprod;
  if (explicit) {
    return explicit;
  }

  const legacyKey =
    net === "mainnet"
      ? settings.blockfrostApiKeyMainnet ||
        (settings.network === "mainnet" ? settings.blockfrostApiKey : "") ||
        (settings.blockfrostApiKey?.startsWith("mainnet")
          ? settings.blockfrostApiKey
          : "")
      : settings.blockfrostApiKeyPreprod ||
        (settings.network === "preprod" ? settings.blockfrostApiKey : "") ||
        (settings.blockfrostApiKey?.startsWith("preprod")
          ? settings.blockfrostApiKey
          : "");

  return deriveLegacyProviderConfig(legacyKey, net) || defaultNetworkProviderConfig(net);
}

export function resolveProviderEndpoint(
  settings: AppSettings,
  network?: NetworkType
): ResolvedProviderEndpoint | null {
  const net = network || settings.network || "mainnet";
  const cfg = getNetworkProviderConfig(settings, net);
  return resolveNetworkProviderConfig(cfg, net);
}

export function isProviderConfigured(
  settings: AppSettings,
  network?: NetworkType
): boolean {
  return resolveProviderEndpoint(settings, network) !== null;
}

export function coerceProviderEndpoint(
  providerOrKey: ResolvedProviderEndpoint | string | null | undefined,
  network: NetworkType
): ResolvedProviderEndpoint | null {
  if (!providerOrKey) return null;
  if (typeof providerOrKey !== "string") {
    return providerOrKey;
  }
  const cfg = deriveLegacyProviderConfig(providerOrKey, network);
  return cfg ? resolveNetworkProviderConfig(cfg, network) : null;
}

function getBaseFetch(): typeof fetch {
  const g = globalThis as any;
  if (g[RAW_FETCH_SYMBOL]) {
    return g[RAW_FETCH_SYMBOL] as typeof fetch;
  }
  return globalThis.fetch.bind(globalThis);
}

function getOriginKey(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return normalizeEndpointUrl(baseUrl);
  }
}

function getOriginRateState(originKey: string): OriginRateState {
  let state = originRateStates.get(originKey);
  if (!state) {
    state = {
      queue: Promise.resolve(),
      tokens: DEMETER_BURST_TOKENS,
      lastRefillAt: Date.now(),
      cooldownUntil: 0,
      refillMs: DEMETER_REFILL_MS,
    };
    originRateStates.set(originKey, state);
  }
  return state;
}

async function acquireRateLimitSlot(
  endpoint: ResolvedProviderEndpoint
): Promise<void> {
  const originKey = getOriginKey(endpoint.baseUrl);
  const state = getOriginRateState(originKey);

  const task = state.queue.then(async () => {
    if (!endpoint.isDemeter) {
      const cooldownWait = state.cooldownUntil - Date.now();
      if (cooldownWait > 0) {
        await sleepMs(cooldownWait);
      }
      return;
    }

    let waitedCooldown = false;
    while (true) {
      const cooldownWait = state.cooldownUntil - Date.now();
      if (cooldownWait > 0) {
        waitedCooldown = true;
        await sleepMs(cooldownWait);
        continue;
      }

      if (waitedCooldown) {
        // Emit only one probe request immediately after cooldown without refilling burst tokens from cooldown sleep.
        state.tokens = 0;
        state.lastRefillAt = Date.now();
        return;
      }

      const now = Date.now();
      const elapsed = Math.max(0, now - state.lastRefillAt);
      const refilled = Math.floor(elapsed / state.refillMs);
      if (refilled > 0) {
        state.tokens = Math.min(DEMETER_BURST_TOKENS, state.tokens + refilled);
        state.lastRefillAt += refilled * state.refillMs;
      }

      if (state.tokens >= 1) {
        state.tokens -= 1;
        if (state.tokens === 0) {
          state.lastRefillAt = Math.max(state.lastRefillAt, now);
        }
        return;
      }

      const waitMs = Math.max(1, state.refillMs - (now - state.lastRefillAt));
      await sleepMs(waitMs);
      if (state.cooldownUntil > Date.now()) {
        waitedCooldown = true;
        continue;
      }
      state.tokens = 0;
      state.lastRefillAt = Date.now();
      return;
    }
  });

  state.queue = task.catch(() => {});
  return task;
}

function noteRateLimitCooldown(
  endpoint: ResolvedProviderEndpoint,
  waitMs: number
): void {
  const state = getOriginRateState(getOriginKey(endpoint.baseUrl));
  const now = Date.now();
  const until = now + Math.max(0, waitMs);
  if (until > state.cooldownUntil) {
    state.cooldownUntil = until;
  }
  // Allow one single probe once cooldown elapses; do not accrue burst tokens during cooldown.
  state.tokens = endpoint.isDemeter ? 1 : 0;
  state.lastRefillAt = Math.max(state.cooldownUntil, now);
  if (endpoint.isDemeter) {
    state.refillMs = Math.min(DEMETER_MAX_REFILL_MS, state.refillMs + 300);
  }
}

function noteSuccessfulResponse(endpoint: ResolvedProviderEndpoint): void {
  if (!endpoint.isDemeter) {
    return;
  }
  const state = getOriginRateState(getOriginKey(endpoint.baseUrl));
  state.refillMs = Math.max(DEMETER_REFILL_MS, state.refillMs - 20);
}

function parseRetryAfterMs(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(30_000, Math.round(parsed * 1000));
}

function buildProviderHeaders(
  endpoint: ResolvedProviderEndpoint,
  initHeaders?: HeadersInit
): Headers {
  const headers = new Headers(initHeaders);
  headers.delete("project_id");
  headers.delete("dmtr-api-key");
  const key = endpoint.apiKey.trim();
  if (key.length > 0) {
    headers.set(endpoint.authHeader, key);
  }
  return headers;
}

async function ensureSafeErrorResponse(
  endpoint: ResolvedProviderEndpoint,
  res: Response
): Promise<Response> {
  if (res.ok) return res;

  let bodyText = "";
  try {
    bodyText = await res.text();
  } catch {
    bodyText = "";
  }

  const trimmed = bodyText.trim();
  if (trimmed.length > 0) {
    try {
      JSON.parse(trimmed);
      return new Response(bodyText, {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers(res.headers),
      });
    } catch {
      // Non-JSON error body; wrap as JSON below so Lucid callers calling res.json() do not throw SyntaxError.
    }
  }

  const headers = new Headers(res.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("content-length");

  const payload = {
    status_code: res.status,
    error: res.statusText || "HTTP Error",
    message: trimmed
      ? `${endpoint.label} HTTP ${res.status}: ${trimmed}`
      : `${endpoint.label} HTTP ${res.status}`,
  };

  return new Response(JSON.stringify(payload), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Fetches against a Blockfrost-compatible provider endpoint with per-origin
 * pacing, auth header normalization (`dmtr-api-key` vs `project_id` vs none),
 * per-attempt timeout, exponential backoff on HTTP 408/429/5xx, and safe JSON
 * error wrapping when upstream returns an empty/non-JSON error body.
 */
export async function providerFetch(
  endpoint: ResolvedProviderEndpoint,
  pathOrUrl: string,
  init: RequestInit = {},
  opts: ProviderFetchOptions = {}
): Promise<Response> {
  const baseFetch = opts.rawFetchImpl || getBaseFetch();
  const delays = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const maxRetries = opts.maxRetries ?? delays.length;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  const targetUrl = /^https?:\/\//i.test(pathOrUrl)
    ? pathOrUrl
    : `${normalizeEndpointUrl(endpoint.baseUrl)}/${pathOrUrl.replace(/^\/+/, "")}`;

  const headers = buildProviderHeaders(endpoint, init.headers);

  for (let attempt = 0; ; attempt++) {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    if (!opts.skipPacing) {
      await acquireRateLimitSlot(endpoint);
    }

    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(init.signal?.reason);
    };
    if (init.signal) {
      init.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timeoutId =
      timeoutMs > 0
        ? setTimeout(
            () => controller.abort(new DOMException("Request timed out", "TimeoutError")),
            timeoutMs
          )
        : undefined;

    try {
      const res = await baseFetch(targetUrl, {
        ...init,
        headers,
        signal: controller.signal,
      });

      if (RETRYABLE_STATUS_CODES.has(res.status) && attempt < maxRetries) {
        const baseDelay = delays[Math.min(attempt, delays.length - 1)] ?? 500;
        const retryAfterMs = parseRetryAfterMs(res);
        const waitMs =
          retryAfterMs !== null ? Math.max(baseDelay, retryAfterMs) : baseDelay;
        if (res.status === 429) {
          const cooldownMs = opts.retryDelaysMs
            ? waitMs
            : Math.max(waitMs, 2000);
          noteRateLimitCooldown(endpoint, cooldownMs);
        }
        try {
          await res.body?.cancel();
        } catch {}
        await sleepMs(waitMs);
        continue;
      }

      if (res.status === 200) {
        noteSuccessfulResponse(endpoint);
      }

      return await ensureSafeErrorResponse(endpoint, res);
    } catch (err: any) {
      if (init.signal?.aborted) {
        throw err;
      }
      if (err?.name === "AbortError" && !controller.signal.aborted) {
        throw err;
      }
      if (attempt < maxRetries) {
        const waitMs = delays[Math.min(attempt, delays.length - 1)] ?? 500;
        await sleepMs(waitMs);
        continue;
      }
      throw err;
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (init.signal) {
        init.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}

function findMatchedEndpoint(urlStr: string): ResolvedProviderEndpoint | null {
  let matched: ResolvedProviderEndpoint | null = null;
  for (const [base, ep] of registeredEndpoints.entries()) {
    if (
      urlStr === base ||
      urlStr.startsWith(`${base}/`) ||
      urlStr.startsWith(`${base}?`)
    ) {
      if (!matched || base.length > matched.baseUrl.length) {
        matched = ep;
      }
    }
  }
  return matched;
}

export function registerProviderEndpoint(
  endpoint: ResolvedProviderEndpoint
): void {
  const normalizedBase = normalizeEndpointUrl(endpoint.baseUrl);
  registeredEndpoints.set(normalizedBase, {
    ...endpoint,
    baseUrl: normalizedBase,
  });
}

export function installFetchInterceptor(): void {
  const g = globalThis as any;
  if (typeof globalThis.fetch !== "function" || g[FETCH_PATCHED_SYMBOL]) {
    return;
  }

  if (!g[RAW_FETCH_SYMBOL]) {
    g[RAW_FETCH_SYMBOL] = globalThis.fetch.bind(globalThis);
  }

  const wrappedFetch: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const matched = findMatchedEndpoint(urlStr);
    if (!matched) {
      return getBaseFetch()(input, init);
    }

    let forwardInit: RequestInit;
    if (typeof input === "string" || input instanceof URL) {
      forwardInit = { ...(init || {}) };
    } else {
      const method = init?.method ?? input.method;
      let body = init?.body;
      if (body === undefined && method !== "GET" && method !== "HEAD") {
        body = await input.clone().arrayBuffer();
      }
      forwardInit = {
        method,
        headers: init?.headers ?? input.headers,
        body,
        signal: init?.signal ?? input.signal,
        credentials: init?.credentials ?? input.credentials,
        mode: init?.mode ?? input.mode,
        cache: init?.cache ?? input.cache,
        redirect: init?.redirect ?? input.redirect,
        referrer: init?.referrer ?? input.referrer,
      };
    }

    return providerFetch(matched, urlStr, forwardInit);
  };

  g[FETCH_PATCHED_SYMBOL] = true;
  globalThis.fetch = wrappedFetch;
}

/**
 * Registers the active provider endpoint, installs the scoped `fetch`
 * interceptor (so Lucid's internal Blockfrost `fetch` calls get Demeter auth,
 * pacing, retry, and empty-429 JSON safety), and returns a Lucid `Blockfrost`
 * provider instance.
 */
export function createResilientBlockfrost(
  endpoint: ResolvedProviderEndpoint
): Blockfrost {
  registerProviderEndpoint(endpoint);
  installFetchInterceptor();
  return new Blockfrost(endpoint.baseUrl, endpoint.apiKey);
}

/**
 * Tests connectivity and authentication against a Blockfrost-compatible
 * endpoint by querying `/epochs/latest/parameters`.
 */
export async function testProviderConnection(
  endpoint: ResolvedProviderEndpoint,
  opts?: ProviderFetchOptions
): Promise<ProviderConnectionTestResult> {
  const startedAt = Date.now();
  try {
    const res = await providerFetch(
      endpoint,
      "/epochs/latest/parameters",
      { method: "GET" },
      { maxRetries: 1, timeoutMs: 10_000, ...opts }
    );
    const latencyMs = Date.now() - startedAt;

    if (!res.ok) {
      let msg = "";
      try {
        const body: any = await res.json();
        msg = body?.message || body?.error || "";
      } catch {}

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: res.status,
          latencyMs,
          error: `Authentication failed (HTTP ${res.status}). Check your ${endpoint.label} API key or Authenticated Host URL.`,
        };
      }
      if (res.status === 402) {
        return {
          ok: false,
          status: res.status,
          latencyMs,
          error: `${endpoint.label} quota limit exceeded (HTTP 402).`,
        };
      }
      if (res.status === 404) {
        return {
          ok: false,
          status: res.status,
          latencyMs,
          error: `Endpoint not found (HTTP 404). Check the base URL (for Blockfrost/Dolos with /api/v0 vs Demeter without /api/v0).`,
        };
      }
      if (res.status === 429) {
        return {
          ok: false,
          status: res.status,
          latencyMs,
          error: `${endpoint.label} rate limit exceeded (HTTP 429). Wait a moment and retry.`,
        };
      }
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: msg || `${endpoint.label} returned HTTP ${res.status}.`,
      };
    }

    const data: any = await res.json();
    const epoch =
      typeof data?.epoch === "number" ? data.epoch : Number(data?.epoch);
    if (!Number.isFinite(epoch) || data?.min_fee_a == null) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: `Unexpected response from ${maskEndpointForLogs(endpoint.baseUrl)} (missing protocol parameters).`,
      };
    }

    return {
      ok: true,
      epoch,
      latencyMs,
    };
  } catch (err: any) {
    const latencyMs = Date.now() - startedAt;
    return {
      ok: false,
      latencyMs,
      error: `Failed to reach ${endpoint.label}: ${err?.message || "Network or CORS error"}`,
    };
  }
}

export function resetProviderTransportForTesting(
  mockBaseFetch?: typeof fetch
): void {
  registeredEndpoints.clear();
  originRateStates.clear();
  if (mockBaseFetch) {
    (globalThis as any)[RAW_FETCH_SYMBOL] = mockBaseFetch;
  }
}
