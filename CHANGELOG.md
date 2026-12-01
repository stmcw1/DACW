# 变更日志

[English](CHANGELOG_EN.md) | 简体中文

版本索引：

- [2.0.1](#201) — `dotnet build` 支持、发布工作流前置校验
- [2.0.0](#200) — engine 重构（Step 流水线 + 迁移表状态机）

---

## 2.0.1

### 新增

- **`dotnet build` 支持**：`sniffTestCommand` 识别 `.sln` / `.csproj` / `.fsproj` / `.vbproj`（`.sln` 优先；显式传工程文件，避免同目录多工程时 `dotnet build` 因歧义报错）；运行机白名单与 Docker 默认镜像同步补齐；超时放宽到 300s，覆盖首次还原与编译。
- **发布工作流前置校验**：`workflow_dispatch` 需输入 `publish` 才继续；`concurrency` 串行化防并发发布；打 tag 时校验 tag 与 `package.json` 版本一致；发布前执行构建、回归自测与 `npm pack --dry-run`；`npm stage publish` 后把 stage-id 与 approve / reject 命令写入 run summary。

### 变更

- **`.NET` 工程是编译门禁，不是行为测试**：`.sln` / `.csproj` 项目执行 `dotnet build`，只验证语法、类型、引用与目标框架；对这类工程 `success: true` 仅表示「能编译 + 审查 PASS」，不代表模组能加载、不崩溃或符合需求。
- `engines` 增加 `dsh: ">=0.2.2-rc.5"` 兼容基线。
- 回归自测数目只在 CHANGELOG 记录，README 与架构文档不再重复。

### 修复

- **`dotnet build` 产物污染工作区**：构建产物重定向到工作区外的一次性临时目录（命令行全局属性 `BaseIntermediateOutputPath` / `OutputPath`），避免测试后对账把 `bin/`、`obj/` 判成「测试期新增文件」而转人工；容器模式不注入（编译的是工作区副本）。

### 测试

- 189 项回归自测通过；新增 `.sln` / `.csproj` 探测、`dotnet` 白名单、默认镜像与产物重定向参数的断言。

---

## 2.0.0

### 破坏性变更

- **1.x state 不兼容**：`WorkflowState` 升级至 `version: 2`。`StateManager.load()` 遇到 `version !== 2` 直接抛错，不迁移；升级后旧任务的 state 无法读取，`dacw_rollback` 对旧任务不可用。请使用 2.0.0 重新运行任务。
- 引擎内部从单体流程改为 `steps/` + 迁移表状态机；`dacw_run` / `dacw_rollback` 的对外参数签名保持不变。

### 架构要点

- **单向数据流**：Step 只返回 `StepResult`；主干统一执行 `mergeAndRebuild → saveRunning → transition`，Step 不修改 `ctx.pipelineState`。
- **表驱动瘦主干**：`STEP_REGISTRY` + `OK_NEXT` / `ERROR_NEXT` / `BACK_EDGES`；主干 36 行，`success` 仅 `HUMAN_GATE + OK`。
- **契约分层**：`PipelineState` 区分稳定字段与 `@transient` 快照；`StepOutput` 排除 `success` / `resultMessage`；`feedback` / `diagnostics` 是 `StepResult` 的独立通道，跨步消息走 `StepResult.message`。
- **严格持久化边界**：只持久化 `writtenFiles` 等恢复字段；`finalFiles` / `runner` / `sandboxPlan` / `rollbackPointCaptured` / `sandboxDisabledByConsent` / `resultMessage` / `success` 与 transient 快照不落盘。
- **分层目录**：`core/`（状态 / 锁 / 运行机）、`workspace/`（文件系统 / 回滚 / 标记）、`infra/`（沙箱 / 秘密检测）、`steps/`（10 Step + shared）；依赖方向单向，`steps` 不 import `index`。

> 完整设计说明见 [docs/DACW改进架构.md](docs/DACW改进架构.md)（中文）。

### 新增

- `corruptionFlags`：加载时重新计算（非法 `currentState` / `phase` / `foundationAtStart`），落盘时剔除；损坏状态直接转 `NEED_HUMAN`。
- 跨进程锁：`stateDir/locks/{taskId}.lock`，基于 `O_EXCL`；并发任务 fail-closed，残留锁 10 分钟 TTL 兜底。
- 旁路迁移事件：`emitTransition` / `EngineOptions.transitionListeners`；订阅者异常被捕获，不影响主干 success 判定。
- 崩溃恢复：启动时发现 `phase: 'running'` 的残留 state → 标记 `crash_during_running`，直接转 `NEED_HUMAN`，不重跑。
- 目录按职责域重组：`core/`、`workspace/`、`infra/`、`steps/`。

### 变更

- `StepResult.message` 契约化，接管 `resultMessage` 的跨步传递；`StepOutput` 仍禁止写 `success` / `resultMessage`。
- `convertToWorkflowState` 只持久化 `baseFiles → writtenFiles`，运行时字段不落盘。
- `p0_type_checks.ts` 重命名为 `contract_checks.ts`。

### 修复

- 测试命令探测：无 `package.json` 时按 `test_*.py` / `*_test.py` / `test.js` 特征推断；仍无法确定时明确 fail-closed，不再盲目回退 `npm run test`。

### 测试

- 189 项回归自测通过，覆盖迁移表、通道隔离、持久化边界、Step 单测、崩溃恢复、跨进程锁。
