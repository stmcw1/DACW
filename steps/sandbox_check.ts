import { buildSandboxConsentRequest, describePolicy, detectDocker, resolveExecutionPolicy } from '../infra/sandbox';
import { Runner } from '../core/runner';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const { options, log, context } = ctx.host;
    const plan: any = await resolveExecutionPolicy(options.sandbox, options.sandboxDetect ?? detectDocker);
    log.system(`🛡️ 测试执行策略：${describePolicy(plan)}`);
    let sandboxDisabledByConsent = false;
    if (plan.kind === 'blocked' && plan.mode === 'auto') {
        const consentRequest = buildSandboxConsentRequest(plan);
        log.error(`[沙盒] ${consentRequest.message}\n${consentRequest.detail}`);
        let consent: any;
        if (typeof context.askUserQuestion === 'function') {
            try {
                consent = await context.askUserQuestion(consentRequest);
            } catch (e: any) {
                consent = { decision: 'unavailable', reason: `交互确认失败：${e?.message ?? String(e)}` };
            }
        } else {
            consent = { decision: 'unavailable', reason: '宿主未提供交互确认能力（ctx.userQuestions 不可用）' };
        }
        if (consent.decision === 'disable_sandbox') {
            sandboxDisabledByConsent = true;
            log.error('[安全降级] 用户已确认关闭沙盒模式：本次运行将以宿主用户全权限执行 AI 生成的测试代码，直接接触宿主系统。');
        } else {
            const why = consent.decision === 'keep_sandbox' ? '用户选择保持沙盒模式（取消本次运行）' : consent.reason;
            const message = `${consentRequest.message}\n${consentRequest.detail}\n处理结果：未关闭沙盒（${why}）。`
                + '已拒绝运行，未在宿主执行任何测试代码。可安装/启动 Docker 后重试；'
                + '或在明确接受风险后显式设置 config.sandbox.mode: "host"（宿主直执，无隔离）。';
            await ctx.stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = '沙盒不可用且未获关闭确认，测试未执行'; });
            log.error(message);
            return { output: {}, reasonCode: 'SANDBOX_BLOCKED', success: false, message };
        }
    } else if (plan.kind === 'blocked') {
        const message = `sandbox.mode="docker" 要求容器执行，但 Docker 不可用：${plan.reason}。`
            + '已拒绝运行，未在宿主执行任何测试代码（不询问、不静默降级）。'
            + '请安装/启动 Docker 后重试；或显式设置 sandbox.mode: "auto"（不可用时交互确认）或 "host"（接受宿主执行风险）。';
        await ctx.stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = 'docker 模式不可用，测试未执行'; });
        log.error(message);
        return { output: {}, reasonCode: 'SANDBOX_BLOCKED', success: false, message };
    }
    const effectivePlan = sandboxDisabledByConsent ? { kind: 'host' as const } : plan;
    const runner = new Runner(ctx.workspaceDir, effectivePlan, ctx.lockSignal);
    if (effectivePlan.kind === 'host' && !sandboxDisabledByConsent && options.sandboxExplicit) {
        log.error('[警告] 你显式配置了 sandbox.mode="host"：测试将以宿主用户全权限直接执行（无隔离），'
            + '写手产出的任意代码——包括 package.json 的 test/pretest 等脚本——都将在你的账号下运行。'
            + '子代理工具隔离与审查者审计均不构成对测试进程的约束。');
    }
    return {
        output: {
            sandboxPlan: effectivePlan as any,
            runner,
            sandboxDisabledByConsent,
        },
        reasonCode: 'OK',
        success: false,
    };
}
