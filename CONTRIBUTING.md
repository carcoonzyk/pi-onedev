# Contributing to pi-onedev

Thanks for your interest in the project. This page describes the ground rules, the
development loop and the pull-request expectations.

## Ground rules

- **License.** The project is MIT licensed (see [LICENSE](LICENSE)). By submitting a pull
  request you agree that your contribution is licensed under the same terms.
- **Tool surface is single-source.** The registered tools are derived from 25 capability
  slots in `src/tool-surface-map.ts` and exposed through `EXPECTED_ONEDEV_TOOLS` in
  `src/tool-surface.ts`; never hand-write a second list. Registration order in `src/index.ts`
  is part of the contract.
- **Guards stay green.** `docs-tool-names`, `doc-action-teaching`, `dead-tool-teaching` and
  the toolkit guards run as part of `npm test`. A change that weakens an assertion instead of
  fixing the behaviour is rejected.
- **Language.** `README.md` is the English source of truth and `README.zh-CN.md` mirrors it
  section by section: change both in the same pull request. `SPEC.md` and the agent manuals
  under `docs/agents/` are written in Chinese. Domain terms are defined in
  [CONTEXT.md](CONTEXT.md).

## Development environment

- Node.js 22.18 or newer (or 23.6+): the gate's scripts import `.ts` directly through Node's
  native type stripping. CI uses Node 22.
- npm, using the committed lockfile.
- `npm run lint:surface` and the leaf-wording guard read the R1–R4 word rules from a
  `pi-app-drawer` checkout (resolved from `--drawer`, `$PI_APP_DRAWER_ROOT`, a sibling
  directory, `node_modules`, or the user install directory). Without that checkout those
  legs fail closed rather than skipping.

```bash
npm ci
npm run gate      # build → check → check:file-size → lint:surface → test → check:deep → check:version-window → check:version-matrix
```

The parts of the gate can be run on their own:

```bash
npm run build                  # tsc -> dist/
npm run check                  # biome, typecheck, markdown links
npm run check:file-size        # module size budget
npm run lint:surface           # tool-surface ruler
npm test                       # vitest
npm run check:deep             # knip and circular dependencies
npm run check:version-window   # host version window
npm run check:version-matrix   # two-version type matrix and registration probe
```

## Pull requests

- Add or update a test for every behaviour change; make the test fail for the right reason
  before the fix and pass after it.
- Update `README.md` and `README.zh-CN.md` together, and record user-visible changes in
  [CHANGELOG.md](CHANGELOG.md).
- Keep commits focused; describe the observable behaviour change and the test that proves it.
