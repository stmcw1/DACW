import { buildSandboxConsentRequest, describePolicy, detectDocker, resolveExecutionPolicy } from '../sandbox';
import { Runner } from '../runner';
import { getRun, type DacwStepContext, type StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const r = getRun(ctx);
    const { options, stateManager } = r;
    const plan: any = await resolveExecutionPolicy(options.sandbox, options.sandboxDetect ?? detectDocker);
    // TODO(P3): 强制走不可变重建
    r.sandboxPlan = plan;
    r.log.system(`🛡️ 测试执行策略：${describePolicy(plan)}`);
    if (plan.kind === 'blocked' && plan.mode === 'auto') {
        const consentRequest = buildSandboxConsentRequest(plan);
        r.log.error(`[沙盒] ${consentRequest.message}\n${consentRequest.detail}`);
        let consent: any;
        if (typeof r.context.askUserQuestion === 'function') {
            try {
                consent = await r.context.askUserQuestion(consentRequest);
            } catch (e: any) {
                consent = { decision: 'unavailable', reason: `交互确认失败：${e?.message ?? String(e)}` };
            }
        } else {
            consent = { decision: 'unavailable', reason: '宿主未提供交互确认能力（ctx.userQuestions 不可用）' };
        }
        if (consent.decision === 'disable_sandbox') {
            r.sandboxDisabledByConsent = true;
            r.sandboxPlan = { kind: 'host' };
            r.log.error('[安全降级] 用户已确认关闭沙盒模式：本次运行将以宿主用户全权限执行 AI 生成的测试代码，直接接触宿主系统。');
        } else {
            const why = consent.decision === 'keep_sandbox' ? '用户选择保持沙盒模式（取消本次运行）' : consent.reason;
            const message = `${consentRequest.message}\n${consentRequest.detail}\n处理结果：未关闭沙盒（${why}）。`
                + '已拒绝运行，未在宿主执行任何测试代码。可安装/启动 Docker 后重试；'
                + '或在明确接受风险后显式设置 config.sandbox.mode: "host"（宿主直执，无隔离）。';
            await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = '沙盒不可用且未获关闭确认，测试未执行'; });
            r.log.error(message);
            return { output: {}, reasonCode: 'SANDBOX_BLOCKED', success: false, message };
        }
    } else if (plan.kind === 'blocked') {
        const message = `sandbox.mode="docker" 要求容器执行，但 Docker 不可用：${plan.reason}。`
            + '已拒绝运行，未在宿主执行任何测试代码（不询问、不静默降级）。'
            + '请安装/启动 Docker 后重试；或显式设置 sandbox.mode: "auto"（不可用时交互确认）或 "host"（接受宿主执行风险）。';
        await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = 'docker 模式不可用，测试未执行'; });
        r.log.error(message);
        return { output: {}, reasonCode: 'SANDBOX_BLOCKED', success: false, message };
    }
    r.runner = new Runner(ctx.workspaceDir, r.sandboxPlan);
    if (r.sandboxPlan.kind === 'host' && !r.sandboxDisabledByConsent && options.sandboxExplicit) {
        r.log.error('[警告] 你显式配置了 sandbox.mode="host"：测试将以宿主用户全权限直接执行（无隔离），'
            + '写手产出的任意代码——包括 package.json 的 test/pretest 等脚本——都将在你的账号下运行。'
            + '子代理工具隔离与审查者审计均不构成对测试进程的约束。');
    }
    // TODO(P3): 主干断言收紧后，非 HUMAN_GATE 禁止返回 true
    return { output: {}, reasonCode: 'OK', success: true };
}
