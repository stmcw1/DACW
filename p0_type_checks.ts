/**
 * P0 三条 tsc 验证（v10 §3.3）。仅类型检查，不参与构建。
 * @ts-expect-error 必须真实命中；未命中时 tsc 会报 unused directive，即验证失败。
 */
import type { OutputKey, PipelineState, StepOutput, StepResult } from './types';

// 验证 1：ReadonlyMap 拦 .set()
declare const pipelineState: PipelineState;
// @ts-expect-error ReadonlyMap 没有 set()
pipelineState.baseFiles.set('x', 'y');

// 验证 2：StepOutput 写法 A 编译通过
const outputEmpty: StepOutput = {};
const outputPartial: StepOutput = { finalFiles: null };
declare const baseFiles: ReadonlyMap<string, string>;
const outputBaseFiles: StepOutput = { baseFiles };

// @ts-expect-error success 被 OutputKey 排除
const badSuccess: StepOutput = { success: true };
// @ts-expect-error resultMessage 被 OutputKey 排除
const badResultMessage: StepOutput = { resultMessage: 'x' };
// @ts-expect-error feedback 不是 StepOutput 字段
const badFeedback: StepOutput = { feedback: 'x' };
// @ts-expect-error diagnostics 不是 StepOutput 字段
const badDiagnostics: StepOutput = { diagnostics: {} };
// @ts-expect-error 未知键不能写入 StepOutput
const badUnknown: StepOutput = { unknownKey: 1 };

// 验证 3：diagnostics / feedback 是 StepResult 平级字段，且不参与 OutputKey
declare const stepResult: StepResult;
const diagnostics: Record<string, unknown> | undefined = stepResult.diagnostics;
const feedback: string | undefined = stepResult.feedback;
const output: StepOutput = stepResult.output;

type Assert<T extends true> = T;
type CheckNoFeedback = Assert<'feedback' extends OutputKey ? false : true>;
type CheckNoDiagnostics = Assert<'diagnostics' extends OutputKey ? false : true>;
type CheckNoSuccess = Assert<'success' extends OutputKey ? false : true>;
type CheckNoResultMessage = Assert<'resultMessage' extends OutputKey ? false : true>;

// @ts-expect-error StepResult 必须有 reasonCode
const missingReasonCode: StepResult = { output: {}, success: false };
// @ts-expect-error success 必须是 boolean
const wrongSuccessType: StepResult = { output: {}, reasonCode: 'OK', success: 'yes' };
