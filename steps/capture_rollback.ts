import { captureRollbackPoint } from '../rollback';
import { getRun, type DacwStepContext, type StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const r = getRun(ctx);
    try {
        const rollbackPoint = await captureRollbackPoint(ctx.workspaceDir, r.stateDir, ctx.taskId);
        await r.stateManager.update((s: any) => { s.rollbackPoint = rollbackPoint; });
        // TODO(P3): 强制走不可变重建
        r.rollbackPointCaptured = true;
        r.log.system(`🔄 回滚点已记录：${rollbackPoint.mode === 'git'
            ? `git ${rollbackPoint.ref}`
            : `workspace 备份 ${rollbackPoint.ref}`}`);
    } catch (e: any) {
        await r.stateManager.update((s: any) => {
            s.status = 'NEED_HUMAN';
            s.lastError = `回滚点捕获失败：${e.message}`;
        });
        r.log.error(`回滚点捕获失败，本次任务不启动：${e.message}`);
        return {
            output: {},
            reasonCode: 'ROLLBACK_CAPTURE_FAILED',
            success: false,
            message: `无法记录回滚点（${e.message}），本次任务不启动`,
        };
    }
    // TODO(P3): 主干断言收紧后，非 HUMAN_GATE 禁止返回 true
    return { output: {}, reasonCode: 'OK', success: true };
}
