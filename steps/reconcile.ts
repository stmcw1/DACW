import { diffDigest, enumerateWorkspace, fingerprintProtectedDirs } from '../workspace_fs';
import { getRun, type DacwStepContext, type StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const r = getRun(ctx);
    r.log.progress('测试后对账中...');
    try {
        // TODO(P3): 强制走不可变重建
        r.postDigest = await enumerateWorkspace(ctx.workspaceDir);
        r.postProtected = await fingerprintProtectedDirs(ctx.workspaceDir);
    } catch (e: any) {
        await r.stateManager.update((s: any) => {
            s.status = 'NEED_HUMAN';
            s.lastError = `测试后对账失败：${e.message}`;
        });
        r.log.error(`测试后对账失败（最终交付物不可完整枚举），强制转人工：${e.message}`);
        return {
            output: {},
            reasonCode: 'RECONCILE_FAILED',
            success: false,
            message: `测试后无法枚举最终交付物（工作区不可完整枚举），需人工介入：${e.message}`,
        };
    }
    const digestDiff = diffDigest(r.preDigest!, r.postDigest);
    if (digestDiff.length > 0) {
        const message = `测试后对账不通过：测试执行改变了交付物（${digestDiff.length} 处差异），`
            + `已阻止进入审查，需人工介入。\n${r.formatDigestDiff(digestDiff)}`;
        await r.stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        r.log.error(message);
        return { output: {}, reasonCode: 'RECONCILE_FAILED', success: false, message };
    }
    const protectedDiff = diffDigest(r.preProtected!, r.postProtected);
    if (protectedDiff.length > 0) {
        const message = `测试后对账不通过：根级受保护目录（.git / node_modules）在测试期被改动`
            + `（${protectedDiff.length} 处差异），已阻止进入审查，需人工介入。\n${r.formatDigestDiff(protectedDiff)}`;
        await r.stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        r.log.error(message);
        return { output: {}, reasonCode: 'RECONCILE_FAILED', success: false, message };
    }
    r.finalFiles = Array.from(r.postDigest.keys());
    r.log.success(`测试后对账通过：${r.postDigest.size} 个交付文件与基线一致`);
    // TODO(P3): 主干断言收紧后，非 HUMAN_GATE 禁止返回 true
    return { output: {}, reasonCode: 'OK', success: true };
}
