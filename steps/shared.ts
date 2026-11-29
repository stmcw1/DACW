import type { PipelineState, StepContext, StepResult } from '../types';

/** Step 之间共享的运行态：只挂在 ctx.pipelineState.runtime 上，不进入持久化 state。 */
export interface DacwRuntime {
    context: any;
    options: any;
    taskPrompt: string;
    stateDir: string;
    stateManager: any;
    conversation: any;
    startTime: number;
    round: number;
    baseFiles: Map<string, string>;
    finalFiles: string[] | null;
    sandboxPlan: any;
    runner: any;
    sandboxDisabledByConsent: boolean;
    rollbackPointCaptured: boolean;
    abortError: () => Error;
    log: {
        progress: (phase: string) => void;
        system: (msg: string) => void;
        success: (msg: string) => void;
        error: (msg: string) => void;
    };
    safeChat: (agentId: string, prompt: string, contextStr: string, timeoutMs: number, maxAttempts: number) => Promise<any>;
    buildWriterPrompt: (taskPrompt: string, baseFiles: Map<string, string>, feedback: string | null, maxEntries: number) => string;
    chatTimeoutFor: (baseFiles: Map<string, string>) => number;
    chatTimeoutForChars: (chars: number) => number;
    parseWriterDelta: (raw: string, maxChars?: number) => any;
    mergeDelta: (base: Map<string, string>, delta: any, workspaceDir: string) => Map<string, string>;
    parseReviewVerdict: (raw: string) => any;
    isSensitiveReviewFile: (rel: string) => boolean;
    sniffTestCommand: (workspaceDir: string) => { command: string; args: string[] };
    formatDigestDiff: (diffs: string[], maxEntries?: number) => string;
    buildManifest: (baseFiles: Map<string, string>, maxEntries: number) => string;
    foundationReviewFiles: readonly string[];
    lockReviewDigestSet: Set<string>;
    suspiciousRe: RegExp;
    reviewerPrompt: string;
    delta?: any;
    preDigest?: Map<string, string>;
    preProtected?: Map<string, string>;
    postDigest?: Map<string, string>;
    postProtected?: Map<string, string>;
    review?: {
        escapedIncomplete: boolean;
        reviewExcluded: string[];
        finalFiles: string[];
    };
}

export type DacwStepContext = StepContext & {
    pipelineState: PipelineState & { runtime: DacwRuntime };
};

export type StepOutcome = StepResult & { message?: string };

export function getRun(ctx: DacwStepContext): DacwRuntime {
    const runtime = ctx.pipelineState.runtime;
    if (!runtime) throw new Error('StepContext.pipelineState.runtime 未注入');
    return runtime;
}
