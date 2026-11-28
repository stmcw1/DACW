import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';

/**
 * 状态校验：默认 SHA-256，防意外损坏/手滑改写，不防同账号本地用户重算；可注入 checksumFn（跨调用须与写入侧一致）。
 * writeChain 仅进程内互斥：多进程并发写同一 taskId 为 last-writer-wins。
 */

/** 状态校验函数：输入校验串 body，输出 checksum。默认内置 SHA-256。 */
export type StateChecksumFn = (body: string) => string;

export type WorkflowStatus = 'IDLE' | 'RUNNING' | 'NEED_HUMAN' | 'DONE';

/** 回滚点类型：git＝任务开始前的 HEAD commit；workspace＝备份目录名。 */
export type RollbackPointMode = 'git' | 'workspace';

/** 任务开始前捕获的回滚点（用于人工触发回滚）。 */
export interface RollbackPoint {
    mode: RollbackPointMode;
    /** git：commit hash；workspace：备份目录名。 */
    ref: string;
    /** 捕获时间（ISO 8601）。 */
    capturedAt: string;
    /**
     * 任务开始时根级地基文件快照（仅 workspace 模式）：
     * undefined=跳过清理；`[]`=清理全部；非空=只清理不在清单中的根级地基文件。
     */
    foundationAtStart?: string[];
}

/** 回滚执行方式：git-hint＝只给命令提示；workspace-restore＝从备份恢复。 */
export type RollbackMode = 'git-hint' | 'workspace-restore';

/** 回滚审计记录（写入 WorkflowState.rollback）。 */
export interface RollbackRecord {
    at: string;
    reason: string;
    mode: RollbackMode;
    rollbackPoint: string;
    beforeFiles: string[];
    /** git-hint 模式下与 beforeFiles 相同（DACW 未动工作区）。 */
    afterFiles: string[];
    executed: boolean;
    /** git-hint 模式下给用户的命令提示。 */
    hint?: string;
}


export interface WorkflowState {
    taskId: string;
    round: number;
    status: WorkflowStatus;
    taskPrompt: string;
    writtenFiles: string | null;   
    testResult: string | null;     
    reviewResult: string | null;
    /** 因敏感未送模型审查的交付文件（审计用）；null=无。 */
    reviewExcluded: string[] | null;
    /** 写手输出凭据命中记录（"文件:类别"，不含原文）；null=未命中或未启用。 */
    secretScanHits: string[] | null;
    /** 任务开始前的回滚点；null=未捕获。 */
    rollbackPoint: RollbackPoint | null;
    /** 回滚审计记录；null=未回滚。 */
    rollback: RollbackRecord | null;
    lastError: string | null;      
}

interface PersistedState {
    version: 1;                    
    taskId: string;
    round: number;
    status: WorkflowStatus;
    taskPrompt: string;
    writtenFiles: string | null;
    testResult: string | null;
    reviewResult: string | null;
    reviewExcluded: string[] | null;
    secretScanHits: string[] | null;
    rollbackPoint: RollbackPoint | null;
    rollback: RollbackRecord | null;
    lastError: string | null;
    checksum: string;
}

/** checksum 规范化序列化：12 个业务字段及顺序与旧版一致（不含 checksum/version）。 */
function serializeChecksumBody(state: WorkflowState): string {
    const {
        taskId, round, status, taskPrompt, writtenFiles, testResult, reviewResult,
        reviewExcluded, secretScanHits, rollbackPoint, rollback, lastError,
    } = state;
    return JSON.stringify({
        taskId, round, status, taskPrompt, writtenFiles, testResult, reviewResult,
        reviewExcluded: reviewExcluded ?? null,
        secretScanHits: secretScanHits ?? null,
        rollbackPoint: rollbackPoint ?? null,
        rollback: rollback ?? null,
        lastError,
    });
}

/** 内置确定性校验函数：SHA-256（默认；防意外损坏/手滑改写，不防同账号重算）。 */
const DEFAULT_CHECKSUM_FN: StateChecksumFn = (body) => crypto.createHash('sha256').update(body).digest('hex');

export class StateManager {
    private stateDir: string;
    private stateFilePath: string;
    private taskId: string;
    private readonly checksumFn: StateChecksumFn;

    private writeChain: Promise<unknown> = Promise.resolve();
    private authoritative: WorkflowState | null = null;
    private tmpSeq = 0;

    /**
     * checksumFn 省略时用内置 SHA-256；跨调用（如回滚）必须与写入侧一致。
     * rawTaskId 先消毒，再附加 SHA256(rawTaskId+workspaceDir) 短哈希作文件名后缀，避免碰撞。
     */
    constructor(stateDir: string, rawTaskId: string, workspaceDir: string, checksumFn?: StateChecksumFn) {
        const safeTaskId = rawTaskId.replace(/[^a-zA-Z0-9_\-]/g, '_');
        // 哈希输入纳入 workspaceDir：不同工作区的同名任务不互相覆盖状态文件
        const idHash = crypto.createHash('sha256')
            .update(String(rawTaskId) + '\n' + String(workspaceDir))
            .digest('hex').slice(0, 8);
        this.taskId = safeTaskId;
        this.checksumFn = checksumFn ?? DEFAULT_CHECKSUM_FN;
        this.stateDir = path.resolve(stateDir);
        this.stateFilePath = path.join(this.stateDir, `state_${safeTaskId}_${idHash}.json`);
    }

    /**
     * 静态计算校验值（供回归测试/审计重算）：输入为 WorkflowState 的 12 个业务字段，
     * 不含 checksum/version；固定使用内置 SHA-256（注入自定义 checksumFn 的场景不适用）。
     */
    public static computeChecksum(state: WorkflowState): string {
        return DEFAULT_CHECKSUM_FN(serializeChecksumBody(state));
    }

    private checksumOf(state: WorkflowState): string {
        return this.checksumFn(serializeChecksumBody(state));
    }

    private async persist(state: WorkflowState): Promise<void> {
        await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
        const payload: PersistedState = { version: 1, ...state, checksum: this.checksumOf(state) };
        const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.${this.tmpSeq++}.tmp`;
        const fh = await fs.open(tmpPath, 'w', 0o600);
        try {
            await fh.writeFile(JSON.stringify(payload, null, 2), 'utf8');
            await fh.sync();
        } finally {
            await fh.close();
        }
        // Windows 下目标可能被杀软/索引器短暂占用导致 rename EPERM，小步退避重试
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
            // 失败路径清理 tmp 文件，防泄漏
            await fs.unlink(tmpPath).catch(() => { });
            throw renameErr;
        }
        try {
            // 目录 fsync 保证 rename 落盘；Windows 不支持目录句柄 fsync，失败属预期（静默跳过）
            const dh = await fs.open(this.stateDir, 'r');
            try { await dh.sync(); } finally { await dh.close(); }
        } catch { }
    }

    private async readFromDisk(): Promise<WorkflowState> {
        const raw = await fs.readFile(this.stateFilePath, 'utf8');
        const parsed = JSON.parse(raw) as PersistedState;
        if (parsed.version !== 1) {
            throw new Error(`[状态管理器] 状态文件格式版本不匹配：期望 1，收到 ${String((parsed as any).version)}`);
        }
        const { checksum, version, ...state } = parsed;
        void version;
        if (typeof checksum !== 'string' || checksum !== this.checksumOf(state as WorkflowState)) {
            throw new Error('[状态管理器] 状态文件校验失败（被外部篡改或密钥不匹配）');
        }
        return state as WorkflowState;
    }

    private enqueue<T>(job: () => Promise<T>): Promise<T> {
        const next = this.writeChain.then(job, job);
        this.writeChain = next.then(() => undefined, () => undefined);
        return next;
    }

    public async init(taskPrompt: string): Promise<WorkflowState> {
        return this.enqueue(async () => {
            const initial: WorkflowState = {
                taskId: this.taskId, round: 1, status: 'RUNNING', taskPrompt,
                writtenFiles: null, testResult: null, reviewResult: null,
                reviewExcluded: null, secretScanHits: null, rollbackPoint: null, rollback: null, lastError: null
            };
            await this.persist(initial);
            this.authoritative = initial;
            return initial;
        });
    }

    /** ENOENT → 新任务返回 null；校验失败/版本不匹配/IO 错误一律抛出（fail-closed）。 */
    public async load(): Promise<WorkflowState | null> {
        if (this.authoritative) return this.authoritative;
        return this.enqueue(async () => {
            if (this.authoritative) return this.authoritative;
            try {
                const s = await this.readFromDisk();
                this.authoritative = s;
                return s;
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
            if (draft.round < this.authoritative.round) {
                throw new Error(`[状态管理器] 拒绝过期写入：round ${draft.round} < 当前 ${this.authoritative.round}`);
            }
            await this.persist(draft);
            this.authoritative = draft;
            return draft;
        });
    }
}
