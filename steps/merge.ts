import { safeCleanWorkspace, safeWriteFile } from '../workspace_fs';
import { getRun, type DacwStepContext, type StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const r = getRun(ctx);
    const { options, stateManager } = r;
    try {
        const nextBase = r.mergeDelta(r.baseFiles, r.delta, ctx.workspaceDir);
        await safeCleanWorkspace(ctx.workspaceDir);
        for (const [rel, content] of nextBase) {
            await safeWriteFile(ctx.workspaceDir, rel, content);
        }
        // TODO(P3): 强制走不可变重建
        r.baseFiles = nextBase;
        r.log.success(r.delta.legacyFull
            ? `写手已输出全量 ${r.delta.changed.length} 个文件（旧版格式，基线替换）`
            : `写手输出变更：+改 ${r.delta.changed.length} 个，-删 ${r.delta.deleted.length} 个（基线共 ${r.baseFiles.size} 文件）`);
        await stateManager.update((s: any) => {
            s.writtenFiles = r.buildManifest(r.baseFiles, options.manifestMaxEntries).replace(/\n/g, ', ');
        });
    } catch (e: any) {
        r.log.error(`写手输出合并/落盘失败：${e.message}`);
        throw new Error(`工作区落盘崩溃，一致性已破坏：${e.message}`);
    }
    // TODO(P3): 主干断言收紧后，非 HUMAN_GATE 禁止返回 true
    return { output: {}, reasonCode: 'OK', success: true };
}
