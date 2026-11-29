import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { AdapterDependencies, TransportOutcome, TransportRequest } from "../../lib/adapter.ts";
import { ADAPTERS } from "../../lib/adapters/index.ts";
import { opencodeGo } from "../../lib/adapters/opencode-go.ts";
import type { AdapterResult, AdapterSuccess } from "../../lib/state.ts";

const TOKEN = "unit-test-token";
const FIXTURE = readFileSync(
  new URL("../fixtures/opencode-go/usage.json", import.meta.url),
  "utf8",
);

function harness(
  outcome: TransportOutcome,
  oauth = false,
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
    credentials: async () => ({ apiKey: TOKEN, oauth }),
    inventory: [
      {
        id: "kimi-k3.1-pro",
        baseUrl: "https://opencode.ai/inference/go/anthropic",
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      },
    ],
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

async function run(outcome: TransportOutcome, oauth = false): Promise<AdapterResult> {
  return opencodeGo.run(harness(outcome, oauth).deps, new AbortController().signal);
}

function success(result: AdapterResult): AdapterSuccess {
  if ("reason" in result) assert.fail(`expected success, got ${result.reason}`);
  return result;
}

test("profile constants (specs/adapter-opencode-go.md#constants)", () => {
  assert.equal(opencodeGo.id, "opencode-go");
  assert.equal(opencodeGo.providerOrigin, "https://opencode.ai");
  assert.deepEqual(opencodeGo.hostAllowlist, ["https://opencode.ai"]);
  assert.deepEqual(opencodeGo.exposedFacets, ["limits"]);
  assert.equal(opencodeGo.freshnessSeconds, 300);
});

test("the adapter is registered by provider id (specs/adapter-contract.md#adapters)", () => {
  assert.equal(ADAPTERS.get("opencode-go"), opencodeGo);
});

test("one GET with only the bearer header, any credential kind, carrying the refresh's signal (specs/adapter-opencode-go.md#authentication, specs/adapter-opencode-go.md#usage-request)", async () => {
  const signal = new AbortController().signal;
  for (const oauth of [false, true]) {
    const h = harness(ok(FIXTURE), oauth);
    await opencodeGo.run(h.deps, signal);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0]?.url, "https://opencode.ai/inference/go/v1/usage");
    assert.deepEqual(h.requests[0]?.headers, { authorization: `Bearer ${TOKEN}` });
    assert.equal(h.requests[0]?.bodyCap, 16384);
    assert.equal(h.requests[0]?.method, undefined);
    assert.equal(h.requests[0]?.signal, signal);
  }
});

test("the recorded body yields all three windows (specs/adapter-opencode-go.md#limits)", async () => {
  const result = success(await run(ok(FIXTURE)));
  assert.deepEqual(result.facets.limits, {
    state: "known",
    value: [
      {
        id: "rolling",
        label: "5h",
        unit: "percent",
        used: null,
        limit: null,
        percent: 30,
        resetsAt: 1795273200000,
        windowSeconds: 18000,
        models: null,
        source: "endpoint",
      },
      {
        id: "weekly",
        label: "7d",
        unit: "percent",
        used: null,
        limit: null,
        percent: 100,
        resetsAt: 1795392000000,
        windowSeconds: 604800,
        models: null,
        source: "endpoint",
        severity: "exhausted",
      },
      {
        id: "monthly",
        label: "month",
        unit: "percent",
        used: null,
        limit: null,
        percent: 50,
        resetsAt: 1796083200000,
        windowSeconds: null,
        models: null,
        source: "endpoint",
      },
    ],
  });
  assert.equal("firstFailure" in result, false);
});

test("a rate-limited meter overrides severity when the percent is unknown (specs/adapter-opencode-go.md#limits)", async () => {
  const body = JSON.stringify({
    usage: { weekly: { status: "rate-limited", percent: "x", resetsAt: "nope" } },
  });
  const result = success(await run(ok(body)));
  assert.deepEqual(result.facets.limits, {
    state: "known",
    value: [
      {
        id: "weekly",
        label: "7d",
        unit: "percent",
        used: null,
        limit: null,
        percent: null,
        resetsAt: null,
        windowSeconds: 604800,
        models: null,
        source: "endpoint",
        severity: "exhausted",
      },
    ],
  });
});

test("an unparsable reset is null and keeps the percent reading (specs/adapter-opencode-go.md#limits)", async () => {
  const body = JSON.stringify({
    usage: {
      rolling: { status: "ok", percent: 95, resetsAt: "2020-01-01" },
      weekly: { status: "ok", percent: 1, resetsAt: "2026-02-30T00:00:00Z" },
    },
  });
  const result = success(await run(ok(body)));
  assert.deepEqual(result.facets.limits, {
    state: "known",
    value: [
      {
        id: "rolling",
        label: "5h",
        unit: "percent",
        used: null,
        limit: null,
        percent: 95,
        resetsAt: null,
        windowSeconds: 18000,
        models: null,
        source: "endpoint",
      },
      {
        id: "weekly",
        label: "7d",
        unit: "percent",
        used: null,
        limit: null,
        percent: 1,
        resetsAt: null,
        windowSeconds: 604800,
        models: null,
        source: "endpoint",
      },
    ],
  });
});

test("an offset, a fraction, and a leap second convert exactly (specs/adapter-opencode-go.md#limits)", async () => {
  const body = JSON.stringify({
    usage: {
      rolling: { status: "ok", percent: 1, resetsAt: "2026-11-21T21:30:00.5+06:30" },
      weekly: { status: "ok", percent: 1, resetsAt: "2016-12-31T23:59:60Z" },
    },
  });
  const result = success(await run(ok(body)));
  const resets =
    result.facets.limits?.state === "known"
      ? result.facets.limits.value.map((window) => window.resetsAt)
      : [];
  assert.deepEqual(resets, [1795273200500, 1483228800000]);
});

test("non-numbers are null and an unknown status captures no override (specs/adapter-opencode-go.md#limits)", async () => {
  const body = JSON.stringify({
    usage: { rolling: { status: "throttled", percent: "x", resetsAt: 1795273200 } },
  });
  const result = success(await run(ok(body)));
  assert.deepEqual(result.facets.limits, {
    state: "known",
    value: [
      {
        id: "rolling",
        label: "5h",
        unit: "percent",
        used: null,
        limit: null,
        percent: null,
        resetsAt: null,
        windowSeconds: 18000,
        models: null,
        source: "endpoint",
      },
    ],
  });
});

test("an absent meter yields no window (specs/adapter-opencode-go.md#limits)", async () => {
  const body = JSON.stringify({
    usage: {
      rolling: { status: "ok", percent: 1, resetsAt: "2026-11-21T15:00:00.000Z" },
      monthly: { status: "ok", percent: 2, resetsAt: "2026-12-01T00:00:00.000Z" },
    },
  });
  const result = success(await run(ok(body)));
  assert.deepEqual(result.facets.limits, {
    state: "known",
    value: [
      {
        id: "rolling",
        label: "5h",
        unit: "percent",
        used: null,
        limit: null,
        percent: 1,
        resetsAt: 1795273200000,
        windowSeconds: 18000,
        models: null,
        source: "endpoint",
      },
      {
        id: "monthly",
        label: "month",
        unit: "percent",
        used: null,
        limit: null,
        percent: 2,
        resetsAt: 1796083200000,
        windowSeconds: null,
        models: null,
        source: "endpoint",
      },
    ],
  });
});

test("no window is empty-response (specs/adapter-opencode-go.md#limits)", async () => {
  for (const body of ["{}", JSON.stringify({ usage: null })]) {
    const result = success(await run(ok(body)));
    assert.deepEqual(result.facets.limits, { state: "unavailable", reason: "empty-response" });
    assert.equal("firstFailure" in result, false);
  }
});

test("a non-object body is bad-response (specs/adapter-opencode-go.md#usage-request)", async () => {
  for (const body of ["[]", "not json"]) {
    assert.deepEqual(await run(ok(body)), { reason: "bad-response" });
  }
});

test("a 403 is a whole failure no-plan (specs/adapter-opencode-go.md#usage-request)", async () => {
  assert.deepEqual(await run({ reason: "http-403", status: 403 }), { reason: "no-plan" });
});

test("another failed request is a whole failure with its reason (specs/adapter-opencode-go.md#usage-request)", async () => {
  assert.deepEqual(await run({ reason: "network" }), { reason: "network" });
  assert.deepEqual(await run({ reason: "http-429", status: 429, retryAfter: 30 }), {
    reason: "http-429",
    retryAfter: 30,
  });
});
