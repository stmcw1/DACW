import type { DacwStepContext, StepOutcome } from './shared';

/** dotnet 首次还原 + 编译远超运行机默认的 60s；超时会被判成测试失败并白白消耗轮次。 */
const DOTNET_BUILD_TIMEOUT_MS = 300_000;

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { log, sniffTestCommand } = ctx.host;
    log.progress('运行机测试中...');
    let sniffed: { command: string; args: string[] };
    try {
        sniffed = sniffTestCommand(ctx.workspaceDir);
    } catch (e: any) {
        const message = e?.message ?? String(e);
        log.error(message);
        await ctx.stateManager.update((s: any) => { s.lastError = message; });
        const feedback = `[系统警告] ${message}。请补充 package.json 的 test 脚本或项目标记文件，或人工指定测试命令。`;
        return { output: {}, reasonCode: 'TEST_FAILED', success: false, feedback, message };
    }
    const testRun = await ctx.pipelineState.runner.run(
        sniffed.command,
        sniffed.args,
        sniffed.command === 'dotnet' ? DOTNET_BUILD_TIMEOUT_MS : undefined,
    );
    await ctx.stateManager.update((s: any) => { s.testResult = testRun.output; });
    if (!testRun.success) {
        log.error(`测试未通过，打回重写。运行机输出：\n${testRun.output}`);
        const timeoutHint = testRun.timedOut ? '\n[注意] 本次为执行超时，请检查是否存在死循环、阻塞式 I/O 或等待用户输入。' : '';
        const feedback = `[上一轮测试失败日志，请修复]${timeoutHint}\n${testRun.output}`;
        return { output: {}, reasonCode: 'TEST_FAILED', success: false, feedback };
    }
    log.success('测试通过！');
    return { output: {}, reasonCode: 'OK', success: false };
}
