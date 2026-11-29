import * as path from 'path';
import * as crypto from 'crypto';
import { enumerateWorkspace, fingerprintProtectedDirs } from '../workspace/workspace_fs';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { log } = ctx.host;
    const baseDigest = new Map<string, string>();
    for (const [rel, content] of ctx.pipelineState.baseFiles) {
        baseDigest.set(rel.split(path.sep).join('/'), crypto.createHash('sha256').update(content, 'utf8').digest('hex'));
    }
    let preDigest: Map<string, string>;
    let preProtected: Map<string, string>;
    try {
        preDigest = await enumerateWorkspace(ctx.workspaceDir);
        preProtected = await fingerprintProtectedDirs(ctx.workspaceDir);
    } catch (e: any) {
        await ctx.stateManager.update((s: any) => {
            s.status = 'NEED_HUMAN';
            s.lastError = `测试前快照失败：${e.message}`;
        });
        log.error(`测试前快照失败（工作区不可完整枚举），强制转人工：${e.message}`);
        return {
            output: {},
            reasonCode: 'SNAPSHOT_FAILED',
            success: false,
            message: `无法建立测试前快照（工作区不可完整枚举），需人工介入：${e.message}`,
            diagnostics: { detail: `工作区枚举失败：${e.message}` },
        };
    }
    const baselineMismatch: string[] = [];
    for (const [rel, digest] of baseDigest) {
        if (preDigest.get(rel) !== digest) baselineMismatch.push(rel);
    }
    if (baselineMismatch.length === 0) {
        return { output: { preDigest, preProtected }, reasonCode: 'OK', success: false };
    }
    const detail = baselineMismatch.slice(0, 20).join(', ')
        + (baselineMismatch.length > 20 ? ` …（共 ${baselineMismatch.length} 个）` : '');
    await ctx.stateManager.update((s: any) => {
        s.status = 'NEED_HUMAN';
        s.lastError = `落盘后基线校验失败：${detail}`;
    });
    log.error(`落盘后基线校验失败（工作区与基线不一致），强制转人工：${detail}`);
    return {
        output: {},
        reasonCode: 'SNAPSHOT_FAILED',
        success: false,
        message: `写入后的工作区与基线不一致（${baselineMismatch.length} 个文件），需人工介入：${detail}`,
        diagnostics: { detail },
    };
}
