# pi-onedev

The OneDev integration for the Pi coding agent: nine tool leaves over the OneDev REST API,
one credential layer, one structured error contract.

## Language

**Tool leaf**:
A registered tool named `onedev_*`; one source file under `src/tools/`. The nine leaves are
the whole public tool surface.
_Avoid_: plugin, action tool

**Capability slot**:
One action or query shape inside a leaf. 25 slots map to the nine leaves in
`src/tool-surface-map.ts`; the map is the single source of the leaf-to-tool decision.
_Avoid_: command, endpoint

**OpBrief**:
The uniform single-operation result `{ref, number, id, state?, title?, urlHint, webUrl,
oneLiner}` returned by writes and single reads so the caller can chain without a follow-up get.
_Avoid_: summary, receipt

**Wayfinder map**:
An issue that tracks a wayfinder effort; its sub-issues are the work items.
_Avoid_: epic (unless the instance uses that type)

**Frontier**:
The ready work set: open, unassigned, leaf, no open blocking dependency, optionally scoped to
a map by `mapRef`. The blocking axis is always on.
_Avoid_: backlog, queue

**Blocking link**:
The directed link spec whose source is the blocker and target is the blocked issue;
only incoming links block.
_Avoid_: dependency, relation

**Map Guard**:
The protection that reopens a parent map when closing its last sub-issues would let the
server workflow cascade-close it.
_Avoid_: parent protection

**Claim**:
A check → set → verify assignment that reports the current holder on contention instead of
overwriting.
_Avoid_: assign, take

**State alias**:
A readable state name in the config `states` table that `targetState` accepts alongside the
server's real state names.
_Avoid_: status label

**Account**:
A named credential entry in `~/.pi/agent/pi-onedev.json` (`token` or `vaultKey`, plus
`server`); `defaultAccount` selects one when a call omits `account`, and `PI_ONEDEV_TOKEN`
synthesises the `env` account.
_Avoid_: profile, login

**Doctor**:
`/onedev-doctor`, the user-triggered, read-only end-to-end health check; it never sends its
report to the model and never changes state.
_Avoid_: diagnostics job, probe
