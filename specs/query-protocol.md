# Billing query protocol specification

This document specifies the versioned protocol through which other extensions read billing
state over the host's inter-extension event bus (`pi.events`). The provider entry shape is
owned by [billing-state.md](billing-state.md); refresh behavior by [refresh.md](refresh.md).

## 1. Channels {#channels}

| Channel            | Direction           | Payload                                                           |
| ------------------ | ------------------- | ----------------------------------------------------------------- |
| `purse:query:v1`   | consumer → service  | A request ([request](#request)).                                  |
| `purse:changed:v1` | service → consumers | A notification ([change notification](#change-notification)).     |
| `purse:observe:v1` | emitter → service   | A forwarded response ([forwarded response](#forwarded-response)). |

The service is pi-dent-purse. The event bus delivers an event synchronously to every listener, in
registration order, during `emit`; a listener's code before its first `await` runs inside
`emit`.

## 2. Request {#request}

| Field       | Type                                   | Contract                                                                                                |
| ----------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `providers` | string[]?                              | Provider ids. Omitted: every known provider. Duplicates collapse.                                       |
| `maxWaitMs` | number?                                | Finite and ≥ 0: caps the billing reply's settlement time ([service obligations](#service-obligations)). |
| `mode`      | `"cached"` \| `"auto"` \| `"refresh"`? | Default `cached`.                                                                                       |
| `signal`    | AbortSignal?                           | Abort cancels the request.                                                                              |
| `respond`   | `(reply: Promise<Reply>) => boolean`   | Required. The offer callback.                                                                           |

A provider id matches the [ECMAScript] pattern `^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$`; a
`providers` string that does not is not served and has no entry in the billing reply. A
`signal` MUST be an object whose `aborted` is a boolean and whose `addEventListener` and
`removeEventListener` are functions. A field whose value is `undefined` is omitted. Unknown
request fields are ignored.

`mode` is the mode of [refresh.md, refresh](refresh.md#refresh), applied per served provider.

A requested refresh is subject to eligibility, single-flight, minimum interval, and backoff
([refresh.md, refresh](refresh.md#refresh)); a billing query never requests a bypassing refresh. With status
`ok`, a provider's entry is the one [refresh.md, cache](refresh.md#cache) derives once that
provider's requested refresh, if any, settled, or, when that refresh has not settled by the time
[service obligations](#service-obligations) requires the billing reply to settle, the one derived at that time; the providers are served
concurrently.

## 3. Service obligations {#service-obligations}

- The service listener MUST ignore a payload that is not an object or whose `respond` is not a
  function.
- Otherwise it MUST call `respond` exactly once, synchronously inside `emit`, with a promise of
  the billing reply. When `respond` returns anything but `true`, the service MUST NOT request a
  refresh, call `respond` again, or call a method of `signal`.
- The billing reply promise MUST NOT reject. When `respond` returned `true` and the request carried
  `maxWaitMs`, it MUST settle no later than `maxWaitMs` milliseconds after the offer; a billing
  reply unsettled then settles `ok`, and its refreshes continue.
- `status` selection, first that applies:
  1. a field violates [request](#request) → `bad-request`; a `providers` string outside the pattern is
     not a violation;
  2. no live context ([refresh.md, live context and host data](refresh.md#live-context)) → `not-ready`;
  3. `signal` is aborted while a provider entry is not ready (none is with no provider to
     serve) → `cancelled`, settled at abort;
  4. otherwise `ok`.
- Answering MUST have no side effect besides refreshes and their consequences
  ([refresh.md](refresh.md), [user-interface.md](user-interface.md)): no notification, no
  session entry or message.
- Each billing reply MUST be a new object that is a JSON-compatible value sharing no mutable state with
  pi-dent-purse or with other billing replies.

<!-- terms-ignore P002: reply is the permanent section id -->

## 4. Billing reply {#reply}

| Field         | Type                                                | Contract                                                                                                                       |
| ------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `protocol`    | `1`                                                 |                                                                                                                                |
| `status`      | `ok` \| `not-ready` \| `bad-request` \| `cancelled` | [service obligations](#service-obligations).                                                                                   |
| `generatedAt` | number                                              | Epoch milliseconds at settlement.                                                                                              |
| `providers`   | Record\<string, ProviderEntry>                      | With `ok`: one provider entry per served provider id (none for `providers: []`); key order is not significant. Otherwise `{}`. |

## 5. Change notification {#change-notification}

A change notification is `{ "protocol": 1, "providers": [<provider id>, …] }`, emitted when
[refresh.md, live context and host data](refresh.md#live-context), [refresh.md, refresh](refresh.md#refresh) require. It carries no billing data; consumers send a new billing query,
`cached` mode sufficing.

## 6. Consumer obligations {#consumer-obligations}

- A consumer emits a request with a `respond` that accepts only its first call (returning
  `true`) and returns `false` afterwards.
- When `emit` returns and `respond` was never called, the outcome is `no-service`: pi-dent-purse is
  absent.
- A consumer applies its own deadline to an accepted billing reply: with `maxWaitMs` the bound is
  `maxWaitMs` milliseconds plus a margin; without it, the refresh deadline of 15 seconds
  ([refresh.md, refresh](refresh.md#refresh)) plus a margin. Expiry is the outcome `timeout`.
- `no-service` and `timeout` are consumer-local outcomes; the service MUST NOT send them.
- A consumer MUST ignore unknown fields. An unknown `status` of a provider entry is treated as
  `unavailable`; an unknown reason code, unit, source, or window id is kept opaque.

## 7. Forwarded response {#forwarded-response}

A forwarded response is `{ "protocol": 1, "provider": <provider id>, "headers": { <name>: <value>, … } }`,
emitted by an extension for an inference response of provider `provider` that the host's
`after_provider_response` event does not reach pi-dent-purse with, such as one of a session the
extension created. `headers` holds the response headers, every value a string.

- pi-dent-purse MUST ignore a payload that is not an object, whose `protocol` is not `1`, whose
  `provider` is not a string, or whose `headers` is not an object with only string values.
- Otherwise, with a boot window ([refresh.md, live context and host data](refresh.md#live-context)), pi-dent-purse handles it as an
  `after_provider_response` event with those headers whose current model has provider
  `provider` ([adapter-anthropic.md, header observations](adapter-anthropic.md#header-observations);
  [adapter-amd.md, header observations](adapter-amd.md#header-observations)). It sends no billing reply.
- An emitter MUST NOT forward a response the host event already reaches pi-dent-purse with, and MUST
  NOT fail its own work when `emit` throws.

## 8. Versioning {#versioning}

Within `v1`, only additions of optional fields, reason codes, units, sources, window ids, and
providers are allowed. Removing or renaming a field, changing a meaning, adding a required
request field, or adding a value to the billing reply `status`, provider entry `status`, `state`,
`mode`, or `Severity` enumerations requires new channels with suffix `v2`. Before the first
release, a change of meaning within `v1` is allowed by editing this specification.

## 9. Normative references {#references}

- [ECMAScript] ECMAScript 2023 Language Specification, ECMA-262 14th edition, clause 22.2
  (RegExp): the syntax and matching of the patterns in this specification, compiled with the
  `u` flag.

## 10. Specification gaps {#gaps}

None.
