# Changelog

[简体中文](CHANGELOG.md) | English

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

> Full design notes: [docs/DACW改进架构.md](docs/DACW改进架构.md) (Chinese).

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
