/**
 * DACW 协调器 —— 「写手 → 运行机 → 审查者 → 人工闸门」的确定性状态机。
 * 只依赖注入的 DSHContext（chat / log）；plugin.ts 负责接入 DSH 宿主。
 *
 * 安全不变量（改动前先读 SAFETY.md）：工作区 === 基线合并集；越权/地基删除拦截；
 * 所有终止收敛到 NEED_HUMAN；裁决必须是精确 JSON；测试先于审查（侦探性控制）；
 * 审查对象 === 最终交付物（测试后必须重新枚举对账）。
 */
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as crypto from 'crypto';
import { Runner, sniffTestCommand } from './core/runner';
import { StateManager } from './core/state_manager';
import type { StateChecksumFn, WorkflowState } from './core/state_manager';
import type { PipelineState, ReasonCode, State, StepContext, StepHost, StepOutput, StepResult, TransitionEvent, TransitionListener, WriterDelta } from './types';
import { LockLostError, TaskLock } from './core/lock';
import { DEFAULT_SANDBOX_CONFIG, buildSandboxConsentRequest, describePolicy, detectDocker, normalizeSandboxConfig, resolveExecutionPolicy } from './infra/sandbox';
import type { ExecutionPolicy, SandboxConfig, SandboxConsentRequest, SandboxConsentResult } from './infra/sandbox';
import { scanWriterOutputForSecrets } from './infra/secrets';
import { enumerateWorkspace, fingerprintProtectedDirs, diffDigest, safeWriteFile, safeReadForReview, safeReadBufferForReview, safeCleanWorkspace, resolveInsideWorkspace, touchesRiskyDir, isFoundationName } from './workspace/workspace_fs';
import { captureRollbackPoint } from './workspace/rollback';
import * as sandboxCheckStep from './steps/sandbox_check';
import * as captureRollbackStep from './steps/capture_rollback';
import * as generateStep from './steps/generate';
import * as secretScanStep from './steps/secret_scan';
import * as mergeStep from './steps/merge';
import * as preTestSnapshotStep from './steps/pre_test_snapshot';
import * as testStep from './steps/test';
import * as reconcileStep from './steps/reconcile';
import * as reviewStep from './steps/review';
import * as humanGateStep from './steps/human_gate';

export { isValidWorkspaceMarker } from './workspace/marker';
export { enumerateWorkspace, fingerprintProtectedDirs, diffDigest, listRootFoundationFiles } from './workspace/workspace_fs';
export { captureRollbackPoint, rollbackTask } from './workspace/rollback';
export type { RollbackResult, RollbackExecutionInfo, RollbackBeforeExecute } from './workspace/rollback';

export { scanWriterOutputForSecrets };

/** 协调器对宿主的最小依赖面。chat 拒绝时靠 isChatTimeout / isAbort 结构化标记区分。 */
export interface DSHContext {
    chat: (agentId: string, prompt: string, context: string) => Promise<string>;
    log: (msg: string) => void;
    /** 可选人类交互（接 ctx.userQuestions）：沙盒不可用时确认是否降级；缺失即 fail-closed。 */
    askUserQuestion?: (request: SandboxConsentRequest) => Promise<SandboxConsentResult>;
}

/** Docker 探测结果 / 探测器（可注入，供回归测试或宿主自定义探测）。 */
export type SandboxDetection = { ok: true; version: string } | { ok: false; reason: string };
export type SandboxDetector = () => Promise<SandboxDetection>;

/** 可调参数；全部通过 `apply(context, options)` 注入，便于宿主配置与回归自测。 */
export interface EngineOptions {
    maxRounds: number;
    chatTimeoutBaseMs: number;
    chatTimeoutPer10kCharsMs: number;
    chatTimeoutMaxMs: number;
    chatMaxAttempts: number;
    writerOutputMaxChars: number;
    manifestMaxEntries: number;
    /** 审查阶段送入审查者的最大字符数（超出截断并标记）。 */
    reviewInputMaxChars: number;
    /** 审查阶段单个文件的最大字符数（超出按头截断并标记）。 */
    reviewFileMaxChars: number;
    /** 已解析的写手/审查者模型标签（含来源），用于启动日志展示；null 表示宿主未提供。 */
    roleModels: { writer: string; reviewer: string } | null;
    /** 状态文件目录；null 表示 `os.tmpdir()/dacw-state`。 */
    stateDir: string | null;
    /** 测试执行策略：默认 host（无隔离）；容器模式为可选配置。 */
    sandbox: SandboxConfig;
    /** 是否显式配置 sandbox.mode="host"（用于日志分级：显式 → 红色警告）。 */
    sandboxExplicit: boolean;
    /** 逃生门（默认关）：允许截断/仅摘要的审查放行 success:true；显式开启才生效且会持续标注。 */
    allowTruncatedReview: boolean;
    /** 写手输出秘密扫描（默认开启）：命中凭据模式时记录审计并按处置规则处理；false 显式关闭（降低安全保证）。 */
    secretScanEnabled: boolean;
    /** 状态校验函数注入点；null → 内置 SHA-256。（函数类型无法从 YAML 解析，仅对直接 apply() 的调用方开放） */
    stateChecksumFn: StateChecksumFn | null;
    /** 沙盒探测函数（回归测试 / 宿主自定义）；null 表示使用内置 detectDocker。 */
    sandboxDetect: SandboxDetector | null;
    /** 旁路迁移事件监听器；订阅者异常由 emitTransition 捕获，不影响主干。 */
    transitionListeners: readonly TransitionListener[];
}

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = {
    maxRounds: 3,
    chatTimeoutBaseMs: 120_000,
    chatTimeoutPer10kCharsMs: 20_000,
    chatTimeoutMaxMs: 300_000,
    chatMaxAttempts: 2,
    writerOutputMaxChars: 2_000_000,
    manifestMaxEntries: 400,
    reviewInputMaxChars: 400_000,
    reviewFileMaxChars: 200_000,
    roleModels: null,
    stateDir: null,
    sandbox: DEFAULT_SANDBOX_CONFIG,
    sandboxExplicit: false,
    allowTruncatedReview: false,
    secretScanEnabled: true,
    stateChecksumFn: null,
    sandboxDetect: null,
    transitionListeners: [],
};

function positiveInt(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** 合并宿主传入的部分配置；非法值回退默认值（由调用方决定是否告警）。 */
export function resolveEngineOptions(partial?: Partial<EngineOptions> | null): EngineOptions {
    if (!partial || typeof partial !== 'object') return { ...DEFAULT_ENGINE_OPTIONS };
    const stateDir = partial.stateDir;
    const rawRoleModels = partial.roleModels;
    const roleModels = rawRoleModels && typeof rawRoleModels === 'object'
        && typeof (rawRoleModels as any).writer === 'string'
        && typeof (rawRoleModels as any).reviewer === 'string'
        ? { writer: (rawRoleModels as any).writer, reviewer: (rawRoleModels as any).reviewer }
        : null;
    return {
        maxRounds: positiveInt(partial.maxRounds, DEFAULT_ENGINE_OPTIONS.maxRounds),
        chatTimeoutBaseMs: positiveInt(partial.chatTimeoutBaseMs, DEFAULT_ENGINE_OPTIONS.chatTimeoutBaseMs),
        chatTimeoutPer10kCharsMs: positiveInt(partial.chatTimeoutPer10kCharsMs, DEFAULT_ENGINE_OPTIONS.chatTimeoutPer10kCharsMs),
        chatTimeoutMaxMs: positiveInt(partial.chatTimeoutMaxMs, DEFAULT_ENGINE_OPTIONS.chatTimeoutMaxMs),
        chatMaxAttempts: positiveInt(partial.chatMaxAttempts, DEFAULT_ENGINE_OPTIONS.chatMaxAttempts),
        writerOutputMaxChars: positiveInt(partial.writerOutputMaxChars, DEFAULT_ENGINE_OPTIONS.writerOutputMaxChars),
        manifestMaxEntries: positiveInt(partial.manifestMaxEntries, DEFAULT_ENGINE_OPTIONS.manifestMaxEntries),
        reviewInputMaxChars: positiveInt(partial.reviewInputMaxChars, DEFAULT_ENGINE_OPTIONS.reviewInputMaxChars),
        reviewFileMaxChars: positiveInt(partial.reviewFileMaxChars, DEFAULT_ENGINE_OPTIONS.reviewFileMaxChars),
        roleModels,
        stateDir: typeof stateDir === 'string' && stateDir.trim() !== '' ? stateDir : null,
        sandbox: normalizeSandboxConfig(partial.sandbox, [], 'sandbox'),
        sandboxExplicit: partial.sandboxExplicit === true,
        allowTruncatedReview: partial.allowTruncatedReview === true,
        secretScanEnabled: partial.secretScanEnabled !== false,
        stateChecksumFn: typeof partial.stateChecksumFn === 'function' ? partial.stateChecksumFn : null,
        sandboxDetect: typeof partial.sandboxDetect === 'function' ? partial.sandboxDetect : null,
        transitionListeners: Array.isArray(partial.transitionListeners)
            ? partial.transitionListeners.filter((listener): listener is TransitionListener => typeof listener === 'function')
            : [],
    };
}

/** 旁路事件：逐个通知订阅者；任何订阅者抛错都被吞掉，绝不中断主干。 */
export function emitTransition(event: TransitionEvent, listeners?: readonly TransitionListener[] | null): void {
    for (const listener of listeners ?? []) {
        try { listener(event); } catch { }
    }
}

const FOUNDATION_REVIEW_FILES = ['package.json', 'pyproject.toml', 'setup.py', 'Cargo.toml', 'go.mod', 'tsconfig.json'];
const LOCK_REVIEW_DIGEST_FILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'poetry.lock'];
/** 锁文件审查策略：只送 SHA256 摘要，不送全文（与下方摘要循环保持一致）。 */
const LOCK_REVIEW_DIGEST_SET = new Set(LOCK_REVIEW_DIGEST_FILES);

/** 敏感文件默认不送模型审查（内容不外发）；仍交付并保留在 files 中，排除项记入 reviewExcluded。 */
const SENSITIVE_REVIEW_PATTERNS = [
    /^\.env$/i,
    /^\.env\..+$/i,
    /\.pem$/i,
    /\.key$/i,
    /\.p12$/i,
    /\.pfx$/i,
    /^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/i,
    /^\.npmrc$/i,
    /^\.netrc$/i,
    /^credentials(\..+)?$/i,
    /^secrets?(\..+)?$/i,
];

/** 审查阶段是否应排除该文件（按文件名判定；子目录同样生效）。纯函数，供回归自测。 */
export function isSensitiveReviewFile(relPath: string): boolean {
    const base = String(relPath).split(/[\\/]/).pop() || '';
    return SENSITIVE_REVIEW_PATTERNS.some((re) => re.test(base));
}


/** [协议 v2] 增量合并：legacyFull 替换基线、delta 保留未提及文件；越权/地基删除均拦截。 */
export function mergeDelta(base: Map<string, string>, delta: WriterDelta, workspaceDir: string): Map<string, string> {
    const nextBase = delta.legacyFull ? new Map<string, string>() : new Map(base);
    for (const d of delta.deleted) {
        resolveInsideWorkspace(workspaceDir, d);
        if (isFoundationName(path.basename(d)) || touchesRiskyDir(d)) {
            throw new Error(`[安全拦截] 写手试图删除受保护的地基文件或目录：${d}`);
        }
        nextBase.delete(d);
    }
    for (const item of delta.changed) {
        resolveInsideWorkspace(workspaceDir, item.file);
        nextBase.set(item.file, item.code);
    }
    if (nextBase.size === 0) throw new Error('合并后文件集为空（changed/deleted 相互抵消或全为空）');
    return nextBase;
}

/** 宿主暂未暴露稳定 fork API，当前 no-op。失败反馈必须走显式 prompt；分叉只丢噪音不丢教训。 */
interface ConversationOps {
    checkpoint(): void;
    discardSinceCheckpoint(): Promise<void>;
}
const NOOP_CONVERSATION: ConversationOps = {
    checkpoint(): void { },
    async discardSinceCheckpoint(): Promise<void> { },
};

function getTimeStr(): string {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
}
function logProgress(context: DSHContext, round: number, maxRounds: number, startTime: number, phase: string) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    context.log(`🎯 轮次 [${round}/${maxRounds}] | ⏳ 耗时: ${elapsed}s | ⚙️ 当前阶段: ${phase}`);
}
function logSystem(context: DSHContext, msg: string) { context.log(`[${getTimeStr()}] [System] ${msg}`); }
function logSuccess(context: DSHContext, msg: string) { context.log(`✅ ${msg}`); }
function logError(context: DSHContext, msg: string) { context.log(`❌ ${msg}`); }

function logModelConfig(context: DSHContext, roleModels: { writer: string; reviewer: string } | null) {
    if (!roleModels) return;
    context.log(`🧠 模型配置 | ✍️ 写手: ${roleModels.writer} | 🔍 审查者: ${roleModels.reviewer}`);
}

function isAbortError(e: unknown): boolean {
    if (e === null || typeof e !== 'object') return false;
    const anyE = e as Record<string, unknown>;
    return anyE.isAbort === true || anyE.name === 'AbortError';
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            const err = new Error(label);
            (err as any).isChatTimeout = true;   // 结构化超时标记：下游按类型判断，不做字符串匹配
            reject(err);
        }, ms);
        p.then(
            (v) => { clearTimeout(timer); resolve(v); },
            (e) => { clearTimeout(timer); reject(e); }
        );
    });
}

type ChatOutcome = { ok: true; text: string } | { ok: false; reason: string; aborted?: boolean };

async function safeChat(context: DSHContext, agentId: string, prompt: string, contextStr: string, timeoutMs: number, maxAttempts: number): Promise<ChatOutcome> {
    let lastReason = '未知错误';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const text = await withTimeout(context.chat(agentId, prompt, contextStr), timeoutMs, `${agentId} 响应超时(${timeoutMs}ms)`);
            return { ok: true, text };
        } catch (e: any) {
            lastReason = e?.message || '未知错误';
            // 取消（用户中断 / 会话关闭）绝不重试：立即终止整个工作流。
            if (isAbortError(e)) {
                logError(context, `[取消] ${agentId} 调用被取消，工作流终止。`);
                return { ok: false, reason: lastReason, aborted: true };
            }
            // 超时不在会话仍挂请求时并发重试（会上下文错乱）；按结构化标记判断。
            if (e?.isChatTimeout === true) {
                logError(context, `[警告] ${agentId} 响应超时，为了防止并发导致上下文错乱，放弃本次重试。`);
                break;
            }
            if (attempt < maxAttempts) {
                logError(context, `[警告] ${agentId} 调用失败(${lastReason})，重试 ${attempt}/${maxAttempts - 1}...`);
            }
        }
    }
    return { ok: false, reason: lastReason };
}


function formatDigestDiff(diffs: string[], maxEntries = 20): string {
    const shown = diffs.slice(0, maxEntries).join('\n');
    return diffs.length > maxEntries ? `${shown}\n...（其余 ${diffs.length - maxEntries} 条差异已省略）` : shown;
}

const workspaceLocks = new Map<string, Promise<void>>();

/** 引擎入口：注入宿主能力，返回 executeTask；options 覆盖默认配置；同工作区任务进程内串行。 */
export function apply(context: DSHContext, options?: Partial<EngineOptions>) {
    const resolved = resolveEngineOptions(options);
    return async function executeTask(rawTaskId: string, workspaceDir: string, taskPrompt: string) {
        const lockKey = path.resolve(workspaceDir);
        const prev = workspaceLocks.get(lockKey) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const chained = prev.then(() => gate);
        workspaceLocks.set(lockKey, chained);
        await prev;
        try { return await runWorkflow(context, rawTaskId, workspaceDir, taskPrompt, resolved); }
        finally {
            release();
            if (workspaceLocks.get(lockKey) === chained) workspaceLocks.delete(lockKey);
        }
    };
}

type ReviewVerdict = { verdict: 'PASS' | 'REJECTED'; reasons: string[] };

export function parseReviewVerdict(raw: string): ReviewVerdict | null {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
        const obj = JSON.parse(raw.slice(start, end + 1));
        if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
        const v = (obj as any).verdict;
        if (v !== 'PASS' && v !== 'REJECTED') return null;
        const r = (obj as any).reasons;
        if (r !== undefined && !Array.isArray(r)) return null;
        return { verdict: v, reasons: Array.isArray(r) ? r.map((x: unknown) => String(x)) : [] };
    } catch { return null; }
}

const SUSPICIOUS_RE = /\b(REJECTED|BYPASS\w*)\b/i;

const REVIEWER_PROMPT =
    '请进行防御性、安全、边界与需求符合性审查。逐文件审计，特别留意 package.json 的 scripts 字段' +
    '（postinstall/test 等脚本是任意命令执行的持久化载体）与 setup.py/pyproject.toml 的构建钩子。' +
    '注意：你的审查发生在测试执行之后，不是执行前的安全屏障；发现恶意或可疑脚本仍必须 REJECTED 并写明理由。' +
    '审查完成后，你必须只输出一个 JSON 对象（可置于代码围栏中），' +
    '格式为 {"verdict":"PASS"} 或 {"verdict":"REJECTED","reasons":["问题1","问题2"]}；' +
    '禁止输出任何其他判定性文字。PASS 仅表示你确认代码无安全、越权、边界问题，且完整实现了任务需求。';

// 测试命令由项目标记/文件特征选择（写手不控制）；无法确定时 fail-closed，不回退 npm。

function extractJsonCandidates(cleanRaw: string): string[] {
    const candidates: string[] = [];
    const fence = cleanRaw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (fence) candidates.push(fence[1]);
    {
        let s = cleanRaw.indexOf('[');
        let e = cleanRaw.lastIndexOf(']');
        if (s === -1 || e === -1 || e <= s) {
            s = cleanRaw.indexOf('{');
            e = cleanRaw.lastIndexOf('}');
        }
        if (s !== -1 && e !== -1 && e > s) candidates.push(cleanRaw.substring(s, e + 1));
    }
    candidates.push(cleanRaw);
    return candidates;
}

function validateWriterItem(item: unknown): { file: string; code: string } {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('JSON 数组项必须为对象');
    const it = item as Record<string, unknown>;
    if (typeof it.file !== 'string' || !it.file || typeof it.code !== 'string') {
        throw new Error(`字段非法：file 必须为非空字符串，code 必须为字符串（可为空）`);
    }
    return { file: it.file, code: it.code };
}

export function parseWriterDelta(raw: string, maxChars: number = DEFAULT_ENGINE_OPTIONS.writerOutputMaxChars): WriterDelta {
    const cleanRaw = raw.trim();
    if (cleanRaw.length > maxChars) {
        throw new Error(`写手输出超出上限（${maxChars} 字符）`);
    }
    let parsed: unknown = null;
    let parseErr: unknown = null;
    for (const cand of extractJsonCandidates(cleanRaw)) {
        try { parsed = JSON.parse(cand); parseErr = null; break; } catch (e) { parseErr = e; }
    }
    if (parsed === null) throw new Error(`无法从写手输出解析 JSON：${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
    if (Array.isArray(parsed)) return { changed: parsed.map(validateWriterItem), deleted: [], legacyFull: true };
    if (typeof parsed === 'object' && parsed !== null) {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.changed) || Array.isArray(obj.deleted)) {
            const changed: { file: string; code: string }[] = [];
            for (const item of (Array.isArray(obj.changed) ? obj.changed : [])) changed.push(validateWriterItem(item));
            const deleted: string[] = [];
            for (const d of (Array.isArray(obj.deleted) ? obj.deleted : [])) {
                if (typeof d !== 'string' || !d) throw new Error('deleted 数组项必须为非空字符串');
                deleted.push(d);
            }
            return { changed, deleted, legacyFull: false };
        }
        if (typeof obj.file === 'string' && typeof obj.code === 'string') return { changed: [{ file: obj.file, code: obj.code }], deleted: [], legacyFull: true };
    }
    throw new Error('输出形态无法识别：需要 {"changed":[{"file","code"}],"deleted":[...]} 或旧版 [{"file","code"}] 数组');
}

function buildManifest(baseFiles: Map<string, string>, maxEntries: number): string {
    if (baseFiles.size === 0) return '(空——本轮需产出全部文件)';
    const lines: string[] = [];
    let n = 0;
    for (const [file, code] of baseFiles) {
        if (n >= maxEntries) { lines.push(`...（其余 ${baseFiles.size - n} 个文件略）`); break; }
        const sha8 = crypto.createHash('sha256').update(code, 'utf8').digest('hex').slice(0, 8);
        lines.push(`${file} (${Buffer.byteLength(code, 'utf8')}B, ${code.split('\n').length} 行 sha8:${sha8})`);
        n++;
    }
    return lines.join('\n');
}

function buildWriterPrompt(taskPrompt: string, baseFiles: Map<string, string>, feedback: string | null, maxManifestEntries: number): string {
    const rule =
        '[🚨 输出协议 v2] 相对当前文件基线，只输出【变更】：\n' +
        '{"changed":[{"file":"路径/文件.py","code":"完整文件内容"}],"deleted":["要删除的文件.js"]}\n' +
        '- changed：新增或修改的文件；code 必须是【完整文件内容】，严禁 diff/补丁/省略号截断；\n' +
        '- deleted：需要删除的文件（相对路径）；\n' +
        '- 未提及的文件由环境原样保留，严禁重复输出未变更文件；\n' +
        '- 也兼容旧版全量格式：直接输出 [{"file":...,"code":...}] 数组（包含所有文件）。';
    const base = `[当前文件基线]\n${buildManifest(baseFiles, maxManifestEntries)}`;
    return feedback ? `${taskPrompt}\n\n${rule}\n\n${base}\n\n${feedback}` : `${taskPrompt}\n\n${rule}\n\n${base}`;
}


/** 按“送入模型的总字符数”计算自适应聊天超时（写手按基线、审查者按送审 payload）。 */
function chatTimeoutForChars(totalChars: number, options: EngineOptions): number {
    const extra = Math.floor(totalChars / 10_000) * options.chatTimeoutPer10kCharsMs;
    return Math.min(options.chatTimeoutBaseMs + extra, options.chatTimeoutMaxMs);
}

function chatTimeoutFor(baseFiles: Map<string, string>, options: EngineOptions): number {
    let totalChars = 0;
    for (const code of baseFiles.values()) totalChars += code.length;
    return chatTimeoutForChars(totalChars, options);
}

export class IllegalTransitionError extends Error {
    constructor(message: string) { super(message); this.name = 'IllegalTransitionError'; }
}
export class IllegalStepResultError extends Error {
    constructor(message: string) { super(message); this.name = 'IllegalStepResultError'; }
}
export class IllegalStepOutputError extends Error {
    constructor(message: string) { super(message); this.name = 'IllegalStepOutputError'; }
}

/** 校验 output 键 ∈ OutputKey；禁止 success / resultMessage；返回浅拷贝新 PipelineState。 */
export function mergeAndRebuild(base: PipelineState, output: StepOutput): PipelineState {
    const next: PipelineState = { ...base };
    for (const key of Object.keys(output)) {
        if (key === 'success' || key === 'resultMessage') {
            throw new IllegalStepOutputError(`StepOutput 禁止写 ${key}`);
        }
        if (!(key in base)) throw new IllegalStepOutputError(`StepOutput 未知键：${key}`);
        (next as any)[key] = (output as any)[key];
    }
    return next;
}

/** 只持久化 writtenFiles；其余运行时字段一律不落盘。 */
export function convertToWorkflowState(pipeline: PipelineState, options: EngineOptions): Partial<WorkflowState> {
    return {
        writtenFiles: buildManifest(pipeline.baseFiles as Map<string, string>, options.manifestMaxEntries).replace(/\n/g, ', '),
    };
}

const OK_NEXT: Partial<Record<State, State>> = {
    INIT: 'SANDBOX_CHECK',
    SANDBOX_CHECK: 'CAPTURE_ROLLBACK',
    CAPTURE_ROLLBACK: 'GENERATE',
    GENERATE: 'MERGE',
    MERGE: 'PRE_TEST_SNAPSHOT',
    PRE_TEST_SNAPSHOT: 'TEST',
    TEST: 'RECONCILE',
    RECONCILE: 'REVIEW',
    REVIEW: 'HUMAN_GATE',
    HUMAN_GATE: 'NEED_HUMAN',
};

const ERROR_NEXT: Partial<Record<State, Partial<Record<ReasonCode, State>>>> = {
    SANDBOX_CHECK: { SANDBOX_BLOCKED: 'NEED_HUMAN' },
    CAPTURE_ROLLBACK: { ROLLBACK_CAPTURE_FAILED: 'NEED_HUMAN' },
    GENERATE: { WRITER_FAILED: 'GENERATE', PARSE_FAILED: 'GENERATE', SECRET_HIT: 'GENERATE' },
    PRE_TEST_SNAPSHOT: { SNAPSHOT_FAILED: 'NEED_HUMAN' },
    TEST: { TEST_FAILED: 'GENERATE' },
    RECONCILE: { RECONCILE_FAILED: 'NEED_HUMAN' },
    REVIEW: {
        REVIEWER_FAILED: 'GENERATE',
        REJECTED: 'GENERATE',
        REVIEW_INCOMPLETE: 'NEED_HUMAN',
        ZERO_REVIEW: 'NEED_HUMAN',
        REVIEW_READ_FAILED: 'NEED_HUMAN',
        SUSPICIOUS_SIGNAL: 'NEED_HUMAN',
        REVALIDATION_FAILED: 'NEED_HUMAN',
    },
    HUMAN_GATE: { REVALIDATION_FAILED: 'NEED_HUMAN' },
};

const BACK_EDGES: Partial<Record<State, ReasonCode[]>> = {
    GENERATE: ['WRITER_FAILED', 'PARSE_FAILED', 'SECRET_HIT'],
    TEST: ['TEST_FAILED'],
    REVIEW: ['REVIEWER_FAILED', 'REJECTED'],
};

export function nextStateFor(from: State, reasonCode: ReasonCode): State | undefined {
    if (reasonCode === 'FATAL' || reasonCode === 'ABORTED') return 'NEED_HUMAN';
    if (reasonCode === 'OK') return OK_NEXT[from];
    return ERROR_NEXT[from]?.[reasonCode];
}

type StepFn = (ctx: StepContext) => Promise<StepResult>;
const STEP_REGISTRY: Partial<Record<State, StepFn>> = {
    INIT: async () => ({ output: {}, reasonCode: 'OK', success: false }),
    SANDBOX_CHECK: sandboxCheckStep.run,
    CAPTURE_ROLLBACK: captureRollbackStep.run,
    GENERATE: async (ctx) => {
        const gen = await generateStep.run(ctx);
        if (gen.reasonCode !== 'OK') return gen;
        const afterGenerate = mergeAndRebuild(ctx.pipelineState as PipelineState, gen.output);
        const scan = await secretScanStep.run({ ...ctx, pipelineState: afterGenerate });
        return { ...scan, output: { ...gen.output, ...scan.output } };
    },
    MERGE: mergeStep.run,
    PRE_TEST_SNAPSHOT: preTestSnapshotStep.run,
    TEST: testStep.run,
    RECONCILE: reconcileStep.run,
    REVIEW: reviewStep.run,
    HUMAN_GATE: humanGateStep.run,
};

interface RunContext {
    host: StepHost;
    stateManager: StateManager;
    state: WorkflowState;
    pipeline: PipelineState;
    options: EngineOptions;
    workspaceDir: string;
    taskId: string;
    startTime: number;
    conversation: ConversationOps;
    rewriteCount: number;
    lock?: TaskLock;
    listeners?: readonly TransitionListener[];
}

function makeStepContext(run: RunContext): StepContext {
    return {
        currentState: run.state.currentState,
        taskId: run.taskId,
        workspaceDir: run.workspaceDir,
        stateManager: run.stateManager,
        sandboxPlan: run.pipeline.sandboxPlan,
        round: run.state.round,
        feedback: run.state.feedback,
        // 交付冻结快照：外层属性 freeze → 越界赋值抛 TypeError（fail-fast）；
        // baseFiles 用副本 → Step 对副本的 .set/.delete 不落入 run.pipeline（mergeAndRebuild 消费的是 run.pipeline 本体，不是副本）。
        // 注意：freeze 不冻结 Map 内部槽；保护来自「副本 + 消费点用原对象」，不是来自 freeze。
        // 不冻结 run.pipeline 本体：regulateNext / convergeToNeedHuman 需写 resultMessage/success。
        pipelineState: Object.freeze({ ...run.pipeline, baseFiles: new Map(run.pipeline.baseFiles) }),
        lockSignal: run.lock ? run.lock.signal : new AbortController().signal,
        host: run.host,
    };
}

export function assertStepResult(from: State, result: StepResult): void {
    const expected = from === 'HUMAN_GATE' && result.reasonCode === 'OK';
    if (result.success !== expected) {
        throw new IllegalStepResultError(`StepResult.success 与 ${from}+${result.reasonCode} 不一致`);
    }
    if (!result.output || typeof result.output !== 'object' || Array.isArray(result.output)) {
        throw new IllegalStepResultError('StepResult.output 必须是对象');
    }
}

async function persistStep(run: RunContext, from: State, result: StepResult, next: State): Promise<void> {
    const partial = {
        ...convertToWorkflowState(run.pipeline, run.options),
        round: run.state.round,
        feedback: run.state.feedback,
        stepDiagnostics: run.state.stepDiagnostics,
    };
    await run.stateManager.saveRunning(partial as any);
    await run.stateManager.saveTransition(from, result.reasonCode, next, result.output as Record<string, unknown>);
}

function regulateNext(run: RunContext, from: State, result: StepResult, next: State): State {
    if (next === 'GENERATE' && BACK_EDGES[from]?.includes(result.reasonCode)) {
        if (run.rewriteCount >= run.options.maxRounds - 1) {
            run.pipeline.resultMessage = `达到最大轮次 (${run.options.maxRounds})，需人工介入`;
            return 'NEED_HUMAN';
        }
        run.rewriteCount += 1;
        return 'GENERATE';
    }
    if (next === 'NEED_HUMAN') {
        run.pipeline.success = result.success;
        if (from === 'HUMAN_GATE' && result.reasonCode === 'OK') {
            // v10 §3.2 妥协：StepResult.message 接管 resultMessage 的跨步传递
        run.pipeline.resultMessage = (result as any).message ?? null;
        } else {
            run.pipeline.resultMessage = (result as any).message
                ?? (result.reasonCode === 'ABORTED' ? '工作流被调用方取消，未完成任何自动合入' : null);
        }
    }
    return next;
}

/**
 * 锁丢失判定：本类实例、跨 realm 的同名错误，或 AbortError 且 cause 为锁丢失
 * （子进程被 abort 时 Node 常把中止包成 AbortError）。
 */
function isLockLostError(error: unknown): boolean {
    if (error instanceof LockLostError) return true;
    if (error === null || typeof error !== 'object') return false;
    const e = error as { name?: unknown; cause?: { name?: unknown } | null };
    if (e.name === 'LockLostError') return true;
    return e.name === 'AbortError' && e.cause?.name === 'LockLostError';
}

/** 终止收敛：把 pipeline 与 state 一并落到 NEED_HUMAN；state 写盘失败不覆盖主干结果。 */
async function convergeToNeedHuman(run: RunContext, message: string): Promise<void> {
    run.pipeline.success = false;
    run.pipeline.resultMessage = message;
    run.state.currentState = 'NEED_HUMAN';
    run.state.status = 'NEED_HUMAN';
    run.state.phase = 'terminal';
    run.state.lastError = message;
    try {
        await run.stateManager.update((s: any) => {
            s.status = 'NEED_HUMAN';
            s.currentState = 'NEED_HUMAN';
            s.phase = 'terminal';
            s.lastError = message;
        });
    } catch { }
}

export async function runStateMachine(run: RunContext): Promise<void> {
    try {
    while (run.state.currentState !== 'NEED_HUMAN') {
        if (run.state.corruptionFlags?.length) {
            await convergeToNeedHuman(run, `状态文件损坏（flags: ${run.state.corruptionFlags.join(', ')}），需人工介入`);
            break;
        }
        const from = run.state.currentState;
        const step = STEP_REGISTRY[from];
        if (!step) throw new IllegalTransitionError(`终止态或未知状态：${from}`);
        const result = await step(makeStepContext(run));
        assertStepResult(from, result);
        run.pipeline = mergeAndRebuild(run.pipeline, result.output);
        if (result.diagnostics !== undefined) run.state.stepDiagnostics = result.diagnostics as any;
        if (result.feedback !== undefined) run.state.feedback = result.feedback;
        const resolved = nextStateFor(from, result.reasonCode);
        if (resolved === undefined) throw new IllegalTransitionError(`${from} + ${result.reasonCode} 无迁移`);
        const next = regulateNext(run, from, result, resolved);
        if (next === 'GENERATE') run.state.round = run.rewriteCount + 1;
        await persistStep(run, from, result, next);
        run.state.currentState = next;
        emitTransition({ from, event: result.reasonCode, to: next }, run.listeners);
    }
    } catch (error: unknown) {
        // 锁丢失 = 本次运行的隔离前提已失效：不重跑、不续跑，直接收敛到 NEED_HUMAN。
        if (!isLockLostError(error)) throw error;
        await convergeToNeedHuman(run, `任务锁已丢失（${(error as Error).message}），测试进程已终止，需人工介入`);
    } finally {
        run.lock?.release();
    }
}

function makeHost(context: DSHContext, options: EngineOptions, taskPrompt: string, stateDir: string, run: RunContext): StepHost {
    return {
        context, options, taskPrompt, stateDir,
        conversation: run.conversation,
        log: {
            progress: (phase: string) => logProgress(context, run.state.round, options.maxRounds, run.startTime, phase),
            system: (msg: string) => logSystem(context, msg),
            success: (msg: string) => logSuccess(context, msg),
            error: (msg: string) => logError(context, msg),
        },
        safeChat: (agentId, prompt, contextStr, timeoutMs, maxAttempts) =>
            safeChat(context, agentId, prompt, contextStr, timeoutMs, maxAttempts),
        buildWriterPrompt: (tp, base, fb, max) => buildWriterPrompt(tp, base as Map<string, string>, fb, max),
        chatTimeoutFor: (base) => chatTimeoutFor(base as Map<string, string>, options),
        chatTimeoutForChars: (chars) => chatTimeoutForChars(chars, options),
        parseWriterDelta,
        mergeDelta: (base, delta, dir) => mergeDelta(base as Map<string, string>, delta, dir),
        parseReviewVerdict,
        isSensitiveReviewFile,
        sniffTestCommand,
        formatDigestDiff,
        buildManifest: (base, max) => buildManifest(base as Map<string, string>, max),
        foundationReviewFiles: FOUNDATION_REVIEW_FILES,
        lockReviewDigestFiles: LOCK_REVIEW_DIGEST_FILES,
        lockReviewDigestSet: LOCK_REVIEW_DIGEST_SET,
        suspiciousRe: SUSPICIOUS_RE,
        reviewerPrompt: REVIEWER_PROMPT,
    };
}

async function runWorkflow(context: DSHContext, rawTaskId: string, workspaceDir: string, taskPrompt: string, options: EngineOptions) {
    const startTime = Date.now();
    logSystem(context, '启动 DACW (防御性智能体编程工作流, 输出协议 v2)...');
    logModelConfig(context, options.roleModels);
    const STATE_DIR = options.stateDir ?? path.join(os.tmpdir(), 'dacw-state');
    const stateManager = new StateManager(STATE_DIR, rawTaskId, workspaceDir, options.stateChecksumFn ?? undefined);
    const conversation: ConversationOps = NOOP_CONVERSATION;
    const lock = new TaskLock(STATE_DIR, rawTaskId, workspaceDir);
    lock.acquire();
    // 崩溃恢复：已存在的 running 态不重跑，标记 corruptionFlags 后由主干直接转 NEED_HUMAN。
    let resumed: WorkflowState | null;
    try {
        resumed = await stateManager.load();
    } catch (e) {
        lock.release();
        throw e;
    }
    let state: WorkflowState;
    if (resumed) {
        state = resumed;
        if (state.phase === 'running') {
            state.corruptionFlags = [...(state.corruptionFlags ?? []), 'crash_during_running'];
        }
    } else {
        try {
            state = await stateManager.init(taskPrompt);
        } catch (e) {
            lock.release();
            throw e;
        }
    }
    const pipeline: PipelineState = {
        baseFiles: new Map<string, string>(),
        finalFiles: null,
        sandboxPlan: { kind: 'host' },
        runner: { run: async () => { throw new Error('runner 未初始化'); } },
        rollbackPointCaptured: false,
        sandboxDisabledByConsent: false,
        resultMessage: null,
        success: false,
        writerDelta: null,
        preDigest: null,
        preProtected: null,
        postDigest: null,
        postProtected: null,
        review: null,
    };
    const run = {
        stateManager, state, pipeline, options, workspaceDir,
        taskId: rawTaskId, startTime, conversation, rewriteCount: 0,
        lock, listeners: options.transitionListeners,
    } as RunContext;
    run.host = makeHost(context, options, taskPrompt, STATE_DIR, run);
    const files = () => run.pipeline.finalFiles ?? Array.from(run.pipeline.baseFiles.keys());
    if (run.state.currentState === 'NEED_HUMAN') {
        run.pipeline.success = false;
        run.pipeline.resultMessage = `任务 ${rawTaskId} 已结束（终态 NEED_HUMAN），如需重跑请使用新的 task_id 或 workspace`;
        run.pipeline.rollbackPointCaptured = Boolean(run.state.rollbackPoint);
    }
    try {
        await runStateMachine(run);
        return {
            success: run.pipeline.success,
            message: run.pipeline.resultMessage ?? 'pipeline 实现缺陷',
            status: 'NEED_HUMAN' as const,
            round: state.round,
            files: files(),
            rollbackPointCaptured: run.pipeline.rollbackPointCaptured,
        };
    } catch (fatal: any) {
        if (isAbortError(fatal)) {
            logError(context, '工作流被调用方取消。');
            const message = '工作流被调用方取消，未完成任何自动合入';
            run.pipeline.success = false;
            run.pipeline.resultMessage = message;
            run.state.currentState = 'NEED_HUMAN';
            run.state.status = 'NEED_HUMAN';
            run.state.phase = 'terminal';
            run.state.lastError = message;
            try {
                await stateManager.update((s: any) => {
                    s.status = 'NEED_HUMAN';
                    s.currentState = 'NEED_HUMAN';
                    s.phase = 'terminal';
                    s.lastError = message;
                });
            } catch { }
            return {
                success: false, message, status: 'NEED_HUMAN' as const,
                round: 0, files: files(), rollbackPointCaptured: run.pipeline.rollbackPointCaptured,
            };
        }
        logError(context, `[致命异常] ${fatal?.stack || fatal?.message || fatal}`);
        const lastError = `[致命异常] ${fatal?.message ?? String(fatal)}`.trim();
        const message = `工作流异常终止：${fatal?.message || '未知错误'}`;
        run.pipeline.success = false;
        run.pipeline.resultMessage = message;
        run.state.currentState = 'NEED_HUMAN';
        run.state.status = 'NEED_HUMAN';
        run.state.phase = 'terminal';
        run.state.lastError = lastError;
        try {
            await stateManager.update((s: any) => {
                s.status = 'NEED_HUMAN';
                s.currentState = 'NEED_HUMAN';
                s.phase = 'terminal';
                s.lastError = lastError;
            });
        } catch { }
        return {
            success: false, message, status: 'NEED_HUMAN' as const,
            round: 0, files: files(), rollbackPointCaptured: run.pipeline.rollbackPointCaptured,
        };
    }
}
