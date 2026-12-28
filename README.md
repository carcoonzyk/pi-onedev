# pi-onedev

**OneDev integration for the [Pi](https://pi.dev) coding agent — ten tool leaves across issues, comments, wayfinder frontiers, pull requests, builds, planning, introspection, attachments, migration and branch protection settings.**

**English** · [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node.js ≥ 22](https://img.shields.io/badge/node-%E2%89%A522-339933.svg)](package.json)
[![Pi Package](https://img.shields.io/badge/Pi-Package-blue.svg)](https://pi.dev/packages)

## What it is

pi-onedev connects Pi to a OneDev server through ten `onedev_*` tool leaves that cover the
issue lifecycle, sub-issue trees, comments, the wayfinder ready frontier, pull requests,
builds and logs, iterations and worklogs, environment introspection, attachments,
migration and branch protection settings. The tool surface has a single source of truth:
`EXPECTED_ONEDEV_TOOLS` in [src/tool-surface.ts](src/tool-surface.ts), derived from 26 capability slots mapped to the
ten leaves in [src/tool-surface-map.ts](src/tool-surface-map.ts). Requests go through a
local UDS daemon with a scoped connection pool; every error comes back as a structured
envelope so callers branch on `code` rather than prose.

## Quick start

Add the package directory to Pi's `packages` list, then restart Pi:

```json
{
  "packages": ["/absolute/path/pi-onedev"]
}
```

Credentials, pick one:

```bash
# 1. config file (mode must be 0600)
mkdir -p ~/.pi/agent && cat > ~/.pi/agent/pi-onedev.json <<'EOF'
{
  "defaultAccount": "work",
  "accounts": {
    "work": { "server": "https://onedev.example.com", "token": "<PAT>" }
  }
}
EOF
chmod 600 ~/.pi/agent/pi-onedev.json

# 2. environment variables (synthesises an `env` account)
export PI_ONEDEV_TOKEN=****        # PI_ONEDEV_SERVER is optional
```

Then call a tool, for example `onedev_issue({action:"list", project:"your-project", state:"Open"})`.
A `vaultKey` on an account entry resolves the token per call through the vault CLI
(`PI_VAULT_BIN`, default `pi-vault-rust get <key>`) instead of storing it on disk.

## Tools

| Tool | Tier | What it covers |
| --- | --- | --- |
| `onedev_issue` | 1 | `get` (`method`: get / get_comments / get_sub_issues / get_parent / get_fields; `include`/`exclude` field families) · `create` (`parentRef`, `subIssues`, `templateKind`, `fields`) · `update` (`descriptionMode`, `descriptionEdits`, `fields`, `targetState`) · `close` (single `ref` or batch `refs[]`, with Map Guard) · `reopen` · `list` · `template` · `claim` · `link` · `search` |
| `onedev_comment` | 1 | `add` / `list` with client-side windowing (`limit`, `offset`, `order`) |
| `onedev_frontier` | 1 | Ready frontier query: open, unassigned, leaf, no open blocking dependency, optionally scoped to a map (`mapRef`); the blocking axis is always on and pushed down to a server query |
| `onedev_pull` | 2 | Pull request read surface: `pullId` for one PR, or `query` / `limit` for a list |
| `onedev_build` | 2 | Build surface: list, single status (`buildId`), log stream (`buildId` + `buildLogs:true`), job names (`jobs:{project, ref?}`), trigger (`trigger:{…}` → `POST /job-runs`, commit or pull-request form, returns `{buildId}`), wait (`wait:true` + `waitTimeoutSec`, default 300 / max 1800), cancel (`cancel:true`), rebuild (`rebuild:true` + `reason`, default `agent rebuild`), quality reports (`buildId` + `problems:{reportName,severityLevel?}` / `tests:{reportName,artifactPath?}` → `/tod` endpoints) |
| `onedev_plan` | 2 | `iterations` (list / get / schedule / unschedule) · `projects` · `worklog` · `audit` |
| `onedev_meta` | 2 | `context` (whoami / health / config) · `schema` (fields, link specs, query DSL, commit convention) |
| `onedev_attach` | 2 | `{ref}` list · `{ref, attachmentPath}` upload (`octet-stream`, ≤ 64 MB) · `{attachmentUrl, outputPath}` download (sha256, size limit, same-origin allow-list) |
| `onedev_migrate` | 1 | Issue and comment migration: `dryRun:true` (default) reads a plan; `dryRun:false` with a matching `confirm` applies it |
| `onedev_settings` | 1 | Branch protection read-modify-write: `GET` / `POST /projects/{projectId}/setting`, splicing only the target pattern's `jobNames` / `requireStrictBuilds`; `dryRun:true` default, exact `confirm` (`project:branch`), env gate `PI_ONEDEV_ALLOW_SETTINGS_WRITE=1`, snapshot concurrency guard and readback `CONFLICT` |

Query language note: project paths must be full paths and quoted — `"Project" is "demo-org/demo-app"`.
A bare project name matches nothing.

## Doctor command

`/onedev-doctor` is a user-triggered, read-only end-to-end check that never sends its report to
the model:

```sh
/onedev-doctor              # check the resolved default account
/onedev-doctor work         # check the named account only
/onedev-doctor --json       # structured report on stdout (or written under $XDG_STATE_HOME/pi-onedev/)
/onedev-doctor --help       # usage
```

It inspects the extension and tool registration, configuration and permissions, the UDS daemon
handshake, account sessions and credentials, concurrency and network state, then a read-only
upstream `me` call. Each item is `PASS` / `WARN` / `FAIL` / `NOT_RUN`; totals are `HEALTHY` /
`DEGRADED` / `UNHEALTHY`. It never deletes sockets, edits config or prints tokens.

## Configuration

Config file: `~/.pi/agent/pi-onedev.json` (must be mode `0600`), supporting multiple accounts
and `defaultAccount`. Token resolution order:

| Credential source | When it applies | Notes |
| --- | --- | --- |
| account `token` | the selected account has a token | sent as the HTTP Basic password |
| account `vaultKey` | no token, but a `vaultKey` is set | fetched per call through the vault CLI; never persisted |
| `PI_ONEDEV_TOKEN` | set in the environment | synthesises the `env` account (`PI_ONEDEV_SERVER` optional); an explicit `account` still wins |

Every tool accepts an optional `account` parameter; an unknown account name fails with the list
of known accounts. The config file may also carry a `states` alias table so `targetState` can
accept readable state names.

## Documentation

- [SPEC.md](SPEC.md) — tool-surface contract, semantics and acceptance criteria.
- [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) — wayfinder tracker operations manual.
- [docs/agents/onedev.md](docs/agents/onedev.md) — deep-dive agent operations manual.
- [docs/agents/instance-bootstrap.md](docs/agents/instance-bootstrap.md) — instance provisioning checklist.
- [skills/pi-onedev/SKILL.md](skills/pi-onedev/SKILL.md) — the packaged Pi skill and its references.
- [CONTEXT.md](CONTEXT.md) — the domain vocabulary every page uses.
- [CONTRIBUTING.md](CONTRIBUTING.md) — ground rules, development loop and pull-request expectations.
- [SECURITY.md](SECURITY.md) — how to report vulnerabilities and what is in scope.
- [CHANGELOG.md](CHANGELOG.md) — release history.

## Hard boundaries

- **Structured failures only**: every tool failure is `{status, code, message, hint?}` with one
  of nine codes — `AUTH`, `NOT_FOUND`, `REF_AMBIGUOUS`, `VALIDATION`, `STATE_TRANSITION`,
  `CONFLICT`, `WIRE_HYGIENE`, `UPSTREAM`, `UNKNOWN`.
- **No silent degradation**: a missing instance link spec or a malformed wire body fails loudly
  with a hint instead of falling back to an unfiltered or guessed result.
- **Write gates**: migration defaults to `dryRun:true` and needs an exact `confirm` match to
  apply; terminal state targets are rejected on `update` so `close` stays the only way to close.
- **Idempotent retries**: closing, reopening or updating an issue already in the target state
  returns `{noop: true}` without sending a request.
- **Secrets never leak**: tokens, `Authorization` headers and vault output are masked in every
  error path and in the doctor report.
- **Docs are guarded**: `docs-tool-names` and `doc-action-teaching` guards keep every tool name
  and action shown in the docs aligned with the registered surface.

## License

MIT — see [LICENSE](LICENSE).
