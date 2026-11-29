import { getRun, type DacwStepContext, type StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const r = getRun(ctx);
    r.log.progress('运行机测试中...');
    const sniffed = r.sniffTestCommand(ctx.workspaceDir);
    const testRun = await r.runner.run(sniffed.command, sniffed.args);
    await r.stateManager.update((s: any) => { s.testResult = testRun.output; });
    if (!testRun.success) {
        r.log.error(`测试未通过，打回重写。运行机输出：\n${testRun.output}`);
        const timeoutHint = testRun.timedOut ? '\n[注意] 本次为执行超时，请检查是否存在死循环、阻塞式 I/O 或等待用户输入。' : '';
        const feedback = `[上一轮测试失败日志，请修复]${timeoutHint}\n${testRun.output}`;
        return { output: {}, reasonCode: 'TEST_FAILED', success: false, feedback };
    }
    r.log.success('测试通过！');
    // TODO(P3): 主干断言收紧后，非 HUMAN_GATE 禁止返回 true
    return { output: {}, reasonCode: 'OK', success: true };
}
