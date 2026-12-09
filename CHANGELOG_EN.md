# Changelog

[简体中文](CHANGELOG.md) | English

Version index:

- [2.0.2](#202) — Lock heartbeat resilience, per-workspace lock isolation, baseFiles frozen snapshot
- [2.0.1](#201) — `dotnet build` support, publish workflow pre-flight checks
- [2.0.0](#200) — engine refactor (Step pipeline + transition-table state machine)

---

## 2.0.2

### Hardening (Steps 1–3)

- **Task-lock heartbeat renewal, UUID anti-misdelete, AbortSignal propagation**: the lock file becomes single-line JSON (`uuid` / `pid` / `createdAt` / `heartbeatAt`) and the heartbeat renews it atomically (temp file + rename); `release()` compares the UUID before deleting (ABA protection); a lost lock notifies the caller through an `AbortSignal`, which terminates the running test child process and converges to `NEED_HUMAN` (#38).
- **Workspace hash in the lock path**: `locks/<taskId>-<workspaceHash>.lock`, eliminating the false-positive concurrency rejection when different workspaces reuse the same taskId; `workspaceHash` normalises the path (absolute + separator + lowercase) so different spellings of the same directory produce the same lock path (#39).
- **baseFiles frozen snapshot plus copy isolation**: the `pipelineState` handed to a Step is a shallow `Object.freeze` snapshot and `baseFiles` is a copy; out-of-bounds assignment throws a `TypeError` (fail-fast), and `.set` / `.delete` on the copy never reach the live state (#40).

### Type hardening (Step 3.5)

- The five array fields of `ReviewState` (`iteratedKeys` / `reviewExcluded` / `truncatedFiles` / `unreviewedFiles` / `lockDigestFiles`) and `PipelineState.finalFiles` are now `readonly string[]`; the duplicate `WriterDelta` definition in `index.ts` is removed and imported from `types.ts` instead (#41).

### Stability fixes

- **The heartbeat now tells a transient I/O conflict apart from real lock loss**: `EPERM` / `EBUSY` / `EACCES` count towards a consecutive-failure tolerance (default limit 3); `ENOENT` / UUID mismatch / parse failure still route to a human immediately; one successful beat clears the counter and records the recovery. This fixes the false "lock lost, human required" verdict on Windows, where AV or the indexer briefly holds a handle and the rename fails (#42).
- **Message when a finished task_id is reused**: after a task reaches a terminal state (`NEED_HUMAN`), re-running the same `task_id` in the same workspace used to return the misleading `pipeline 实现缺陷` and report the actually-available rollback as unavailable. It now says "task X has finished (terminal NEED_HUMAN); use a new task_id or workspace to re-run" and restores `rollback_available` from the persisted rollback point (#45).

### CI

- `actions/checkout` and `actions/setup-node` in the `publish` workflow are upgraded to v7, removing the Node 20 runtime deprecation warning (7a8f5dc).

### Known limitations (disclosed honestly; every item is traceable to a PR)

- **`Object.freeze` coverage**: it only covers the snapshot's outer properties and the `baseFiles` copy; the nested arrays in `finalFiles` / `writerDelta` / `review` are still the same instances as the live state at runtime, and their read-only-ness is enforced by the `readonly` types only (#40 / #41).
- **`workspaceHash` does not call `realpath`**: the production path already forces `fs.realpath` in `prepareWorkspace`; it can only trigger theoretically when calling `apply()` directly and bypassing the plugin with a symlinked path (#39).
- **Three hash inputs use different styles**: state uses the raw `String(workspaceDir)` / backup uses `path.resolve` / lock uses the normalised form (resolve + separator + lowercase). The three are used independently and never compared, so there is no functional impact today; unifying them is deferred to 2.1.0 (#39).
- **Type escape hatch at the assembly point**: `(next as any)[key] = ...` in `index.ts` is a deliberate escape hatch; `readonly` does not constrain the engine's internal assembly, by design (#41).
- **The old lock path is neither read nor cleaned**: `locks/<taskId>.lock` (pre-2.0.2) is no longer read or removed; leftovers block nothing and can be deleted manually (#39).

### Behaviour changes

- A transient I/O conflict in the heartbeat no longer routes to `NEED_HUMAN` immediately: only 3 consecutive failures count as lock loss, and the tolerance window `M × interval` always stays below `ttl` (production: 3 × 2.5min = 7.5min < 10min).
- **Lock concurrency has two layers**: within one Harness process, tasks on the same workspace are **queued** by `workspaceLocks` (no concurrency error); the fail-closed conflict from `locks/<taskId>-<workspaceHash>.lock` only happens **across processes** (two Harness instances, or CLI + UI). Submitting the same workspace + task_id twice in one process makes the second call wait for the first and then return the "finished" message.
- **A terminal task is not re-run**: when `task_id` + workspace is already terminal, no Step executes and the "finished" message is returned directly (previously `pipeline 实现缺陷`).
- 1.x state is incompatible (existing declaration): `WorkflowState.version: 2`, and `load()` throws when `version !== 2`.

### Tests

- 207 regression vectors pass (189 → 207; 18 new: 5 for lock heartbeat / UUID / signal propagation, 4 for per-workspace lock isolation, 5 for the frozen snapshot, 3 for heartbeat resilience, and 1 for terminal recovery).

### Upgrade notes

- Upgrading 2.0.1 → 2.0.2 carries **no state-migration risk** (`version: 2` is unchanged).
- Leftover old lock files block no task; to clean them up, delete the `*.lock` files without a workspace hash under `stateDir/locks/`.
- **Upgrade trap (DSH plugin-manager behavior, not a DACW defect)**: DSH's `remove_bundle` writes `- id: dacw` / `disabled: true` into the profile's `cordis.patch.yml`, and the following `install_bundle` **only replaces the package and does not clear that row**. If the plugin is "installed but not loading" (the `dacw_run` / `dacw_rollback` tools are missing) after an upgrade, delete those two lines or set `disabled: false`, then restart the Harness. That row is maintained by the DSH plugin manager; DACW cannot detect or fix it.

---

## 2.0.1

### Added

- **`dotnet build` support**: `sniffTestCommand` recognises `.sln` / `.csproj` / `.fsproj` / `.vbproj` (`.sln` first; the project file is passed explicitly so `dotnet build` does not fail with an ambiguity error when a directory holds several), the runner whitelist and the Docker default image are updated, and the timeout is widened to 300s to cover the first restore plus build.
- **Publish workflow pre-flight checks**: `workflow_dispatch` requires typing `publish`; `concurrency` serialises runs; a tag push verifies that the tag matches the `package.json` version; build, regression selftest and `npm pack --dry-run` run before publishing; after `npm stage publish` the stage-id and the approve / reject commands are written to the run summary.

### Changed

- **A .NET project gets a compile gate, not a behavioural test**: `.sln` / `.csproj` projects run `dotnet build`, which only proves the code compiles. For those projects `success: true` means "it compiles + the reviewer passed it", not that the mod loads, does not crash, or meets the requirement.
- `engines` now declares the `dsh: ">=0.2.2-rc.5"` compatibility baseline.
- The regression vector count is recorded in the CHANGELOG only; the README and the architecture notes no longer repeat it.

### Fixed

- **`dotnet build` polluting the workspace**: build products are redirected to a one-off temporary directory outside the workspace (command-line global properties `BaseIntermediateOutputPath` / `OutputPath`), so post-test reconciliation no longer flags `bin/` and `obj/` as files created during the test and routes the task to a human. Not injected in container mode, which builds a copy of the workspace.

### Tests

- 189 regression vectors pass; new assertions cover `.sln` / `.csproj` detection, the `dotnet` whitelist, the default image and the redirect arguments.

---

## 2.0.0

### Breaking Changes

- **1.x state is incompatible**: `WorkflowState` is upgraded to `version: 2`. `StateManager.load()` throws when `version !== 2` instead of migrating; state files from old tasks cannot be read, and `dacw_rollback` is unavailable for them. Re-run the task with 2.0.0.
- Internally, the monolithic flow is replaced by `steps/` plus a transition-table state machine; the public `dacw_run` / `dacw_rollback` signatures are unchanged.

### Architecture

- **Unidirectional data flow**: a Step only returns a `StepResult`; the trunk performs `mergeAndRebuild → saveRunning → transition`, and a Step never mutates `ctx.pipelineState`.
- **Table-driven slim trunk**: `STEP_REGISTRY` plus `OK_NEXT` / `ERROR_NEXT` / `BACK_EDGES`; the trunk is 36 lines, and `success` is true only for `HUMAN_GATE + OK`.
- **Layered contracts**: `PipelineState` separates stable fields from `@transient` snapshots; `StepOutput` excludes `success` / `resultMessage`; `feedback` / `diagnostics` are independent `StepResult` channels, and cross-step messages use `StepResult.message`.
- **Strict persistence boundary**: only recovery fields such as `writtenFiles` are persisted; `finalFiles` / `runner` / `sandboxPlan` / `rollbackPointCaptured` / `sandboxDisabledByConsent` / `resultMessage` / `success` and transient snapshots are never written to state.
- **Layered layout**: `core/` (state / lock / runner), `workspace/` (filesystem / rollback / marker), `infra/` (sandbox / secrets), `steps/` (10 Steps + shared); dependencies flow one way, and `steps` never imports `index`.

### Added

- `corruptionFlags`: recomputed on load (invalid `currentState` / `phase` / `foundationAtStart`) and stripped on save; corrupted state goes straight to `NEED_HUMAN`.
- Cross-process lock: `stateDir/locks/{taskId}.lock`, based on `O_EXCL`; concurrent tasks fail closed, and stale locks are covered by a 10-minute TTL.
- Side-channel transition events: `emitTransition` / `EngineOptions.transitionListeners`; listener exceptions are caught and never affect the trunk's success verdict.
- Crash recovery: a leftover state with `phase: 'running'` is marked `crash_during_running` and goes straight to `NEED_HUMAN` without re-running.
- Directory reorganized by responsibility: `core/`, `workspace/`, `infra/`, `steps/`.

### Changed

- `StepResult.message` is now contractual and carries `resultMessage` across steps; `StepOutput` still forbids `success` / `resultMessage`.
- `convertToWorkflowState` persists only `baseFiles → writtenFiles`; runtime fields are never written.
- `p0_type_checks.ts` renamed to `contract_checks.ts`.

### Fixed

- Test command detection: without `package.json`, infer from `test_*.py` / `*_test.py` / `test.js`; when still undetermined, fail closed with a clear error instead of blindly falling back to `npm run test`.

### Tests

- 189 regression vectors pass, covering the transition table, channel isolation, persistence boundaries, Step unit tests, crash recovery and the cross-process lock.
