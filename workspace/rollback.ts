/** 回滚点捕获与回滚执行；文件操作来自 workspace_fs.ts，不反向被依赖。 */
import * as path from 'path';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { StateManager } from '../core/state_manager';
import type { RollbackPoint, RollbackRecord, RollbackMode, StateChecksumFn } from '../core/state_manager';
import { isValidWorkspaceMarker } from './marker';
import { enumerateWorkspace, listRootFoundationFiles, safeCleanWorkspace } from './workspace_fs';

const execFileAsync = promisify(execFile);

/** 任务开始前捕获回滚点：有 .git 记录 HEAD；否则整目录备份（排除 .git/node_modules/.dacw-workspace）。 */
export async function captureRollbackPoint(
    workspaceDir: string,
    stateDir: string,
    rawTaskId: string,
): Promise<RollbackPoint> {
    const resolvedWorkspace = path.resolve(workspaceDir);
    const resolvedStateDir = path.resolve(stateDir);
    // 状态目录不能位于工作区内，否则备份会递归包含自身
    if (resolvedStateDir === resolvedWorkspace
        || resolvedStateDir.startsWith(resolvedWorkspace + path.sep)) {
        throw new Error(`[安全拦截] stateDir 不能位于工作区内：${resolvedStateDir}`);
    }
    // 工作区可能尚未创建（引擎/插件在准入阶段会创建）：先确保目录存在，备份空目录也是合法回滚点。
    await fs.mkdir(resolvedWorkspace, { recursive: true });
    const capturedAt = new Date().toISOString();
    const gitDir = path.join(resolvedWorkspace, '.git');

    if (fsSync.existsSync(gitDir)) {
        try {
            const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
                cwd: resolvedWorkspace,
                timeout: 5000,
                windowsHide: true,
            });
            const ref = stdout.trim();
            if (!ref) throw new Error('git rev-parse HEAD 返回空');
            return { mode: 'git', ref, capturedAt };
        } catch (e: any) {
            // fail-closed：语义不能混——用户以为是 git 回滚，实际却是 DACW 恢复整目录。
            throw new Error(`检测到 .git 但无法读取 HEAD（仓库可能损坏）：${e?.message ?? String(e)}`);
        }
    }

    // 1.1.1：记录任务开始时根级地基文件快照（空工作区显式 []，与「键缺失」区分）。
    // 回滚时据此清理任务期间新增的地基文件；快照读取失败 → 抛错（回滚点捕获失败 → 任务不启动）。
    const foundationAtStart = await listRootFoundationFiles(resolvedWorkspace);

    // workspace 模式：整目录备份
    const backupKey = crypto.createHash('sha256')
        .update(String(rawTaskId) + '\n' + resolvedWorkspace)
        .digest('hex').slice(0, 8);
    const backupDir = path.join(resolvedStateDir, 'backup', backupKey);
    await fs.rm(backupDir, { recursive: true, force: true });   // 同 taskId 重跑：旧备份作废
    await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
    try {
        await fs.cp(resolvedWorkspace, backupDir, {
            recursive: true,
            filter: (src: string) => {
                const base = path.basename(src);
                return base !== '.git' && base !== 'node_modules' && base !== '.dacw-workspace';
            },
        });
    } catch (e: any) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => { });
        throw new Error(`工作区备份失败：${e?.message ?? String(e)}`);
    }
    return { mode: 'workspace', ref: backupKey, capturedAt, foundationAtStart };
}

/** 回滚执行结果。 */
export interface RollbackResult {
    success: boolean;
    mode: RollbackMode | null;
    record: RollbackRecord | null;
    message: string;
}

/** 回滚执行前回调的上下文（供调用方做人工确认 / 二次授权）。 */
export interface RollbackExecutionInfo {
    mode: RollbackMode;
    rollbackPoint: RollbackPoint;
    workspaceDir: string;
    taskId: string;
}

/** 回滚执行前回调：正常返回 → 继续执行；抛错 → 整次回滚中止（不写审计、不改工作区）。 */
export type RollbackBeforeExecute = (info: RollbackExecutionInfo) => Promise<void>;

/**
 * 执行一次任务回滚：先校验工作区标记并载入状态；git 模式只返回命令提示（不执行 git）；
 * workspace 模式从备份恢复，并按 foundationAtStart 三态清理任务期间新增的根级地基文件；
 * 所有失败 fail-closed，回滚后任务终止。onBeforeExecute 用于人工确认，抛错即中止。
 */
export async function rollbackTask(
    stateDir: string,
    rawTaskId: string,
    workspaceDir: string,
    reason: string = '用户请求回滚',
    checksumFn?: StateChecksumFn,
    onBeforeExecute?: RollbackBeforeExecute,
): Promise<RollbackResult> {
    const resolvedWorkspace = path.resolve(workspaceDir);
    const resolvedStateDir = path.resolve(stateDir);
    const fail = (message: string, mode: RollbackMode | null = null, record: RollbackRecord | null = null): RollbackResult =>
        ({ success: false, mode, record, message });

    let markerContent: string | null = null;
    try {
        markerContent = await fs.readFile(path.join(resolvedWorkspace, '.dacw-workspace'), 'utf8');
    } catch {
        markerContent = null;
    }
    if (!isValidWorkspaceMarker(markerContent)) {
        return fail('工作区无合法 DACW 标记，拒绝回滚');
    }

    // 2. 载入状态（rawTaskId + workspaceDir 参与状态文件名哈希 → 路径不一致天然找不到，防错配）
    const stateManager = new StateManager(resolvedStateDir, rawTaskId, resolvedWorkspace, checksumFn);
    let state;
    try {
        state = await stateManager.load();
    } catch (e: any) {
        return fail(`状态文件校验失败，拒绝回滚：${e?.message ?? String(e)}`);
    }
    if (state === null) {
        return fail(`未找到任务 ${rawTaskId} 的状态记录`);
    }

    const rollbackPoint = state.rollbackPoint;
    if (!rollbackPoint) {
        return fail('该任务未记录回滚点（可能在回滚点捕获失败后终止，或无回滚能力）');
    }

    let beforeDigest: Map<string, string>;
    try {
        beforeDigest = await enumerateWorkspace(resolvedWorkspace);
    } catch (e: any) {
        return fail(`回滚前枚举工作区失败，拒绝回滚：${e?.message ?? String(e)}`);
    }
    const beforeFiles = Array.from(beforeDigest.keys());
    const at = new Date().toISOString();

    // 可选执行前回调（人工确认）：在模式分支之前调用；抛错直接冒泡（不写审计、不改工作区）。
    if (typeof onBeforeExecute === 'function') {
        await onBeforeExecute({
            mode: rollbackPoint.mode === 'git' ? 'git-hint' : 'workspace-restore',
            rollbackPoint,
            workspaceDir,
            taskId: rawTaskId,
        });
    }

    let record: RollbackRecord;
    let message: string;

    if (rollbackPoint.mode === 'git') {
        // git 模式：只给提示，不执行任何 git 命令。
        const hint = [
            `git reset --hard ${rollbackPoint.ref}`,
            '',
            '# 注意：本次任务可能新增了未跟踪文件，reset --hard 不会删除它们。',
            '# 如需清理，手动执行以下命令——它会删除工作区内所有未跟踪文件（含你自己创建的）：',
            '# git clean -fd',
        ].join('\n');
        record = {
            at, reason, mode: 'git-hint', rollbackPoint: rollbackPoint.ref,
            beforeFiles, afterFiles: beforeFiles, executed: false, hint,
        };
        message = `检测到 git 仓库。DACW 不执行 git 命令，请手动回滚：\n${hint}\n\n`
            + `回滚点：${rollbackPoint.ref}\n捕获时间：${rollbackPoint.capturedAt}`;
    } else {
        const backupDir = path.join(resolvedStateDir, 'backup', rollbackPoint.ref);
        if (!fsSync.existsSync(backupDir)) {
            return fail(`备份目录不存在（可能已被清理）：${backupDir}`);
        }
        try {
            await safeCleanWorkspace(resolvedWorkspace);
            // 地基文件三态清理（仅根级）：undefined=跳过（旧 state）；[]=清理全部；非空=只清理不在快照中的。
            if (Array.isArray(rollbackPoint.foundationAtStart)) {
                const keptFoundation = new Set(rollbackPoint.foundationAtStart);
                for (const name of await listRootFoundationFiles(resolvedWorkspace)) {
                    if (keptFoundation.has(name)) continue;
                    await fs.unlink(path.join(resolvedWorkspace, name));
                }
            }
            await fs.cp(backupDir, resolvedWorkspace, {
                recursive: true,
                filter: (src: string) => {
                    const base = path.basename(src);
                    return base !== '.git' && base !== 'node_modules' && base !== '.dacw-workspace';
                },
            });
        } catch (e: any) {
            return fail(`从备份恢复失败（工作区可能处于半恢复状态，需人工检查）：${e?.message ?? String(e)}`,
                'workspace-restore');
        }
        let afterFiles: string[];
        try {
            afterFiles = Array.from((await enumerateWorkspace(resolvedWorkspace)).keys());
        } catch (e: any) {
            return fail(`回滚后枚举工作区失败（工作区已恢复，需人工检查）：${e?.message ?? String(e)}`,
                'workspace-restore');
        }
        // 备份保留供审计与重试，不删除。
        record = {
            at, reason, mode: 'workspace-restore', rollbackPoint: rollbackPoint.ref,
            beforeFiles, afterFiles, executed: true,
        };
        message = `已从工作区备份回滚 ${beforeFiles.length} → ${afterFiles.length} 个文件；`
            + `备份目录保留供审计/重试：${backupDir}`;
    }

    // 写审计：回滚后任务必须终止（工作区内容 ≠ baseFiles）。
    try {
        await stateManager.update((s) => {
            s.rollback = record;
            s.status = 'NEED_HUMAN';
            s.currentState = 'NEED_HUMAN';
            s.phase = 'terminal';
            s.lastError = '已回滚，任务终止';
        });
    } catch (e: any) {
        return fail(`${message}\n但回滚审计写入失败（工作区已${record.executed ? '回滚' : '未变更'}）：${e?.message ?? String(e)}`,
            record.mode, record);
    }

    return { success: true, mode: record.mode, record, message };
}
