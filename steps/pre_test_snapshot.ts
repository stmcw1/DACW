import * as path from 'path';
import * as crypto from 'crypto';
import { enumerateWorkspace, fingerprintProtectedDirs } from '../workspace_fs';
import { getRun, type DacwStepContext, type StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const r = getRun(ctx);
    const baseDigest = new Map<string, string>();
    for (const [rel, content] of r.baseFiles) {
        baseDigest.set(rel.split(path.sep).join('/'), crypto.createHash('sha256').update(content, 'utf8').digest('hex'));
    }
    try {
        // TODO(P3): 强制走不可变重建
        r.preDigest = await enumerateWorkspace(ctx.workspaceDir);
        r.preProtected = await fingerprintProtectedDirs(ctx.workspaceDir);
    } catch (e: any) {
        await r.stateManager.update((s: any) => {
            s.status = 'NEED_HUMAN';
            s.lastError = `测试前快照失败：${e.message}`;
        });
        r.log.error(`测试前快照失败（工作区不可完整枚举），强制转人工：${e.message}`);
        return {
            output: {},
            reasonCode: 'SNAPSHOT_FAILED',
            success: false,
            message: `无法建立测试前快照（工作区不可完整枚举），需人工介入：${e.message}`,
        };
    }
    const baselineMismatch: string[] = [];
    for (const [rel, digest] of baseDigest) {
        if (r.preDigest.get(rel) !== digest) baselineMismatch.push(rel);
    }
    // TODO(P3): 主干断言收紧后，非 HUMAN_GATE 禁止返回 true
    if (baselineMismatch.length === 0) return { output: {}, reasonCode: 'OK', success: true };
    const detail = baselineMismatch.slice(0, 20).join(', ')
        + (baselineMismatch.length > 20 ? ` …（共 ${baselineMismatch.length} 个）` : '');
    await r.stateManager.update((s: any) => {
        s.status = 'NEED_HUMAN';
        s.lastError = `落盘后基线校验失败：${detail}`;
    });
    r.log.error(`落盘后基线校验失败（工作区与基线不一致），强制转人工：${detail}`);
    return {
        output: {},
        reasonCode: 'SNAPSHOT_FAILED',
        success: false,
        message: `写入后的工作区与基线不一致（${baselineMismatch.length} 个文件），需人工介入：${detail}`,
    };
}
