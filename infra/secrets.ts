/**
 * 秘密检测与脱敏：写手输出扫描（B 组）与运行机输出脱敏（C 组）共用同一套模式。
 * 属「已知五类」启发式，不构成保证；只对完整文本一次性脱敏（流式逐 chunk 会漏掉被切开的密钥）。
 */

export interface SecretPattern {
    /** 人话类别名（写入日志/审计，不含原文）。 */
    category: string;
    /** 非全局正则（test() 无状态；脱敏时按需构造全局副本）。 */
    re: RegExp;
}

/** 五类凭据模式；顺序即匹配/替换优先级。 */
export const SECRET_PATTERNS: SecretPattern[] = [
    { category: 'PEM 私钥', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { category: 'AWS Access Key', re: /AKIA[0-9A-Z]{16}/ },
    { category: 'GitHub Token', re: /ghp_[A-Za-z0-9]{36}/ },
    { category: 'Slack Token', re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
    { category: 'OpenAI Key', re: /sk-[A-Za-z0-9]{32,}/ },
];

export interface WriterDeltaLike {
    changed: { file: string; code: string }[];
}

/** 扫描写手输出：首个命中即返回 `{ file, category }`（不返回命中的原文）。 */
export function scanWriterOutputForSecrets(delta: WriterDeltaLike): { file: string; category: string } | null {
    for (const item of delta.changed) {
        for (const pattern of SECRET_PATTERNS) {
            if (pattern.re.test(item.code)) return { file: item.file, category: pattern.category };
        }
    }
    return null;
}

/** 把整段文本中的凭据替换为 `[REDACTED:<类别>]`；不修改入参。 */
export function redactSecretsInText(text: string): string {
    if (!text) return text;
    let redacted = text;
    for (const { category, re } of SECRET_PATTERNS) {
        const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
        redacted = redacted.replace(new RegExp(re.source, flags), `[REDACTED:${category}]`);
    }
    return redacted;
}
