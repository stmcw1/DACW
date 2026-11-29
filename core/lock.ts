import * as fs from 'fs';
import * as path from 'path';

/** 锁文件超过该时长视为宿主异常退出残留，允许覆盖。 */
export const LOCK_TTL_MS = 10 * 60 * 1000;

export class TaskLock {
    private readonly lockPath: string;
    private held = false;

    constructor(stateDir: string, rawTaskId: string) {
        const safeTaskId = String(rawTaskId).replace(/[^a-zA-Z0-9_\-]/g, '_');
        this.lockPath = path.join(path.resolve(stateDir), 'locks', `${safeTaskId}.lock`);
    }

    get path(): string {
        return this.lockPath;
    }

    acquire(): void {
        fs.mkdirSync(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
        try {
            const fd = fs.openSync(this.lockPath, 'wx');
            fs.closeSync(fd);
            this.held = true;
            return;
        } catch (e: any) {
            if (e?.code !== 'EEXIST') throw e;
        }

        let stat: fs.Stats;
        try {
            stat = fs.statSync(this.lockPath);
        } catch (e: any) {
            if (e?.code !== 'ENOENT') throw e;
            const fd = fs.openSync(this.lockPath, 'wx');
            fs.closeSync(fd);
            this.held = true;
            return;
        }
        if (Date.now() - stat.mtimeMs <= LOCK_TTL_MS) {
            throw new Error(`[DACW] 任务并发冲突：${this.lockPath} 已被占用且未超过 ${LOCK_TTL_MS / 60_000} 分钟；fail-closed 终止。`);
        }
        try { fs.unlinkSync(this.lockPath); } catch (e: any) { if (e?.code !== 'ENOENT') throw e; }
        const fd = fs.openSync(this.lockPath, 'wx');
        fs.closeSync(fd);
        this.held = true;
    }

    release(): void {
        if (!this.held) return;
        this.held = false;
        try { fs.unlinkSync(this.lockPath); } catch { /* 不覆盖主干结果 */ }
    }
}
