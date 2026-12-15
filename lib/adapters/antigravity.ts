/**
 * The Antigravity adapter (specs/adapter-antigravity.md): the shared quota pools read with the
 * Antigravity command-line tool `agy`'s headless `/usage` command. The module performs no I/O;
 * commands and the store arrive as dependencies (specs/adapter-contract.md#boundary). `run`
 * never rejects.
 */

import type { Adapter, AdapterDependencies, InventoryModel } from "../adapter.ts";
import {
  cleanVendorString,
  finiteNumber,
  rfc3339Epoch,
  type AdapterFailure,
  type AdapterResult,
  type LimitWindowCapture,
} from "../state.ts";

/** Freshness period in seconds (specs/adapter-antigravity.md#constants). */
const FRESHNESS_SECONDS = 300;

const AGY_COMMAND = "agy";

/** The version command and its limits (specs/adapter-antigravity.md#version). */
const VERSION_ARGS: readonly string[] = ["--version"];
const VERSION_DEADLINE_MS = 3_000;
const VERSION_OUTPUT_CAP = 4 * 1024;
const VERSION_STORE_KEY = "version-ok";
const VERSION_TTL_SECONDS = 3_600;

/** The first version passing the check is 1.1.11 (specs/adapter-antigravity.md#version). */
const VERSION_PATTERN = /(?:^|\s)v?(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?:\s|$)/mu;
const MIN_VERSION_MAJOR = 1;
const MIN_VERSION_MINOR = 1;
const MIN_VERSION_PATCH = 11;

/** The usage command and its limits (specs/adapter-antigravity.md#usage). */
const USAGE_ARGS: readonly string[] = ["--output-format", "json", "-p", "/usage"];
const USAGE_DEADLINE_MS = 10_000;
const USAGE_OUTPUT_CAP = 256 * 1024;

/** The duration tokens and window lengths (specs/adapter-antigravity.md#limits). */
const FIVE_HOUR_SECONDS = 18_000;
const WEEKLY_SECONDS = 604_800;
const GROUP_LIST_PREFIX = "Models within this group:";

interface Version {
  major: number;
  minor: number;
  patch: number;
}

/** A JSON object, else `null` (untrusted vendor data). */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

/** The array at `key` of a JSON object, else `null` (untrusted vendor data). */
function arrayAt(object: Record<string, unknown>, key: string): readonly unknown[] | null {
  const value = object[key];
  return Array.isArray(value) ? value : null;
}

/** The version of an `agy --version` output's first match, else `null` (specs/adapter-antigravity.md#version). */
function parseVersion(stdout: string): Version | null {
  const groups = VERSION_PATTERN.exec(stdout)?.groups;
  if (groups === undefined) return null;
  return {
    major: Number(groups["major"]),
    minor: Number(groups["minor"]),
    patch: Number(groups["patch"]),
  };
}

/** Whether a version is below 1.1.11, comparing major, minor, then patch (specs/adapter-antigravity.md#version). */
function versionBelowMinimum(version: Version): boolean {
  if (version.major !== MIN_VERSION_MAJOR) return version.major < MIN_VERSION_MAJOR;
  if (version.minor !== MIN_VERSION_MINOR) return version.minor < MIN_VERSION_MINOR;
  return version.patch < MIN_VERSION_PATCH;
}

/** The family tokens of a group's cleaned, lowercased name with its model suffix removed, else `null` (specs/adapter-antigravity.md#limits). */
function groupFamilies(rawName: unknown): string[] | null {
  const cleaned = cleanVendorString(rawName);
  if (cleaned === null) return null;
  let group = cleaned.toLowerCase();
  if (group.endsWith(" models")) group = group.slice(0, -" models".length);
  else if (group.endsWith(" model")) group = group.slice(0, -" model".length);
  group = group.trimEnd();
  const families = group
    .split(" and ")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  return families.length === 0 ? null : families;
}

/** The listed names of a group's description, else `null` when it names none (specs/adapter-antigravity.md#limits). */
function listedNames(rawDescription: unknown): string[] | null {
  if (typeof rawDescription !== "string" || !rawDescription.startsWith(GROUP_LIST_PREFIX)) {
    return null;
  }
  const parts = rawDescription
    .slice(GROUP_LIST_PREFIX.length)
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) return null;
  return parts.map((part) =>
    part
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, ""),
  );
}

interface GroupScope {
  tag: string | null;
  models: string[] | null;
}

/** Derives the group tag and matching inventory models (specs/adapter-antigravity.md#limits). */
function groupScope(
  group: Record<string, unknown>,
  inventory: readonly InventoryModel[],
): GroupScope {
  const families = groupFamilies(group["name"]);
  const tag = families === null ? null : families.join("/");
  const listed = listedNames(group["description"]);
  if (tag === null && listed === null) return { tag: null, models: null };
  const needles = families === null ? [] : families.map((family) => family.replace(/\s+/gu, "-"));
  const models = inventory
    .filter((model) => {
      const lower = model.id.toLowerCase();
      return (
        (listed !== null && listed.includes(lower)) ||
        needles.some((needle) => lower.includes(needle))
      );
    })
    .map((model) => model.id);
  return { tag, models };
}

interface Duration {
  token: "5h" | "7d";
  seconds: number;
}

/** Recognizes the duration token of a cleaned, lowercased text, else `null`. */
function durationOf(lower: string): Duration | null {
  if (
    lower.includes("five hour") ||
    lower.includes("5 hour") ||
    lower.includes("5-hour") ||
    /(?:^|[^a-z0-9])5h(?:$|[^a-z0-9])/u.test(lower)
  ) {
    return { token: "5h", seconds: FIVE_HOUR_SECONDS };
  }
  if (
    lower.includes("weekly") ||
    lower.includes("seven day") ||
    lower.includes("7 day") ||
    lower.includes("7-day") ||
    /(?:^|[^a-z0-9])7d(?:$|[^a-z0-9])/u.test(lower)
  ) {
    return { token: "7d", seconds: WEEKLY_SECONDS };
  }
  return null;
}

/** The duration from the bucket's `window`, else from its `name` (specs/adapter-antigravity.md#limits). */
function bucketDuration(bucket: Record<string, unknown>): Duration | null {
  const rawWindow = bucket["window"];
  const fromWindow = typeof rawWindow === "string" ? cleanVendorString(rawWindow) : null;
  const windowDuration = fromWindow === null ? null : durationOf(fromWindow.toLowerCase());
  if (windowDuration !== null) return windowDuration;
  const fromName = cleanVendorString(bucket["name"]);
  return fromName === null ? null : durationOf(fromName.toLowerCase());
}

/** The quota pools' windows (specs/adapter-antigravity.md#limits). */
function limitsWindows(
  data: Record<string, unknown>,
  inventory: readonly InventoryModel[],
): LimitWindowCapture[] {
  const windows = new Map<string, LimitWindowCapture>();
  for (const rawGroup of arrayAt(data, "groups") ?? []) {
    const group = asRecord(rawGroup);
    if (group === null) continue;
    const scope = groupScope(group, inventory);
    for (const rawBucket of arrayAt(group, "buckets") ?? []) {
      const bucket = asRecord(rawBucket);
      if (bucket === null) continue;
      const cleanedId = cleanVendorString(bucket["id"]);
      const cleanedName = cleanVendorString(bucket["name"]);
      const id = cleanedId ?? cleanedName;
      if (id === null || windows.has(id)) continue;
      const fraction = finiteNumber(bucket["remaining_fraction"]);
      if (fraction === null || fraction < 0 || fraction > 1) continue;
      const duration = bucketDuration(bucket);
      const label =
        duration === null
          ? (cleanedName ?? id)
          : scope.tag === null
            ? duration.token
            : `${duration.token} ${scope.tag}`;
      windows.set(id, {
        id,
        label,
        unit: "percent",
        used: null,
        limit: null,
        percent: Math.round((1 - fraction) * 1000) / 10,
        resetsAt: rfc3339Epoch(bucket["reset_time"]),
        windowSeconds: duration === null ? null : duration.seconds,
        models: scope.models,
        source: "endpoint",
      });
    }
  }
  return [...windows.values()];
}

/** specs/adapter-antigravity.md#version: checks the version, cached under `version-ok` while it passes. */
async function checkVersion(
  deps: AdapterDependencies,
  signal: AbortSignal,
): Promise<AdapterFailure | null> {
  if (deps.store.get(VERSION_STORE_KEY) !== undefined) return null;
  const outcome = await deps.commandRunner({
    command: AGY_COMMAND,
    args: VERSION_ARGS,
    deadlineMs: VERSION_DEADLINE_MS,
    outputCap: VERSION_OUTPUT_CAP,
    signal,
  });
  if ("reason" in outcome) return { reason: outcome.reason };
  if (outcome.code !== 0) {
    return { reason: outcome.stderr.includes("ENOENT") ? "agy-missing" : "agy-failed" };
  }
  const version = parseVersion(outcome.stdout);
  if (version === null || versionBelowMinimum(version)) return { reason: "agy-failed" };
  deps.store.set(VERSION_STORE_KEY, true, VERSION_TTL_SECONDS);
  return null;
}

/** specs/adapter-antigravity.md#usage: runs `agy` and returns its limits from `command.data`. */
async function readLimits(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult> {
  const outcome = await deps.commandRunner({
    command: AGY_COMMAND,
    args: USAGE_ARGS,
    deadlineMs: USAGE_DEADLINE_MS,
    outputCap: USAGE_OUTPUT_CAP,
    signal,
  });
  if ("reason" in outcome) return { reason: outcome.reason };
  if (outcome.code !== 0 && outcome.stderr.includes("ENOENT")) {
    return { reason: "agy-missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout.trim());
  } catch {
    return { reason: "bad-response" };
  }
  const response = asRecord(parsed);
  if (response === null) return { reason: "bad-response" };
  const status = response["status"];
  if (status === "ERROR") {
    const error = response["error"];
    if (typeof error === "string" && error.toLowerCase().includes("authentication")) {
      return { reason: "agy-unauthenticated" };
    }
  }
  if (status !== "SUCCESS") return { reason: "agy-failed" };
  const command = asRecord(response["command"]);
  if (command === null) return { reason: "bad-response" };
  const data = asRecord(command["data"]);
  if (data === null) return { reason: "bad-response" };
  const windows = limitsWindows(data, deps.inventory);
  if (windows.length === 0) {
    return { facets: { limits: { state: "unavailable", reason: "empty-response" } } };
  }
  return { facets: { limits: { state: "known", value: windows } } };
}

async function runRefresh(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult> {
  const versionFailure = await checkVersion(deps, signal);
  if (versionFailure !== null) return versionFailure;
  return readLimits(deps, signal);
}

async function run(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult> {
  try {
    return await runRefresh(deps, signal);
  } catch {
    return { reason: "internal" };
  }
}

/**
 * The Antigravity adapter (specs/adapter-antigravity.md#constants): the shared quota pools from
 * `agy`'s headless `/usage` command, a command adapter with no origin or host allowlist.
 */
export const antigravity: Adapter = {
  id: "antigravity",
  hostAllowlist: [],
  exposedFacets: ["limits"],
  freshnessSeconds: FRESHNESS_SECONDS,
  run,
};
