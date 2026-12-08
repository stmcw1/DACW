import * as fsSync from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { diffDigest, enumerateWorkspace, fingerprintProtectedDirs, safeReadBufferForReview, safeReadForReview } from '../workspace/workspace_fs';
import type { DacwStepContext, StepOutcome } from './shared';

export async function run(ctx: DacwStepContext): Promise<StepOutcome> {
    const p = ctx.pipelineState;
    const host = ctx.host;
    const options = host.options;
    const stateManager = ctx.stateManager;
    const postDigest = p.postDigest!;
    const postProtected = p.postProtected!;
    host.log.progress('审查员代码审计中...');

    let actualCodes = '';
    let readFailed = false;
    let readErrorMsg = '';
    let reviewTruncated = false;
    let reviewPartial = false;
    const iteratedKeys: string[] = [];
    const reviewExcluded = new Set<string>();
    const truncatedFiles: string[] = [];
    const unreviewedFiles: string[] = [];
    const lockDigestFiles: string[] = [];

    const appendReviewChunk = (chunk: string): boolean => {
        const remaining = options.reviewInputMaxChars - actualCodes.length;
        if (chunk.length <= remaining) {
            actualCodes += chunk;
            return true;
        }
        if (remaining > 200) actualCodes += chunk.slice(0, remaining) + '\n[...DACW 审查输入达到上限，后续内容已截断...]';
        else actualCodes += '\n[...DACW 审查输入达到上限，余下内容未送入审查...]';
        reviewTruncated = true;
        host.log.error(`审查输入超过 ${options.reviewInputMaxChars} 字符上限，已截断；结论将附带人工确认提示。`);
        return false;
    };
    const appendReviewFile = (label: string, code: string): boolean => {
        let capped = code;
        if (code.length > options.reviewFileMaxChars) {
            capped = code.slice(0, options.reviewFileMaxChars)
                + `\n[...DACW 单文件超过 ${options.reviewFileMaxChars} 字符，已截断...]`;
            reviewTruncated = true;
            truncatedFiles.push(`${label}（截断于 ${options.reviewFileMaxChars} 字符，原文件 ${code.length} 字符）`);
        }
        return appendReviewChunk(`\n\n--- 文件: ${label} ---\n${capped}`);
    };
    const describeReviewIncompleteness = (): string => {
        const lines: string[] = [];
        lines.push(`审查不完整：reviewTruncated=${reviewTruncated}，reviewPartial=${reviewPartial}。`);
        if (unreviewedFiles.length > 0) {
            const shown = unreviewedFiles.slice(0, 20).join(', ');
            lines.push(`未送审文件（${unreviewedFiles.length}）：${shown}${unreviewedFiles.length > 20 ? ' …' : ''}`);
        }
        if (truncatedFiles.length > 0) {
            const shown = truncatedFiles.slice(0, 20).join('；');
            lines.push(`单文件截断（${truncatedFiles.length}）：${shown}${truncatedFiles.length > 20 ? ' …' : ''}`);
        }
        if (lockDigestFiles.length > 0) {
            lines.push(`仅摘要送审的锁文件（${lockDigestFiles.length}）：${lockDigestFiles.join(', ')}`
                + '（锁文件完整性由测试前后 SHA256 对账保证，未送语义审查）');
        }
        lines.push(`总输入上限：${actualCodes.length}/${options.reviewInputMaxChars} 字符`
            + (actualCodes.length >= options.reviewInputMaxChars ? '（已达上限）' : ''));
        return lines.join('\n');
    };

    try {
        const reviewed = new Set<string>();
        const reviewKeys = Array.from(postDigest.keys());
        for (let i = 0; i < reviewKeys.length; i += 1) {
            const rel = reviewKeys[i];
            const relDisplay = rel.split(path.sep).join('/');
            if (host.isSensitiveReviewFile(relDisplay)) {
                reviewExcluded.add(relDisplay);
                host.log.error(`[审查排除] 敏感文件未送入模型审查：${relDisplay}（仍在交付清单中，请人工审阅）`);
                continue;
            }
            iteratedKeys.push(rel);
            if (host.lockReviewDigestSet.has(relDisplay)) continue;
            try {
                const code = await safeReadForReview(ctx.workspaceDir, rel);
                if (!appendReviewFile(relDisplay, code)) {
                    truncatedFiles.push(`${relDisplay}（受总输入上限 ${options.reviewInputMaxChars} 字符限制，未能完整送审）`);
                    const remainingKeys = reviewKeys.slice(i + 1).map((key) => key.split(path.sep).join('/'));
                    for (const key of remainingKeys) {
                        if (host.isSensitiveReviewFile(key)) reviewExcluded.add(key);
                    }
                    unreviewedFiles.push(...remainingKeys.filter((key) => !host.isSensitiveReviewFile(key)));
                    break;
                }
                reviewed.add(relDisplay);
            } catch (e: any) {
                readFailed = true;
                readErrorMsg = `读取文件 ${relDisplay} 失败: ${e.message}`;
                break;
            }
        }

        if (!readFailed) {
            for (const f of host.foundationReviewFiles) {
                if (reviewed.has(f)) continue;
                if (!fsSync.existsSync(path.join(path.resolve(ctx.workspaceDir), f))) continue;
                try {
                    const code = await safeReadForReview(ctx.workspaceDir, f);
                    if (!appendReviewFile(`${f}（地基文件）`, code)) {
                        truncatedFiles.push(`${f}（地基文件，受总输入上限 ${options.reviewInputMaxChars} 字符限制）`);
                        break;
                    }
                    reviewed.add(f);
                } catch (e: any) {
                    readFailed = true;
                    readErrorMsg = `读取地基文件 ${f} 失败: ${e.message}`;
                    break;
                }
            }
            for (const f of host.lockReviewDigestSet) {
                if (!fsSync.existsSync(path.join(path.resolve(ctx.workspaceDir), f))) continue;
                try {
                    const digest = crypto.createHash('sha256').update(await safeReadBufferForReview(ctx.workspaceDir, f)).digest('hex');
                    lockDigestFiles.push(f);
                    reviewPartial = true;
                    if (!appendReviewChunk(`\n\n--- 文件: ${f}（SHA256 摘要，全文过长不送审） ---\n${digest}`)) break;
                } catch (e: any) {
                    readFailed = true;
                    readErrorMsg = `读取锁文件 ${f} 摘要失败: ${e.message}`;
                    break;
                }
            }
        }
    } catch (readErr: any) {
        readFailed = true;
        readErrorMsg = `意外错误: ${readErr.message}`;
    }

    if (readFailed) {
        await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = `审查前读取文件失败：${readErrorMsg}`; });
        host.log.error(`审查前读取文件失败，强制转人工：${readErrorMsg}`);
        return {
            output: {},
            reasonCode: 'REVIEW_READ_FAILED',
            success: false,
            message: `审查前文件完整性校验失败，需人工介入：${readErrorMsg}`,
        };
    }

    const excludedForAudit = Array.from(reviewExcluded).sort();
    await stateManager.update((s: any) => {
        s.reviewExcluded = excludedForAudit.length > 0 ? excludedForAudit : null;
    });

    if (iteratedKeys.length === 0 && reviewExcluded.size > 0) {
        const message = `本次无任何文件送模型审查，全部需人工确认（${excludedForAudit.length} 个敏感文件被排除：`
            + `${excludedForAudit.slice(0, 20).join(', ')}${excludedForAudit.length > 20 ? ' …' : ''}）。已拒绝 success:true。`;
        await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        host.log.error(message);
        return { output: {}, reasonCode: 'ZERO_REVIEW', success: false, message };
    }

    const reviewOutcome = await host.safeChat(
        'reviewer-agent', host.reviewerPrompt,
        `任务需求如下：\n${host.taskPrompt}\n\n本次工作区的所有代码文件如下：\n${actualCodes}`,
        host.chatTimeoutForChars(actualCodes.length + host.taskPrompt.length), options.chatMaxAttempts);

    if (!reviewOutcome.ok) {
        if (reviewOutcome.aborted) return { output: {}, reasonCode: 'ABORTED', success: false };
        host.log.error('审查接口异常，打回重写。');
        const feedback = '[系统警告] 上一轮审查接口异常，请按输出协议 v2 输出本轮变更。';
        return { output: {}, reasonCode: 'REVIEWER_FAILED', success: false, feedback };
    }

    const reviewResult = reviewOutcome.text;
    await stateManager.update((s: any) => { s.reviewResult = reviewResult; });

    const parsedVerdict = host.parseReviewVerdict(reviewResult);
    if (parsedVerdict === null) {
        host.log.error('审查输出不是合法裁决 JSON，按 REJECTED 处理，打回重写。');
        const feedback = '[系统警告] 审查者输出格式非法，必须为 JSON {"verdict":"PASS"|"REJECTED"}，请修复后重新提交。';
        return { output: {}, reasonCode: 'REJECTED', success: false, feedback };
    }
    if (parsedVerdict.verdict === 'REJECTED') {
        host.log.error('审查未通过（REJECTED），打回重写。');
        const feedback = `[上一轮审查未通过（REJECTED），请修复]\n问题清单：${JSON.stringify(parsedVerdict.reasons)}\n（审查者原始输出：${reviewResult}）`;
        return { output: {}, reasonCode: 'REJECTED', success: false, feedback };
    }

    if (host.suspiciousRe.test(reviewResult)) {
        await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; });
        host.log.error('审查 verdict 为 PASS，但包含可疑字样，转人工闸门。');
        return {
            output: {},
            reasonCode: 'SUSPICIOUS_SIGNAL',
            success: false,
            message: '审查结果存在可疑信号（PASS 但含 REJECTED/BYPASS 字样），需人工确认',
        };
    }

    const reviewIncomplete = reviewTruncated || reviewPartial;
    const escapedIncomplete = reviewIncomplete && options.allowTruncatedReview === true;
    if (reviewIncomplete && !escapedIncomplete) {
        const detail = describeReviewIncompleteness();
        const message = `审查不完整，拒绝 success:true（默认 fail-closed）：\n${detail}\n`
            + '放行必须显式设置 config.allowTruncatedReview: true（降低安全保证）；'
            + '或缩小工作区 / 提高 reviewInputMaxChars、reviewFileMaxChars 后重试。';
        await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        host.log.error(message);
        return { output: {}, reasonCode: 'REVIEW_INCOMPLETE', success: false, message };
    }

    let recheckDigest: Map<string, string>;
    let recheckProtected: Map<string, string>;
    try {
        recheckDigest = await enumerateWorkspace(ctx.workspaceDir);
        recheckProtected = await fingerprintProtectedDirs(ctx.workspaceDir);
    } catch (e: any) {
        const message = `最终一致性校验失败（审查期间工作区不可完整枚举），需人工介入：${e.message}`;
        await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        host.log.error(message);
        return { output: {}, reasonCode: 'REVALIDATION_FAILED', success: false, message };
    }
    let finalFiles = p.finalFiles;
    const boundaryProblems: string[] = [];
    const sameKeySet = (keys: readonly string[], expected: Map<string, string>): boolean =>
        keys.length === expected.size && keys.every((key) => expected.has(key));
    const reviewedOrExcluded = new Set<string>([...iteratedKeys, ...reviewExcluded]);
    if (!escapedIncomplete && reviewedOrExcluded.size !== postDigest.size) {
        const missing = Array.from(postDigest.keys()).filter((key) => !reviewedOrExcluded.has(key));
        boundaryProblems.push(`审查覆盖与对账清单不一致（已审 ${iteratedKeys.length} + 敏感排除 ${reviewExcluded.size} / 清单 ${postDigest.size}；`
            + '审查输入可能因字符上限被截断，不能视为完整审查）'
            + (missing.length > 0 ? `；未覆盖：${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ' …' : ''}` : ''));
    }
    if (finalFiles === null || !sameKeySet(finalFiles, postDigest as Map<string, string>)) {
        boundaryProblems.push('finalFiles 与 postDigest 不一致');
    }
    const reviewWindowDiff = diffDigest(postDigest as Map<string, string>, recheckDigest);
    if (reviewWindowDiff.length > 0) {
        boundaryProblems.push(`审查期间工作区文件发生变动：\n${host.formatDigestDiff(reviewWindowDiff)}`);
    }
    const reviewWindowProtected = diffDigest(postProtected as Map<string, string>, recheckProtected);
    if (reviewWindowProtected.length > 0) {
        boundaryProblems.push(`审查期间受保护目录顶层条目发生变动：\n${host.formatDigestDiff(reviewWindowProtected)}`);
    }
    if (boundaryProblems.length > 0) {
        const message = `最终一致性断言失败（${boundaryProblems.length} 项），拒绝 success:true，需人工介入。\n`
            + boundaryProblems.join('\n');
        await stateManager.update((s: any) => { s.status = 'NEED_HUMAN'; s.lastError = message; });
        host.log.error(message);
        return { output: {}, reasonCode: 'REVALIDATION_FAILED', success: false, message };
    }

    if (escapedIncomplete && finalFiles !== null) {
        const annotate = new Map<string, string>();
        for (const label of truncatedFiles) {
            const file = label.split('（')[0];
            if (file && !annotate.has(file)) annotate.set(file, '审查输入被截断，未完整送审');
        }
        for (const file of unreviewedFiles) {
            if (file && !annotate.has(file)) annotate.set(file, '未送审（审查输入上限）');
        }
        for (const file of lockDigestFiles) {
            if (!annotate.has(file)) annotate.set(file, '仅摘要送审，未语义审查');
        }
        finalFiles = finalFiles.map((file) => (annotate.has(file) ? `${file}（${annotate.get(file)}）` : file));
        host.log.error('[安全降级] allowTruncatedReview=true：本次审查不完整（截断/仅摘要），仍按配置放行 success:true；'
            + '该结果不构成完整审查保证，合入前必须人工确认未送审内容。');
    }

    return {
        output: {
            finalFiles,
            review: {
                iteratedKeys,
                reviewExcluded: Array.from(reviewExcluded),
                truncatedFiles,
                unreviewedFiles,
                lockDigestFiles,
                actualCodes,
                reviewTruncated,
                reviewPartial,
                escapedIncomplete,
            },
        },
        reasonCode: 'OK',
        success: false,
    };
}
