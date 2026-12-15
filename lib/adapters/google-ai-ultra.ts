/**
 * The Google AI Ultra adapter (specs/adapter-google-ai-ultra.md): the monthly plan allowance read
 * with the OAuth access token the host resolves. The module performs no I/O; transport,
 * credentials, and clock arrive as dependencies (specs/adapter-contract.md#boundary). `run` never
 * rejects.
 */

import type { Adapter, AdapterDependencies, TransportOutcome } from "../adapter.ts";
import {
  cleanVendorString,
  finiteNumber,
  rfc3339Epoch,
  type AdapterResult,
  type Facet,
  type LimitWindowCapture,
  type Share,
} from "../state.ts";

/** Provider origin and host allowlist (specs/adapter-google-ai-ultra.md#constants). */
const PROVIDER_ORIGIN = "https://generativelanguage.googleapis.com";
const HOST_ALLOWLIST: readonly string[] = [PROVIDER_ORIGIN];

/** The usage endpoint (specs/adapter-google-ai-ultra.md#usage-request). */
const USAGE_URL = `${PROVIDER_ORIGIN}/v1alpha:getUsagePerUserQuota`;

/** Body cap, 16 KiB (specs/adapter-google-ai-ultra.md#constants). */
const BODY_CAP = 16 * 1024;

/** A Gemini API key begins with this prefix (specs/adapter-google-ai-ultra.md#authentication). */
const GEMINI_API_KEY_PREFIX = "AIza";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rounds to one decimal (specs/adapter-google-ai-ultra.md#limits). */
function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

/** The shares of `modelUsages`, ordered (specs/adapter-google-ai-ultra.md#limits). */
function shares(body: Record<string, unknown>): Share[] {
  const usages = body["modelUsages"];
  if (!Array.isArray(usages)) return [];
  const result: Share[] = [];
  const seen = new Set<string>();
  for (const usage of usages) {
    if (!isObject(usage)) continue;
    const model = cleanVendorString(usage["modelId"]);
    const percent = finiteNumber(usage["usedPercentage"]);
    if (model === null || percent === null || percent < 0 || percent > 100) continue;
    if (seen.has(model)) continue;
    seen.add(model);
    result.push({ model, percent });
  }
  return result.toSorted((a, b) => b.percent - a.percent || compareCodeUnits(a.model, b.model));
}

/** Orders by UTF-16 code units, the default `<` of strings. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** The one monthly window of `body` (specs/adapter-google-ai-ultra.md#limits), or `undefined`. */
function monthlyWindow(body: Record<string, unknown>): LimitWindowCapture | undefined {
  const remaining = finiteNumber(body["remainingPercentage"]);
  if (remaining === null) return undefined;
  const percent = roundToTenth(100 - Math.min(Math.max(remaining, 0), 100));
  const window: LimitWindowCapture = {
    id: "monthly",
    label: "month",
    unit: "percent",
    used: null,
    limit: null,
    percent,
    resetsAt: rfc3339Epoch(body["resetTime"]),
    windowSeconds: null,
    models: null,
    source: "endpoint",
  };
  if (percent > 0) {
    const found = shares(body);
    if (found.length > 0) window.shares = found;
  }
  return window;
}

async function refresh(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult> {
  const credentials = await deps.credentials();
  if (credentials === undefined) return { reason: "no-credentials" };
  // specs/adapter-google-ai-ultra.md#authentication: the adapter's own check, before any request.
  if (!credentials.oauth || credentials.apiKey.startsWith(GEMINI_API_KEY_PREFIX)) {
    return { reason: "unsupported-auth" };
  }

  const outcome: TransportOutcome = await deps.transport({
    url: USAGE_URL,
    headers: { authorization: `Bearer ${credentials.apiKey}` },
    bodyCap: BODY_CAP,
    signal,
  });
  if ("reason" in outcome) {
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

  const window = monthlyWindow(body);
  const limits: Facet<LimitWindowCapture[]> =
    window === undefined
      ? { state: "unavailable", reason: "empty-response" }
      : { state: "known", value: [window] };
  return { facets: { limits } };
}

async function run(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult> {
  try {
    return await refresh(deps, signal);
  } catch {
    return { reason: "internal" };
  }
}

export const googleAiUltra: Adapter = {
  id: "google-ai-ultra",
  providerOrigin: PROVIDER_ORIGIN,
  hostAllowlist: HOST_ALLOWLIST,
  exposedFacets: ["limits"],
  freshnessSeconds: 300,
  run,
};
