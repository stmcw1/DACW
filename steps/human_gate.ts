import * as fsSync from 'fs';
import * as path from 'path';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const p = ctx.pipelineState;
    const host = ctx.host;
    const options = host.options;
    await ctx.stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; });
    host.log.success('全链路通过！进入人工闸门审核。');
    let finalFiles = p.finalFiles;
    const deliveredFiles = finalFiles ?? Array.from(p.baseFiles.keys());
    const totalLines = deliveredFiles.reduce((sum: number, rel: string) => {
        const content = p.baseFiles.get(rel);
        if (content !== undefined) return sum + content.split('\n').length;
        try { return sum + fsSync.readFileSync(path.join(ctx.workspaceDir, rel), 'utf8').split('\n').length; }
        catch { return sum; }
    }, 0);
    if (finalFiles !== null) {
        finalFiles = finalFiles.map((rel) => (host.isSensitiveReviewFile(rel) ? `${rel}（敏感·未送审）` : rel));
    }
    const review = p.review;
    const escapedIncomplete = review?.escapedIncomplete ?? false;
    const reviewExcluded = review?.reviewExcluded ?? [];
    const linesNote = `（交付 ${deliveredFiles.length} 个文件，合计 ${totalLines} 行）`;
    const truncatedNote = escapedIncomplete
        ? '（【安全降级】审查不完整：allowTruncatedReview=true 放行了截断/仅摘要送审；未送审项已标注在 files 中）'
        : '';
    const sensitiveNote = reviewExcluded.length > 0
        ? `（敏感文件未送模型审查，请在合入前人工审阅：${reviewExcluded.slice(0, 10).join(', ')}${reviewExcluded.length > 10 ? ' …' : ''}）`
        : '';
    const sandboxNote = p.sandboxPlan.kind === 'docker'
        ? '（测试在一次性容器内执行：无网络、只读根文件系统、非 root、资源受限）'
        : p.sandboxDisabledByConsent
            ? '（【安全降级】用户已确认关闭沙盒：测试以宿主用户全权限执行——写手产出的代码已在你的账号下运行）'
            : options.sandboxExplicit
                ? '（警告：测试以宿主用户全权限执行——写手产出的代码已在你的账号下运行）'
                : '（默认策略：测试以宿主用户权限执行，未做隔离）';
    return {
        output: { finalFiles },
        reasonCode: 'OK',
        success: true,
        message: `代码已通过机器测试与审查，需人工确认合入${sandboxNote}${truncatedNote}${sensitiveNote}${linesNote}`,
    };
}
