# Google AI Ultra adapter specification

This document specifies the adapter for provider `google-ai-ultra`: the Google AI Ultra plan
signed in through the host's `/login google-ai-ultra`. The plan's models share one monthly
allowance, so its window applies to the whole provider (`models` `null`,
[billing-state.md, limit window](billing-state.md#limit-window)). The provider and this
adapter are separate from `google` ([adapter-google.md](adapter-google.md)) and `antigravity`
([adapter-antigravity.md](adapter-antigravity.md)). Shared behavior is owned by
[adapter-contract.md](adapter-contract.md).

## 1. Constants {#constants}

| Constant         | Value                                       |
| ---------------- | ------------------------------------------- |
| provider origin  | `https://generativelanguage.googleapis.com` |
| host allowlist   | `https://generativelanguage.googleapis.com` |
| freshness period | 300 seconds                                 |
| body cap         | 16 KiB                                      |
| exposed facets   | `limits`                                    |

## 2. Authentication {#authentication}

After the checks of [adapter-contract.md, credentials and checks](adapter-contract.md#credentials),
the adapter's own check: when `oauth` is not `true`, or `apiKey` begins with `AIza` (a Gemini
API key), the result is a whole failure with `unsupported-auth`, and no request is made.
Otherwise `apiKey` is the OAuth access token of [usage request](#usage-request).

## 3. Usage request {#usage-request}

`GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota` with header
`authorization: Bearer <apiKey>`, without a DPoP proof. A failed request is a whole failure
with its reason. A body that is not an object is `bad-response`.

## 4. Limits {#limits}

- When the body's `remainingPercentage` is not a finite number, `limits` is `unavailable` with
  `empty-response`.
- Otherwise one window: `id` `monthly`, `label` `month`, `unit` `percent`; `used`, `limit`,
  `windowSeconds`, and `models` `null`; `source` `endpoint`; `percent` is
  `100 − min(max(remainingPercentage, 0), 100)` rounded to one decimal; `resetsAt` is the
  epoch milliseconds of `resetTime` parsed as an [RFC 3339] date-time, `null` when absent or
  unparsable.
- `shares` ([billing-state.md, limit window](billing-state.md#limit-window)): only when the
  window's `percent` is greater than 0, one share per item of the array `modelUsages` that is
  an object whose `modelId` is a string, non-empty after cleaning
  ([billing-state.md, content restrictions](billing-state.md#content-restrictions)), and whose
  `usedPercentage` is a finite number from 0 to 100: `model` the cleaned `modelId`, `percent`
  the `usedPercentage`; of items with the same cleaned `modelId`, only the first in
  array order yields a share. Shares are ordered by `percent` descending, then by `model` in
  ascending order of UTF-16 code units. Without a share, `shares` is absent.

> Note (non-normative): `usedPercentage` is the model's part of the usage consumed so far, not a
> separate allowance; it therefore yields no window of its own.

> Note (non-normative): Google has been seen answering 200 with `{}`; `empty-response` keeps that
> from reading as 0% or 100% used.

## 5. Normative references {#references}

- [RFC 3339] Date and Time on the Internet: Timestamps, G. Klyne and C. Newman, 2002, clause
  5.6: the `resetTime` value of [limits](#limits).

## 6. Specification gaps {#gaps}

- `live check`: whether the `usedPercentage` values of one response sum to about 100 (parts of
  the usage consumed, as [limits](#limits) reads them) rather than to the window's `percent`.
- `live check`: whether the endpoint answers 403 for a signed-in account without the plan,
  which would then read `http-403` rather than `no-plan`.
- `decision`: whether providers whose id begins `google-ai-ultra-` get this adapter; adapter
  ids are exact provider ids ([adapter-contract.md, adapters](adapter-contract.md#adapters)).
