/**
 * The adapter interface and the dependencies an adapter receives (adapter-contract.md).
 * Types and spec-fixed constants only; no logic.
 */

import type {
  AdapterFailure,
  AdapterProfile,
  AdapterResult,
  ProviderSettings,
  Rates,
} from "./state.ts";

/** Deadline of one request (specs/adapter-contract.md#transport); the refresh signal may stop it earlier. */
export const REQUEST_DEADLINE_MS = 8000;

/**
 * An adapter (specs/adapter-contract.md#adapters, specs/adapter-contract.md#boundary): its id is its provider id; the constants come from its adapter
 * spec. `exposedFacets`, `freshnessSeconds`, and `credentialVariable` come from
 * `AdapterProfile`.
 */
export interface Adapter extends AdapterProfile {
  /** The provider id (specs/adapter-contract.md#adapters). */
  id: string;
  /**
   * The https origin the host sends the provider's inference requests to (specs/adapter-contract.md#adapters); absent
   * for a tool provider, which has none, and for a command adapter, whose spec fixes no provider origin
   * (specs/adapter-contract.md#adapters).
   */
  providerOrigin?: string;
  /**
   * The https origins the adapter may contact (specs/adapter-contract.md#adapters); empty for a command
   * adapter, which contacts none (specs/adapter-contract.md#adapters).
   */
  hostAllowlist: readonly string[];
  /**
   * Runs one refresh (specs/adapter-contract.md#boundary). Must not throw across the boundary: an unexpected exception
   * is a whole failure with `internal`. `signal` aborts at the refresh deadline.
   */
  run(deps: AdapterDependencies, signal: AbortSignal): Promise<AdapterResult>;
}

/**
 * The only way an adapter reaches the outside (specs/adapter-contract.md#boundary). The refresh layer builds it after
 * the specs/adapter-contract.md#credentials checks passed: `transport` is bound to the adapter's `hostAllowlist`, and
 * `credentials` resolves to checked credentials. For a command adapter (specs/adapter-contract.md#adapters) the
 * refresh layer resolves no credentials and runs none of the checks; its `credentials` dependency resolves
 * `undefined` (specs/adapter-contract.md#credentials).
 */
export interface AdapterDependencies {
  transport: Transport;
  commandRunner: CommandRunner;
  credentials: Credentials;
  /** The inventory models of the adapter's provider. */
  inventory: readonly InventoryModel[];
  clock: Clock;
  configuration: ProviderConfiguration;
  store: Store;
  observations: Observations;
}

/**
 * One request under specs/adapter-contract.md#transport: `accept: application/json` and `user-agent: pi-dent-purse`
 * added by the transport; method `GET` unless the request names `POST` with its spec's
 * verbatim `body`. The allowlist is bound into the transport.
 */
export interface TransportRequest {
  /** An `https:` URL without userinfo whose origin is in the bound allowlist, else `internal`. */
  url: string;
  /** Only the headers the adapter spec lists (specs/adapter-contract.md#credentials, specs/adapter-contract.md#transport). */
  headers?: Record<string, string>;
  /** `POST` only, and only where the adapter spec states the request's body verbatim. */
  method?: "POST";
  /** The verbatim body of a `POST` request; a body without `method` is refused. */
  body?: string;
  /** Body cap in bytes of a 2xx body (specs/adapter-contract.md#transport). */
  bodyCap: number;
  /** The refresh's abort signal: aborted means `deadline`; the 8-second expiry is `timeout`. */
  signal: AbortSignal;
}

/** A transport success (specs/adapter-contract.md#boundary). */
export interface TransportSuccess {
  status: number;
  /** Lowercase-keyed. */
  headers: Record<string, string>;
  /** Body text. */
  body: string;
}

/** A transport failure (specs/adapter-contract.md#boundary, specs/adapter-contract.md#transport): `status` is present when a response arrived. */
export interface TransportFailure extends AdapterFailure {
  status?: number;
}

/**
 * Outcome of one request: a failure is the outcome with a `reason` field (specs/adapter-contract.md#boundary).
 */
export type TransportOutcome = TransportSuccess | TransportFailure;

/**
 * Performs one request (specs/adapter-contract.md#boundary); never rejects.
 */
export type Transport = (request: TransportRequest) => Promise<TransportOutcome>;

/** One command under specs/adapter-contract.md#command-runner: no shell, run in the user's home directory. */
export interface CommandRequest {
  command: string;
  /** The argument vector the adapter spec gives. */
  args: readonly string[];
  /** Deadline in milliseconds, from the adapter spec. */
  deadlineMs: number;
  /** Output cap in bytes, from the adapter spec. */
  outputCap: number;
  /** The refresh's abort signal; aborted means `deadline` (as for `TransportRequest`). */
  signal: AbortSignal;
}

/**
 * A command that ran to exit (specs/adapter-contract.md#boundary). A missing executable arrives here with code 1 and
 * `ENOENT` in `stderr` (docs/development.md, Exec).
 */
export interface CommandSuccess {
  code: number;
  stdout: string;
  stderr: string;
}

/** A command failure (specs/adapter-contract.md#boundary, specs/adapter-contract.md#command-runner): `timeout`, `deadline`, `response-too-large`, or `internal`. */
export interface CommandFailure {
  reason: AdapterFailure["reason"];
}

/** Outcome of one command: a failure is the outcome with a `reason` field (specs/adapter-contract.md#boundary). */
export type CommandOutcome = CommandSuccess | CommandFailure;

/** Runs one command (specs/adapter-contract.md#boundary); never rejects. */
export type CommandRunner = (request: CommandRequest) => Promise<CommandOutcome>;

/** Credentials of a provider as the host resolves them (specs/adapter-contract.md#credentials). */
export interface ProviderCredentials {
  apiKey?: string;
  oauth: boolean;
  baseUrl?: string;
}

/** Credentials that passed the specs/adapter-contract.md#credentials checks: a non-empty `apiKey`. */
export interface CheckedCredentials {
  apiKey: string;
  oauth: boolean;
}

/**
 * Credentials of the adapter's provider (specs/adapter-contract.md#boundary, specs/adapter-contract.md#credentials): the first call returns the credentials
 * the refresh checked; each later call resolves and checks them afresh, `undefined` when the
 * checks fail. For a command adapter (specs/adapter-contract.md#adapters) every call resolves
 * `undefined` (specs/adapter-contract.md#credentials).
 */
export type Credentials = () => Promise<CheckedCredentials | undefined>;

/** One tier of an inventory cost: rates above an input-token count, USD per million tokens. */
export interface InventoryCostTier {
  inputTokensAbove: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** An inventory model's cost, USD per million tokens (specs/adapter-contract.md#boundary). */
export interface InventoryCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: readonly InventoryCostTier[];
}

/** An inventory model (specs/adapter-contract.md#boundary): the one inventory shape of purse. */
export interface InventoryModel {
  id: string;
  baseUrl: string;
  cost: InventoryCost;
}

/** Current epoch milliseconds (specs/adapter-contract.md#boundary). */
export type Clock = () => number;

/**
 * The provider's configuration section (specs/adapter-contract.md#boundary, specs/config-file.md#keys): the keys
 * entry derivation reads, `project` (`google` only), and the rate overrides.
 */
export interface ProviderConfiguration extends ProviderSettings {
  project?: string;
  /** Rate overrides keyed by model id (specs/prices.md#derivation). */
  prices?: Record<string, { [Field in keyof Rates]?: number | null }>;
}

/**
 * Adapter-private key-value state with per-item expiry, discarded with the cache (specs/adapter-contract.md#boundary):
 * synchronous, `undefined` for absent or expired, no `ttlSeconds` meaning no expiry.
 */
export interface Store {
  get(key: string): unknown;
  set(key: string, value: unknown, ttlSeconds?: number): void;
}

/**
 * Read access to the header observations of the adapter's provider (specs/adapter-contract.md#boundary): `undefined`
 * when none exists. The observation is in the shape the provider's adapter spec fixes, so it
 * is `unknown` here and the adapter narrows it with a type guard.
 */
export interface Observations {
  latest(): unknown;
}
