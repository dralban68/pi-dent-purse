# OpenCode Go adapter specification

This document specifies the adapter for provider `opencode-go` with OpenCode Go subscription
authentication (OpenCode Go). The provider's models share one allowance, so every window
applies to the whole provider (`models` `null`, [billing-state.md, limit window](billing-state.md#limit-window)). Shared
behavior is owned by [adapter-contract.md](adapter-contract.md).

## 1. Constants {#constants}

| Constant         | Value                 |
| ---------------- | --------------------- |
| provider origin  | `https://opencode.ai` |
| host allowlist   | `https://opencode.ai` |
| freshness period | 300 seconds           |
| body cap         | 16 KiB                |
| exposed facets   | `limits`              |

## 2. Authentication {#authentication}

After the checks of [adapter-contract.md, credentials and checks](adapter-contract.md#credentials): any credential is
accepted; the adapter has no credential check of its own. The credential is the provider's
`apiKey` string, and it is the bearer token of [usage request](#usage-request), whether it is an
OpenCode API key or an OpenCode Console credential.

## 3. Usage request {#usage-request}

`GET https://opencode.ai/inference/go/v1/usage` with header
`authorization: Bearer <apiKey>`. A failed request whose reason is `http-403` is a whole
failure with `no-plan` ([billing-state.md, reason codes](billing-state.md#reason-codes)): the vendor returns 403 when the
credential is not covered by an active Go subscription. Any other failed request is a whole
failure with its reason. A body that is not an object is `bad-response`.

## 4. Limits {#limits}

The object `usage` holds one meter (a named entry) per allowance window, in this order:

| Meter     | `id`      | `label` | `windowSeconds` |
| --------- | --------- | ------- | --------------- |
| `rolling` | `rolling` | `5h`    | 18000           |
| `weekly`  | `weekly`  | `7d`    | 604800          |
| `monthly` | `monthly` | `month` | `null`          |

- A meter that is absent or not an object yields no window.
- Each window: `unit` `percent`; `used`, `limit`, and `models` `null`; `source` `endpoint`;
  `percent` is the meter's `percent` when a finite number, else `null`; `resetsAt` is the
  epoch milliseconds of the meter's `resetsAt` parsed as an [RFC 3339] date-time, `null` when
  absent or unparsable.
- When the meter's `status` is exactly `rate-limited`, the window captures the adapter-spec
  override `exhausted` ([billing-state.md, severity](billing-state.md#severity)); any other `status` value captures no
  override.
- No window: `limits` is `unavailable` with `empty-response`.

> Note (non-normative): the monthly allowance resets when the paid period starts, so it has no
> fixed length and its `windowSeconds` is `null`.

> Note (non-normative): the override keeps a meter the vendor marks `rate-limited` from reading
> below exhaustion when its `percent` lags.

## 5. Normative references {#references}

- [RFC 3339] Date and Time on the Internet: Timestamps, G. Klyne and C. Newman, 2002, clause
  5.6: the `resetsAt` values of [limits](#limits).

## 6. Specification gaps {#gaps}

- `decision`: whether a `balance` facet for Extra Usage is wanted: with it on, the vendor
  draws Console credits past the allowance, and the usage endpoint reports no balance.
- `decision`: whether a `plan` facet is wanted: no endpoint on the host allowlist reports the
  plan name.
- `live check`: whether `percent` can exceed 100, and whether `status` takes values other than
  `ok` and `rate-limited`.
- `live check`: whether the vendor returns 403 for refusals other than a credential not
  covered by Go, which would read `no-plan` wrongly.
