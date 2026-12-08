/// <reference lib="es2015.collection" />

/** 2.0.0 类型契约。 */

/** 无 ABORTED：用户取消走 ReasonCode.ABORTED → NEED_HUMAN。 */
export type State =
    | 'INIT' | 'SANDBOX_CHECK' | 'CAPTURE_ROLLBACK' | 'GENERATE'
    | 'MERGE' | 'PRE_TEST_SNAPSHOT' | 'TEST' | 'RECONCILE' | 'REVIEW'
    | 'HUMAN_GATE' | 'NEED_HUMAN';

export type ReasonCode =
    | 'OK' | 'WRITER_FAILED' | 'PARSE_FAILED' | 'SECRET_HIT'
    | 'TEST_FAILED' | 'REJECTED' | 'REVIEWER_FAILED' | 'REVIEW_INCOMPLETE'
    | 'ZERO_REVIEW' | 'REVIEW_READ_FAILED' | 'SUSPICIOUS_SIGNAL'
    | 'RECONCILE_FAILED' | 'REVALIDATION_FAILED' | 'SNAPSHOT_FAILED'
    | 'ROLLBACK_CAPTURE_FAILED' | 'SANDBOX_BLOCKED' | 'ABORTED' | 'FATAL';

/** 只冻结可读 kind。 */
export interface ExecutionPolicy {
    readonly kind: 'host' | 'docker' | 'blocked';
}

export interface Runner {
    run(command: string, args: string[], timeoutMs?: number): Promise<any>;
}

export interface StateManager {
    update(fn: (state: any) => void | Promise<void>): Promise<any>;
    saveRunning(partial: any): Promise<void>;
    saveTransition(from: State, reasonCode: ReasonCode, to: State, output: Record<string, unknown>): Promise<void>;
    load(): Promise<any>;
}

export interface WriterDelta {
    changed: { file: string; code: string }[];
    deleted: string[];
    legacyFull: boolean;
}

/** 审查阶段跨步明细（@transient，不落盘）。 */
export interface ReviewState {
    iteratedKeys: readonly string[];
    reviewExcluded: readonly string[];
    truncatedFiles: readonly string[];
    unreviewedFiles: readonly string[];
    lockDigestFiles: readonly string[];
    actualCodes: string;
    reviewTruncated: boolean;
    reviewPartial: boolean;
    escapedIncomplete: boolean;
}

/**
 * baseFiles 是 ReadonlyMap：Step 不得 set/delete，需替换时通过 StepOutput 返回新 Map。
 * 无 feedback 字段：feedback 的唯一事实来源是 WorkflowState.feedback（见 StepContext / StepResult）。
 */
export interface PipelineState {
    baseFiles: ReadonlyMap<string, string>;
    finalFiles: readonly string[] | null;
    sandboxPlan: ExecutionPolicy;
    runner: Runner;
    rollbackPointCaptured: boolean;
    sandboxDisabledByConsent: boolean;
    resultMessage: string | null;
    success: boolean;
    /** @transient 写手增量，供 merge 使用。 */
    writerDelta?: WriterDelta | null;
    /** @transient 测试前快照。 */
    preDigest?: ReadonlyMap<string, string> | null;
    preProtected?: ReadonlyMap<string, string> | null;
    /** @transient 测试后对账结果。 */
    postDigest?: ReadonlyMap<string, string> | null;
    postProtected?: ReadonlyMap<string, string> | null;
    /** @transient 审查明细。 */
    review?: ReviewState | null;
}

/**
 * 排除 success / resultMessage；diagnostics / feedback 不参与推导，它们是 StepResult 的平级字段。
 */
export type OutputKey = Exclude<keyof PipelineState, 'success' | 'resultMessage'>;
export type StepOutput = Partial<Pick<PipelineState, OutputKey>>;

/** 宿主能力与运行参数：独立只读通道，不进入 PipelineState。 */
export interface StepHost {
    context: any;
    options: any;
    taskPrompt: string;
    stateDir: string;
    conversation: { checkpoint(): void; discardSinceCheckpoint(): Promise<void> };
    log: {
        progress(phase: string): void;
        system(msg: string): void;
        success(msg: string): void;
        error(msg: string): void;
    };
    safeChat: (agentId: string, prompt: string, contextStr: string, timeoutMs: number, maxAttempts: number) => Promise<any>;
    buildWriterPrompt: (taskPrompt: string, baseFiles: ReadonlyMap<string, string>, feedback: string | null, maxEntries: number) => string;
    chatTimeoutFor: (baseFiles: ReadonlyMap<string, string>) => number;
    chatTimeoutForChars: (chars: number) => number;
    parseWriterDelta: (raw: string, maxChars?: number) => WriterDelta;
    mergeDelta: (base: ReadonlyMap<string, string>, delta: WriterDelta, workspaceDir: string) => Map<string, string>;
    parseReviewVerdict: (raw: string) => any;
    isSensitiveReviewFile: (rel: string) => boolean;
    sniffTestCommand: (workspaceDir: string) => { command: string; args: string[] };
    formatDigestDiff: (diffs: string[], maxEntries?: number) => string;
    buildManifest: (baseFiles: ReadonlyMap<string, string>, maxEntries: number) => string;
    foundationReviewFiles: readonly string[];
    lockReviewDigestFiles: readonly string[];
    lockReviewDigestSet: ReadonlySet<string>;
    suspiciousRe: RegExp;
    reviewerPrompt: string;
}

/** 旁路事件：状态迁移完成后通知订阅者，不参与主干判定。 */
export type TransitionEvent = { from: State; event: ReasonCode; to: State };
export type TransitionListener = (event: TransitionEvent) => void;

/** feedback 入参：WorkflowState.feedback 的只读快照，与 StepResult.feedback 出参对称。 */
export interface StepContext {
    currentState: State;
    taskId: string;
    workspaceDir: string;
    stateManager: StateManager;
    sandboxPlan: ExecutionPolicy;
    round: number;
    feedback: string | null;
    pipelineState: Readonly<PipelineState>;
    /** 任务锁存续信号：锁丢失即 abort，供 runner 终止子进程；@transient，绝不进入 WorkflowState。 */
    lockSignal: AbortSignal;
    host: StepHost;
}

/**
 * - success 仅当 HUMAN_GATE + OK 时为 true；由 pipeline 断言校验。
 * - diagnostics / feedback 与 output 平级，是独立通道；不参与 OutputKey，也不进入 PipelineState。
 */
export interface StepResult {
    output: StepOutput;
    diagnostics?: Record<string, unknown>;
    feedback?: string;
    /** 跨步消息传递（如 HUMAN_GATE 的成功消息），独立于 output，不参与 OutputKey 推导。 */
    message?: string;
    reasonCode: ReasonCode;
    success: boolean;
}
