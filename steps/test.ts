import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { DacwStepContext, StepOutcome } from './shared';

/** dotnet 首次还原 + 编译远超运行机默认的 60s；超时会被判成测试失败并白白消耗轮次。 */
const DOTNET_BUILD_TIMEOUT_MS = 300_000;

/**
 * dotnet build 必然在工程目录生成 bin/obj，测试后对账会把它判成"测试期新增文件"而转人工。
 * 用命令行全局属性把中间产物与输出重定向到工作区外：全局属性优先于工程文件里的同名设置，
 * 不依赖写手遵守，也不改动交付目录。
 */
export function dotnetScratchRedirectArgs(scratchDir: string): string[] {
    return [
        `-p:BaseIntermediateOutputPath=${path.join(scratchDir, 'obj')}${path.sep}`,
        `-p:OutputPath=${path.join(scratchDir, 'bin')}${path.sep}`,
    ];
}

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
    const usesDotnet = sniffed.command === 'dotnet';
    // 容器模式编译的是工作区副本，副本里的 bin/obj 随容器一起丢弃，无需重定向。
    const scratchDir = usesDotnet && ctx.sandboxPlan.kind === 'host'
        ? await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-dotnet-'))
        : null;
    const runArgs = scratchDir ? [...sniffed.args, ...dotnetScratchRedirectArgs(scratchDir)] : sniffed.args;
    let testRun: any;
    try {
        testRun = await ctx.pipelineState.runner.run(
            sniffed.command,
            runArgs,
            usesDotnet ? DOTNET_BUILD_TIMEOUT_MS : undefined,
        );
    } finally {
        if (scratchDir) await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
    }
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
