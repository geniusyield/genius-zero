import assert from "node:assert";
import { DEX_CONSTANTS } from "../src/config/dex";
import {
  coerceProviderEndpoint,
  createResilientBlockfrost,
  isAuthenticatedDemeterUrl,
  isDemeterUrl,
  isLegacyBlockfrostUrl,
  isProviderConfigured,
  maskEndpointForLogs,
  normalizeEndpointUrl,
  parseUserInputToProviderConfig,
  providerFetch,
  resetProviderTransportForTesting,
  resolveNetworkProviderConfig,
  resolveProviderEndpoint,
  testProviderConnection,
} from "../src/services/provider";
import { type AppSettings } from "../src/types";

console.log("========================================================================");
console.log("  GENIUS ZERO: Provider Resolution, Retry & Transport Unit Tests");
console.log("========================================================================\n");

// ---------------------------------------------------------------------------
// 1. URL Normalization & Host Classification
// ---------------------------------------------------------------------------
console.log("1. Testing URL normalization and host classification...");

assert.strictEqual(
  normalizeEndpointUrl("  https://cardano-mainnet.blockfrost-m1.dmtr.host/  "),
  "https://cardano-mainnet.blockfrost-m1.dmtr.host"
);
assert.strictEqual(
  normalizeEndpointUrl("https://cardano-mainnet.blockfrost.io/api/v0/"),
  "https://cardano-mainnet.blockfrost.io/api/v0",
  "Must preserve /api/v0 segment for Lucid Blockfrost provider"
);
assert.strictEqual(
  normalizeEndpointUrl("http://localhost:3000/api/v0///"),
  "http://localhost:3000/api/v0"
);

assert.strictEqual(
  isDemeterUrl("https://cardano-mainnet.blockfrost-m1.dmtr.host"),
  true
);
assert.strictEqual(
  isDemeterUrl("https://dmtr_abc123.cardano-preprod.blockfrost-m1.dmtr.host"),
  true
);
assert.strictEqual(
  isDemeterUrl("https://cardano-mainnet.blockfrost.io/api/v0"),
  false
);

assert.strictEqual(
  isAuthenticatedDemeterUrl("https://cardano-mainnet.blockfrost-m1.dmtr.host"),
  false
);
assert.strictEqual(
  isAuthenticatedDemeterUrl("https://dmtr_abc123.cardano-mainnet.blockfrost-m1.dmtr.host"),
  true
);
assert.strictEqual(
  isAuthenticatedDemeterUrl("https://mykey.cardano-preprod.blockfrost-m2.dmtr.host"),
  true
);

assert.strictEqual(
  isLegacyBlockfrostUrl("https://cardano-mainnet.blockfrost.io/api/v0"),
  true
);
assert.strictEqual(
  isLegacyBlockfrostUrl("https://cardano-mainnet.blockfrost-m1.dmtr.host"),
  false
);

assert.strictEqual(
  maskEndpointForLogs("https://dmtr_secret_key.cardano-mainnet.blockfrost-m1.dmtr.host"),
  "https://redacted.cardano-mainnet.blockfrost-m1.dmtr.host"
);
assert.strictEqual(
  maskEndpointForLogs("https://user:pass@localhost:3000/"),
  "https://redacted@localhost:3000"
);
console.log("   ✔ URL normalization, host classification, and log redaction verified.");

// ---------------------------------------------------------------------------
// 2. Form Parsing & Preset Resolution
// ---------------------------------------------------------------------------
console.log("\n2. Testing user input parsing and preset resolution...");

const demeterFromKey = parseUserInputToProviderConfig(
  "demeter",
  "",
  "  dmtr_mainnet_test_key  ",
  "mainnet"
);
assert.deepStrictEqual(demeterFromKey, {
  preset: "demeter",
  url: DEX_CONSTANTS.mainnet.demeterBlockfrostUrl,
  apiKey: "dmtr_mainnet_test_key",
});

const demeterFromAuthUrl = parseUserInputToProviderConfig(
  "demeter",
  DEX_CONSTANTS.mainnet.demeterBlockfrostUrl,
  "https://dmtr_embedded.cardano-mainnet.blockfrost-m1.dmtr.host/",
  "mainnet"
);
assert.deepStrictEqual(demeterFromAuthUrl, {
  preset: "demeter",
  url: "https://dmtr_embedded.cardano-mainnet.blockfrost-m1.dmtr.host",
  apiKey: "",
});
const resolvedAuthHost = resolveNetworkProviderConfig(demeterFromAuthUrl, "mainnet");
assert.ok(resolvedAuthHost, "Authenticated Demeter host URL must resolve with blank apiKey");
assert.strictEqual(resolvedAuthHost.authHeader, "dmtr-api-key");
assert.strictEqual(resolvedAuthHost.apiKey, "");
assert.strictEqual(resolvedAuthHost.isDemeter, true);
assert.strictEqual(resolvedAuthHost.isLegacyBlockfrost, false);

const unconfiguredDefaultDemeter = resolveNetworkProviderConfig(
  {
    preset: "demeter",
    url: DEX_CONSTANTS.mainnet.demeterBlockfrostUrl,
    apiKey: "",
  },
  "mainnet"
);
assert.strictEqual(
  unconfiguredDefaultDemeter,
  null,
  "Unauthenticated Demeter host without API key must be treated as unconfigured"
);

const customDolos = parseUserInputToProviderConfig(
  "custom",
  "http://localhost:3000/",
  "",
  "mainnet"
);
const resolvedDolos = resolveNetworkProviderConfig(customDolos, "mainnet");
assert.ok(resolvedDolos, "Custom local Dolos endpoint without key must resolve");
assert.strictEqual(resolvedDolos.baseUrl, "http://localhost:3000");
assert.strictEqual(resolvedDolos.apiKey, "");
assert.strictEqual(resolvedDolos.authHeader, "project_id");
assert.strictEqual(resolvedDolos.isDemeter, false);
assert.strictEqual(resolvedDolos.isLegacyBlockfrost, false);

const legacyBf = parseUserInputToProviderConfig("blockfrost", "", "mainnetTest123", "mainnet");
const resolvedBf = resolveNetworkProviderConfig(legacyBf, "mainnet");
assert.ok(resolvedBf);
assert.strictEqual(resolvedBf.baseUrl, DEX_CONSTANTS.mainnet.blockfrostUrl);
assert.strictEqual(resolvedBf.authHeader, "project_id");
assert.strictEqual(resolvedBf.isLegacyBlockfrost, true);
assert.strictEqual(resolvedBf.isDemeter, false);
console.log("   ✔ Preset parsing and resolution verified across Demeter, Custom, and Legacy Blockfrost.");

// ---------------------------------------------------------------------------
// 3. Legacy AppSettings Migration & Coercion
// ---------------------------------------------------------------------------
console.log("\n3. Testing legacy AppSettings migration...");

const legacyBfSettings: AppSettings = {
  network: "mainnet",
  blockfrostApiKey: "mainnetOldKey999",
  blockfrostApiKeyMainnet: "mainnetOldKey999",
  customTokens: [],
  autoRefreshInterval: 30,
};
assert.strictEqual(isProviderConfigured(legacyBfSettings), true);
const migratedBf = resolveProviderEndpoint(legacyBfSettings);
assert.ok(migratedBf);
assert.strictEqual(migratedBf.preset, "blockfrost");
assert.strictEqual(migratedBf.apiKey, "mainnetOldKey999");
assert.strictEqual(migratedBf.isLegacyBlockfrost, true);

const legacyDemeterKeySettings: AppSettings = {
  network: "preprod",
  blockfrostApiKey: "dmtr_preprod_123",
  blockfrostApiKeyPreprod: "dmtr_preprod_123",
  customTokens: [],
  autoRefreshInterval: 30,
};
const migratedDm = resolveProviderEndpoint(legacyDemeterKeySettings);
assert.ok(migratedDm);
assert.strictEqual(migratedDm.preset, "demeter");
assert.strictEqual(migratedDm.baseUrl, DEX_CONSTANTS.preprod.demeterBlockfrostUrl);
assert.strictEqual(migratedDm.authHeader, "dmtr-api-key");
assert.strictEqual(migratedDm.isDemeter, true);

const legacyUrlSettings: AppSettings = {
  network: "mainnet",
  blockfrostApiKey: "http://127.0.0.1:3000/api/v0",
  blockfrostApiKeyMainnet: "http://127.0.0.1:3000/api/v0",
  customTokens: [],
  autoRefreshInterval: 30,
};
const migratedUrl = resolveProviderEndpoint(legacyUrlSettings);
assert.ok(migratedUrl);
assert.strictEqual(migratedUrl.preset, "custom");
assert.strictEqual(migratedUrl.baseUrl, "http://127.0.0.1:3000/api/v0");
assert.strictEqual(migratedUrl.apiKey, "");

const emptySettings: AppSettings = {
  network: "mainnet",
  blockfrostApiKey: "",
  customTokens: [],
  autoRefreshInterval: 30,
};
assert.strictEqual(isProviderConfigured(emptySettings), false);
assert.strictEqual(coerceProviderEndpoint("", "mainnet"), null);
assert.strictEqual(coerceProviderEndpoint("dmtr_key", "mainnet")?.authHeader, "dmtr-api-key");
console.log("   ✔ Legacy AppSettings migration and string coercion verified.");

// ---------------------------------------------------------------------------
// 4. providerFetch Auth Headers, 429 Retry & Empty-Body JSON Safety
// ---------------------------------------------------------------------------
console.log("\n4. Testing providerFetch headers, 429 retry, and empty-body JSON wrapping...");

await (async () => {
  // 4A. Demeter dmtr-api-key header injection & stripping stale project_id + retry on empty-body 429
  let calls = 0;
  const seenHeaders: Headers[] = [];
  const dmEndpoint = resolveNetworkProviderConfig(
    {
      preset: "demeter",
      url: DEX_CONSTANTS.mainnet.demeterBlockfrostUrl,
      apiKey: "dmtr_secret_test",
    },
    "mainnet"
  )!;

  const mockDemeterFetch: typeof fetch = async (_url, init) => {
    calls++;
    seenHeaders.push(new Headers(init?.headers));
    if (calls === 1) {
      return new Response("", {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "Retry-After": "0.01" },
      });
    }
    return new Response(JSON.stringify({ epoch: 671, min_fee_a: 44 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const okRes = await providerFetch(
    dmEndpoint,
    "/epochs/latest/parameters",
    { headers: { project_id: "stale_key", lucid: "0.1.70" } },
    {
      rawFetchImpl: mockDemeterFetch,
      retryDelaysMs: [10, 20],
      skipPacing: true,
    }
  );
  assert.strictEqual(calls, 2, "Must retry once after HTTP 429");
  assert.strictEqual(okRes.status, 200);
  assert.strictEqual(seenHeaders[0].get("dmtr-api-key"), "dmtr_secret_test");
  assert.strictEqual(seenHeaders[0].has("project_id"), false, "Must strip project_id for Demeter");
  assert.strictEqual(seenHeaders[0].get("lucid"), "0.1.70");

  // 4B. Exhausted retries on empty-body 429 must synthesize valid JSON error body
  let exhaustedCalls = 0;
  const always429: typeof fetch = async () => {
    exhaustedCalls++;
    return new Response("", { status: 429, statusText: "Too Many Requests" });
  };
  const errRes = await providerFetch(
    dmEndpoint,
    "/epochs/latest/parameters",
    {},
    {
      rawFetchImpl: always429,
      maxRetries: 2,
      retryDelaysMs: [5, 5],
      skipPacing: true,
    }
  );
  assert.strictEqual(exhaustedCalls, 3);
  assert.strictEqual(errRes.status, 429);
  const parsedErr: any = await errRes.json();
  assert.strictEqual(parsedErr.status_code, 429);
  assert.ok(parsedErr.message.includes("Demeter HTTP 429"));

  // 4C. Keyless custom Dolos omits both project_id and dmtr-api-key
  const keylessHeaders: Headers[] = [];
  const dolosEndpoint = resolveNetworkProviderConfig(customDolos, "mainnet")!;
  await providerFetch(
    dolosEndpoint,
    "/epochs/latest/parameters",
    { headers: { project_id: "", "dmtr-api-key": "" } },
    {
      rawFetchImpl: async (_u, init) => {
        keylessHeaders.push(new Headers(init?.headers));
        return new Response("{}", { status: 200 });
      },
      skipPacing: true,
    }
  );
  assert.strictEqual(keylessHeaders[0].has("project_id"), false);
  assert.strictEqual(keylessHeaders[0].has("dmtr-api-key"), false);

  // 4D. Scoped fetch interceptor rewrites Lucid requests and leaves external URLs untouched
  const interceptedUrls: Array<{ url: string; dmtr: string | null; proj: string | null }> = [];
  resetProviderTransportForTesting(async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const h = new Headers(init?.headers);
    interceptedUrls.push({
      url: urlStr,
      dmtr: h.get("dmtr-api-key"),
      proj: h.get("project_id"),
    });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  createResilientBlockfrost(dmEndpoint);
  await fetch(`${dmEndpoint.baseUrl}/blocks/latest`, {
    headers: { project_id: dmEndpoint.apiKey, lucid: "0.1.70" },
  });
  await fetch("https://agg-api.minswap.org/aggregator/estimate", {
    headers: { "x-test": "passthrough" },
  });

  assert.strictEqual(interceptedUrls.length, 2);
  assert.strictEqual(interceptedUrls[0].dmtr, "dmtr_secret_test");
  assert.strictEqual(interceptedUrls[0].proj, null);
  assert.strictEqual(interceptedUrls[1].url, "https://agg-api.minswap.org/aggregator/estimate");
  assert.strictEqual(interceptedUrls[1].dmtr, null);

  // 4E. testProviderConnection diagnostics
  const connOk = await testProviderConnection(dmEndpoint, {
    rawFetchImpl: async () =>
      new Response(JSON.stringify({ epoch: 671, min_fee_a: 44 }), { status: 200 }),
    skipPacing: true,
  });
  assert.strictEqual(connOk.ok, true);
  assert.strictEqual(connOk.epoch, 671);

  const conn403 = await testProviderConnection(dmEndpoint, {
    rawFetchImpl: async () => new Response("Unauthorized", { status: 403 }),
    skipPacing: true,
    retryDelaysMs: [1],
  });
  assert.strictEqual(conn403.ok, false);
  assert.strictEqual(conn403.status, 403);
  assert.ok(conn403.error?.includes("Authentication failed"));

  // 4F. Post-cooldown Demeter pacing must emit one recovery probe, then space queued requests
  resetProviderTransportForTesting();
  const seenFirst429 = new Set<string>();
  const postCooldownSuccessAt: number[] = [];
  const pacingMockFetch: typeof fetch = async (input) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (!seenFirst429.has(urlStr)) {
      seenFirst429.add(urlStr);
      return new Response("", { status: 429, statusText: "Too Many Requests" });
    }
    postCooldownSuccessAt.push(Date.now());
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const [pacedA, pacedB] = await Promise.all([
    providerFetch(
      dmEndpoint,
      "/epochs/latest/parameters?req=1",
      {},
      { rawFetchImpl: pacingMockFetch, retryDelaysMs: [60] }
    ),
    providerFetch(
      dmEndpoint,
      "/epochs/latest/parameters?req=2",
      {},
      { rawFetchImpl: pacingMockFetch, retryDelaysMs: [60] }
    ),
  ]);
  assert.strictEqual(pacedA.status, 200);
  assert.strictEqual(pacedB.status, 200);
  assert.strictEqual(postCooldownSuccessAt.length, 2);
  const gapMs = postCooldownSuccessAt[1] - postCooldownSuccessAt[0];
  assert.ok(
    gapMs >= 300,
    `Expected post-cooldown queued request to be spaced >= 300ms, got ${gapMs}ms`
  );
})();

console.log("   ✔ Headers, 429 retry, empty-body JSON wrapping, scoped fetch interception, and connection test verified.");
console.log("\n========================================================================");
console.log("  🎉 ALL PROVIDER UNIT TESTS PASSED!");
console.log("========================================================================\n");
