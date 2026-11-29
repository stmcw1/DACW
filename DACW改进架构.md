# DACW 2.0.0 架构蓝图（竣工版）

> 本文档已从 v10「施工推演」改写为「现状说明」。
> 2.0.0 的 engine 重构已完成；版本号 / CHANGELOG 位于 `2.0.0-release` 工作区（未提交、未打 tag）。
> 当前基线：`2.0.0` 分支 `4e4b66f`，189 项 selftest 全绿。

## 1. 版本策略（保留）

| 版本 | 性质 | 内容 |
|---|---|---|
| 1.1.1 | patch | 修地基文件回滚残留，保持 1.1.0 兼容 |
| 2.0.0 | major | engine 重构；**不兼容 1.x state** |
| 2.1.0 | minor | MVP-2 从 2.0.0 干净格式起步 |

2.0.0 的核心取舍：先冻结契约，再抽文件层，再抽 Step，最后换表驱动主干；行为在 P2/P3 期间保持不变。

## 2. 2.0.0 已落地架构

### 2.1 分层与目录职责

```text
core/       state_manager.ts  lock.ts  runner.ts
workspace/  workspace_fs.ts   rollback.ts  marker.ts
infra/      sandbox.ts        secrets.ts
steps/      10 个 Step + shared.ts
根目录      index.ts（协调器）  plugin.ts（Host 半边）  types.ts（契约）
            contract_checks.ts（原 p0_type_checks.ts）
```

依赖方向是单向的：

```text
index.ts → core / workspace / infra / steps
steps/*  → core/runner, workspace/*, infra/*, ./shared
core/runner → infra/{sandbox,secrets}
workspace/rollback → core/state_manager, workspace/{marker,workspace_fs}
```

`steps` 不允许 import `index`，`workspace_fs` 不允许 import `rollback`，`marker` 是标记常量的唯一定义源。

### 2.2 契约最终形态

- `State`：11 个状态，**无 `ABORTED`**；用户取消走 `ReasonCode.ABORTED → NEED_HUMAN`。
- `ReasonCode`：18 个原因码，含 `ABORTED` / `FATAL`。
- `PipelineState`：
  - 稳定字段：`baseFiles`（`ReadonlyMap`）、`finalFiles`、`sandboxPlan`、`runner`、`rollbackPointCaptured`、`sandboxDisabledByConsent`、`resultMessage`、`success`。
  - `@transient` 字段：`writerDelta`、`preDigest`、`preProtected`、`postDigest`、`postProtected`、`review`。只在本轮内存中流转，不落盘。
  - **无 `feedback` 字段**。
- `OutputKey = Exclude<keyof PipelineState, 'success' | 'resultMessage'>`；`StepOutput` 是它的 `Partial<Pick<...>>`。
- `StepContext`：`currentState/taskId/workspaceDir/stateManager/sandboxPlan/round/feedback/pipelineState`，再加只读 `host`（chat/log/options/taskPrompt/解析函数等宿主能力）。
- `StepResult`：`output`、`diagnostics?`、`feedback?`、`message?`、`reasonCode`、`success`。
  - `success` 仅 `HUMAN_GATE + OK` 为 `true`；由主干 `assertStepResult` 强制。
  - `feedback` 入参在 `StepContext`，出参在 `StepResult`，对称但不进入 `PipelineState`。
  - `diagnostics` 覆盖写 `WorkflowState.stepDiagnostics`，不进入 `PipelineState`。

### 2.3 单向数据流

```text
Step 执行
  → StepResult（output / diagnostics / feedback / message / reasonCode / success）
  → assertStepResult（success 断言）
  → mergeAndRebuild（output 键校验 + 浅拷贝新 PipelineState）
  → saveRunning(convertToWorkflowState(...))（只持久化 writtenFiles 等）
  → saveTransition(from, reasonCode, to, output)
  → state.currentState = to
  → emitTransition（旁路，失败忽略）
```

核心不变量：**Step 不修改 `ctx.pipelineState`**；所有中间态通过 `output` 返回，主干重建新对象。

### 2.4 表驱动瘦主干

`runStateMachine` 主干 36 行，只做「取 Step → 断言 → 合并 → 持久化 → 迁移」：

- `STEP_REGISTRY`：10 个状态项；`INIT` 内联，`GENERATE` 组合 `generate` + `secret_scan`。
- 迁移表 `OK_NEXT` / `ERROR_NEXT` / `BACK_EDGES`（OK / 回边 / 终态 / 通配）：
  - 推进：`INIT → SANDBOX_CHECK → CAPTURE_ROLLBACK → GENERATE → MERGE → PRE_TEST_SNAPSHOT → TEST → RECONCILE → REVIEW → HUMAN_GATE → NEED_HUMAN`。
  - 回边（受 `rewriteCount` 限流）：`GENERATE`（WRITER_FAILED/PARSE_FAILED/SECRET_HIT）、`TEST`（TEST_FAILED）、`REVIEW`（REVIEWER_FAILED/REJECTED）→ `GENERATE`。
  - 终态：`SANDBOX_BLOCKED`、`ROLLBACK_CAPTURE_FAILED`、`SNAPSHOT_FAILED`、`RECONCILE_FAILED`、`REVIEW_INCOMPLETE/ZERO_REVIEW/REVIEW_READ_FAILED/SUSPICIOUS_SIGNAL`、`REVALIDATION_FAILED`。
  - 通配：任意 Step 遇 `FATAL` / `ABORTED` → `NEED_HUMAN`。
  - 表外组合 → `IllegalTransitionError`。
- `rewriteCount`：首次进入 GENERATE 不计数；回边第 `maxRounds-1` 次后强制 `NEED_HUMAN`，写 `resultMessage`。
- `corruptionFlags`：非空时直接 `NEED_HUMAN`，不执行 Step。
- 未预期异常统一 catch：写 FATAL/`NEED_HUMAN`，`resultMessage` 写明异常描述。

### 2.5 持久化边界

- `WorkflowState.version: 2`；`load()` 遇 `version !== 2` 直接抛错，不迁移。
- checksum 覆盖全部持久化字段；`corruptionFlags` 是 `@transient`，`update/saveRunning` 时剔除。
- `convertToWorkflowState` **只映射** `baseFiles → writtenFiles`（经 `buildManifest`）。
- 以下运行时字段**一律不落盘**：`finalFiles`、`runner`、`sandboxPlan`、`rollbackPointCaptured`、`sandboxDisabledByConsent`、`resultMessage`、`success`；`writerDelta` / 快照 / review 明细同样不落盘。
- 状态文件：`state_<taskId>_<workspaceHash>.json`；备份在 `backup/`；锁在 `locks/`。

### 2.6 并发、事件与恢复

- **跨进程锁**：`TaskLock`，路径 `stateDir/locks/{sanitizedTaskId}.lock`，`fs.openSync(..., 'wx')`；已存在且未过期 → fail-closed。`runStateMachine` 的 `finally` 释放。
- **TTL 兜底**：锁 mtime 超过 10 分钟视为残留，允许覆盖。
- **旁路事件**：`emitTransition({from, event, to}, listeners)`；每个 listener 单独 try/catch，异常不影响主干 success。
- **崩溃恢复**：启动时 `load()` 已有 state；若 `phase === 'running'`，追加 `corruptionFlags: ['crash_during_running']`，直接转 `NEED_HUMAN`，不重跑。
- 进程内仍保留按 workspace 的串行锁；与跨进程 `TaskLock` 两层并存。

### 2.7 测试与验收

- **189 项** selftest：迁移表、非法迁移、回边上限、success 断言、output 禁写键、feedback/diagnostics 通道、持久化边界、Step 单测、崩溃恢复、真实子进程锁、TTL 锁。
- 构建：`node build.mjs` 生成 22 个模块，`dist/{core,workspace,infra,steps}/` 子目录。
- 导出面：`dist/index.js` 24 个 Key（P5 的 `emitTransition` 加入后；P3 的 23 个为历史快照）。

## 3. 计划外架构升级（v10 未写）

### 3.1 目录重构（core / workspace / infra）

v10 只规划了根目录文件 + `steps/`；实际按职责域进一步拆为：

- `core/`：状态、锁、运行机——与「任务生命周期」强相关。
- `workspace/`：文件系统安全、回滚、标记——与「工作区内容」强相关。
- `infra/`：沙箱、秘密检测——外部环境/安全基础设施。

收益：依赖方向单一，`workspace_fs → rollback` 的反向依赖被结构禁止；`steps` 只依赖被允许的层。

### 3.2 `StepResult.message` 取代 `resultMessage` 跨步传递

- `OutputKey` 明确排除 `resultMessage`；`mergeAndRebuild` 无条件拒绝 output 中的 `resultMessage`。
- 成功消息、失败说明通过 `StepResult.message`（StepResult 的平级字段）传给主干，由 `regulateNext` 写入 `pipeline.resultMessage`。
- 这是 v10 §3.2「HUMAN_GATE 可在 output 写 resultMessage」与 P3「output 严禁 resultMessage」冲突后的代码优先决定；注释保留在 `index.ts`。

### 3.3 真实多进程锁测试

v10 只写「两进程并发一方 fail-closed」，未规定测试方式。selftest 现在：

- 父进程持有 `TaskLock`；
- `node --input-type=module -e "import ..."` 起子进程尝试获取同一锁；
- 子进程输出 `FAILED:...并发冲突`，证明不是同进程模拟。

### 3.4 崩溃恢复的 `crash_during_running`

v10 P4 要求 `phase: 'running'` 重启转 `NEED_HUMAN`，但未写识别位置。实现选择在 `runWorkflow` 启动时 `load()` 已有 state 并追加 `corruptionFlags`，由主干统一处理；新增 state 不受影响。

### 3.5 其他计划外

- `p0_type_checks.ts` 重命名为 `contract_checks.ts`，并纳入构建与 tsconfig。
- 导出面从 15 增至 24：3 个错误类 + `mergeAndRebuild/nextStateFor/convertToWorkflowState/assertStepResult/runStateMachine/emitTransition`，供验收测试直接断言（additive）。

## 4. 已知妥协

| 项 | 妥协 | 影响 |
|---|---|---|
| 1.x state | `version !== 2` 直接抛错，不迁移 | 旧任务无法回滚，必须用 2.0.0 重跑；发布文案需显式声明 |
| feedback 单源 | `PipelineState` 无 feedback；只走 StepContext/StepResult | 跨步反馈不能塞进 pipeline |
| `resultMessage` 输出禁写 | output 中永远禁止 `success`/`resultMessage` | HUMAN_GATE 也只能通过 `StepResult.message` |
| merge 失败 | 直接抛错走 FATAL，不回边重写 | 保持既有行为 |
| 锁残留 | 进程强杀/`unlink` 失败会留下锁文件 | 依赖 10 分钟 TTL 覆盖；期间同任务会 fail-closed |
| 锁路径不含 workspace hash | 路径为 `{sanitizedTaskId}.lock` | 同 stateDir 下不同工作区复用同名 taskId 会误判并发 |
| 对象只读 | `mergeAndRebuild` 只做浅拷贝；无 lint 规则 | `runner`/`baseFiles` 内部状态无自动拦截；测试只能断言顶层重建 |
| Step 注册表私有 | `STEP_REGISTRY` 未导出，`runStateMachine` 不可注入 mock | 迁移表通过 `nextStateFor` 全量断言 + 单 Step 单测覆盖，非「Mock 全部 Step 跑循环」 |
| SNAPSHOT_FAILED | 两条子因现在写 `diagnostics.detail` 区分 | 已从妥协转为实现 |
| 事件订阅者 | 每个 listener 异常被吞掉 | 旁路失败不会反馈给宿主 |

## 5. 明确不做 / 延后

| 项 | 原因 |
|---|---|
| 完整事件驱动主流程 | 与 fail-closed、确定性审计冲突 |
| `phase: 'running'` 自动重跑 | 非幂等 Step 会半应用叠加 |
| 任务级快照配置 | 属于 ROADMAP §4 |
| 对账规则重构 | 独立模块，可并行 |
| sandbox 决策与执行分离 | 与状态机正交 |
| 已有项目复用工作区 | ROADMAP §4b |
| 1.x → 2.x state 迁移 | 2.0.0 明确不兼容 |
| ESLint/对象只读 lint | 当前无 lint 工具链；只保留运行时浅拷贝断言 |

## 6. 2.0.0 执行历史

| 阶段 | 产出 | 合入 |
|---|---|---|
| 1.1.1 | 地基文件回滚修复 | #16 |
| P0 | `types.ts` 契约 + tsc 验证 | #22（含后续 #23 补 TypeScript 锁定） |
| P1 | `state_manager.ts` version 2 / corruptionFlags | #24 |
| P2a | `workspace_fs/rollback/marker` 抽离 | #25 |
| P2b | 10 个 Step + 子目录构建 | #26 |
| P3 | 迁移表 + 瘦主干 + 不可变收网 | #27 |
| P4 | 边界测试 + 崩溃恢复 | #28 |
| P5 | 旁路事件 + 跨进程锁 | #29 |
| 结构 | `core/workspace/infra` 重组 | #30 |

2.0.0 版本号、README/EN 测试数、`CHANGELOG.md` 在 `2.0.0-release` 工作区准备中；尚未提交、未打 `v2.0.0` tag。

## 7. 写给下一任

- 当前 **189 项 selftest 全绿**；改动主干前先跑：

  ```bash
  npx tsc --noEmit -p .
  node build.mjs
  node selftest.mjs
  ```

- 不要破坏这些不变量：工作区 === 基线合并集；越权/地基删除拦截；测试先于审查；审查对象 === 最终交付物；所有终止收敛到 `NEED_HUMAN`；`success` 仅 HUMAN_GATE+OK。
- `PipelineState` 的 transient 字段不要落盘；`Step` 不修改 `ctx.pipelineState`；`steps` 不 import `index`。
- 1.x state 不兼容是既定策略，不要为旧任务加迁移旁路。
- 发布前 checklist：版本号、README/EN 测试数与 breaking 说明、`CHANGELOG.md`、`v2.0.0` tag、release 正文中的「旧任务无法回滚」。
