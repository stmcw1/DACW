# Changelog

## 2.0.0

### Breaking Changes

- **1.x state 不兼容**：`WorkflowState` 升级至 `version: 2`。`StateManager.load()` 遇到 `version !== 2` 直接抛错，不迁移；升级后旧任务的 state 无法读取，`dacw_rollback` 对旧任务不可用。请使用 2.0.0 重新运行任务。
- 引擎内部从单体流程改为 `steps/` + 迁移表状态机；`dacw_run` / `dacw_rollback` 的对外参数签名保持不变。

### Added

- `corruptionFlags`：加载时重新计算（非法 `currentState` / `phase` / `foundationAtStart`），落盘时剔除；损坏状态直接转 `NEED_HUMAN`。
- 跨进程锁：`stateDir/locks/{taskId}.lock`，基于 `O_EXCL`；并发任务 fail-closed，残留锁 10 分钟 TTL 兜底。
- 旁路迁移事件：`emitTransition` / `EngineOptions.transitionListeners`；订阅者异常被捕获，不影响主干 success 判定。
- 崩溃恢复：启动时发现 `phase: 'running'` 的残留 state → 标记 `crash_during_running`，直接转 `NEED_HUMAN`，不重跑。
- 目录按职责域重组：`core/`、`workspace/`、`infra/`、`steps/`。

### Changed

- `StepResult.message` 契约化，接管 `resultMessage` 的跨步传递；`StepOutput` 仍禁止写 `success` / `resultMessage`。
- `convertToWorkflowState` 只持久化 `baseFiles → writtenFiles`，运行时字段不落盘。
- `p0_type_checks.ts` 重命名为 `contract_checks.ts`。

### Fixed

- 测试命令探测：无 `package.json` 时按 `test_*.py` / `*_test.py` / `test.js` 特征推断；仍无法确定时明确 fail-closed，不再盲目回退 `npm run test`。

### Tests

- 189 项回归自测通过，覆盖迁移表、通道隔离、持久化边界、Step 单测、崩溃恢复、跨进程锁。
