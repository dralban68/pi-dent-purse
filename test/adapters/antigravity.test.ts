import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type {
  AdapterDependencies,
  CommandOutcome,
  CommandRequest,
  InventoryModel,
  Store,
  TransportRequest,
} from "../../lib/adapter.ts";
import { antigravity } from "../../lib/adapters/antigravity.ts";
import type {
  AdapterFailure,
  AdapterResult,
  AdapterSuccess,
  LimitWindowCapture,
} from "../../lib/state.ts";

const USAGE_FIXTURE = readFileSync(
  new URL("../fixtures/antigravity/agy-usage.json", import.meta.url),
  "utf8",
);
const USAGE_ERROR_FIXTURE = readFileSync(
  new URL("../fixtures/antigravity/agy-usage-error.json", import.meta.url),
  "utf8",
);

const NOW = 1794660000000;
const VERSION_OK: CommandOutcome = { code: 0, stdout: "agy 1.5.31\n", stderr: "" };
const USAGE_OK: CommandOutcome = { code: 0, stdout: USAGE_FIXTURE, stderr: "" };

const MODELS: readonly InventoryModel[] = [
  "gemini-4-neon",
  "orchestrator-neon",
  "claude-opus-5-5",
  "other-model",
].map((id) => ({
  id,
  baseUrl: "https://example.invalid",
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
}));

class FakeStore implements Store {
  readonly values = new Map<string, { value: unknown; ttlSeconds: number | undefined }>();

  get(key: string): unknown {
    return this.values.get(key)?.value;
  }

  set(key: string, value: unknown, ttlSeconds?: number): void {
    this.values.set(key, { value, ttlSeconds });
  }
}

interface HarnessOptions {
  version?: CommandOutcome;
  usage?: CommandOutcome;
  runner?: (request: CommandRequest) => Promise<CommandOutcome>;
  store?: FakeStore;
  inventory?: readonly InventoryModel[];
}

interface Harness {
  deps: AdapterDependencies;
  commands: CommandRequest[];
  transports: TransportRequest[];
  counts: { credentials: number };
  store: FakeStore;
}

function harness(options: HarnessOptions = {}): Harness {
  const commands: CommandRequest[] = [];
  const transports: TransportRequest[] = [];
  const counts = { credentials: 0 };
  const store = options.store ?? new FakeStore();
  const deps: AdapterDependencies = {
    transport: async (request) => {
      transports.push(request);
      return { reason: "internal" };
    },
    commandRunner: async (request) => {
      commands.push(request);
      if (options.runner !== undefined) return options.runner(request);
      if (request.args.includes("--version")) return options.version ?? VERSION_OK;
      return options.usage ?? USAGE_OK;
    },
    credentials: async () => {
      counts.credentials += 1;
      return { apiKey: "unused", oauth: false };
    },
    inventory: options.inventory ?? MODELS,
    clock: () => NOW,
    configuration: {},
    store,
    observations: { latest: () => undefined },
  };
  return { deps, commands, transports, counts, store };
}

async function run(h: Harness, signal = new AbortController().signal): Promise<AdapterResult> {
  return antigravity.run(h.deps, signal);
}

function success(result: AdapterResult): AdapterSuccess {
  if ("reason" in result) assert.fail(`expected a success, got ${result.reason}`);
  return result;
}

function failure(result: AdapterResult): AdapterFailure {
  if (!("reason" in result)) assert.fail("expected a whole failure");
  return result;
}

function knownWindows(result: AdapterResult): LimitWindowCapture[] {
  const limits = success(result).facets.limits;
  if (limits === undefined || limits.state !== "known") {
    assert.fail(`expected known limits, got ${JSON.stringify(limits)}`);
  }
  return limits.value;
}

function stdoutJson(value: unknown): CommandOutcome {
  return { code: 0, stdout: JSON.stringify(value), stderr: "" };
}

test("the adapter declares the spec's constants (specs/adapter-antigravity.md#constants)", () => {
  assert.equal(antigravity.id, "antigravity");
  assert.equal("providerOrigin" in antigravity, false);
  assert.equal(antigravity.providerOrigin, undefined);
  assert.deepEqual(antigravity.hostAllowlist, []);
  assert.deepEqual(antigravity.exposedFacets, ["limits"]);
  assert.equal(antigravity.freshnessSeconds, 300);
});

test("the version and usage commands pass the spec's arguments, deadlines, caps, and signal (specs/adapter-antigravity.md#version, specs/adapter-antigravity.md#usage)", async () => {
  const h = harness();
  const controller = new AbortController();
  success(await run(h, controller.signal));
  assert.equal(h.commands.length, 2);
  const [version, usage] = h.commands;
  assert.ok(version !== undefined);
  assert.ok(usage !== undefined);
  assert.equal(version.command, "agy");
  assert.deepEqual(version.args, ["--version"]);
  assert.equal(version.deadlineMs, 3_000);
  assert.equal(version.outputCap, 4_096);
  assert.equal(version.signal, controller.signal);
  assert.equal(usage.command, "agy");
  assert.deepEqual(usage.args, ["--output-format", "json", "-p", "/usage"]);
  assert.equal(usage.deadlineMs, 10_000);
  assert.equal(usage.outputCap, 262_144);
  assert.equal(usage.signal, controller.signal);
  assert.equal(h.transports.length, 0);
  assert.equal(h.counts.credentials, 0);
});

test("the version check maps its outcomes (specs/adapter-antigravity.md#version)", async () => {
  const cases: { name: string; version: CommandOutcome; reason: string | null }[] = [
    {
      name: "ENOENT",
      version: { code: 1, stdout: "", stderr: "spawn agy ENOENT" },
      reason: "agy-missing",
    },
    {
      name: "other non-zero exit",
      version: { code: 2, stdout: "", stderr: "failed" },
      reason: "agy-failed",
    },
    {
      name: "no version",
      version: { code: 0, stdout: "agy development build", stderr: "" },
      reason: "agy-failed",
    },
    {
      name: "unbounded version digits do not match",
      version: { code: 0, stdout: "1.1.11.2", stderr: "" },
      reason: "agy-failed",
    },
    {
      name: "1.1.10",
      version: { code: 0, stdout: "agy 1.1.10", stderr: "" },
      reason: "agy-failed",
    },
    {
      name: "first match decides",
      version: { code: 0, stdout: "v1.1.10 then 9.9.9", stderr: "" },
      reason: "agy-failed",
    },
    {
      name: "1.1.11",
      version: { code: 0, stdout: "agy 1.1.11", stderr: "" },
      reason: null,
    },
    {
      name: "1.5.31",
      version: { code: 0, stdout: "agy 1.5.31\n", stderr: "" },
      reason: null,
    },
    {
      name: "v prefix",
      version: { code: 0, stdout: "agy v1.5.31", stderr: "" },
      reason: null,
    },
  ];
  for (const entry of cases) {
    const h = harness({ version: entry.version });
    const result = await run(h);
    if (entry.reason === null) {
      success(result);
      assert.equal(h.commands.length, 2, entry.name);
    } else {
      assert.deepEqual(result, { reason: entry.reason }, entry.name);
      assert.equal(h.commands.length, 1, entry.name);
    }
  }
});

test("a version command failure passes its reason through (specs/adapter-antigravity.md#version)", async () => {
  const outcomes: CommandOutcome[] = [
    { reason: "timeout" },
    { reason: "deadline" },
    { reason: "response-too-large" },
    { reason: "internal" },
  ];
  for (const outcome of outcomes) {
    const h = harness({ version: outcome });
    assert.deepEqual(failure(await run(h)), outcome);
    assert.equal(h.commands.length, 1);
  }
});

test("a passing version is stored under version-ok for 3600 seconds and skips the version command (specs/adapter-antigravity.md#version)", async () => {
  const h = harness();
  success(await run(h));
  assert.equal(h.commands.length, 2);
  const stored = h.store.values.get("version-ok");
  assert.ok(stored !== undefined);
  assert.equal(stored.ttlSeconds, 3_600);
  h.commands.length = 0;
  success(await run(h));
  assert.equal(h.commands.length, 1);
  assert.deepEqual(h.commands[0]?.args, ["--output-format", "json", "-p", "/usage"]);
});

test("a failed version is not stored (specs/adapter-antigravity.md#version)", async () => {
  const h = harness({ version: { code: 0, stdout: "agy 1.1.10", stderr: "" } });
  assert.deepEqual(await run(h), { reason: "agy-failed" });
  assert.equal(h.store.values.has("version-ok"), false);
  h.commands.length = 0;
  assert.deepEqual(await run(h), { reason: "agy-failed" });
  assert.deepEqual(h.commands[0]?.args, ["--version"]);
});

test("the usage command maps its outcomes (specs/adapter-antigravity.md#usage)", async () => {
  const cases: { name: string; usage: CommandOutcome; reason: string }[] = [
    {
      name: "ENOENT",
      usage: { code: 1, stdout: "", stderr: "spawn agy ENOENT" },
      reason: "agy-missing",
    },
    {
      name: "non-JSON stdout",
      usage: { code: 0, stdout: "not json", stderr: "" },
      reason: "bad-response",
    },
    {
      name: "empty stdout",
      usage: { code: 0, stdout: "  \n", stderr: "" },
      reason: "bad-response",
    },
    {
      name: "non-object JSON",
      usage: { code: 0, stdout: "[]", stderr: "" },
      reason: "bad-response",
    },
    {
      name: "authentication error fixture",
      usage: { code: 0, stdout: USAGE_ERROR_FIXTURE, stderr: "" },
      reason: "agy-unauthenticated",
    },
    {
      name: "authentication error in any case",
      usage: stdoutJson({ status: "ERROR", error: "AUTHENTICATION required" }),
      reason: "agy-unauthenticated",
    },
    {
      name: "other ERROR",
      usage: stdoutJson({ status: "ERROR", error: "quota service failed" }),
      reason: "agy-failed",
    },
    {
      name: "non-SUCCESS status",
      usage: stdoutJson({ status: "RUNNING" }),
      reason: "agy-failed",
    },
    {
      name: "missing command",
      usage: stdoutJson({ status: "SUCCESS" }),
      reason: "bad-response",
    },
    {
      name: "missing command.data",
      usage: stdoutJson({ status: "SUCCESS", command: { name: "usage" } }),
      reason: "bad-response",
    },
    {
      name: "non-object command.data",
      usage: stdoutJson({ status: "SUCCESS", command: { data: [] } }),
      reason: "bad-response",
    },
    {
      name: "command failure passes through",
      usage: { reason: "timeout" },
      reason: "timeout",
    },
  ];
  for (const entry of cases) {
    const h = harness({ usage: entry.usage });
    assert.deepEqual(await run(h), { reason: entry.reason }, entry.name);
  }
});

test("the usage exit code is read only for ENOENT (specs/adapter-antigravity.md#usage)", async () => {
  const valid = harness({ usage: { code: 7, stdout: USAGE_FIXTURE, stderr: "warning" } });
  assert.equal(knownWindows(await run(valid)).length, 4);
  const invalid = harness({ usage: { code: 7, stdout: "not json", stderr: "warning" } });
  assert.deepEqual(await run(invalid), { reason: "bad-response" });
});

test("the recorded /usage output yields the four shared-pool windows (specs/adapter-antigravity.md#limits)", async () => {
  const h = harness();
  const result = success(await run(h));
  assert.deepEqual(result.facets, {
    limits: {
      state: "known",
      value: [
        {
          id: "gemini-weekly",
          label: "7d gemini",
          unit: "percent",
          used: null,
          limit: null,
          percent: 0.5,
          resetsAt: Date.UTC(2026, 11, 19, 7, 45, 6),
          windowSeconds: 604_800,
          models: ["gemini-4-neon", "orchestrator-neon"],
          source: "endpoint",
        },
        {
          id: "gemini-5h",
          label: "5h gemini",
          unit: "percent",
          used: null,
          limit: null,
          percent: 0.3,
          resetsAt: Date.UTC(2026, 11, 15, 21, 53, 32),
          windowSeconds: 18_000,
          models: ["gemini-4-neon", "orchestrator-neon"],
          source: "endpoint",
        },
        {
          id: "3p-weekly",
          label: "7d claude/gpt",
          unit: "percent",
          used: null,
          limit: null,
          percent: 0,
          resetsAt: null,
          windowSeconds: 604_800,
          models: ["claude-opus-5-5"],
          source: "endpoint",
        },
        {
          id: "3p-5h",
          label: "5h claude/gpt",
          unit: "percent",
          used: null,
          limit: null,
          percent: 0,
          resetsAt: null,
          windowSeconds: 18_000,
          models: ["claude-opus-5-5"],
          source: "endpoint",
        },
      ],
    },
  });
  assert.equal("firstFailure" in result, false);
});

test("invalid buckets are skipped and a repeated id keeps the first (specs/adapter-antigravity.md#limits)", async () => {
  const usage = stdoutJson({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "pool", name: "Weekly Limit Remaining", remaining_fraction: 1.5 },
              { id: "pool", name: "Weekly Limit Remaining", remaining_fraction: -0.1 },
              { id: "pool", name: "Weekly Limit Remaining", remaining_fraction: 0.75 },
              { id: "pool", name: "Weekly Limit Remaining", remaining_fraction: 0.5 },
              { name: "", remaining_fraction: 0.5 },
              { id: "  ", name: "  ", remaining_fraction: 0.5 },
              { remaining_fraction: 0.5 },
              { id: "not-a-number", remaining_fraction: "0.5" },
              { id: "high", remaining_fraction: 1.0001 },
              { id: "low", remaining_fraction: -0.0001 },
              { id: "zero", remaining_fraction: 0 },
              { name: "Weekly Limit Remaining", remaining_fraction: 0.5 },
            ],
          },
        ],
      },
    },
  });
  const windows = knownWindows(await run(harness({ usage })));
  assert.deepEqual(
    windows.map(({ id, label, percent, windowSeconds }) => ({ id, label, percent, windowSeconds })),
    [
      { id: "pool", label: "7d gemini", percent: 25, windowSeconds: 604_800 },
      { id: "zero", label: "zero", percent: 100, windowSeconds: null },
      { id: "Weekly Limit Remaining", label: "7d gemini", percent: 50, windowSeconds: 604_800 },
    ],
  );
});

test("durations come from window or name, and group tags, listed names, and absent groups scope models (specs/adapter-antigravity.md#limits)", async () => {
  const usage = stdoutJson({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Other Model",
            description: "Models within this group: Gemini 4 Neon, Orchestrator (Neon)",
            buckets: [
              { id: "by-name", name: "Seven Day Limit", remaining_fraction: 0.9 },
              { id: "five-hour", window: "5-hour window", remaining_fraction: 0.8 },
              { id: "standalone", window: "5h", remaining_fraction: 0.7 },
              { id: "weekly-word", window: "7d", remaining_fraction: 0.6 },
              { id: "unknown", window: "monthly", name: "Yearly", remaining_fraction: 0.5 },
            ],
          },
          {
            buckets: [{ id: "ungrouped", window: "5h", remaining_fraction: 0.5 }],
          },
          {
            name: "  ",
            description: "Models within this group: Claude Opus 5.5",
            buckets: [{ id: "listed-only", window: "weekly", remaining_fraction: 1 }],
          },
        ],
      },
    },
  });
  const windows = knownWindows(await run(harness({ usage })));
  assert.deepEqual(
    windows.map(({ id, label, windowSeconds, models }) => ({
      id,
      label,
      windowSeconds,
      models,
    })),
    [
      {
        id: "by-name",
        label: "7d other",
        windowSeconds: 604_800,
        models: ["gemini-4-neon", "orchestrator-neon", "other-model"],
      },
      {
        id: "five-hour",
        label: "5h other",
        windowSeconds: 18_000,
        models: ["gemini-4-neon", "orchestrator-neon", "other-model"],
      },
      {
        id: "standalone",
        label: "5h other",
        windowSeconds: 18_000,
        models: ["gemini-4-neon", "orchestrator-neon", "other-model"],
      },
      {
        id: "weekly-word",
        label: "7d other",
        windowSeconds: 604_800,
        models: ["gemini-4-neon", "orchestrator-neon", "other-model"],
      },
      {
        id: "unknown",
        label: "Yearly",
        windowSeconds: null,
        models: ["gemini-4-neon", "orchestrator-neon", "other-model"],
      },
      {
        id: "ungrouped",
        label: "5h",
        windowSeconds: 18_000,
        models: null,
      },
      {
        id: "listed-only",
        label: "7d",
        windowSeconds: 604_800,
        models: ["claude-opus-5-5"],
      },
    ],
  );
});

test("no valid window yields limits unavailable empty-response (specs/adapter-antigravity.md#limits)", async () => {
  const datas: unknown[] = [
    {},
    { groups: [] },
    { groups: [{ buckets: [] }] },
    { groups: [{ buckets: [{ id: "x", remaining_fraction: 2 }] }] },
  ];
  for (const data of datas) {
    const result = success(
      await run(harness({ usage: stdoutJson({ status: "SUCCESS", command: { data } }) })),
    );
    assert.deepEqual(result.facets, {
      limits: { state: "unavailable", reason: "empty-response" },
    });
  }
});

test("the duration comes from window first, then name, when window yields no token (specs/adapter-antigravity.md#limits)", async () => {
  const usage = stdoutJson({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            buckets: [
              {
                id: "blank-window",
                window: "  ",
                name: "Five Hour Limit Remaining",
                remaining_fraction: 0.5,
              },
              {
                id: "monthly-window",
                window: "monthly",
                name: "Weekly Limit Remaining",
                remaining_fraction: 0.5,
              },
              {
                id: "neither",
                window: "monthly",
                name: "Yearly Limit",
                remaining_fraction: 0.5,
              },
            ],
          },
        ],
      },
    },
  });
  const windows = knownWindows(await run(harness({ usage })));
  assert.deepEqual(
    windows.map(({ id, label, windowSeconds }) => ({ id, label, windowSeconds })),
    [
      { id: "blank-window", label: "5h", windowSeconds: 18_000 },
      { id: "monthly-window", label: "7d", windowSeconds: 604_800 },
      { id: "neither", label: "Yearly Limit", windowSeconds: null },
    ],
  );
});

test("control characters are removed and ids, labels and tags are cut to 64 code points (specs/billing-state.md#content-restrictions)", async () => {
  const usage = stdoutJson({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            name: "Gem\u0007ini\u0000 Models",
            buckets: [
              {
                id: "pool\u0001-a",
                name: "Weekly\u001b Limit",
                remaining_fraction: 0.5,
              },
              {
                id: "x".repeat(70),
                name: "b".repeat(70),
                remaining_fraction: 0.5,
              },
            ],
          },
          {
            name: "t".repeat(70),
            buckets: [{ id: "tagged", window: "5h", remaining_fraction: 0.5 }],
          },
        ],
      },
    },
  });
  const windows = knownWindows(await run(harness({ usage })));
  assert.deepEqual(
    windows.map(({ id, label }) => ({ id, label })),
    [
      { id: "pool-a", label: "7d gemini" },
      { id: "x".repeat(64), label: "b".repeat(64) },
      { id: "tagged", label: `5h ${"t".repeat(64)}` },
    ],
  );
});

test("an unparsable reset_time gives resetsAt null (specs/adapter-antigravity.md#limits)", async () => {
  const usage = stdoutJson({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            buckets: [
              {
                id: "bad",
                window: "5h",
                remaining_fraction: 0.5,
                reset_time: "tomorrow at noon",
              },
            ],
          },
        ],
      },
    },
  });
  const windows = knownWindows(await run(harness({ usage })));
  assert.equal(windows.length, 1);
  assert.equal(windows[0]?.resetsAt, null);
});

test("usage with ENOENT in stderr is agy-missing even when stdout parses (specs/adapter-antigravity.md#usage)", async () => {
  const h = harness({
    usage: { code: 1, stdout: USAGE_FIXTURE, stderr: "spawn agy ENOENT" },
  });
  assert.deepEqual(await run(h), { reason: "agy-missing" });
});

test("version with code 0 and ENOENT in stderr passes on a valid version (specs/adapter-antigravity.md#version)", async () => {
  const h = harness({
    version: { code: 0, stdout: "agy 1.5.31", stderr: "warning: spawn agy ENOENT" },
  });
  success(await run(h));
  assert.equal(h.commands.length, 2);
});

test("run never rejects: a throwing command runner is internal (specs/adapter-contract.md#boundary)", async () => {
  const first = harness({
    runner: async () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(await run(first), { reason: "internal" });
  const second = harness({
    runner: async (request) => {
      if (request.args.includes("--version")) return VERSION_OK;
      throw new Error("boom");
    },
  });
  assert.deepEqual(await run(second), { reason: "internal" });
});
