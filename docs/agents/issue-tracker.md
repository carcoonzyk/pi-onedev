# Issue tracker: OneDev (canonical) — Gitea archived

> **Dual-tracker routing (wayfinder):**
>
> - **Canonical: OneDev** via `pi-onedev` extension (`onedev_*` tools). Server: `https://www.onedev.test`. All new wayfinder maps/tickets live here. `infra` is the canonical project (`"Project" is "infra"`).
> - **Archived: Gitea** — `gitea.test` / `gh` CLI / `pi-gitea-rust` is read-only after migration (see `infra#9` Gitea 转入活跃归档). Do not create new maps there. Gitea reference kept below for historical lookup only.
> - **Agent entrypoint:** `docs/agents/issue-tracker.md` in any repo (this file). `blockingSpecIds`, project path, and operation examples below are authoritative for OneDev. Gitea operations are documented in the archived section at the end.

OneDev issue tracker via `pi-onedev` extension (tools `onedev_*`). Server: `https://www.onedev.test`.

<!-- wayfinder:blocks-spec -->
> Mapping: parent → spec 1 (Sub Issues / Parent Issue), blocks → spec 3 (Blocks N:N; whichever allocated).
blockingSpecIds: [3]
Wayfinder Blocks spec: N:N link spec named "Blocks" (multiple:true). Use for blocking edges; "Related" (spec 2) is for non-blocking associations.
<!-- wayfinder:blocks-spec -->

## Conventions — foolproof

| Topic | OneDev truth | Gotcha | Correct example |
| ------- | -------------- | -------- | ----------------- |
| **Project path** | Flat, full path required for query scoping | A bare name (`"Sub Issues"` criterion with `"Project" is "pi-inject"` matches nothing) | `"Project" is "infra"` or full `trial-import-issue2-r2/carcoonzyk/pi-inject` — always full path, query value must be quoted |
| **cloneUrl from create** | `onedev_projects create` returns `{id, project:{path, ...}, cloneUrl}` (HTTP clone root + path) | Do not construct URL manually — use returned `cloneUrl`/`httpCloneUrl` | `onedev_projects({action:"create", name:"my-proj"})` → use `project.cloneUrl` for `git clone` |
| **Issue refs** | `projectPath#number` or `#number` with scope | Number is per-project, REST uses internal `id` | `infra#42`, `pi-ultra-compact#7` |
| **Batch usage** | Single object vs array both accepted by OneDev fields endpoint where relevant | `Assignees` expects array; single string is coerced | Single: `{"Assignees":["alice"]}`  Array: `{"Assignees":["alice","bob"]}` — always send array for assignees |
| **Links: parent vs blocks vs related** | `specId 1 = Sub Issues / Parent Issue` (hierarchical: source=parent, target=child), `specId 2 = Related` (symmetric non-blocking), `specId 3 = Blocks` (directional incoming-only blocking for wayfinder: source=blocker, target=blocked) | Stock instance only has 1 & 2 — Blocks is provisioned by `scripts/setup-blocks.mjs` | Parent: `onedev_links({action:"add", source:"map#1", target:"ticket#2", specId:1})`  Blocking: `onedev_links({action:"add", source:blockerRef, target:blockedRef, specId:3})`  Related: `specId:2` |

### Project flat path — detail

OneDev projects are flat (no folders). Query scoping uses `"Project" is "<full path>"` — the value must be the full path, slashes encoded as `%2F` on the wire (client does this via `URLSearchParams`). Example: `infra`, `pi-ultra-compact`. Do not use bare repo name fragments.

### cloneUrl from create — detail

```typescript
const created = await onedev_projects({action:"create", name:"wayfinder-demo"});
// created = { id: 55, project: { path:"wayfinder-demo", ... }, cloneUrl: "https://www.onedev.test/wayfinder-demo.git" }
const cloneUrl = created.project.cloneUrl; // use this verbatim for git clone
```

### Batch usage example (single vs array)

Assignees and other multi-value fields distinguish single vs batch by array shape:

```javascript
// single assignee
onedev_assignees({action:"set", ref:"infra#10", users:["alice"]})
// batch assignees
onedev_assignees({action:"set", ref:"infra#11", users:["alice","bob"]})
// issue creation batch: create then link in a second pass (need ids first)
const m = await onedev_issues({action:"create", project:"infra", title:"Map"});
const t1 = await onedev_issues({action:"create", project:"infra", title:"Ticket A"});
await onedev_links({action:"add", source:`infra#${m.number}`, target:`infra#${t1.number}`, specId:1});
```

### Blocks vs Related — guidance

- **Blocks (spec 3, N:N, multiple:true)** — wayfinder blocking edges. Blocking is **directional incoming-only**: an issue is *blocked* (excluded from frontier) only when it is the link's `target` and its `source` neighbor is open (not in any configured terminal state). Graph convention: **blocker 恒置 source，blocked 恒置 target** (`source: blockerRef, target: blockedRef`). Having outgoing blocking edges (being `source`) never blocks this issue from readiness. Use exclusively for dependencies that gate readiness.
- **Related (spec 2, N:N, symmetric)** — non-blocking associations. Visible in UI but ignored by `onedev_ready` blocking filter. Use for "see also" links.
- **Sub Issues / Parent Issue (spec 1, 1:N via opposite)** — hierarchy: source = parent (Sub Issues), target = child (Parent Issue). Use for map→tickets parent edges. Do NOT use for blocking — use Blocks instead.

## Operations (tool surface)

- **List / get projects**: `onedev_projects({action:"list"})`, `onedev_projects({action:"get", ref:"infra"})`
- **Create project**: `onedev_projects({action:"create", name:"...", description:"..."})` — grant group `pi-agents` Code Writer auto.
- **Issues**: `onedev_issues({action:"list", project:"infra", query:'"State" is "Open"'})`, `get/create/update/close/reopen`; update accepts optional `descriptionMode:"append"` to concatenate after the current description (GET-modify-write, not atomic)
- **Close (batch, vNext)**: `onedev_issues({action:"close", refs:["infra#42","infra#43"], comment:"..."})` → `{total,succeeded,failed,results}`（成功项=op brief，失败项={ref,code,message}；部分失败不中断）。Transitions go through POST `/issues/{id}/state-transitions`; idempotent when already in target state (`noop:true`). Targets from config `closedStates`/`reopenState`; a 406 custom-state rejection lists candidate state names in the hint. Reopen stays singular: `onedev_issues({action:"reopen", ref:"infra#42"})`
- **Comments**: `onedev_comments({action:"add", ref:"infra#42", content:"..."})`; read the LATEST N with `{action:"list", ref:"...", order:"desc", limit:5}` (client-side windowing: `order`/`offset`/`totalCount`/`truncated`/`nextOffset` — the server endpoint has no paging params)
- **Assignees / claim**: `onedev_assignees({action:"claim", ref:"infra#42"})` — anti-race: check→set→verify
- **Links**: `onedev_links({action:"add", source:"infra#1", target:"infra#2", specId:3})`, `list`, `remove`
- **Ready (frontier)**: `onedev_ready({mapRef:"infra#84", blockingSpecIds:[3]})` — non-terminal (closedStates) + unassigned + leaf-only + 属于该地图 + no open incoming blockers (directional incoming-only via `blockingSpecIds`: target-side with open source blocker). `mapRef` 走**既有 ref 文法**（`#84` / `infra#84` / `84`），项目取其前缀（`project` 可省；两者都给且不一致会 fail-fast）；省略 `mapRef` 即**纯项目扫描** `onedev_ready({project:"infra"})`。除阻塞过滤外全部下推为**单条 query**（恒 1 请求）；另有可选 `titlePrefix` (`"Title" contains`)、raw `query` 透传与 per-call `closedStates` override
- **Search**: `onedev_search({q:'"State" is "Open" and "Title" contains "fix"', project:"infra"})`

## Wayfinding operations

Used by `/wayfinder`. The **map** is an issue labelled `wayfinder:map`; **tickets** are child issues via `specId 1` (Sub Issues).

- **Map**: `onedev_issues({action:"create", project:"infra", title:"Map: <destination>"})` + label `wayfinder:map` via issue fields.
- **Child ticket**: `onedev_issues({action:"create", project:"infra", title:"Ticket: <question>"})` then `onedev_links({action:"add", source:mapRef, target:ticketRef, specId:1})`. Label `wayfinder:<type>`.
- **Blocking**: `onedev_links({action:"add", source:blockerRef, target:blockedRef, specId:3})` — wayfinder:blocks N:N (directional incoming-only: blocker 恒置 source，blocked 恒置 target). Only incoming open source neighbors block; `onedev_ready` filters by `blockingSpecIds:[3]`.
- **Frontier query**: `onedev_ready({mapRef:"infra#84", blockingSpecIds:[3]})` — 该地图下无阻塞、未指派、无子单的开放子工单（叶子）。
- **Claim**: `onedev_assignees({action:"claim", ref:"infra#N"})`
- **Resolve**: `onedev_comments({action:"add", ref:"...", content:"resolution"})` + `onedev_issues({action:"close", refs:["..."]})` + append pointer to map Decisions-so-far.

## Setup / verification

Provision Blocks spec (idempotent): `node scripts/setup-blocks.mjs` — POSTs `/issue-link-specs {name:"Blocks", multiple:true}` and falls back to DB (`o_linkspec`) on 404; writes `blockingSpecIds` back to this file. Verify: `curl -H "Authorization: Bearer $PI_ONEDEV_TOKEN" https://www.onedev.test/~api/tod/get-valid-issue-links` should include `"Blocks"`.

## Handling multiple specs

Stock OneDev ships `spec 1 = Sub Issues` (parent→child) and `spec 2 = Related` (symmetric). Wayfinder adds `spec 3 = Blocks` (or whichever `id` the DB allocates; script records the real id). Never hard-code `3` — read `blockingSpecIds` from this file.

---

## Gitea (archived) — reference only

> **Status: archived.** Gitea `gitea.test` was the pre-migration tracker. All active wayfinder work is on OneDev (`infra`). Gitea is kept read-only for historical lookup. If you must inspect Gitea, use `gh` CLI; do not create new maps/tickets there.

### Gitea tracker — when to read this

- Repo: `git remote -v` inside a clone infers `<owner>/<repo>` for `gh`.
- Issues & PRs share one number space; resolve `gh pr view 42` vs `gh issue view 42`.

### Gitea conventions (archived)

- **Create**: `gh issue create --title "..." --body "..."` (heredoc for multi-line).
- **Read**: `gh issue view <n> --comments`, labels via `jq`.
- **List**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number,title,body,labels:[.labels[].name]}]'` with `--label`/`--state`.
- **Comment / label / close**: `gh issue comment <n> --body "..."`, `gh issue edit <n> --add-label "..."`, `gh issue close <n> --comment "..."`.

### Gitea wayfinding (archived)

- **Map**: single issue labelled `wayfinder:map` holding Notes/Decisions/Fog. `gh issue create --label wayfinder:map`.
- **Child**: sub-issue via `gh api` sub-issues endpoint; fallback: task list in map body + `Part of #<map>` in child body. Labels `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`); claimed ticket gets assignee.
- **Blocking**: native **issue dependencies** — `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>` where `blocker-db-id` is `gh api repos/<owner>/<repo>/issues/<n> --jq .id` (not `#number`/`node_id`). Live gate: `issue_dependencies_summary.blocked_by` (open blockers only). Fallback: `Blocked by: #<n>` line at child top. Unblocked when all blockers closed.
- **Frontier**: list map's open children (`gh issue list --state open` scoped to sub-issues/task list), drop any with `blocked_by>0` or open `Blocked by` line or assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`.
- **Resolve**: `gh issue comment <n> --body "<answer>"` → `gh issue close <n>` → append pointer to map Decisions-so-far.

### Where this lives

- **Canonical source for Gitea wayfinding**: `supi` reference or historical Gitea clones: `docs/agents/issue-tracker.md` (Gitea section). This OneDev file mirrors it for dual-tracker discoverability.
- **OneDev ↔ Gitea sync**: not bidirectional. OneDev is source of truth post-migration; Gitea docs frozen at migration point except for this archive notice. If Gitea must be updated, apply the same archive banner there and point to OneDev `infra`.

### Tracker choice for agents

```javascript
if (server === "https://www.onedev.test") {
  // use OneDev section above (onedev_*, Blocks spec 3, flat project path)
} else if (server === "https://gitea.test" /* gh CLI */) {
  // use Gitea archived section (gh, dependencies) — read-only
} else {
  // default to OneDev (canonical)
}
```
