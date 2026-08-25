---
name: pi-onedev
description: OneDev integration for Pi — projects, issues, links, builds, and wayfinder frontier gating with Blocks spec.
---

# pi-onedev — OneDev REST integration

System prompt is <200 tokens — heavy docs below are lazy-loaded. Read `docs/agents/issue-tracker.md` for the canonical shapes.

## Quick tool surface

`onedev_context` (whoami/health/config), `onedev_projects` (list/get/create), `onedev_issues` (list/get/create/update/close/reopen), `onedev_comments` (add/list), `onedev_assignees` (get/set/clear/claim), `onedev_links` (add/list/remove), `onedev_pulls` (list/get), `onedev_builds` (list/get/logs), `onedev_search` (query), `onedev_ready` (frontier).

## Foolproof table — OneDev quirks that break naive calls

| Topic | Truth | Gotcha | Correct |
| ------- | ------- | -------- | --------- |
| **Flat path** | Full path required in `"Project" is "<path>"` criterion | Name fragment matches nothing | `"Project" is "infra"` not `"Project" is "pi-inject"` — always full path, quote, `%2F` encoded |
| **cloneUrl from create** | `onedev_projects create` returns `project.cloneUrl` | Hand-building URL skips clone roots | Use returned `project.cloneUrl` verbatim |
| **Batch single vs array** | Multi-value fields expect arrays | Single string coerced silently | `users:["alice"]` vs `users:["alice","bob"]`; create tickets then wire links in second pass |
| **Blocks vs Related** | spec1=Sub Issues (parent), spec2=Related (non-blocking), spec3=Blocks (N:N blocking) | Stock has only 1&2 — run `scripts/setup-blocks.mjs` to provision Blocks | Parent `specId:1`, Blocking `specId:3`, Related `specId:2`; frontier: `blockingSpecIds:[3]` |

### Batch example

```javascript
// Assignees — single vs batch is array length
await onedev_assignees({action:"set", ref:"infra#10", users:["alice"]});
await onedev_assignees({action:"set", ref:"infra#11", users:["alice","bob"]});
// Tickets — create then wire (second pass)
const m = await onedev_issues({action:"create", project:"infra", title:"Map"});
const a = await onedev_issues({action:"create", project:"infra", title:"A"});
await onedev_links({action:"add", source:`infra#${m.number}`, target:`infra#${a.number}`, specId:1});
// Blocking vs non-blocking
await onedev_links({action:"add", source:"infra#2", target:"infra#3", specId:3}); // Blocks
await onedev_links({action:"add", source:"infra#4", target:"infra#5", specId:2}); // Related
```

### Close is batch + state transitions (vNext)

`close` takes `refs:string[]` (breaking) and returns `{total, succeeded, failed, results}` — success items are op briefs, failure items `{ref, code?, message}`; partial failure never aborts the rest. close/reopen ride POST `/issues/{id}/state-transitions {state, fields:{}, comment}` with client-side idempotent noop; targets come from config `closedStates`/`reopenState`, and a 406 rejection lists candidate state names in the error hint.

```javascript
await onedev_issues({action:"close", refs:["infra#10","infra#11"], comment:"done"});
await onedev_issues({action:"reopen", ref:"infra#10"});
```

### Blocks provisioning

Stock OneDev ships `spec 1 = Sub Issues` and `spec 2 = Related`. Wayfinder needs `spec 3 = Blocks` (`multiple:true` N:N). Script `scripts/setup-blocks.mjs` is idempotent:

- Tries `POST /issue-link-specs {name:"Blocks", multiple:true}`.
- On 404 (OneDev 16.x has no REST for link specs) falls back to `INSERT INTO o_linkspec` via `podman exec pgvector17 psql`.
- Writes `blockingSpecIds` to `docs/agents/issue-tracker.md`. Mapping: parent → spec 1, blocks → spec 3 (or whichever id allocated — never hard-code).

Verify: `curl -H "Authorization: Bearer $PI_ONEDEV_TOKEN" https://www.onedev.test/~api/tod/get-valid-issue-links` should list `"Blocks"`. `onedev_ready` uses `blockingSpecIds:[3]` symmetrically — open neighbor on either side blocks.

See `docs/agents/issue-tracker.md` Wayfinding operations for map/ticket/blocking/frontier/claim/resolve shapes.
