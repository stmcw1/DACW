import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import type { State, ReasonCode } from '../types';

export type StateChecksumFn = (body: string) => string;

export type WorkflowStatus = 'IDLE' | 'RUNNING' | 'NEED_HUMAN' | 'DONE';

export type RollbackPointMode = 'git' | 'workspace';

export interface RollbackPoint {
    mode: RollbackPointMode;
    ref: string;
    capturedAt: string;
    foundationAtStart?: string[];
}

export type RollbackMode = 'git-hint' | 'workspace-restore';

export interface RollbackRecord {
    at: string;
    reason: string;
    mode: RollbackMode;
    rollbackPoint: string;
    beforeFiles: string[];
    afterFiles: string[];
    executed: boolean;
    hint?: string;
}

export interface WorkflowState {
    version: 2;
    taskId: string;
    taskPrompt: string;
    round: number;
    status: WorkflowStatus;
    writtenFiles: string | null;
    testResult: string | null;
    reviewResult: string | null;
    reviewExcluded: string[] | null;
    secretScanHits: string[] | null;
    rollbackPoint: RollbackPoint | null;
    rollback: RollbackRecord | null;
    lastError: string | null;
    currentState: State;
    phase: 'idle' | 'running' | 'terminal';
    feedback: string | null;
    stepDiagnostics?: Record<string, unknown> | null;
    /** @transient 不落盘；每次 load 重新计算。 */
    corruptionFlags?: string[];
}

interface PersistedState {
    version: 2;
    taskId: string;
    taskPrompt: string;
    round: number;
    status: WorkflowStatus;
    writtenFiles: string | null;
    testResult: string | null;
    reviewResult: string | null;
    reviewExcluded: string[] | null;
    secretScanHits: string[] | null;
    rollbackPoint: RollbackPoint | null;
    rollback: RollbackRecord | null;
    lastError: string | null;
    currentState: State;
    phase: 'idle' | 'running' | 'terminal';
    feedback: string | null;
    stepDiagnostics?: Record<string, unknown> | null;
    checksum: string;
}

const VALID_STATES: readonly State[] = [
    'INIT', 'SANDBOX_CHECK', 'CAPTURE_ROLLBACK', 'GENERATE', 'MERGE', 'PRE_TEST_SNAPSHOT',
    'TEST', 'RECONCILE', 'REVIEW', 'HUMAN_GATE', 'NEED_HUMAN',
];
const VALID_PHASES = ['idle', 'running', 'terminal'] as const;

/** 1.x state 不兼容：version 检查在 checksum 之前，避免旧文件触发误导性校验错误。 */
function incompatibleStateError(version: unknown): Error {
    return new Error(
        `检测到 1.x 版本的 state 文件（version=${String(version)} 或 checksum 不匹配）。`
        + 'DACW 2.0.0 不兼容 1.x state，旧任务无法回滚。请使用 2.0.0 重新运行任务。',
    );
}

function serializeChecksumBody(state: WorkflowState): string {
    return JSON.stringify({
        version: state.version,
        taskId: state.taskId,
        taskPrompt: state.taskPrompt,
        round: state.round,
        status: state.status,
        writtenFiles: state.writtenFiles,
        testResult: state.testResult,
        reviewResult: state.reviewResult,
        reviewExcluded: state.reviewExcluded ?? null,
        secretScanHits: state.secretScanHits ?? null,
        rollbackPoint: state.rollbackPoint ?? null,
        rollback: state.rollback ?? null,
        lastError: state.lastError,
        currentState: state.currentState,
        phase: state.phase,
        feedback: state.feedback,
        stepDiagnostics: state.stepDiagnostics ?? null,
    });
}

function computeCorruptionFlags(state: WorkflowState): string[] {
    const flags: string[] = [];
    if (!VALID_STATES.includes(state.currentState)) {
        flags.push(`currentState 非法：${String(state.currentState)}`);
    }
    if (!(VALID_PHASES as readonly string[]).includes(state.phase)) {
        flags.push(`phase 非法：${String(state.phase)}`);
    }
    const rp = state.rollbackPoint;
    if (rp && typeof rp === 'object'
        && Object.prototype.hasOwnProperty.call(rp, 'foundationAtStart')
        && !Array.isArray(rp.foundationAtStart)) {
        flags.push('rollbackPoint.foundationAtStart 非数组');
    }
    return flags;
}

/** 校验：默认 SHA-256，防意外损坏/手滑改写，不防同账号重算；checksumFn 仅构造时注入。 */
const DEFAULT_CHECKSUM_FN: StateChecksumFn = (body) => crypto.createHash('sha256').update(body).digest('hex');

export class StateManager {
    private stateDir: string;
    private stateFilePath: string;
    private taskId: string;
    private readonly checksumFn: StateChecksumFn;

    private writeChain: Promise<unknown> = Promise.resolve();
    private authoritative: WorkflowState | null = null;
    private tmpSeq = 0;

    constructor(stateDir: string, rawTaskId: string, workspaceDir: string, checksumFn?: StateChecksumFn) {
        const safeTaskId = rawTaskId.replace(/[^a-zA-Z0-9_\-]/g, '_');
        const idHash = crypto.createHash('sha256')
            .update(String(rawTaskId) + '\n' + String(workspaceDir))
            .digest('hex').slice(0, 8);
        this.taskId = safeTaskId;
        this.checksumFn = checksumFn ?? DEFAULT_CHECKSUM_FN;
        this.stateDir = path.resolve(stateDir);
        this.stateFilePath = path.join(this.stateDir, `state_${safeTaskId}_${idHash}.json`);
    }

    /** 仅供回归/审计重算；固定内置 SHA-256。 */
    public static computeChecksum(state: WorkflowState): string {
        return DEFAULT_CHECKSUM_FN(serializeChecksumBody(state));
    }

    private checksumOf(state: WorkflowState): string {
        return this.checksumFn(serializeChecksumBody(state));
    }

    private enqueue<T>(job: () => Promise<T>): Promise<T> {
        const next = this.writeChain.then(job, job);
        this.writeChain = next.then(() => undefined, () => undefined);
        return next;
    }

    /** 两阶段写：tmp 落盘 + fsync → rename → 目录 fsync；corruptionFlags 不落盘。 */
    private async persist(state: WorkflowState): Promise<void> {
        await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
        const payload: PersistedState = {
            version: 2,
            taskId: state.taskId,
            taskPrompt: state.taskPrompt,
            round: state.round,
            status: state.status,
            writtenFiles: state.writtenFiles,
            testResult: state.testResult,
            reviewResult: state.reviewResult,
            reviewExcluded: state.reviewExcluded,
            secretScanHits: state.secretScanHits,
            rollbackPoint: state.rollbackPoint,
            rollback: state.rollback,
            lastError: state.lastError,
            currentState: state.currentState,
            phase: state.phase,
            feedback: state.feedback,
            stepDiagnostics: state.stepDiagnostics ?? null,
            checksum: this.checksumOf(state),
        };
        const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.${this.tmpSeq++}.tmp`;
        const fh = await fs.open(tmpPath, 'w', 0o600);
        try {
            await fh.writeFile(JSON.stringify(payload, null, 2), 'utf8');
            await fh.sync();
        } finally {
            await fh.close();
        }
        let renameErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await fs.rename(tmpPath, this.stateFilePath);
                renameErr = null;
                break;
            } catch (e: any) {
                renameErr = e;
                if (e?.code !== 'EPERM' && e?.code !== 'EACCES') break;
                await new Promise(r => setTimeout(r, 50 * (attempt + 1)));
            }
        }
        if (renameErr !== null) {
            await fs.unlink(tmpPath).catch(() => { });
            throw renameErr;
        }
        try {
            const dh = await fs.open(this.stateDir, 'r');
            try { await dh.sync(); } finally { await dh.close(); }
        } catch { }
    }

    private async readFromDisk(): Promise<WorkflowState> {
        const raw = await fs.readFile(this.stateFilePath, 'utf8');
        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new Error('[状态管理器] 状态文件损坏：不是合法 JSON');
        }
        if (parsed?.version !== 2) throw incompatibleStateError(parsed?.version);
        if (typeof parsed.checksum !== 'string') throw incompatibleStateError(parsed.version);
        const state: WorkflowState = {
            version: 2,
            taskId: parsed.taskId,
            taskPrompt: parsed.taskPrompt,
            round: parsed.round,
            status: parsed.status,
            writtenFiles: parsed.writtenFiles ?? null,
            testResult: parsed.testResult ?? null,
            reviewResult: parsed.reviewResult ?? null,
            reviewExcluded: parsed.reviewExcluded ?? null,
            secretScanHits: parsed.secretScanHits ?? null,
            rollbackPoint: parsed.rollbackPoint ?? null,
            rollback: parsed.rollback ?? null,
            lastError: parsed.lastError ?? null,
            currentState: parsed.currentState,
            phase: parsed.phase,
            feedback: parsed.feedback ?? null,
            stepDiagnostics: parsed.stepDiagnostics ?? null,
        };
        if (parsed.checksum !== this.checksumOf(state)) throw incompatibleStateError(parsed.version);
        const flags = computeCorruptionFlags(state);
        return flags.length > 0 ? { ...state, corruptionFlags: flags } : state;
    }

    public async init(taskPrompt: string): Promise<WorkflowState> {
        return this.enqueue(async () => {
            const initial: WorkflowState = {
                version: 2,
                taskId: this.taskId,
                taskPrompt,
                round: 1,
                status: 'RUNNING',
                writtenFiles: null,
                testResult: null,
                reviewResult: null,
                reviewExcluded: null,
                secretScanHits: null,
                rollbackPoint: null,
                rollback: null,
                lastError: null,
                currentState: 'INIT',
                phase: 'running',
                feedback: null,
                stepDiagnostics: null,
            };
            await this.persist(initial);
            this.authoritative = initial;
            return initial;
        });
    }

    /** 纯读：每次重新读盘并重算 flags，不信任缓存/文件内 flags。 */
    public async load(): Promise<WorkflowState | null> {
        return this.enqueue(async () => {
            try {
                const state = await this.readFromDisk();
                this.authoritative = state;
                return state;
            } catch (e: any) {
                if (e?.code === 'ENOENT') return null;
                throw e;
            }
        });
    }

    public async update(mutator: (state: WorkflowState) => void | Promise<void>): Promise<WorkflowState> {
        return this.enqueue(async () => {
            if (!this.authoritative) {
                throw new Error('[状态管理器] 状态未初始化，禁止 update（应先 init 或 load 恢复）');
            }
            const draft: WorkflowState = { ...this.authoritative };
            await mutator(draft);
            draft.version = 2;
            if (draft.round < this.authoritative.round) {
                throw new Error(`[状态管理器] 拒绝过期写入：round ${draft.round} < 当前 ${this.authoritative.round}`);
            }
            await this.persist(draft);
            this.authoritative = draft;
            return draft;
        });
    }

    public async saveRunning(partial: Partial<WorkflowState>): Promise<void> {
        return this.enqueue(async () => {
            if (!this.authoritative) {
                throw new Error('[状态管理器] 状态未初始化，禁止 saveRunning（应先 init 或 load 恢复）');
            }
            const draft: WorkflowState = { ...this.authoritative, ...partial, version: 2 };
            await this.persist(draft);
            this.authoritative = draft;
        });
    }

    public async saveTransition(
        from: State, reasonCode: ReasonCode, to: State, output: Record<string, unknown>,
    ): Promise<void> {
        void reasonCode;
        void output;
        return this.enqueue(async () => {
            if (!this.authoritative) {
                throw new Error('[状态管理器] 状态未初始化，禁止 saveTransition（应先 init 或 load 恢复）');
            }
            if (this.authoritative.currentState !== from) {
                throw new Error(`[状态管理器] 状态迁移不匹配：期望 ${from}，实际 ${this.authoritative.currentState}`);
            }
            const draft: WorkflowState = {
                ...this.authoritative,
                currentState: to,
                phase: to === 'NEED_HUMAN' ? 'terminal' : 'running',
                status: to === 'NEED_HUMAN' ? 'NEED_HUMAN' : this.authoritative.status,
            };
            await this.persist(draft);
            this.authoritative = draft;
        });
    }

    public static async getStateByTaskId(
        stateDir: string, rawTaskId: string, workspaceDir: string, checksumFn?: StateChecksumFn,
    ): Promise<WorkflowState | null> {
        return new StateManager(stateDir, rawTaskId, workspaceDir, checksumFn).load();
    }
}
