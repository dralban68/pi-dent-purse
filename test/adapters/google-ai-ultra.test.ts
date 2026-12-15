import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { AdapterDependencies, TransportOutcome, TransportRequest } from "../../lib/adapter.ts";
import { ADAPTERS } from "../../lib/adapters/index.ts";
import { googleAiUltra } from "../../lib/adapters/google-ai-ultra.ts";
import type { AdapterResult, AdapterSuccess, LimitWindowCapture } from "../../lib/state.ts";

const TOKEN = "unit-test-token";
const FIXTURE = readFileSync(
  new URL("../fixtures/google-ai-ultra/usage.json", import.meta.url),
  "utf8",
);

function harness(
  outcome: TransportOutcome,
  oauth = true,
  apiKey = TOKEN,
): { deps: AdapterDependencies; requests: TransportRequest[] } {
  const requests: TransportRequest[] = [];
  const deps: AdapterDependencies = {
    transport: async (request) => {
      requests.push(request);
      return outcome;
    },
    commandRunner: async () => {
      throw new Error("no commands");
    },
    credentials: async () => ({ apiKey, oauth }),
    inventory: [],
    clock: () => 1795270000000,
    configuration: {},
    store: { get: () => undefined, set: () => {} },
    observations: { latest: () => undefined },
  };
  return { deps, requests };
}

function ok(body: string): TransportOutcome {
  return { status: 200, headers: {}, body };
}

async function run(
  outcome: TransportOutcome,
  oauth = true,
  apiKey = TOKEN,
): Promise<AdapterResult> {
  return googleAiUltra.run(harness(outcome, oauth, apiKey).deps, new AbortController().signal);
}

function success(result: AdapterResult): AdapterSuccess {
  if ("reason" in result) assert.fail(`expected success, got ${result.reason}`);
  return result;
}

/** The single window of a body that yields one (specs/adapter-google-ai-ultra.md#limits). */
async function windowOf(body: string): Promise<LimitWindowCapture> {
  const limits = success(await run(ok(body))).facets.limits;
  if (limits?.state !== "known") assert.fail("expected known limits");
  const [window] = limits.value;
  if (window === undefined || limits.value.length !== 1) assert.fail("expected one window");
  return window;
}

test("profile constants (specs/adapter-google-ai-ultra.md#constants)", () => {
  assert.equal(googleAiUltra.id, "google-ai-ultra");
  assert.equal(googleAiUltra.providerOrigin, "https://generativelanguage.googleapis.com");
  assert.deepEqual(googleAiUltra.hostAllowlist, ["https://generativelanguage.googleapis.com"]);
  assert.deepEqual(googleAiUltra.exposedFacets, ["limits"]);
  assert.equal(googleAiUltra.freshnessSeconds, 300);
});

test("the adapter is registered by provider id (specs/adapter-contract.md#adapters)", () => {
  assert.equal(ADAPTERS.get("google-ai-ultra"), googleAiUltra);
});

test("one GET with the bearer header and the refresh's signal (specs/adapter-google-ai-ultra.md#usage-request)", async () => {
  const signal = new AbortController().signal;
  const h = harness(ok(FIXTURE));
  await googleAiUltra.run(h.deps, signal);
  assert.equal(h.requests.length, 1);
  assert.equal(
    h.requests[0]?.url,
    "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota",
  );
  assert.deepEqual(h.requests[0]?.headers, { authorization: `Bearer ${TOKEN}` });
  assert.equal(h.requests[0]?.bodyCap, 16384);
  assert.equal(h.requests[0]?.method, undefined);
  assert.equal(h.requests[0]?.signal, signal);
});

test("the full payload yields the monthly window with its shares (specs/adapter-google-ai-ultra.md#limits)", async () => {
  const result = success(await run(ok(FIXTURE)));
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.deepEqual(result.facets.limits, {
    state: "known",
    value: [
      {
        id: "monthly",
        label: "month",
        unit: "percent",
        used: null,
        limit: null,
        percent: 37.5,
        resetsAt: 1796083200000,
        windowSeconds: null,
        models: null,
        source: "endpoint",
        shares: [
          { model: "gemini-redacted-pro", percent: 66.7 },
          { model: "gemini-redacted-flash", percent: 33.3 },
        ],
      },
    ],
  });
  assert.equal("firstFailure" in result, false);
});

test("a body of {} is empty-response (specs/adapter-google-ai-ultra.md#limits)", async () => {
  const result = success(await run(ok("{}")));
  assert.deepEqual(result.facets.limits, { state: "unavailable", reason: "empty-response" });
});

test("a non-finite remainingPercentage is empty-response (specs/adapter-google-ai-ultra.md#limits)", async () => {
  for (const value of ['"62"', "null", "true"]) {
    const result = success(await run(ok(`{"remainingPercentage": ${value}}`)));
    assert.deepEqual(result.facets.limits, { state: "unavailable", reason: "empty-response" });
  }
});

test("remaining is clamped to 0..100 (specs/adapter-google-ai-ultra.md#limits)", async () => {
  assert.equal((await windowOf('{"remainingPercentage": -5}')).percent, 100);
  assert.equal((await windowOf('{"remainingPercentage": 120}')).percent, 0);
  assert.equal((await windowOf('{"remainingPercentage": 100}')).percent, 0);
});

test("percent is rounded to one decimal (specs/adapter-google-ai-ultra.md#limits)", async () => {
  assert.equal((await windowOf('{"remainingPercentage": 33.33333}')).percent, 66.7);
  assert.equal((await windowOf('{"remainingPercentage": 33.37}')).percent, 66.6);
});

test("resetTime converts or is null (specs/adapter-google-ai-ultra.md#limits)", async () => {
  assert.equal(
    (await windowOf('{"remainingPercentage": 50, "resetTime": "2026-12-01T00:00:00Z"}')).resetsAt,
    1796083200000,
  );
  assert.equal((await windowOf('{"remainingPercentage": 50}')).resetsAt, null);
  assert.equal(
    (await windowOf('{"remainingPercentage": 50, "resetTime": "2026-02-30T00:00:00Z"}')).resetsAt,
    null,
  );
});

test("window fields are the monthly constants (specs/adapter-google-ai-ultra.md#limits)", async () => {
  const window = await windowOf('{"remainingPercentage": 50}');
  assert.equal(window.id, "monthly");
  assert.equal(window.label, "month");
  assert.equal(window.unit, "percent");
  assert.equal(window.used, null);
  assert.equal(window.limit, null);
  assert.equal(window.windowSeconds, null);
  assert.equal(window.models, null);
  assert.equal(window.source, "endpoint");
  assert.equal("shares" in window, false);
});

test("shares drop every item that is not a valid share (specs/adapter-google-ai-ultra.md#limits)", async () => {
  // Raw text: JSON.stringify would turn the Infinity below into null, and the escapes must reach the parser.
  const body = `{"remainingPercentage": 50, "modelUsages": [
      "not an object",
      null,
      {"usedPercentage": 10},
      {"modelId": "   ", "usedPercentage": 10},
      {"modelId": 7, "usedPercentage": 10},
      {"modelId": "\\u0000\\u0007", "usedPercentage": 10},
      {"modelId": "negative", "usedPercentage": -1},
      {"modelId": "over", "usedPercentage": 100.5},
      {"modelId": "text", "usedPercentage": "10"},
      {"modelId": "infinite", "usedPercentage": 1e400},
      {"modelId": "kept", "usedPercentage": 100},
      {"modelId": "zero", "usedPercentage": 0}
  ]}`;
  const window = await windowOf(body);
  assert.deepEqual(window.shares, [
    { model: "kept", percent: 100 },
    { model: "zero", percent: 0 },
  ]);
});

test("model ids are cleaned and cut to 64 code points (specs/billing-state.md#content-restrictions)", async () => {
  const long = "a".repeat(70);
  const body = JSON.stringify({
    remainingPercentage: 50,
    modelUsages: [
      { modelId: `  \u0001model\u0002  `, usedPercentage: 5 },
      { modelId: long, usedPercentage: 4 },
    ],
  });
  const window = await windowOf(body);
  assert.deepEqual(window.shares, [
    { model: "model", percent: 5 },
    { model: "a".repeat(64), percent: 4 },
  ]);
});

test("shares sort by percent descending, then model in code-unit order (specs/adapter-google-ai-ultra.md#limits)", async () => {
  const body = JSON.stringify({
    remainingPercentage: 50,
    modelUsages: [
      { modelId: "b", usedPercentage: 10 },
      { modelId: "\uFF21", usedPercentage: 10 },
      { modelId: "a", usedPercentage: 10 },
      { modelId: "\u{1F600}", usedPercentage: 10 },
      { modelId: "c", usedPercentage: 30 },
    ],
  });
  const window = await windowOf(body);
  assert.deepEqual(window.shares, [
    { model: "c", percent: 30 },
    { model: "a", percent: 10 },
    { model: "b", percent: 10 },
    { model: "\u{1F600}", percent: 10 },
    { model: "\uFF21", percent: 10 },
  ]);
});

test("no shares when the window's percent is 0 (specs/adapter-google-ai-ultra.md#limits)", async () => {
  const body = JSON.stringify({
    remainingPercentage: 100,
    modelUsages: [{ modelId: "kept", usedPercentage: 50 }],
  });
  const window = await windowOf(body);
  assert.equal(window.percent, 0);
  assert.equal("shares" in window, false);
});

test("a non-array modelUsages gives no shares (specs/adapter-google-ai-ultra.md#limits)", async () => {
  const window = await windowOf(
    JSON.stringify({ remainingPercentage: 50, modelUsages: { modelId: "x", usedPercentage: 1 } }),
  );
  assert.equal("shares" in window, false);
});

test("a Gemini API key is unsupported-auth with no request (specs/adapter-google-ai-ultra.md#authentication)", async () => {
  const h = harness(ok(FIXTURE), true, "AIzaSyUnitTestKey");
  const result = await googleAiUltra.run(h.deps, new AbortController().signal);
  assert.deepEqual(result, { reason: "unsupported-auth" });
  assert.equal(h.requests.length, 0);
});

test("a credential without oauth is unsupported-auth with no request (specs/adapter-google-ai-ultra.md#authentication)", async () => {
  const h = harness(ok(FIXTURE), false);
  const result = await googleAiUltra.run(h.deps, new AbortController().signal);
  assert.deepEqual(result, { reason: "unsupported-auth" });
  assert.equal(h.requests.length, 0);
});

test("a 401 is a whole failure with its reason (specs/adapter-google-ai-ultra.md#usage-request)", async () => {
  assert.deepEqual(await run({ reason: "http-401", status: 401 }), { reason: "http-401" });
});

test("another failed request is a whole failure with its reason (specs/adapter-google-ai-ultra.md#usage-request)", async () => {
  const network = await run({ reason: "network" });
  assert.deepEqual(network, { reason: "network" });
  assert.equal(JSON.stringify(network).includes(TOKEN), false);
  assert.deepEqual(await run({ reason: "http-429", status: 429, retryAfter: 30 }), {
    reason: "http-429",
    retryAfter: 30,
  });
});

test("credentials resolving undefined is no-credentials with no request (specs/adapter-google-ai-ultra.md#authentication)", async () => {
  const h = harness(ok(FIXTURE));
  const deps: AdapterDependencies = { ...h.deps, credentials: async () => undefined };
  assert.deepEqual(await googleAiUltra.run(deps, new AbortController().signal), {
    reason: "no-credentials",
  });
  assert.equal(h.requests.length, 0);
});

test("credentials throwing is internal (specs/adapter-google-ai-ultra.md#authentication)", async () => {
  const h = harness(ok(FIXTURE));
  const deps: AdapterDependencies = {
    ...h.deps,
    credentials: async () => {
      throw new Error("credential lookup failed");
    },
  };
  assert.deepEqual(await googleAiUltra.run(deps, new AbortController().signal), {
    reason: "internal",
  });
  assert.equal(h.requests.length, 0);
});

test("shares of a repeated cleaned modelId: only the first in array order yields a share (specs/adapter-google-ai-ultra.md#limits)", async () => {
  const body = JSON.stringify({
    remainingPercentage: 50,
    modelUsages: [
      { modelId: " dup ", usedPercentage: 10 },
      { modelId: "other", usedPercentage: 20 },
      { modelId: "dup", usedPercentage: 30 },
      { modelId: "dup", usedPercentage: 40 },
    ],
  });
  const window = await windowOf(body);
  assert.deepEqual(window.shares, [
    { model: "other", percent: 20 },
    { model: "dup", percent: 10 },
  ]);
});

test("a body that is not JSON or not an object is bad-response (specs/adapter-google-ai-ultra.md#usage-request)", async () => {
  for (const body of ["not json", "[]", "null", '"text"']) {
    assert.deepEqual(await run(ok(body)), { reason: "bad-response" });
  }
});
