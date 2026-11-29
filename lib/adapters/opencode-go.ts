/**
 * The OpenCode Go adapter (specs/adapter-opencode-go.md): the Go allowance read with the
 * credential the host resolves, an OpenCode API key or the OpenCode Console credential. The
 * module performs no I/O; transport, credentials, and clock arrive as dependencies
 * (specs/adapter-contract.md#boundary). `run` never rejects.
 */

import type { Adapter, AdapterDependencies, TransportOutcome } from "../adapter.ts";
import { finiteNumber, type AdapterResult, type Facet, type LimitWindowCapture } from "../state.ts";

/** Provider origin and host allowlist (specs/adapter-opencode-go.md#constants). */
const PROVIDER_ORIGIN = "https://opencode.ai";
const HOST_ALLOWLIST: readonly string[] = [PROVIDER_ORIGIN];

/** The usage endpoint (specs/adapter-opencode-go.md#usage-request). */
const USAGE_URL = `${PROVIDER_ORIGIN}/inference/go/v1/usage`;

/** Body cap, 16 KiB (specs/adapter-opencode-go.md#constants). */
const BODY_CAP = 16 * 1024;

/** The allowance windows, in order (specs/adapter-opencode-go.md#limits). */
const WINDOW_MAPPINGS = [
  { meter: "rolling", id: "rolling", label: "5h", windowSeconds: 18000 },
  { meter: "weekly", id: "weekly", label: "7d", windowSeconds: 604800 },
  { meter: "monthly", id: "monthly", label: "month", windowSeconds: null },
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The epoch milliseconds of an RFC 3339 date-time, else `null` (specs/adapter-opencode-go.md#limits). */
function epochOf(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** The windows of `usage`, in order (specs/adapter-opencode-go.md#limits). */
function windows(body: Record<string, unknown>): LimitWindowCapture[] {
  const usage = body["usage"];
  if (!isObject(usage)) return [];
  const result: LimitWindowCapture[] = [];
  for (const mapping of WINDOW_MAPPINGS) {
    const meter = usage[mapping.meter];
    if (!isObject(meter)) continue;
    const window: LimitWindowCapture = {
      id: mapping.id,
      label: mapping.label,
      unit: "percent",
      used: null,
      limit: null,
      percent: finiteNumber(meter["percent"]),
      resetsAt: epochOf(meter["resetsAt"]),
      windowSeconds: mapping.windowSeconds,
      models: null,
      source: "endpoint",
    };
    // specs/adapter-opencode-go.md#limits: the vendor's rate-limited verdict outranks a lagging percent.
    if (meter["status"] === "rate-limited") window.severity = "exhausted";
    result.push(window);
  }
  return result;
}

async function refresh(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult> {
  const credentials = await deps.credentials();
  if (credentials === undefined) return { reason: "no-credentials" };

  const outcome: TransportOutcome = await deps.transport({
    url: USAGE_URL,
    headers: { authorization: `Bearer ${credentials.apiKey}` },
    bodyCap: BODY_CAP,
    signal,
  });
  if ("reason" in outcome) {
    // specs/adapter-opencode-go.md#usage-request: the vendor answers 403 for a credential no Go subscription covers.
    if (outcome.reason === "http-403") return { reason: "no-plan" };
    return outcome.retryAfter === undefined
      ? { reason: outcome.reason }
      : { reason: outcome.reason, retryAfter: outcome.retryAfter };
  }
  let body: unknown;
  try {
    body = JSON.parse(outcome.body);
  } catch {
    return { reason: "bad-response" };
  }
  if (!isObject(body)) return { reason: "bad-response" };

  const found = windows(body);
  const limits: Facet<LimitWindowCapture[]> =
    found.length === 0
      ? { state: "unavailable", reason: "empty-response" }
      : { state: "known", value: found };
  return { facets: { limits } };
}

async function run(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult> {
  try {
    return await refresh(deps, signal);
  } catch {
    return { reason: "internal" };
  }
}

export const opencodeGo: Adapter = {
  id: "opencode-go",
  providerOrigin: PROVIDER_ORIGIN,
  hostAllowlist: HOST_ALLOWLIST,
  exposedFacets: ["limits"],
  freshnessSeconds: 300,
  run,
};
