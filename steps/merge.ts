import { safeCleanWorkspace, safeWriteFile } from '../workspace/workspace_fs';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { options, log, mergeDelta, buildManifest } = ctx.host;
    const baseFiles = ctx.pipelineState.baseFiles;
    const delta = ctx.pipelineState.writerDelta!;
    try {
        const nextBase = mergeDelta(baseFiles, delta, ctx.workspaceDir);
        await safeCleanWorkspace(ctx.workspaceDir);
        for (const [rel, content] of nextBase) {
            await safeWriteFile(ctx.workspaceDir, rel, content);
        }
        log.success(delta.legacyFull
            ? `写手已输出全量 ${delta.changed.length} 个文件（旧版格式，基线替换）`
            : `写手输出变更：+改 ${delta.changed.length} 个，-删 ${delta.deleted.length} 个（基线共 ${nextBase.size} 文件）`);
        await ctx.stateManager.update((s: any) => {
            s.writtenFiles = buildManifest(nextBase, options.manifestMaxEntries).replace(/\n/g, ', ');
        });
        return { output: { baseFiles: nextBase }, reasonCode: 'OK', success: false };
    } catch (e: any) {
        log.error(`写手输出合并/落盘失败：${e.message}`);
        throw new Error(`工作区落盘崩溃，一致性已破坏：${e.message}`);
    }
}
