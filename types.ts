/// <reference lib="es2015.collection" />

/**
 * 2.0.0 P0 契约（冻结）。不 import 1.1.x，保证独立 tsc 编译；运行时句柄由 P1/P2 收紧。
 */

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

/** P0 只冻结可读 kind；P1 收紧。 */
export interface ExecutionPolicy {
    readonly kind: 'host' | 'docker' | 'blocked';
}

/** P0 占位；P1/P2 以真实类型收紧。 */
export interface Runner { }

/** P0 占位；P1 以真实类型收紧。 */
export interface StateManager { }

/**
 * baseFiles 是 ReadonlyMap：Step 不得 set/delete，需替换时通过 StepOutput 返回新 Map。
 * 无 feedback 字段：feedback 的唯一事实来源是 WorkflowState.feedback（见 StepContext / StepResult）。
 */
export interface PipelineState {
    baseFiles: ReadonlyMap<string, string>;
    finalFiles: string[] | null;
    sandboxPlan: ExecutionPolicy;
    runner: Runner;
    rollbackPointCaptured: boolean;
    sandboxDisabledByConsent: boolean;
    resultMessage: string | null;
    success: boolean;
    /** @transient 运行态袋：仅经 ctx.pipelineState 传递，不落盘；feedback 仍只走 StepContext/StepResult。 */
    runtime?: Record<string, any>;
}

/**
 * Step 可写回的 PipelineState 键：排除 success / resultMessage（由 pipeline 统一裁决与生成）。
 * diagnostics / feedback 不参与推导：它们是 StepResult 的平级字段，不进入 PipelineState。
 */
export type OutputKey = Exclude<keyof PipelineState, 'success' | 'resultMessage'>;
export type StepOutput = Partial<Pick<PipelineState, OutputKey>>;

/**
 * feedback 入参：WorkflowState.feedback 的只读快照，与 StepResult.feedback 出参对称。
 */
export interface StepContext {
    currentState: State;
    taskId: string;
    workspaceDir: string;
    stateManager: StateManager;
    sandboxPlan: ExecutionPolicy;
    round: number;
    feedback: string | null;
    pipelineState: Readonly<PipelineState>;
}

/**
 * - success 仅当 HUMAN_GATE + OK 时为 true；由 pipeline 断言校验。
 * - diagnostics / feedback 与 output 平级，是独立通道；可写任意键，不参与 OutputKey，也不进入 PipelineState。
 */
export interface StepResult {
    output: StepOutput;
    diagnostics?: Record<string, unknown>;
    feedback?: string;
    reasonCode: ReasonCode;
    success: boolean;
}
