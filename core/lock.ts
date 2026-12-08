import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** 心跳超时阈值：`now - heartbeatAt > ttl` 才判定持有者已失联（残留判定不再依赖文件 mtime）。 */
export const LOCK_TTL_MS = 10 * 60 * 1000;
/** 心跳间隔：TTL 的 1/4，留出三次刷新余量再判残留。 */
export const HEARTBEAT_INTERVAL_MS = LOCK_TTL_MS / 4;

/** 锁丢失：心跳发现锁文件已不属于本任务（被 TTL 强抢、被删除或无法写入）。 */
export class LockLostError extends Error {
    constructor(message: string = '[DACW] 任务锁丢失：锁文件已不属于当前任务') {
        super(message);
        this.name = 'LockLostError';
    }
}

/** 锁文件单行 JSON；任何字段缺失或类型不符都按残留处理。 */
export interface LockRecord {
    uuid: string;
    pid: number;
    createdAt: number;
    heartbeatAt: number;
}

/** TTL / 心跳间隔 / 时钟 / 身份全部可注入：测试用短值，生产用默认常量。 */
export interface TaskLockOptions {
    ttlMs?: number;
    heartbeatIntervalMs?: number;
    now?: () => number;
    uuid?: string;
    pid?: number;
    /** 测试注入；默认 undefined 时用真实 fs。只注入 beat 路径用到的两个调用。 */
    fsOverride?: {
        readFileSync?: typeof fs.readFileSync;
        renameSync?: typeof fs.renameSync;
    };
    /** 连续心跳失败容忍上限，默认 3。约束：必须 ≤3（容忍窗口 M×interval 必须小于 ttl） */
    maxConsecutiveHeartbeatFailures?: number;
}

function parseLockRecord(raw: string): LockRecord | null {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.uuid !== 'string' || obj.uuid === '') return null;
    if (typeof obj.pid !== 'number' || !Number.isFinite(obj.pid)) return null;
    if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt)) return null;
    if (typeof obj.heartbeatAt !== 'number' || !Number.isFinite(obj.heartbeatAt)) return null;
    return { uuid: obj.uuid, pid: obj.pid, createdAt: obj.createdAt, heartbeatAt: obj.heartbeatAt };
}

/**
 * 工作区身份哈希：锁文件名带 workspace 哈希，避免不同工作区复用同名 taskId 被误判并发。
 * 归一化（绝对化 + 分隔符统一 + 小写）保证同一目录的不同写法得到同一哈希。
 */
function workspaceHash(workspaceRoot: string): string {
    const normalized = path.resolve(workspaceRoot).replace(/\\/g, '/').toLowerCase();
    return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
}

/**
 * 跨进程任务锁：UUID 标识持有者，心跳续期，release 前比对 UUID 防 ABA 误删。
 * 锁丢失通过 AbortSignal 通知外层，由外层终止在跑的子进程并收敛到 NEED_HUMAN。
 */
export class TaskLock {
    private readonly lockPath: string;
    private readonly ttlMs: number;
    private readonly heartbeatIntervalMs: number;
    private readonly now: () => number;
    private readonly pid: number;
    private readonly lockUuid: string;
    private readonly fsOverride: NonNullable<TaskLockOptions['fsOverride']>;
    private readonly maxConsecutiveHeartbeatFailures: number;
    private readonly notes: string[] = [];
    private readonly controller = new AbortController();

    private held = false;
    private createdAt = 0;
    private heartbeatAt = 0;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    /** 读失败与写失败共享同一计数器；仅在「读成功 + uuid 匹配 + 写成功」时清零。 */
    private consecutiveHeartbeatFailures = 0;

    constructor(stateDir: string, rawTaskId: string, workspaceRoot: string, options: TaskLockOptions = {}) {
        const safeTaskId = String(rawTaskId).replace(/[^a-zA-Z0-9_\-]/g, '_');
        const wsHash = workspaceHash(workspaceRoot);
        const maxFailures = options.maxConsecutiveHeartbeatFailures ?? 3;
        if (!Number.isInteger(maxFailures) || maxFailures < 1) {
            throw new Error(`[DACW] maxConsecutiveHeartbeatFailures 必须是正整数：${maxFailures}`);
        }
        if (maxFailures > 3) {
            throw new Error(`[DACW] maxConsecutiveHeartbeatFailures 不得超过 3（容忍窗口 ${maxFailures}×interval 会达到或超过 ttl）：${maxFailures}`);
        }
        this.lockPath = path.join(path.resolve(stateDir), 'locks', `${safeTaskId}-${wsHash}.lock`);
        this.ttlMs = options.ttlMs ?? LOCK_TTL_MS;
        this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? Math.floor(this.ttlMs / 4);
        this.now = options.now ?? Date.now;
        this.lockUuid = options.uuid ?? crypto.randomUUID();
        this.pid = options.pid ?? process.pid;
        this.fsOverride = options.fsOverride ?? {};
        this.maxConsecutiveHeartbeatFailures = maxFailures;
    }

    get path(): string {
        return this.lockPath;
    }

    /** 本锁的持有者标识；测试与诊断用。 */
    get uuid(): string {
        return this.lockUuid;
    }

    /** 锁丢失时 abort(reason=LockLostError)；未丢失则永不 abort。 */
    get signal(): AbortSignal {
        return this.controller.signal;
    }

    /** ABA 跳过、心跳异常等旁路记录，不参与主干判定。 */
    get diagnostics(): readonly string[] {
        return this.notes;
    }

    acquire(): void {
        if (this.held) throw new Error('[DACW] 任务锁已持有：禁止重复 acquire');
        fs.mkdirSync(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            let fd: number | null = null;
            try {
                fd = fs.openSync(this.lockPath, 'wx', 0o600);
            } catch (e: any) {
                if (e?.code !== 'EEXIST') throw e;
            }
            if (fd !== null) {
                const ts = this.now();
                this.createdAt = ts;
                this.heartbeatAt = ts;
                try {
                    fs.writeSync(fd, JSON.stringify(this.record()));
                } finally {
                    fs.closeSync(fd);
                }
                this.held = true;
                this.startHeartbeat();
                return;
            }
            const existing = this.readRecord();
            if (existing.alive) {
                throw new Error(`[DACW] 任务并发冲突：${this.lockPath} 已被占用且未超过 ${this.ttlMs / 60_000} 分钟；fail-closed 终止。`);
            }
            this.evictStale();
        }
        throw new Error(`[DACW] 任务锁获取失败：${this.lockPath} 连续 ${maxAttempts} 次被占用；fail-closed 终止。`);
    }

    release(): void {
        if (!this.held) return;
        this.held = false;
        this.stopHeartbeat();
        let raw: string;
        try {
            raw = fs.readFileSync(this.lockPath, 'utf8');
        } catch (e: any) {
            if (e?.code !== 'ENOENT') this.notes.push(`release 读取锁文件失败：${e?.message ?? String(e)}`);
            return;
        }
        const record = parseLockRecord(raw);
        if (!record) {
            this.notes.push('release 跳过删除：锁文件内容已非本锁格式（可能已被他人接管）');
            return;
        }
        if (record.uuid !== this.lockUuid) {
            this.notes.push(`release 跳过删除：锁文件 uuid=${record.uuid} 与自身 ${this.lockUuid} 不一致（ABA 防护）`);
            return;
        }
        try {
            fs.unlinkSync(this.lockPath);
        } catch (e: any) {
            if (e?.code !== 'ENOENT') this.notes.push(`release 删除锁文件失败：${e?.message ?? String(e)}`);
        }
    }

    private record(): LockRecord {
        return { uuid: this.lockUuid, pid: this.pid, createdAt: this.createdAt, heartbeatAt: this.heartbeatAt };
    }

    private readRecord(): { alive: boolean } {
        let raw: string;
        try {
            raw = fs.readFileSync(this.lockPath, 'utf8');
        } catch (e: any) {
            if (e?.code === 'ENOENT') return { alive: false };
            throw e;
        }
        const record = parseLockRecord(raw);
        if (!record) return { alive: false };
        return { alive: this.now() - record.heartbeatAt <= this.ttlMs };
    }

    /** 原子摘除残留锁：先 rename 到唯一名，再删该副本；失败说明已被别的进程摘走。 */
    private evictStale(): void {
        const stalePath = `${this.lockPath}.stale.${this.lockUuid}`;
        try {
            fs.renameSync(this.lockPath, stalePath);
        } catch (e: any) {
            if (e?.code === 'ENOENT') return;
            throw e;
        }
        try { fs.unlinkSync(stalePath); } catch { /* 清理失败不影响抢锁 */ }
    }

    private startHeartbeat(): void {
        if (this.heartbeatIntervalMs <= 0) return;
        this.heartbeatTimer = setInterval(() => { this.beat(); }, this.heartbeatIntervalMs);
        this.heartbeatTimer.unref?.();
    }

    private stopHeartbeat(): void {
        if (this.heartbeatTimer === null) return;
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
    }

    private beat(): void {
        if (!this.held) {
            this.stopHeartbeat();
            return;
        }
        const readFile = this.fsOverride.readFileSync ?? fs.readFileSync;
        let raw: string;
        try {
            raw = readFile(this.lockPath, 'utf8') as string;
        } catch (e: any) {
            this.handleBeatFailure('读取锁文件失败', e);
            return;
        }
        const record = parseLockRecord(raw);
        if (!record) {
            this.loseLock('锁文件内容无法解析（可能已被他人接管）');
            return;
        }
        if (record.uuid !== this.lockUuid) {
            this.loseLock(`锁文件 uuid=${record.uuid} 与自身 ${this.lockUuid} 不一致`);
            return;
        }
        this.heartbeatAt = this.now();
        try {
            this.writeAtomic(JSON.stringify({ ...record, heartbeatAt: this.heartbeatAt }));
        } catch (e: any) {
            this.handleBeatFailure('心跳写入失败', e);
            return;
        }
        if (this.consecutiveHeartbeatFailures > 0) {
            this.notes.push(`[DACW] 心跳恢复（此前连续失败 ${this.consecutiveHeartbeatFailures} 次）`);
            this.consecutiveHeartbeatFailures = 0;
        }
    }

    /** 瞬时 IO 冲突（EPERM/EBUSY/EACCES）计数容忍；其余错误按真丢失立即 fail-closed。 */
    private handleBeatFailure(stage: string, error: any): void {
        const code = String(error?.code ?? 'UNKNOWN');
        const message = error?.message ?? String(error);
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
            this.loseLock(`${stage}：${message}`);
            return;
        }
        this.consecutiveHeartbeatFailures += 1;
        const n = this.consecutiveHeartbeatFailures;
        const max = this.maxConsecutiveHeartbeatFailures;
        this.notes.push(`[DACW] 心跳连续失败 ${n}/${max}: ${code} ${message}`);
        if (n >= max) {
            this.notes.push(`[DACW] 心跳连续失败达到上限 ${max}，判定锁丢失`);
            this.loseLock(`心跳连续失败 ${n} 次（上限 ${max}）：${code}`);
        }
    }

    /** 临时文件 + rename 原子替换，避免截断写让并发方读到半个 JSON。 */
    private writeAtomic(content: string): void {
        const tmpPath = `${this.lockPath}.hb.${this.lockUuid}.tmp`;
        fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
        const renameFile = this.fsOverride.renameSync ?? fs.renameSync;
        try {
            renameFile(tmpPath, this.lockPath);
        } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch { /* 尽力清理 */ }
            throw e;
        }
    }

    private loseLock(detail: string): void {
        this.stopHeartbeat();
        if (this.controller.signal.aborted) return;
        const error = new LockLostError(`[DACW] 任务锁丢失：${detail}（${this.lockPath}）`);
        this.notes.push(error.message);
        this.controller.abort(error);
    }
}
