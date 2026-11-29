/** 文件系统安全操作；rollback.ts 可依赖本文件，本文件不得反向依赖 rollback.ts。 */
import * as path from 'path';
import * as fs from 'fs/promises';
import * as crypto from 'crypto';

// 清理白名单（地基保护）：safeCleanWorkspace 保留 / mergeDelta 删除拦截 共用；含 DACW 自己的标记。
const CLEAN_PROTECTED_PATTERNS = [
    /^package\.json$/, /^package-lock\.json$/, /^tsconfig\.json$/, /^node_modules$/,
    /^requirements\.txt$/, /^Cargo\.toml$/, /^go\.mod$/, /^\.git$/,
    /^pnpm-lock\.yaml$/, /^yarn\.lock$/, /^pyproject\.toml$/, /^poetry\.lock$/, /^setup\.py$/,
    /^Cargo\.lock$/, /^go\.sum$/, /^\.dacw-workspace$/
];
export function isFoundationName(name: string): boolean {
    return CLEAN_PROTECTED_PATTERNS.some(p => p.test(name));
}

/** 列出根级地基文件（不递归）：排除 .git/node_modules/.dacw-workspace，仅普通文件并排序。 */
export async function listRootFoundationFiles(workspaceDir: string): Promise<string[]> {
    const resolved = path.resolve(workspaceDir);
    const entries = await fs.readdir(resolved, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.dacw-workspace') continue;
        if (!entry.isFile()) continue;
        if (!isFoundationName(entry.name)) continue;
        names.push(entry.name);
    }
    names.sort();
    return names;
}

/** 词法越权校验（不触 fs）：mergeDelta 与写手路径校验共用，防 `../` 逃逸 */
export function resolveInsideWorkspace(workspaceDir: string, relPath: string): string {
    const safeDir = path.resolve(workspaceDir);
    const target = path.resolve(safeDir, relPath);
    if (!target.startsWith(safeDir + path.sep) && target !== safeDir) {
        throw new Error(`[安全拦截] 试图越权写入工作区外部：${relPath}`);
    }
    return target;
}

/** 高危目录成员判定（写禁 + 删禁共用）：路径任一分段命中即拒 */
export function touchesRiskyDir(relPath: string): boolean {
    const parts = relPath.split(/[\\/]/);
    return parts.includes('.git') || parts.includes('node_modules');
}

/** 逐段检查已存在的路径祖先：任一段是符号链接或非目录即拒绝；必须在 mkdir 之前调用。 */
export async function assertNoSymlinkAncestors(realRoot: string, targetPath: string): Promise<void> {
    const relative = path.relative(realRoot, targetPath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`[安全拦截] 目标路径越过工作区真实根：${targetPath}`);
    }
    const segments = relative.split(path.sep).filter(Boolean);
    let current = realRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
        current = path.join(current, segments[i]);
        let stat: any;
        try {
            stat = await fs.lstat(current);
        } catch (e: any) {
            if (e.code === 'ENOENT') return;   // 其余段尚不存在，mkdir 会新建普通目录
            throw e;
        }
        if (stat.isSymbolicLink()) {
            throw new Error(`[安全拦截] 工作区路径包含符号链接：${path.relative(realRoot, current)}`);
        }
        if (!stat.isDirectory()) {
            throw new Error(`[安全拦截] 工作区路径包含非目录项：${path.relative(realRoot, current)}`);
        }
    }
}

/** 把工作区内的相对路径解析为经过符号链接校验的真实目标路径（读、写共用）。 */
export async function resolveInsideWorkspaceReal(workspaceDir: string, relPath: string): Promise<{ root: string; target: string }> {
    const safeDir = path.resolve(workspaceDir);
    const lexicalTarget = path.resolve(safeDir, relPath);
    if (!lexicalTarget.startsWith(safeDir + path.sep) && lexicalTarget !== safeDir) {
        throw new Error(`[安全拦截] 试图越权访问工作区外部：${relPath}`);
    }
    const root = await fs.realpath(safeDir);
    const target = path.resolve(root, path.relative(safeDir, lexicalTarget));
    await assertNoSymlinkAncestors(root, target);
    return { root, target };
}

/** 写入工作区文件：词法越权拦截 + realpath/逐段符号链接校验 + 真实父目录复核。 */
export async function safeWriteFile(workspaceDir: string, relativeFilePath: string, content: string) {
    // 词法校验（防 `../`）+ 高危目录拦截
    if (touchesRiskyDir(relativeFilePath)) {
        throw new Error(`[安全拦截] 禁止修改受保护目录（.git / node_modules）：${relativeFilePath}`);
    }

    // 真实路径 + 逐段符号链接校验（必须在 mkdir 之前）
    const { root, target: targetPath } = await resolveInsideWorkspaceReal(workspaceDir, relativeFilePath);

    const parentDir = path.dirname(targetPath);
    await fs.mkdir(parentDir, { recursive: true });

    try {
        const stat = await fs.lstat(targetPath);
        if (stat.isSymbolicLink()) {
            throw new Error(`[安全拦截] 目标文件本身是符号链接，拒绝写入：${relativeFilePath}`);
        }
    } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
    }

    const realParentDir = await fs.realpath(parentDir);
    if (!realParentDir.startsWith(root + path.sep) && realParentDir !== root) {
        throw new Error(`[安全拦截] 目标文件的真实父目录越权：${relativeFilePath}`);
    }

    await fs.writeFile(targetPath, content, 'utf-8');
}

/** 审查阶段的安全读取：目标必须是工作区内普通文件，且路径经过符号链接校验。 */
export async function safeReadForReview(workspaceDir: string, relPath: string): Promise<string> {
    const { target } = await resolveInsideWorkspaceReal(workspaceDir, relPath);
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) throw new Error(`[安全拦截] 审查目标为符号链接：${relPath}`);
    if (!stat.isFile()) throw new Error(`[安全拦截] 审查目标不是普通文件：${relPath}`);
    const realTarget = await fs.realpath(target);
    return fs.readFile(realTarget, 'utf-8');
}

/** 同 safeReadForReview，但返回 Buffer（锁文件摘要用）。 */
export async function safeReadBufferForReview(workspaceDir: string, relPath: string): Promise<Buffer> {
    const { target } = await resolveInsideWorkspaceReal(workspaceDir, relPath);
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) throw new Error(`[安全拦截] 审查目标为符号链接：${relPath}`);
    if (!stat.isFile()) throw new Error(`[安全拦截] 审查目标不是普通文件：${relPath}`);
    return fs.readFile(await fs.realpath(target));
}

export async function safeCleanWorkspace(workspaceDir: string) {
    const safeDir = path.resolve(workspaceDir);
    const entries = await fs.readdir(safeDir, { withFileTypes: true });
    for (const entry of entries) {
        if (CLEAN_PROTECTED_PATTERNS.some(p => p.test(entry.name))) continue;
        const fullPath = path.join(safeDir, entry.name);
        if (entry.isDirectory()) await fs.rm(fullPath, { recursive: true, force: true });
        else await fs.unlink(fullPath);
    }
}

/** 忽略集仅在根级生效；子目录同名条目不忽略，否则测试可在嵌套目录投放文件绕过对账。 */
const ROOT_DIGEST_IGNORED = new Set(['.dacw-workspace']);
/** 根级 .git / node_modules 只做「存在性 + 顶层条目」指纹对账，不递归内容。 */
const PROTECTED_ROOT_DIRS = ['.git', 'node_modules'];

/** 递归枚举工作区 → {相对路径: SHA256}；遇符号链接/非普通文件直接抛错（fail-closed）。 */
export async function enumerateWorkspace(root: string): Promise<Map<string, string>> {
    const resolvedRoot = path.resolve(root);
    const rootStat = await fs.lstat(resolvedRoot);
    if (rootStat.isSymbolicLink()) throw new Error(`[安全拦截] 工作区根目录是符号链接，拒绝枚举：${resolvedRoot}`);
    if (!rootStat.isDirectory()) throw new Error(`[安全拦截] 工作区根路径不是目录，拒绝枚举：${resolvedRoot}`);

    const digest = new Map<string, string>();
    const walk = async (dir: string, relPrefix: string): Promise<void> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));   // 稳定顺序，便于对账与断言
        const atRoot = relPrefix === '';
        for (const entry of entries) {
            if (atRoot && ROOT_DIGEST_IGNORED.has(entry.name)) continue;
            if (atRoot && PROTECTED_ROOT_DIRS.includes(entry.name)) continue;
            const full = path.join(dir, entry.name);
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isSymbolicLink()) throw new Error(`[安全拦截] 工作区包含符号链接，拒绝枚举：${rel}`);
            if (entry.isDirectory()) {
                await walk(full, rel);
                continue;
            }
            if (!entry.isFile()) throw new Error(`[安全拦截] 工作区包含非普通文件项，拒绝枚举：${rel}`);
            const buffer = await fs.readFile(full);
            digest.set(rel, crypto.createHash('sha256').update(buffer).digest('hex'));
        }
    };
    await walk(resolvedRoot, '');
    return digest;
}

/**
 * 根级受保护目录指纹 =「存在性 + 顶层条目列表 + 摘要」：只读顶层 dirent、不递归；
 * 目录不存在则不记录；测试期增删顶层条目会改变指纹 → 对账转人工。
 */
export async function fingerprintProtectedDirs(
    root: string,
    names: string[] = PROTECTED_ROOT_DIRS,
): Promise<Map<string, string>> {
    const resolvedRoot = path.resolve(root);
    const fingerprints = new Map<string, string>();
    for (const name of names) {
        let entries;
        try {
            entries = await fs.readdir(path.join(resolvedRoot, name), { withFileTypes: true });
        } catch (e: any) {
            if (e && e.code === 'ENOENT') continue;
            throw new Error(`[安全拦截] 无法读取根级受保护目录 ${name} 的顶层条目：${e?.message ?? String(e)}`);
        }
        const listing = entries
            .map((entry) => {
                const kind = entry.isDirectory() ? 'd' : entry.isFile() ? 'f' : entry.isSymbolicLink() ? 'l' : 'o';
                return `${kind}:${entry.name}`;
            })
            .sort()
            .join('\n');
        fingerprints.set(name, crypto.createHash('sha256').update(listing, 'utf8').digest('hex'));
    }
    return fingerprints;
}

/**
 * 对比两份摘要，输出三类差异：+ 新增 / - 删除 / ~ 内容变更；每条含路径与原因，按路径稳定排序。
 */
export function diffDigest(base: Map<string, string>, post: Map<string, string>): string[] {
    const entries: { kind: '+' | '-' | '~'; rel: string }[] = [];
    for (const [rel, digest] of post) {
        const before = base.get(rel);
        if (before === undefined) entries.push({ kind: '+', rel });
        else if (before !== digest) entries.push({ kind: '~', rel });
    }
    for (const rel of base.keys()) {
        if (!post.has(rel)) entries.push({ kind: '-', rel });
    }
    const order = { '+': 0, '-': 1, '~': 2 } as const;
    entries.sort((a, b) => (a.rel === b.rel ? order[a.kind] - order[b.kind] : (a.rel < b.rel ? -1 : 1)));
    return entries.map(({ kind, rel }) => {
        if (kind === '+') return `+ 新增：${rel}（测试后出现，基线/快照中不存在）`;
        if (kind === '-') return `- 删除：${rel}（基线/快照中存在，测试后消失）`;
        return `~ 内容变更：${rel}（测试后内容与基线/快照不一致）`;
    });
}
