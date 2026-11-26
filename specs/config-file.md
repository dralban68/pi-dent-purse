# Configuration file specification

This document specifies pi-dent-purse's configuration file and environment variables.

## 1. File {#file}

The configuration file is `~/.pi/purse/purse.conf`, or the absolute path in `PURSE_CONF` when
set. pi-dent-purse MUST read it once per boot window, at the first `session_start`, and serve that
image for the whole window. pi-dent-purse MUST NOT read any other configuration file.

The file is JSONC: [RFC 8259] JSON text extended with `//` line comments, `/* */` block
comments, and one trailing comma before a closing `]` or `}`. A missing file, and a file
holding no JSON value (empty, or only whitespace and comments), is an empty configuration,
silently. A read failure other than a missing file, a parse failure, or a root that is not an
object produces one diagnostic and an empty configuration.

## 2. Keys {#keys}

| Root key     | Type                           | Default                         | Contract                                                                                                                                                                                                   |
| ------------ | ------------------------------ | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers`  | Record\<provider id, Provider> | `{}`                            | Per-provider settings. A key not matching the provider-id pattern of [query-protocol.md, request](query-protocol.md#request), is a violation. <!-- terms-ignore P002: query-protocol.md is a file name --> |
| `severity`   | `{ low?, critical? }`          | `{ "low": 75, "critical": 90 }` | Percent thresholds ([billing-state.md, severity](billing-state.md#severity)). Each field is a number; after defaulting, 0 < `low` < `critical` ≤ 100.                                                      |
| `statusLine` | boolean                        | `true`                          | Enables the status line ([user-interface.md](user-interface.md)).                                                                                                                                          |

| Provider key | Type                                          | Contract                                                                                                                                                                           |
| ------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `free`       | boolean?                                      | `true` declares a free provider ([billing-state.md, status](billing-state.md#status); [prices.md, derivation](prices.md#derivation)).                                              |
| `adapter`    | boolean?                                      | `false` disables the provider's adapter ([billing-state.md, status](billing-state.md#status)).                                                                                     |
| `ttlSeconds` | integer?                                      | 60–86400; the provider's freshness period ([refresh.md, cache](refresh.md#cache)).                                                                                                 |
| `lowBalance` | number?                                       | ≥ 0; the provider's low-balance threshold ([billing-state.md, severity](billing-state.md#severity)).                                                                               |
| `prices`     | Record\<model id, Rates>?                     | Rate overrides ([prices.md, derivation](prices.md#derivation)); any string is a model id. Rates: `{ input?, output?, cacheRead?, cacheWrite? }`, each a number ≥ 0 or `null`.      |
| `schedule`   | `{ multiplier, timeZone, windows }` \| `null` | A price schedule per [prices.md, schedule](prices.md#schedule), without computed fields; `null` disables the built-in one.                                                         |
| `project`    | string?                                       | `google` only: the cloud project owning the API key ([adapter-google.md](adapter-google.md)), matching the [ECMAScript] pattern `^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]\|[0-9]{1,20})$`. |

Loading rules, in this order of precedence:

1. An unknown key — at any level, including `project` on a provider other than `google` —
   produces one diagnostic and is ignored.
2. On a provider whose `free` is `true`, every other provider key produces one diagnostic and is
   ignored.
3. A value violating its contract produces one diagnostic and is ignored; its default applies,
   an optional key or the provider settings are absent, and siblings still load. The violating
   value is the smallest of: a rate field; a `prices` entry; a provider key; the provider settings;
   a root key. Exceptions:
   - any violation inside `schedule` makes the whole `schedule` the violating value, with one
     diagnostic per violation, each naming its own key path;
   - a `severity` field that is not a number is the violating value, and the order condition
     is checked after defaulting it; an order violation produces one diagnostic naming
     `severity` and defaults both fields.

A key produces at most one diagnostic; when several rules apply, the first in the order above
reports it.

```jsonc
{
  "providers": {
    "llm-dralban68": { "free": true },
    "deepseek": { "lowBalance": 5 },
    "zai": { "prices": { "glm-5.3-highspeed": { "input": 1.4, "output": 4.4 } } },
    "google": { "project": "my-project" },
  },
  "severity": { "low": 70, "critical": 90 },
}
```

## 3. Environment {#environment}

| Variable                | Contract                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `PURSE_CONF`            | Absolute path of the configuration file. A relative value produces one diagnostic and is ignored. |
| `PURSE_OFFLINE`         | `1` disables refreshes ([refresh.md, refresh](refresh.md#refresh)); other values are ignored.     |
| `PURSE_EXA_SERVICE_KEY` | The `exa` credential variable ([adapter-exa.md, constants](adapter-exa.md#constants)).            |

## 4. Diagnostics {#diagnostics}

A diagnostic names the configuration file path and the key path of the offending value (for
example `providers.zai.schedule.windows[0].from`); one about the file as a whole names no key
path; one about `PURSE_CONF` names the variable and its value. pi-dent-purse MUST report each
diagnostic once per boot window through the host UI notification API, level `warning`, as
`purse: <message>`, at the first `session_start` whose context has a UI. A diagnostic MUST NOT
fail the extension.

## 5. Normative references {#references}

- [RFC 8259] The JavaScript Object Notation (JSON) Data Interchange Format, T. Bray, 2017:
  the grammar of [file](#file), which this specification extends with comments and trailing commas.
- [ECMAScript] ECMAScript 2023 Language Specification, ECMA-262 14th edition, clause 22.2
  (RegExp): the syntax and matching of the patterns in this specification, compiled with the
  `u` flag.

## 6. Specification gaps {#gaps}

- `decision`: whether a project-local configuration layer is wanted.
