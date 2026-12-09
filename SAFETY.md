# 安全声明

[English](SAFETY_EN.md) | 简体中文

## 实验性状态

DACW 是实验性开发者预览插件，未经安全审计，不得用于生产环境。它会执行模型生成的代码与命令（npm / pytest / cargo / go / node test.js 等）；错误的模型输出、缺陷、配置错误或恶意输入可能损坏宿主、泄露数据或造成其他非预期影响。

## 执行顺序与审查的局限（重要）

DACW 的执行顺序（2.0.0 由 10 Step 状态机编排）是「写手产出变更 → 合并/回滚点 → 测试前快照 → 运行机测试 → 对账 → 审查 → 人工闸门」：

- **测试在所有审查之前执行**。审查者（无论是模型还是人工）看到的代码都已经被执行过一次；审查是侦探性控制（发现已发生的问题），**不是预防性控制**（阻止执行）。
- **子代理工具隔离不是代码执行的安全边界**。它只约束写手/审查者子代理能否调用宿主工具，不约束运行机执行的测试子进程。
- 写手可以直接修改 `package.json` 的 `scripts` 字段（`test`/`pretest`/`posttest` 等），测试命令会执行其中的任意命令；测试代码本身也由写手产出。因此**不能把"审查者先看过"当作代码执行的安全保证**。
- **.NET 工程走的是编译门禁，不是行为测试**：`.sln` / `.csproj` 项目执行 `dotnet build`，它只验证语法、类型、引用与目标框架能否编译，不执行模组逻辑。对 .NET 工程而言"测试通过"只等于"能编译"，不能证明模组能加载、不崩溃或符合需求。

## 2.0.0 engine 状态与并发边界

- **状态机 / Step 流水线**：主流程由 10 个 Step + 迁移表驱动。`StepResult.success` 仅当 `HUMAN_GATE + OK` 为 true；其余迁移一律 false。`output` 中禁止写 `success` / `resultMessage`，跨步消息走 `StepResult.message`。
- **state version 2**：`WorkflowState.version: 2`。`load()` 遇到 1.x state（version ≠ 2）直接报错，不迁移；旧任务无法回滚，必须用 2.0.0 重新运行。
- **损坏与崩溃恢复**：`corruptionFlags` 非空、或启动时发现 `phase: 'running'` 的残留 state，直接转 `NEED_HUMAN`，不重跑任何 Step。
- **持久化边界**：只持久化 `writtenFiles` 等恢复所需字段；`finalFiles` / `runner` / `sandboxPlan` / `rollbackPointCaptured` / `sandboxDisabledByConsent` / `resultMessage` / `success` 与 transient 快照字段不落盘。
- **跨进程锁**：`stateDir/locks/<taskId>-<workspaceHash>.lock`，单行 JSON（`uuid` / `pid` / `createdAt` / `heartbeatAt`），以 `fs.openSync(..., 'wx')`（`O_EXCL`）获取；冲突 fail-closed。持有期间每 `ttl/4` 心跳一次（临时文件 + rename 原子续期）；`release()` 先比对 UUID 再删除（防误删他人锁）。仅当 `now - heartbeatAt > ttl`（默认 10 分钟）才视为残留，以 rename 摘除后重试。
- **锁语义分层**：同一 Harness 进程内，同 workspace 的任务经 `workspaceLocks` 串行排队，不报并发冲突；fail-closed 冲突只发生在跨进程（两个 Harness 实例 / CLI + UI）。锁路径含 workspace 哈希，不同工作区复用同名 taskId 互不阻塞。
- **心跳误判容忍**：瞬时 IO 冲突（`EPERM` / `EBUSY` / `EACCES`）计入连续失败，默认 3 次才判锁丢失；`ENOENT` / uuid 不匹配 / 解析失败仍立即 fail-closed。锁丢失经 `AbortSignal` 终止在跑的测试子进程并转人工。
- **旁路事件**：`emitTransition` 的订阅者异常被捕获并忽略，不参与 success / resultMessage 判定。
- **测试命令探测 fail-closed**：运行机按 `package.json` / 项目标记 / `test_*.py` / `*_test.py` / `test.js` / `.sln`·`.csproj` 选择命令；无法确定时返回 `TEST_FAILED` 并给出明确提示，不回退 `npm run test`。

## 测试后对账（审查对象 === 最终交付物）

测试命令执行的是写手产出的代码，它完全可以在测试期间改写工作区：新建文件、删除文件、篡改已生成文件的内容（例如在测试脚本里 `fs.writeFileSync('unreviewed.js', ...)`，或向交付文件追写代码）。如果审查只看"写手声明的基线清单"，这些测试期变更就会绕过审查进入最终交付。

因此 DACW 在测试通过后、审查开始前强制对账：

- 测试前对工作区做一次 SHA256 快照：期望状态 = 写手基线 ∪ 测试前已存在的地基文件（package.json 等）；基线部分必须与落盘内容逐字节一致，否则直接转人工；
- 测试通过后重新递归枚举工作区并计算 SHA256，与快照逐文件比对；
- 出现任何新增（+）、删除（-）、内容变更（~）→ 立即转人工（`success: false`），不进入审查阶段；
- 对账通过后，审查输入与结果 `files` 清单都只来自对账后的最终清单，且审查读取的是磁盘当前内容。

忽略只在**根目录**生效：根级 `.dacw-workspace` 是 DACW 自己的标记文件，无内容风险；根级 `.git` / `node_modules` 不做「无害忽略」，而是记录「存在性 + 顶层条目列表 + SHA256 摘要」指纹——测试期增删其顶层条目或创建/删除整个目录都会转人工；子目录里的同名条目（如 `nested/node_modules/payload.js`）**不忽略**，正常纳入对账与审查，否则测试可以在嵌套目录里投放文件绕过对账。除此之外的一切都必须能解释为"基线声明或测试前已存在"，多一个文件也算差异。枚举失败的方向同样 fail-closed：遇到符号链接或非普通文件直接抛错转人工。

审查结束、返回 success 前再执行一次最终一致性断言：`postDigest`、`finalFiles`、审查循环实际遍历的键集三者必须一致，且再次枚举（文件 + 受保护目录指纹）必须与对账结果完全一致；任一不等（包括审查输入因字符上限被截断、审查期间工作区被改动）→ `success: false` 转人工，绝不放行 success:true。

**审查完整性同样 fail-closed**：审查输入被字符上限截断（单文件或总输入）时，`reviewTruncated` 为真；锁文件只送 SHA256 摘要时，视为未送语义审查（`reviewPartial` 为真，完整性由测试前后 SHA256 对账保证）。默认配置下这两类路径一律禁止 PASS——`success` 恒为 false 并转人工，说明会列出未送审文件、单文件截断位置与总输入上限。唯一逃生门是显式配置 `allowTruncatedReview: true`：此时可放行 success:true，但 message 标注【安全降级】、files 标注未送审项、日志 warn——**这是降低安全保证的显式选择**，默认关闭。

**敏感文件默认不送模型审查**：按文件名识别的敏感文件（`.env` / `.env.*` / `*.pem` / `*.key` / `*.p12` / `*.pfx` / `id_rsa*` / `credentials*` / `secrets*` / `.npmrc` / `.netrc` 等）内容不进入审查输入（不发给模型），但文件仍正常交付并保留在 `files` 清单中；`message` 会列出被排除文件，合入前必须人工审阅。一致性断言按 `iteratedKeys ∪ reviewExcluded === postDigest.keys()` 校验覆盖完整性。**零送审不放行**：若全部交付文件都被敏感排除（`iteratedKeys.length === 0`），工作流直接 `success:false`、转人工（message 明确「本次无任何文件送模型审查，全部需人工确认」）。被排除清单同时写入状态文件 `reviewExcluded` 字段供审计追溯。

差异直接转人工而不是打回重写，原因有三：测试期变更不是写手的产出，写手既看不到也无法解释它；这通常是测试侧注入/篡改或测试设计有问题的信号，需要人工判断现场；打回重写会让下一轮覆盖掉现场证据。

## 沙箱（测试执行位置）

执行隔离默认关闭：测试在宿主用户权限下运行写手产出的代码。可显式配置 `sandbox.mode: "auto"`：Docker 可用时在一次性容器内执行，不可用时弹出「是否关闭沙盒」的人类确认——选择保持或无法确认即 fail-closed 停止（不会静默降级）。

测试执行位置由 `config.sandbox` 决定：

| 模式 | 行为 | 隔离程度 |
|---|---|---|
| `host`（默认） | 宿主直执：写手产出的代码以宿主用户全权限运行（执行隔离默认关闭；启动有红色警告） | **无隔离** |
| `auto`（可选） | Docker 可用 → 一次性容器；不可用 → 弹出人工确认，保持/无法确认则 **拒绝执行测试**（fail-closed） | 容器级（见下） |
| `docker`（可选） | 强制一次性容器；Docker 不可用时**直接拒绝运行**（不询问、不降级） | 容器级（见下） |

docker 模式的容器约束：`--network none`（无网络）、只读根文件系统（仅 /tmp tmpfs 可写）、非 root 用户（uid/gid 1000）、`--cap-drop ALL`、`no-new-privileges`、内存 / CPU / 进程数上限、`--rm` 一次性；工作区先复制到一次性暂存目录再挂载进容器，**宿主工作区本身不进入容器**。

**docker 模式也不是完美隔离**：容器共享宿主内核，镜像必须可信（仅使用官方或经审查的镜像），Docker Desktop 的文件共享层有自身攻击面；首次使用前请预拉取镜像，否则可能因拉取耗时触发测试超时。

默认 host（或 `auto` 下用户确认关闭沙盒）时，写手产出的任意代码（包括 `package.json` 的 test/pretest 等脚本）都以宿主用户全权限运行；结果消息会标注【安全降级】/执行位置，日志有红色警告。host 模式下命令白名单、环境变量白名单、状态文件 SHA-256 校验、审查与人工闸门只能降低风险，**不构成隔离保证**；不要把 DACW 作为不可信工作负载唯一的安全控制措施。

## 关键边界

- **独立工作区（仅版本控制隔离，测试执行仍在宿主权限下）**：DACW 只在指定工作区内读写/重置项目文件；任务状态与回滚备份写入 `stateDir`（默认 `os.tmpdir()/dacw-state`），不修改主分支、DSH profile 或其他项目目录；这是版本控制层面的隔离，不是执行隔离。
- **执行隔离默认关闭**：测试在宿主用户权限下运行写手产出的代码；容器隔离为可选加强项（仅显式配置 `sandbox.mode: "auto"`/`"docker"` 时启用）。
- 插件运行在 DSH Host 进程内，通过 `node:fs` 直接读写工作区与状态文件，不经过 DSH 会话的文件沙箱；实际文件权限等于运行 Harness 的系统账号权限。
- 写手/审查者是真实的子代理会话（可在 profile 中查看）；显式配置模型时，任务描述与工作区代码会发送给所选模型提供方。
- 工作区每轮被重置为非地基文件集，这是设计上的破坏性行为；`workspacePolicy: "allow"` 会跳过空目录/标记检查。
- 状态文件默认落在 `os.tmpdir()/dacw-state`，包含任务描述、测试输出与审查文本，不自动清理；启动时若发现 `phase: 'running'` 的残留 state 会直接转 `NEED_HUMAN`（不重跑）；1.x state 直接拒绝。
- **审计证据的局限：** 本地日志可被本地用户修改，不构成防篡改证据；状态文件（含 `secretScanHits`、`reviewExcluded`、`rollback` 等审计字段）使用确定性 SHA-256 校验，防意外损坏，不防同账号本地用户重算。需要对抗性证据时，应导出并外部存证。
- **并发限制：** 同一工作区的任务在进程内串行执行（`workspaceLocks`），并增加了 `stateDir/locks/<taskId>-<workspaceHash>.lock` 的跨进程锁（单行 JSON + 心跳续期）。跨进程冲突时 fail-closed；`now - heartbeatAt` 超过 10 分钟视为宿主机异常残留并允许覆盖；瞬时 IO 冲突连续 3 次才判锁丢失。锁路径含 workspace 哈希，同 `stateDir` 下不同工作区复用同名 `taskId` 不再互相阻塞。
- **回滚恢复范围：** 回滚恢复文件内容，不保证文件权限、时间戳、扩展属性（macOS xattr）与回滚点完全一致。需要精确恢复请使用 git（git 工作区 DACW 只提供指令，不执行）。
- **回滚授权：** git 工作区回滚只生成指令、不修改文件。非 git 工作区回滚有破坏性，执行前需交互确认（DSH `userQuestions`）；宿主无交互能力时需设置 `DACW_ROLLBACK_TOKEN` 环境变量（非空即视为运维显式授权）。该机制防误触发，不构成对具备 shell 能力的主 Agent 的对抗性防线。
- **回滚交互失败：** 宿主提供 `userQuestions` 但调用失败（如 UI 断开、超时）时，DACW 拒绝回滚而非降级到 `DACW_ROLLBACK_TOKEN`——交互能力存在但不可用视为宿主状态异常，优先 fail-closed。仅当宿主完全未提供 `userQuestions` 时，才使用 `DACW_ROLLBACK_TOKEN` 授权路径。
- **进程中断：** 任务执行中被强杀（SIGKILL / 断电）时，状态文件因原子写不会损坏，但可能留下孤儿备份目录与锁文件；备份目录在下次同 `task_id` 运行时自动清理，锁文件由 10 分钟 TTL 兜底。
- 子代理工具隔离依赖宿主的 `ctx.tools.restrict` 与 `agent/created` 事件；隔离失败或 preset 注册失败时默认拒绝运行。**无法确认隔离同样是失败**：provider 未返回有效 childId、子代理上下文缺少 `tools.schemas` 等验证能力时，调用被终止且不记为成功。唯一逃生门是显式设置 `enforceChildToolIsolation=false`（接受子代理可能继承宿主工具的风险）；`allowInheritedPresets` 仅在关闭隔离要求后才作为配套选项才有意义。
- 被测试项目的依赖需人工预装，`node_modules` 被视为可信基座；测试进程可以读写它们，host 模式下尤其如此。
- 审查者模型可能被工作区注入的指令劫持，格式合法的伪造 PASS 仍可能出现——**人工闸门是最终兜底**。

## 负责任地使用

- 仅安装来源可信、经过审查的 bundle；安装/升级会修改整个 DSH profile。
- 默认配置下测试以宿主用户权限执行：请只在专用或一次性环境、最小权限账号下运行，并确认你信任写手输出与工作区内容。
- 如需容器隔离，请安装 Docker 并设置 `sandbox.mode: "docker"`/`"auto"`；docker 模式同样不是完美隔离。
- 使用专用空工作区，并备份可访问的文件。
- 不要把敏感凭据或数据暴露给不可信的模型。
- 在 NEED_HUMAN 人工终审完成前，不要合入产出。

## 免责声明

请在充分了解相关风险的前提下使用 DACW。在适用法律允许的最大范围内，作者与版权持有人不对因使用本项目造成的计算机损坏、数据丢失或泄露、文件丢失或其他损害承担责任。
