/** 仅类型检查；@ts-expect-error 未命中时 tsc 报 unused directive 即失败。 */
import type { OutputKey, PipelineState, ReviewState, StepOutput, StepResult } from './types';

declare const pipelineState: PipelineState;
// @ts-expect-error ReadonlyMap 没有 set()
pipelineState.baseFiles.set('x', 'y');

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

declare const readonlyFinalFiles: readonly string[];
// @ts-expect-error readonly string[] 没有 push
readonlyFinalFiles.push('x');

declare const readonlyReview: ReviewState;
// @ts-expect-error readonly string[] 没有 push
readonlyReview.iteratedKeys.push('a');
// @ts-expect-error readonly string[] 没有 push
readonlyReview.unreviewedFiles.push('a');
// @ts-expect-error readonly string[] 没有 push
readonlyReview.lockDigestFiles.push('a');
