import { captureRollbackPoint } from '../workspace/rollback';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { log, stateDir } = ctx.host;
    try {
        const rollbackPoint = await captureRollbackPoint(ctx.workspaceDir, stateDir, ctx.taskId);
        await ctx.stateManager.update((s: any) => { s.rollbackPoint = rollbackPoint; });
        log.system(`🔄 回滚点已记录：${rollbackPoint.mode === 'git'
            ? `git ${rollbackPoint.ref}`
            : `workspace 备份 ${rollbackPoint.ref}`}`);
    } catch (e: any) {
        await ctx.stateManager.update((s: any) => {
            s.status = 'NEED_HUMAN';
            s.lastError = `回滚点捕获失败：${e.message}`;
        });
        log.error(`回滚点捕获失败，本次任务不启动：${e.message}`);
        return {
            output: {},
            reasonCode: 'ROLLBACK_CAPTURE_FAILED',
            success: false,
            message: `无法记录回滚点（${e.message}），本次任务不启动`,
        };
    }
    return { output: { rollbackPointCaptured: true }, reasonCode: 'OK', success: false };
}
