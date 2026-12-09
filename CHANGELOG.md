# 变更日志

[English](CHANGELOG_EN.md) | 简体中文

版本索引：

- [2.0.2](#202) — 锁心跳韧性、锁按 workspace 隔离、baseFiles 冻结快照
- [2.0.1](#201) — `dotnet build` 支持、发布工作流前置校验
- [2.0.0](#200) — engine 重构（Step 流水线 + 迁移表状态机）

---

## 2.0.2

### 底层加固（Step 1–3）

- **任务锁心跳续期、UUID 防误删、AbortSignal 穿透**：锁文件改为单行 JSON（`uuid` / `pid` / `createdAt` / `heartbeatAt`），心跳用「临时文件 + rename」原子续期；`release()` 先比对 UUID 再删除（防 ABA 误删）；锁丢失经 `AbortSignal` 通知外层，终止在跑的测试子进程并收敛到 `NEED_HUMAN`（#38）。
- **锁路径加 workspace 哈希**：`locks/<taskId>-<workspaceHash>.lock`，消除「不同工作区复用同名 taskId → 误判并发」的假阳性拒绝；`workspaceHash` 归一化（绝对化 + 分隔符统一 + 小写），同一目录的不同写法得到同一锁路径（#39）。
- **baseFiles 冻结快照 + 副本隔离**：交给 Step 的 `pipelineState` 是 `Object.freeze` 的浅快照，`baseFiles` 为副本；越界赋值抛 `TypeError`（fail-fast），对副本的 `.set` / `.delete` 不落入主状态（#40）。

### 类型强化（Step 3.5）

- `ReviewState` 的 5 个数组字段（`iteratedKeys` / `reviewExcluded` / `truncatedFiles` / `unreviewedFiles` / `lockDigestFiles`）与 `PipelineState.finalFiles` 只读化（`readonly string[]`）；清理 `index.ts` 中重复的 `WriterDelta` 定义，统一从 `types.ts` 引入（#41）。

### 稳定性修复

- **心跳区分瞬时 IO 冲突与真丢失**：`EPERM` / `EBUSY` / `EACCES` 计入「连续失败」容忍（默认上限 3）；`ENOENT` / uuid 不匹配 / parse 失败仍立即转人工；成功一次即清零并记录恢复。修复 Windows 下 AV / 索引器持句柄导致 rename 瞬时失败 → 误报「锁丢失、需人工介入」的问题（#42）。
- **终态复用 task_id 的返回文案**：任务进入终态（`NEED_HUMAN`）后，用同一 `task_id` + 同一 workspace 重跑，原先返回误导性的 `pipeline 实现缺陷`，并把实际可用的回滚报成「不可用」。现改为明确提示「任务 X 已结束（终态 NEED_HUMAN），如需重跑请使用新的 task_id 或 workspace」，并按持久化的回滚点恢复 `rollback_available`（#45）。

### CI

- `publish` workflow 的 `actions/checkout` 与 `actions/setup-node` 升级到 v7，消除 Node 20 运行时弃用告警（7a8f5dc）。

### 已知限制（诚实披露，均有 PR 留痕）

- **`Object.freeze` 覆盖面**：只覆盖快照外层属性 + `baseFiles` 副本；`finalFiles` / `writerDelta` / `review` 的嵌套数组运行时仍与主状态同实例，只读性由类型层 `readonly` 约束（#40 / #41）。
- **`workspaceHash` 不做 `realpath`**：生产路径经 `prepareWorkspace` 已强制 `fs.realpath`；仅「绕过插件直调 `apply()` + 传入符号链接路径」时理论可触发（#39）。
- **三处哈希输入风格不统一**：state 用 `String(workspaceDir)` 原值 / backup 用 `path.resolve` / lock 用归一化（resolve + 分隔符 + 小写）。三者独立使用、互不比对，当前无功能影响，统一延后至 2.1.0（#39）。
- **装配点类型逃逸**：`index.ts` 的 `(next as any)[key] = ...` 为刻意逃逸，`readonly` 不约束引擎内部装配，符合设计（#41）。
- **旧锁路径不读不清理**：`locks/<taskId>.lock`（2.0.2 之前）不再被读取或清理，残留不阻塞任何任务，可手动删除（#39）。

### 行为变化

- 心跳遇到瞬时 IO 冲突不再立即转 `NEED_HUMAN`：连续 3 次失败才判丢失，容忍窗口 `M × interval` 恒小于 `ttl`（生产 3 × 2.5min = 7.5min < 10min）。
- **锁的并发语义分两层**：同一 Harness 进程内，同 workspace 的任务经 `workspaceLocks` **串行排队**（不会报并发冲突）；`locks/<taskId>-<workspaceHash>.lock` 的 fail-closed 冲突只发生在**跨进程**（两个 Harness 实例、或 CLI + UI）。单进程内同 workspace 同 taskId 重复提交时，第二次会等第一次结束后命中终态，返回「已结束」提示。
- **终态不再重跑**：`task_id` + workspace 已处于终态时，不执行任何 Step，直接返回「已结束」提示（此前返回 `pipeline 实现缺陷`）。
- 1.x state 不兼容（既有声明）：`WorkflowState.version: 2`，`load()` 遇到 `version !== 2` 直接抛错。

### 测试

- 207 项回归自测通过（189 → 207，新增 18 项：锁心跳 / UUID / 信号穿透 5、workspace 锁隔离 4、冻结快照 5、心跳韧性 3、终态恢复 1）。

### 升级提示

- 2.0.1 → 2.0.2 **无 state 迁移风险**（`version: 2` 不变）。
- 旧锁文件残留不阻塞任何任务；如需清理，删除 `stateDir/locks/` 下不带 workspace 哈希的 `*.lock` 即可。
- **升级陷阱（DSH 插件管理器行为，非 DACW 缺陷）**：DSH 的 `remove_bundle` 会在 profile 的 `cordis.patch.yml` 写入 `- id: dacw` / `disabled: true`，随后的 `install_bundle` **只替换包、不会清除这一行**。若升级后插件「已安装但不加载」（`dacw_run` / `dacw_rollback` 工具未注册），删除这两行或改为 `disabled: false`，再重启 Harness。该行由 DSH 插件管理器维护，DACW 侧无法探测或修正。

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
