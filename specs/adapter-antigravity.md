# Antigravity adapter specification

This document specifies the adapter for provider `antigravity`, the provider the pi-agy
extension registers for the Antigravity command-line tool `agy`. `agy` holds the account's
sign-in; the shared quota pools come from its headless `/usage` command, run through the
command runner. The adapter is a command adapter
([adapter-contract.md, adapters](adapter-contract.md#adapters)): it resolves no credentials and
contacts no host. Shared behavior is owned by [adapter-contract.md](adapter-contract.md).

## 1. Constants {#constants}

| Constant         | Value       |
| ---------------- | ----------- |
| provider origin  | none        |
| host allowlist   | none        |
| freshness period | 300 seconds |
| exposed facets   | `limits`    |

## 2. Commands {#commands}

pi-dent-purse MUST NOT run any `agy` invocation other than the two below, and MUST NOT change
`agy` configuration or its sign-in. A command failure
([adapter-contract.md, boundary](adapter-contract.md#boundary)) is a whole failure with its
reason.

### 2.1 Version {#version}

Run `agy` with exactly the argument `--version`; deadline 3 seconds; output cap 4 KiB.

| Result                                                                                              | Outcome                     |
| --------------------------------------------------------------------------------------------------- | --------------------------- |
| Non-zero exit, stderr contains `ENOENT`                                                             | Whole failure `agy-missing` |
| Other non-zero exit                                                                                 | Whole failure `agy-failed`  |
| Zero exit, stdout has no version: no match of `(?:^\|\s)v?(\d+)\.(\d+)\.(\d+)(?:\s\|$)` (multiline) | Whole failure `agy-failed`  |
| Zero exit, the first match's version is below 1.1.11, comparing major, minor, then patch            | Whole failure `agy-failed`  |
| Zero exit otherwise                                                                                 | [usage](#usage) runs        |

A passing result is stored under key `version-ok` for 3600 seconds; while the store holds it,
this command is skipped.

> Note (non-normative): an `agy` before 1.1.11 has no headless `/usage` and would send it to a
> model as a prompt, spending quota.

### 2.2 Usage {#usage}

Run `agy` with exactly the arguments `--output-format`, `json`, `-p`, `/usage`; deadline 10
seconds; output cap 256 KiB.

| Result                                                                                       | Outcome                               |
| -------------------------------------------------------------------------------------------- | ------------------------------------- |
| Non-zero exit, stderr contains `ENOENT`                                                      | Whole failure `agy-missing`           |
| Trimmed stdout does not parse as a JSON object                                               | Whole failure `bad-response`          |
| `status` is `ERROR` and `error` is a string containing `authentication` (in any letter case) | Whole failure `agy-unauthenticated`   |
| `status` is not `SUCCESS`                                                                    | Whole failure `agy-failed`            |
| `command.data` is not an object                                                              | Whole failure `bad-response`          |
| Otherwise                                                                                    | [limits](#limits) from `command.data` |

The exit code is read only for the first row: `agy` reports its own failures in `status`.

> Note (non-normative): the two deadlines together stay within the 15-second refresh deadline
> ([refresh.md, refresh](refresh.md#refresh)).

## 3. Limits {#limits}

Each object of `groups[]` is a quota pool; each object of its `buckets[]` yields at most one
window.

When a group's `name` is a string that survives cleaning
([billing-state.md, content restrictions](billing-state.md#content-restrictions)), let `<group>`
be that cleaned string lowercased with a single trailing `" models"` or `" model"` removed (and
any resulting trailing whitespace trimmed), and let its family tokens be the non-empty trimmed
parts of splitting `<group>` on `" and "`. The group tag is those family tokens joined with
`"/"`, absent when no family token remains.

The group's listed names are, when its `description` is a string beginning
`Models within this group:`, the non-empty trimmed parts of the rest split on `,`, each
lowercased with every run of characters other than `a`–`z` and `0`–`9` replaced by `-` and
leading and trailing `-` removed. The group's matching models are the provider's inventory
model ids, in inventory order, whose lowercase form equals a listed name or contains a family
token with internal whitespace runs replaced by `-`: an empty array when none match, `null`
when the group has neither a tag nor a listed name.

The duration is the first row below that the bucket's `window` matches, cleaned and lowercased,
when it is a string; when that gives no duration token, the first row its `name` matches,
likewise:

| Match                                                                | Duration token | `windowSeconds` |
| -------------------------------------------------------------------- | -------------- | --------------- |
| contains `five hour`, `5 hour`, `5-hour`, or standalone word `5h`    | `5h`           | 18000           |
| contains `weekly`, `seven day`, `7 day`, `7-day`, or standalone `7d` | `7d`           | 604800          |
| otherwise                                                            | none           | `null`          |

- A bucket is skipped when neither its `id` nor its `name` is a string that survives cleaning,
  or its `remaining_fraction` is not a finite number in the inclusive range 0 to 1.
- `id`: the cleaned `id`, else the cleaned `name`; a repeated `id` keeps the first, in output
  order.
- `label`: when the bucket has a duration token, `<duration> <group tag>` when the group has a
  tag, else `<duration>`; otherwise the cleaned `name`, else the window's `id`.
- `unit` is `percent`; `used` and `limit` are `null`.
- `percent`: `(1 − remaining_fraction) × 100`, rounded to one decimal.
- `resetsAt`: the epoch milliseconds of `reset_time` parsed as an [RFC 3339] date-time; `null`
  when absent or unparsable.
- `windowSeconds`: from the duration table above.
- `models`: the group's matching models.
- `source` is `endpoint`.

Without a window, `limits` is `unavailable` with `empty-response`.

## 4. Normative references {#references}

- [RFC 3339] Date and Time on the Internet: Timestamps, G. Klyne and C. Newman, 2002, clause
  5.6: the `reset_time` values of [limits](#limits).

## 5. Specification gaps {#gaps}

- `decision`: a `plan` facet and credit windows: `/usage` reports neither.
- `live check`: the `window` values other than `weekly` and `5h`, and whether `agy` signals a
  signed-out account other than by an `error` mentioning authentication.
- `live check`: whether a signed-out `agy` waits for an interactive sign-in even with no
  standard input, which would read `deadline` rather than `agy-unauthenticated`.
