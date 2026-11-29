import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { options, log, safeChat, buildWriterPrompt, chatTimeoutFor, parseWriterDelta } = ctx.host;
    log.progress('写手思考中...');
    const writerOutcome = await safeChat(
        'writer-agent',
        buildWriterPrompt(ctx.host.taskPrompt, ctx.pipelineState.baseFiles, ctx.feedback, options.manifestMaxEntries),
        '', chatTimeoutFor(ctx.pipelineState.baseFiles), options.chatMaxAttempts);
    if (!writerOutcome.ok) {
        if (writerOutcome.aborted) {
            return { output: {}, reasonCode: 'ABORTED', success: false };
        }
        log.error(`写手调用失败：${writerOutcome.reason}`);
        const feedback = `[系统警告] 写手调用失败：${writerOutcome.reason}。\n请严格按输出协议 v2 输出 JSON。`;
        await ctx.stateManager.update((s: any) => { s.lastError = `写手阶段调用失败：${writerOutcome.reason}`; });
        await ctx.host.conversation.discardSinceCheckpoint();
        return { output: {}, reasonCode: 'WRITER_FAILED', success: false, feedback };
    }
    let writerDelta;
    try {
        writerDelta = parseWriterDelta(writerOutcome.text, options.writerOutputMaxChars);
    } catch (e: any) {
        log.error(`写手输出解析失败：${e.message}`);
        const feedback = `[系统警告] 上一次写手阶段输出无法解析：${e.message}。\n请务必严格按输出协议 v2 输出合法 JSON（兼容旧版全量数组）。`;
        await ctx.stateManager.update((s: any) => { s.lastError = `写手阶段崩溃：${e.message}`; });
        await ctx.host.conversation.discardSinceCheckpoint();
        return { output: {}, reasonCode: 'PARSE_FAILED', success: false, feedback };
    }
    return { output: { writerDelta }, reasonCode: 'OK', success: false };
}
