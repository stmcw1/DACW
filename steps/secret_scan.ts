import { scanWriterOutputForSecrets } from '../infra/secrets';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { options, log } = ctx.host;
    if (!options.secretScanEnabled) {
        log.error('[安全降级] secretScanEnabled=false：写手输出秘密扫描已关闭，'
            + '密钥可能进入代码/审查上下文；请仅在完全可信的场景下使用。');
        await ctx.stateManager.update((s: any) => {
            s.secretScanHits = null;
            s.lastError = '[安全降级] secretScanEnabled=false：本次运行未做写手输出秘密扫描';
        });
        return { output: {}, reasonCode: 'OK', success: false };
    }
    const secretHit = scanWriterOutputForSecrets(ctx.pipelineState.writerDelta!);
    await ctx.stateManager.update((s: any) => {
        s.secretScanHits = secretHit ? [`${secretHit.file}:${secretHit.category}`] : null;
    });
    if (!secretHit) return { output: {}, reasonCode: 'OK', success: false };
    log.error(`[秘密扫描] 写手输出命中凭据模式：${secretHit.file}（${secretHit.category}）；本轮已拒绝（不落盘、不测试、不记录原文）。`);
    await ctx.stateManager.update((s: any) => {
        s.lastError = `[秘密扫描] ${secretHit.file} 命中凭据类别 ${secretHit.category}，本轮已拒绝`;
    });
    const feedback = `[系统警告] 上一轮输出被秘密扫描拒绝：文件 ${secretHit.file} 命中凭据类别「${secretHit.category}」。`
        + '请移除真实密钥/凭据（反馈与日志不会回显密钥原文），改用环境变量或占位符后，'
        + '按输出协议 v2 重新输出本轮变更。';
    await ctx.host.conversation.discardSinceCheckpoint();
    return { output: {}, reasonCode: 'SECRET_HIT', success: false, feedback };
}
