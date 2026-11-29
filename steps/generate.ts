import { getRun, type DacwStepContext, type StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const r = getRun(ctx);
    const { options, stateManager } = r;
    r.log.progress('写手思考中...');
    const writerOutcome = await r.safeChat(
        'writer-agent',
        r.buildWriterPrompt(r.taskPrompt, r.baseFiles, ctx.feedback, options.manifestMaxEntries),
        '', r.chatTimeoutFor(r.baseFiles), options.chatMaxAttempts);
    if (!writerOutcome.ok) {
        if (writerOutcome.aborted) {
            return { output: {}, reasonCode: 'ABORTED', success: false };
        }
        r.log.error(`写手调用失败：${writerOutcome.reason}`);
        const feedback = `[系统警告] 写手调用失败：${writerOutcome.reason}。\n请严格按输出协议 v2 输出 JSON。`;
        await stateManager.update((s: any) => { s.lastError = `写手阶段调用失败：${writerOutcome.reason}`; });
        await r.conversation.discardSinceCheckpoint();
        return { output: {}, reasonCode: 'WRITER_FAILED', success: false, feedback };
    }
    try {
        // TODO(P3): 强制走不可变重建
        r.delta = r.parseWriterDelta(writerOutcome.text, options.writerOutputMaxChars);
    } catch (e: any) {
        r.log.error(`写手输出解析失败：${e.message}`);
        const feedback = `[系统警告] 上一次写手阶段输出无法解析：${e.message}。\n请务必严格按输出协议 v2 输出合法 JSON（兼容旧版全量数组）。`;
        await stateManager.update((s: any) => { s.lastError = `写手阶段崩溃：${e.message}`; });
        await r.conversation.discardSinceCheckpoint();
        return { output: {}, reasonCode: 'PARSE_FAILED', success: false, feedback };
    }
    // TODO(P3): 主干断言收紧后，非 HUMAN_GATE 禁止返回 true
    return { output: {}, reasonCode: 'OK', success: true };
}
