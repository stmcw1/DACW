import { diffDigest, enumerateWorkspace, fingerprintProtectedDirs } from '../workspace/workspace_fs';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { log, formatDigestDiff } = ctx.host;
    log.progress('测试后对账中...');
    let postDigest: Map<string, string>;
    let postProtected: Map<string, string>;
    try {
        postDigest = await enumerateWorkspace(ctx.workspaceDir);
        postProtected = await fingerprintProtectedDirs(ctx.workspaceDir);
    } catch (e: any) {
        await ctx.stateManager.update((s: any) => {
            s.status = 'NEED_HUMAN';
            s.lastError = `测试后对账失败：${e.message}`;
        });
        log.error(`测试后对账失败（最终交付物不可完整枚举），强制转人工：${e.message}`);
        return {
            output: {},
            reasonCode: 'RECONCILE_FAILED',
            success: false,
            message: `测试后无法枚举最终交付物（工作区不可完整枚举），需人工介入：${e.message}`,
        };
    }
    const digestDiff = diffDigest(ctx.pipelineState.preDigest! as Map<string, string>, postDigest);
    if (digestDiff.length > 0) {
        const message = `测试后对账不通过：测试执行改变了交付物（${digestDiff.length} 处差异），`
            + `已阻止进入审查，需人工介入。\n${formatDigestDiff(digestDiff)}`;
        await ctx.stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        log.error(message);
        return { output: {}, reasonCode: 'RECONCILE_FAILED', success: false, message };
    }
    const protectedDiff = diffDigest(ctx.pipelineState.preProtected! as Map<string, string>, postProtected);
    if (protectedDiff.length > 0) {
        const message = `测试后对账不通过：根级受保护目录（.git / node_modules）在测试期被改动`
            + `（${protectedDiff.length} 处差异），已阻止进入审查，需人工介入。\n${formatDigestDiff(protectedDiff)}`;
        await ctx.stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        log.error(message);
        return { output: {}, reasonCode: 'RECONCILE_FAILED', success: false, message };
    }
    const finalFiles = Array.from(postDigest.keys());
    log.success(`测试后对账通过：${postDigest.size} 个交付文件与基线一致`);
    return { output: { postDigest, postProtected, finalFiles }, reasonCode: 'OK', success: false };
}
