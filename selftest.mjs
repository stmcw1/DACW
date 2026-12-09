// DACW 纯函数回归自测：加载构建产物 dist/，对导出的纯函数跑回归向量（不执行工作流、不写文件系统、不调用模型）。
// 运行：node build.mjs && node selftest.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const engine = await import('./dist/index.js');
const plugin = await import('./dist/plugin.js');
const sandbox = await import('./dist/infra/sandbox.js');
const runnerModule = await import('./dist/core/runner.js');
const secretsModule = await import('./dist/infra/secrets.js');
const generateStep = await import('./dist/steps/generate.js');
const secretScanStep = await import('./dist/steps/secret_scan.js');
const humanGateStep = await import('./dist/steps/human_gate.js');
const mergeStep = await import('./dist/steps/merge.js');
const sandboxCheckStep = await import('./dist/steps/sandbox_check.js');
const captureRollbackStep = await import('./dist/steps/capture_rollback.js');
const preTestSnapshotStep = await import('./dist/steps/pre_test_snapshot.js');
const testStep = await import('./dist/steps/test.js');
const reconcileStep = await import('./dist/steps/reconcile.js');
const reviewStep = await import('./dist/steps/review.js');
const lockModule = await import('./dist/core/lock.js');
const { TaskLock, LOCK_TTL_MS, LockLostError } = lockModule;

const { redactSecretsInText } = secretsModule;

const {
    parseWriterDelta, parseReviewVerdict, mergeDelta, resolveEngineOptions, DEFAULT_ENGINE_OPTIONS,
    enumerateWorkspace, diffDigest, fingerprintProtectedDirs, isSensitiveReviewFile, scanWriterOutputForSecrets,
    captureRollbackPoint, rollbackTask,
    mergeAndRebuild, convertToWorkflowState, nextStateFor, assertStepResult, runStateMachine, emitTransition,
    IllegalStepOutputError, IllegalStepResultError, IllegalTransitionError,
} = engine;
const {
    normalizePluginConfig, extractTextBlocks, buildActivationSpec, isValidWorkspaceMarker, prepareWorkspace,
    parseModelSpec, matchModelInCatalogue, formatModelLabel, formatInheritLabel, DEFAULT_PLUGIN_CONFIG,
    restrictChildTools, runSubagentChat, apply: applyPlugin,
} = plugin;
const { StateManager } = await import('./dist/core/state_manager.js');
const {
    normalizeSandboxConfig, buildDockerRunArgv, defaultImageForCommand, describePolicy, DEFAULT_SANDBOX_CONFIG,
    buildSandboxConsentRequest, parseSandboxConsentAnswer,
} = sandbox;
const { Runner, sniffTestCommand } = runnerModule;

let pass = 0;
let fail = 0;

function t(name, fn) {
    try {
        fn();
        pass += 1;
        console.log(`PASS ${name}`);
    } catch (error) {
        fail += 1;
        console.log(`FAIL ${name}\n  ${error && error.message ? error.message : error}`);
    }
}

/** 断言返回值与期望值深度相等（JSON 语义）。 */
function eq(actual, expected, message = '') {
    assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)), message);
}

function throws(fn, hint = '') {
    let result;
    try { result = fn(); } catch { return; }
    assert.fail(`expected throw, got ${JSON.stringify(result)}${hint ? ` (${hint})` : ''}`);
}

const WS = 'E:\\virtual-ws';   // 仅做词法校验，不触 fs

t('v2 增量 + 空文件合法', () => eq(
    parseWriterDelta('{"changed":[{"file":"a.py","code":""}],"deleted":["old.js"]}'),
    { changed: [{ file: 'a.py', code: '' }], deleted: ['old.js'], legacyFull: false }));

t('旧版全量数组兼容', () => eq(
    parseWriterDelta('[{"file":"a.py","code":"x"}]'),
    { changed: [{ file: 'a.py', code: 'x' }], deleted: [], legacyFull: true }));

t('旧版单对象兼容', () => eq(
    parseWriterDelta('{"file":"a.py","code":"x"}'),
    { changed: [{ file: 'a.py', code: 'x' }], deleted: [], legacyFull: true }));

t('fence 包裹的 v2 输出', () => eq(
    parseWriterDelta('```json\n{"changed":[{"file":"b.py","code":"y"}],"deleted":[]}\n```'),
    { changed: [{ file: 'b.py', code: 'y' }], deleted: [], legacyFull: false }));

t('纯垃圾输出必须抛错', () => throws(() => parseWriterDelta('REJECTED nonsense, no json here')));
t('changed 项缺 code 必须抛错', () => throws(() => parseWriterDelta('{"changed":[{"file":"a.py"}]}')));
t('changed 项 file 为空必须抛错', () => throws(() => parseWriterDelta('{"changed":[{"file":"","code":"x"}]}')));
t('deleted 项非字符串必须抛错', () => throws(() => parseWriterDelta('{"changed":[],"deleted":[42]}')));
t('超出注入上限必须抛错（含空 code）', () => throws(() => parseWriterDelta('{"changed":[{"file":"a.py","code":"12345"}],"deleted":[]}', 10)));

t('增量：未提及的基线文件逐字节保留', () => {
    const base = new Map([['a.py', 'v1'], ['b.py', 'v1']]);
    const delta = parseWriterDelta('{"changed":[{"file":"a.py","code":"v2"}],"deleted":[]}');
    return eq(Object.fromEntries(mergeDelta(base, delta, WS)), { 'a.py': 'v2', 'b.py': 'v1' });
});

t('全量旧版模式：以输出替换整个基线（未提及的基线文件被删除）', () => {
    const base = new Map([['a.py', 'v1'], ['b.py', 'v1']]);
    const delta = parseWriterDelta('[{"file":"a.py","code":"v2"}]');
    return eq(Object.fromEntries(mergeDelta(base, delta, WS)), { 'a.py': 'v2' });
});

t('空 code 文件在合并后保留（空 __init__.py 合法）', () => {
    const delta = parseWriterDelta('{"changed":[{"file":"__init__.py","code":""}],"deleted":[]}');
    return eq(Object.fromEntries(mergeDelta(new Map(), delta, WS)), { '__init__.py': '' });
});

t('删除受保护地基文件必须拦截（package.json）', () => throws(() => {
    mergeDelta(new Map([['package.json', '{}']]), parseWriterDelta('{"changed":[],"deleted":["package.json"]}'), WS);
}));
t('删除受保护地基文件必须拦截（Cargo.lock）', () => throws(() => {
    mergeDelta(new Map(), parseWriterDelta('{"changed":[],"deleted":["Cargo.lock"]}'), WS);
}));
t('删除高危目录成员必须拦截（.git/config）', () => throws(() => {
    mergeDelta(new Map(), parseWriterDelta('{"changed":[],"deleted":[".git/config"]}'), WS);
}));
t('删除高危目录成员必须拦截（node_modules/x/y.js）', () => throws(() => {
    mergeDelta(new Map(), parseWriterDelta('{"changed":[],"deleted":["node_modules/x/y.js"]}'), WS);
}));
t('changed 路径越权（../）必须拦截', () => throws(() => {
    mergeDelta(new Map(), parseWriterDelta('{"changed":[{"file":"../evil.py","code":"x"}],"deleted":[]}'), WS);
}));
t('deleted 路径越权（../）必须拦截', () => throws(() => {
    mergeDelta(new Map(), parseWriterDelta('{"changed":[],"deleted":["../evil.js"]}'), WS);
}));
t('合并后文件集为空必须抛错', () => throws(() => {
    mergeDelta(new Map([['a.py', 'v1']]), parseWriterDelta('{"changed":[],"deleted":["a.py"]}'), WS);
}));

t('diffDigest：+ / - / ~ 三类差异，路径稳定排序且带原因', () => {
    const base = new Map([['a.js', 'h1'], ['b.js', 'h2'], ['gone.js', 'h3']]);
    const post = new Map([['a.js', 'h1'], ['b.js', 'CHANGED'], ['new.js', 'h4']]);
    eq(diffDigest(base, post), [
        '~ 内容变更：b.js（测试后内容与基线/快照不一致）',
        '- 删除：gone.js（基线/快照中存在，测试后消失）',
        '+ 新增：new.js（测试后出现，基线/快照中不存在）',
    ]);
});
t('diffDigest：无差异返回空数组', () => {
    eq(diffDigest(new Map([['a.js', 'h1']]), new Map([['a.js', 'h1']])), []);
});
t('敏感文件识别：常见秘密文件命中、普通源码不命中（子目录同样生效）', () => {
    for (const file of ['.env', '.env.local', 'config/server.pem', 'keys/client.key', 'id_rsa', 'id_ed25519', 'credentials.json', 'secrets.yaml', '.npmrc', '.netrc', 'a/b/private.p12', 'docs/secret.md']) {
        assert.equal(isSensitiveReviewFile(file), true, file);
    }
    for (const file of ['src/app.js', 'README.md', 'package.json', '.envrc', 'src/keystore.ts']) {
        assert.equal(isSensitiveReviewFile(file), false, file);
    }
});
t('秘密扫描：五类凭据模式命中并返回人话类别（不含原文），首个命中即停', () => {
    const changed = (code, file = 'x.js') => ({ changed: [{ file, code }], deleted: [], legacyFull: false });
    const cases = [
        ['PEM 私钥', '-----BEGIN RSA PRIVATE KEY-----\nMIIE...'],
        ['AWS Access Key', 'const k = "AKIAABCDEFGHIJKLMNOP";'],
        ['GitHub Token', 'ghp_' + 'a'.repeat(36)],
        ['Slack Token', 'xoxb-1234567890-abcdefghij'],
        ['OpenAI Key', 'sk-' + 'a'.repeat(40)],
    ];
    for (const [category, code] of cases) {
        const hit = scanWriterOutputForSecrets(changed(code));
        eq(hit, { file: 'x.js', category });
        assert.ok(!JSON.stringify(hit).includes(code), `命中结果不得包含原文（${category}）`);
    }
    // 首个命中即停：按 delta.changed 顺序 + 模式表顺序返回第一个
    eq(scanWriterOutputForSecrets({
        changed: [
            { file: 'a.js', code: 'console.log(1)' },
            { file: 'b.js', code: 'AKIAABCDEFGHIJKLMNOP' },
            { file: 'c.js', code: '-----BEGIN RSA PRIVATE KEY-----' },
        ],
        deleted: [], legacyFull: false,
    }), { file: 'b.js', category: 'AWS Access Key' });
    eq(scanWriterOutputForSecrets(changed('const ok = 1;')), null);
});
t('运行机输出脱敏：五类凭据替换为 [REDACTED:<类别>] 且保留结构、可多命中', () => {
    const samples = [
        ['PEM 私钥', '-----BEGIN RSA PRIVATE KEY-----'],
        ['AWS Access Key', 'AKIAABCDEFGHIJKLMNOP'],
        ['GitHub Token', 'ghp_' + 'a'.repeat(36)],
        ['Slack Token', 'xoxb-1234567890-abcdefghij'],
        ['OpenAI Key', 'sk-' + 'a'.repeat(40)],
    ];
    for (const [category, secret] of samples) {
        const text = `before ${secret} after`;
        eq(redactSecretsInText(text), `before [REDACTED:${category}] after`);
    }
    const multi = redactSecretsInText(`a sk-${'b'.repeat(40)} and AKIAABCDEFGHIJKLMNOP end`);
    assert.match(multi, /\[REDACTED:OpenAI Key\]/);
    assert.match(multi, /\[REDACTED:AWS Access Key\]/);
    eq(redactSecretsInText('no secrets here'), 'no secrets here');
});
t('秘密扫描配置：默认开启，仅显式 false 关闭（引擎 + 插件配置）', () => {
    assert.equal(DEFAULT_ENGINE_OPTIONS.secretScanEnabled, true);
    assert.equal(resolveEngineOptions(null).secretScanEnabled, true);
    assert.equal(resolveEngineOptions({ secretScanEnabled: false }).secretScanEnabled, false);
    const defaults = normalizePluginConfig({ workspacePolicy: 'guarded' });
    assert.equal(defaults.config.secretScanEnabled, true);
    assert.equal(defaults.warnings.length, 0, JSON.stringify(defaults.warnings));
    const off = normalizePluginConfig({ workspacePolicy: 'guarded', secretScanEnabled: false });
    assert.equal(off.config.secretScanEnabled, false);
    assert.ok(off.warnings.some((w) => w.includes('secretScanEnabled')), JSON.stringify(off.warnings));
});

t('verdict PASS', () => eq(parseReviewVerdict('{"verdict":"PASS"}'), { verdict: 'PASS', reasons: [] }));
t('verdict REJECTED', () => eq(
    parseReviewVerdict('{"verdict":"REJECTED","reasons":["x"]}'),
    { verdict: 'REJECTED', reasons: ['x'] }));
t('自然语言拒绝 → null', () => eq(parseReviewVerdict('REJECTED: the code does not pass review'), null));
t('小写 pass → null', () => eq(parseReviewVerdict('{"verdict":"pass"}'), null));
t('双对象 → null', () => eq(parseReviewVerdict('{"verdict":"PASS"} {"verdict":"REJECTED"}'), null));
t('空串 → null', () => eq(parseReviewVerdict(''), null));

t('引擎配置：缺省用默认值', () => eq(resolveEngineOptions(null), DEFAULT_ENGINE_OPTIONS));
t('引擎配置：非法数值回退默认', () => {
    const resolved = resolveEngineOptions({ maxRounds: -1, chatMaxAttempts: 'x', stateDir: '' });
    return eq(resolved, DEFAULT_ENGINE_OPTIONS);
});
t('引擎配置：合法覆盖生效', () => {
    const resolved = resolveEngineOptions({ maxRounds: 2, chatTimeoutBaseMs: 1000, stateDir: 'C:\\tmp' });
    assert.equal(resolved.maxRounds, 2);
    assert.equal(resolved.chatTimeoutBaseMs, 1000);
    assert.equal(resolved.stateDir, 'C:\\tmp');
    assert.equal(resolved.chatMaxAttempts, DEFAULT_ENGINE_OPTIONS.chatMaxAttempts);
});

t('插件配置：缺省用默认值', () => eq(normalizePluginConfig(undefined).config, DEFAULT_PLUGIN_CONFIG));
t('插件配置：非法字段回退并告警', () => {
    const { config, warnings } = normalizePluginConfig({
        toolName: 'Bad Name', workspacePolicy: 'whatever', maxRounds: 0, writerModel: { provider: 'p' },
    });
    assert.equal(config.toolName, DEFAULT_PLUGIN_CONFIG.toolName);
    assert.equal(config.workspacePolicy, 'guarded');
    assert.equal(config.maxRounds, DEFAULT_PLUGIN_CONFIG.maxRounds);
    // provider-only 保留（运行时 fail-closed 报错），并在 apply 时告警
    eq(config.writerModel, { provider: 'p' });
    assert.equal(warnings.length, 4);
});
t('插件配置：合法值生效 + 超时上限抬升', () => {
    const { config } = normalizePluginConfig({
        toolName: 'dacw2', workspacePolicy: 'allow', maxRounds: 5, subagentProvider: 'fork',
        writerModel: { provider: 'deepseek', model: 'deepseek-chat' },
        chatTimeoutBaseMs: 5000, chatTimeoutMaxMs: 1000,
    });
    assert.equal(config.toolName, 'dacw2');
    assert.equal(config.workspacePolicy, 'allow');
    assert.equal(config.maxRounds, 5);
    assert.equal(config.subagentProvider, 'fork');
    eq(config.writerModel, { provider: 'deepseek', model: 'deepseek-chat' });
    assert.equal(config.chatTimeoutMaxMs, 5000);
});
t('插件配置：allowInheritedPresets 只接受严格 true', () => {
    assert.equal(normalizePluginConfig({ allowInheritedPresets: 'yes' }).config.allowInheritedPresets, false);
    assert.equal(normalizePluginConfig({ allowInheritedPresets: true }).config.allowInheritedPresets, true);
});
t('插件配置：工具隔离默认开启，仅显式 false 关闭', () => {
    assert.equal(DEFAULT_PLUGIN_CONFIG.enforceChildToolIsolation, true);
    assert.equal(normalizePluginConfig({}).config.enforceChildToolIsolation, true);
    assert.equal(normalizePluginConfig({ enforceChildToolIsolation: false }).config.enforceChildToolIsolation, false);
    assert.equal(normalizePluginConfig({ enforceChildToolIsolation: 0 }).config.enforceChildToolIsolation, true);
});

t('沙箱配置：缺省用默认值（host，执行隔离默认关闭）', () => {
    eq(normalizeSandboxConfig(null, [], 'x'), DEFAULT_SANDBOX_CONFIG);
    assert.equal(DEFAULT_SANDBOX_CONFIG.mode, 'host');
});
t('沙箱配置：非法 mode / 数值回退并逐项告警', () => {
    const warnings = [];
    const config = normalizeSandboxConfig(
        { mode: 'vm', memoryMb: -1, cpus: 0, pidsLimit: 'x', tmpfsMb: 0 }, warnings, 'config.sandbox');
    eq(config, DEFAULT_SANDBOX_CONFIG);
    assert.equal(warnings.length, 5);
    assert.match(warnings[0], /config\.sandbox\.mode/);
    assert.match(warnings[1], /memoryMb/);
});
t('沙箱配置：合法覆盖生效（cpus 允许小数、image 去空白）', () => {
    eq(normalizeSandboxConfig(
        { mode: 'host', image: ' node:22 ', memoryMb: 512, cpus: 1.5, pidsLimit: 64, tmpfsMb: 32 }, [], 'x'),
        { mode: 'host', image: 'node:22', memoryMb: 512, cpus: 1.5, pidsLimit: 64, tmpfsMb: 32 });
});
t('默认镜像：按测试命令族选择', () => {
    eq(defaultImageForCommand('npm'), 'node:22-bookworm-slim');
    eq(defaultImageForCommand('node'), 'node:22-bookworm-slim');
    eq(defaultImageForCommand('pytest'), 'python:3.12-slim');
    eq(defaultImageForCommand('python3'), 'python:3.12-slim');
    eq(defaultImageForCommand('cargo'), 'rust:1-slim');
    eq(defaultImageForCommand('go'), 'golang:1.23-bookworm');
});
t('docker 参数：隔离与资源限制开关齐全，工作区以一次性暂存目录挂载', () => {
    const argv = buildDockerRunArgv(
        { image: 'node:22-bookworm-slim', memoryMb: 512, cpus: 1.5, pidsLimit: 64, tmpfsMb: 32 },
        '/tmp/dacw-sandbox-xyz', 'dacw-testname', 'npm', ['run', 'test']);
    for (const [flag, value] of [
        ['--network', 'none'], ['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges'],
        ['--user', '1000:1000'], ['--pids-limit', '64'], ['--cpus', '1.5'],
        ['--memory', '512m'], ['--memory-swap', '512m'], ['--tmpfs', '/tmp:rw,nosuid,size=32m'],
        ['--name', 'dacw-testname'], ['--workdir', '/dacw'],
    ]) {
        const i = argv.indexOf(flag);
        assert.ok(i >= 0, `缺少 ${flag}`);
        assert.equal(argv[i + 1], value, `${flag} 的值不对：${argv[i + 1]}`);
    }
    assert.ok(argv.includes('--read-only'), '缺少 --read-only');
    assert.ok(argv.includes('--rm'), '缺少 --rm');
    assert.ok(argv.includes('/tmp/dacw-sandbox-xyz:/dacw'), '暂存目录挂载缺失');
    assert.deepEqual(argv.slice(argv.indexOf('node:22-bookworm-slim') + 1), ['npm', 'run', 'test'], '容器内命令/参数透传不对');
});
t('策略描述：三种策略均给出诚实标注', () => {
    assert.match(describePolicy({ kind: 'blocked', reason: 'no docker' }), /拒绝执行/);
    assert.match(describePolicy({ kind: 'host' }), /无隔离/);
    assert.match(describePolicy({ kind: 'docker', image: 'x', memoryMb: 1, cpus: 1, pidsLimit: 1, tmpfsMb: 1 }), /无网络/);
});
t('引擎配置：sandbox 默认注入且可局部覆盖', () => {
    eq(resolveEngineOptions(null).sandbox, DEFAULT_SANDBOX_CONFIG);
    const resolved = resolveEngineOptions({ sandbox: { mode: 'host' } });
    assert.equal(resolved.sandbox.mode, 'host');
    assert.equal(resolved.sandbox.memoryMb, DEFAULT_SANDBOX_CONFIG.memoryMb);
});
t('引擎配置：sandboxExplicit 默认 false，仅显式 true 生效', () => {
    assert.equal(resolveEngineOptions(null).sandboxExplicit, false);
    assert.equal(resolveEngineOptions({ sandboxExplicit: true }).sandboxExplicit, true);
    assert.equal(resolveEngineOptions({ sandboxExplicit: 'yes' }).sandboxExplicit, false);
});
t('沙盒确认：请求文案（检测内容输出）与回答解析（只有选关闭才 disable）', () => {
    const request = buildSandboxConsentRequest({ kind: 'blocked', reason: 'PATH 上未找到 docker', mode: 'auto' });
    assert.match(request.message, /未检测到可用的沙盒隔离环境/);
    assert.match(request.message, /Docker 未安装或未启动/);
    assert.match(request.message, /是否关闭沙盒模式并继续/);
    assert.match(request.detail, /检测结果/);
    assert.match(request.detail, /PATH 上未找到 docker/);
    eq(request.options.map((option) => option.id), ['keep_sandbox', 'disable_sandbox']);
    const disable = request.options.find((option) => option.id === 'disable_sandbox');
    const keep = request.options.find((option) => option.id === 'keep_sandbox');
    // 风险说明保留在「关闭沙盒」选项描述中（文案修改后仍不丢失警示）
    assert.match(disable.description, /AI 生成的代码会直接接触宿主系统/);
    eq(parseSandboxConsentAnswer({ answers: [{ id: 'dacw-sandbox-consent', selected: [disable.label] }] }, request), { decision: 'disable_sandbox' });
    eq(parseSandboxConsentAnswer({ answers: [{ id: 'dacw-sandbox-consent', selected: [keep.label] }] }, request), { decision: 'keep_sandbox' });
    // 无回答 / 未知选项 / 结构非法 → 一律 keep（fail-closed）
    eq(parseSandboxConsentAnswer(null, request), { decision: 'keep_sandbox' });
    eq(parseSandboxConsentAnswer({ answers: [{ id: 'dacw-sandbox-consent', selected: ['某个未知选项'] }] }, request), { decision: 'keep_sandbox' });
    eq(parseSandboxConsentAnswer({ answers: [] }, request), { decision: 'keep_sandbox' });
});
t('插件配置：sandbox 默认 host（不告警）；显式 host 才告警并标记 explicit', () => {
    // workspacePolicy 显式给出，避免触发既有的"缺省 workspacePolicy"告警，隔离本用例的断言面
    const defaults = normalizePluginConfig({ workspacePolicy: 'guarded' });
    assert.equal(defaults.config.sandbox.mode, 'host');
    assert.equal(defaults.sandboxExplicit, false);
    assert.equal(defaults.warnings.length, 0, JSON.stringify(defaults.warnings));  // 默认值不告警
    const explicit = normalizePluginConfig({ sandbox: { mode: 'host' } });
    assert.equal(explicit.sandboxExplicit, true);
    assert.ok(explicit.warnings.some((w) => w.includes('宿主用户全权限')), JSON.stringify(explicit.warnings));
    // 显式选了容器模式，不算"显式宿主直执"
    assert.equal(normalizePluginConfig({ sandbox: { mode: 'auto' } }).sandboxExplicit, false);
});

t('合法标记（当前 managedBy 或 0.1 时代旧值）通过', () => {
    assert.equal(isValidWorkspaceMarker(JSON.stringify({ managedBy: '@stmcw1/dacw', version: '1.0.0' })), true);
    // 旧包名 @local/dacw 写入的标记继续接受，避免升级后既有工作区失效
    assert.equal(isValidWorkspaceMarker(JSON.stringify({ managedBy: '@local/dacw', version: '0.1.0' })), true);
});
t('标记内容非法必须拒绝', () => {
    assert.equal(isValidWorkspaceMarker(''), false);
    assert.equal(isValidWorkspaceMarker('not json'), false);
    assert.equal(isValidWorkspaceMarker('[]'), false);
    assert.equal(isValidWorkspaceMarker('null'), false);
    assert.equal(isValidWorkspaceMarker(JSON.stringify({ managedBy: 'someone-else' })), false);
    assert.equal(isValidWorkspaceMarker(JSON.stringify({ note: 'no owner' })), false);
});

t('文本块拼接并裁剪', () => {
    assert.equal(extractTextBlocks([
        { type: 'text', text: '  hello ' },
        { type: 'reasoning', text: 'ignore me' },
        { type: 'text', text: 'world' },
    ]), 'hello \nworld');
});
t('非数组/空输出 → 空串', () => {
    assert.equal(extractTextBlocks(null), '');
    assert.equal(extractTextBlocks([]), '');
});

t('模型解析：null/inherit → 继承父会话路由', () => {
    eq(parseModelSpec(null), { mode: 'inherit' });
    eq(parseModelSpec('inherit'), { mode: 'inherit' });
    eq(parseModelSpec('  INHERIT '), { mode: 'inherit' });
    eq(parseModelSpec(''), { mode: 'inherit' });
});
t('模型解析："provider/model" 与对象形式 → 显式模型', () => {
    eq(parseModelSpec('deepseek-account/deepseek-flash'),
        { mode: 'explicit', provider: 'deepseek-account', model: 'deepseek-flash' });
    eq(parseModelSpec({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }),
        { mode: 'explicit', provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' });
});
t('模型解析：纯模型名 → 待 DSH 目录解析 provider', () => {
    eq(parseModelSpec('deepseek-flash'), { mode: 'model-only', model: 'deepseek-flash' });
    eq(parseModelSpec({ model: 'glm-5.3' }), { mode: 'model-only', model: 'glm-5.3' });
});
t('模型解析：只有 provider 没有 model → invalid', () => {
    assert.equal(parseModelSpec({ provider: 'deepseek' }).mode, 'invalid');
});
t('模型标签：显式标签与继承标签', () => {
    assert.equal(formatModelLabel('deepseek', 'deepseek-chat'), 'deepseek/deepseek-chat');
    assert.equal(formatModelLabel('deepseek', 'deepseek-chat', 'high'), 'deepseek/deepseek-chat（reasoning=high）');
    assert.equal(formatInheritLabel({ provider: 'deepseek-account', model: 'deepseek-flash' }),
        '继承父会话路由（DSH 默认: deepseek-account/deepseek-flash）');
    assert.equal(formatInheritLabel(null), '继承父会话路由');
    assert.equal(formatInheritLabel({ provider: 'x' }), '继承父会话路由');
});

const CATALOGUE = [
    { provider: 'deepseek-account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }, { id: 'deepseek-pro' }] },
    { provider: 'glm', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] },
    { provider: 'pi', models: [{ id: 'shared-model', name: 'Shared' }] },
    { provider: 'acme', models: [{ id: 'shared-model' }] },
];
t('模型目录：唯一模型 id 匹配出 provider', () => {
    eq(matchModelInCatalogue('deepseek-flash', CATALOGUE), { provider: 'deepseek-account', matchedBy: 'id' });
});
t('模型目录：按显示名匹配', () => {
    eq(matchModelInCatalogue('GLM 5.3', CATALOGUE), { provider: 'glm', matchedBy: 'name' });
});
t('模型目录：跨 provider 同名 → 报歧义并提示写成 provider/model', () => {
    const result = matchModelInCatalogue('shared-model', CATALOGUE);
    assert.equal(typeof result.error, 'string');
    assert.match(result.error, /多个 provider/);
    assert.match(result.error, /pi, acme/);
    assert.match(result.error, /provider\/model/);
});
t('模型目录：找不到 → 错误里给可用候选', () => {
    const result = matchModelInCatalogue('no-such-model', CATALOGUE);
    assert.equal(typeof result.error, 'string');
    assert.match(result.error, /找不到/);
    assert.match(result.error, /deepseek-account\/deepseek-flash/);
});
t('模型目录：空目录 → 明确报错', () => {
    const result = matchModelInCatalogue('any-model', []);
    assert.match(result.error, /目录为空/);
});
t('插件配置：模型字段接受字符串/对象/inherit，非法类型告警回退', () => {
    const strings = normalizePluginConfig({
        workspacePolicy: 'guarded',
        writerModel: 'deepseek-flash',
        reviewerModel: 'deepseek-account/deepseek-flash',
    });
    assert.equal(strings.warnings.length, 0);
    assert.equal(strings.config.writerModel, 'deepseek-flash');
    assert.equal(strings.config.reviewerModel, 'deepseek-account/deepseek-flash');
    const objects = normalizePluginConfig({ workspacePolicy: 'guarded', writerModel: { model: 'glm-5.3', reasoningEffort: 'high' } });
    eq(objects.config.writerModel, { model: 'glm-5.3', reasoningEffort: 'high' });
    assert.equal(normalizePluginConfig({ workspacePolicy: 'guarded', writerModel: 'inherit' }).config.writerModel, null);
    const invalid = normalizePluginConfig({ workspacePolicy: 'guarded', writerModel: 42 });
    assert.equal(invalid.config.writerModel, null);
    assert.equal(invalid.warnings.length, 1);
});
t('引擎配置：roleModels 合法传入，非法忽略', () => {
    const labels = { writer: 'deepseek/deepseek-chat（插件配置）', reviewer: '继承父会话路由' };
    eq(resolveEngineOptions({ roleModels: labels }).roleModels, labels);
    assert.equal(resolveEngineOptions({ roleModels: { writer: 1 } }).roleModels, null);
    assert.equal(resolveEngineOptions(null).roleModels, null);
});

const parent = { id: 'parent-1' };
const signal = { aborted: false };

t('写手 spec：caller 交付 + 专用 preset + 模型覆盖（DSH rc5 平铺契约）', () => {
    const spec = buildActivationSpec({
        config: DEFAULT_PLUGIN_CONFIG, role: 'writer', text: 'write it', parent,
        cwd: 'E:\\work', presetId: 'dacw-writer', signal,
        model: { provider: 'deepseek', model: 'deepseek-chat' },
    });
    eq(spec, {
        prompt: [{ type: 'text', text: 'write it' }],
        parent,
        cwd: 'E:\\work',
        agentPreset: 'dacw-writer',
        agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
        provider: 'spawn',
        label: 'dacw-writer',
        signal,
        delivery: 'caller',
    });
    // DSH 0.2.2-rc.5：SubagentActivationSpec 不再有嵌套 request 字段（startActivation 直接读 spec.parent.id）。
    assert.equal(Object.prototype.hasOwnProperty.call(spec, 'request'), false);
});
t('审查者 spec：继承模式不传 agentOptions', () => {
    const spec = buildActivationSpec({
        config: DEFAULT_PLUGIN_CONFIG, role: 'reviewer', text: 'review it', parent,
        cwd: 'E:\\work', presetId: null, signal, model: null,
    });
    assert.equal(spec.label, 'dacw-reviewer');
    assert.equal(spec.agentPreset, undefined);
    assert.equal(spec.agentOptions, undefined);
    assert.equal(spec.delivery, 'caller');
});
t('spec：模型 reasoningEffort 透传到 agentOptions', () => {
    const spec = buildActivationSpec({
        config: DEFAULT_PLUGIN_CONFIG, role: 'reviewer', text: 'review it', parent,
        cwd: '', presetId: 'dacw-reviewer', signal,
        model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
    });
    eq(spec.agentOptions, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' });
});

async function ta(name, fn) {
    try { await fn(); pass += 1; console.log(`PASS ${name}`); }
    catch (error) { fail += 1; console.log(`FAIL ${name}\n  ${error && error.message ? error.message : error}`); }
}
async function rejects(fn) {
    let result;
    try { result = await fn(); } catch { return; }
    assert.fail(`expected rejection, got ${JSON.stringify(result)}`);
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-selftest-'));
try {
    await ta('工作区闸门：空目录被接受并写入合法标记', async () => {
        const resolved = await prepareWorkspace(tmpRoot, 'empty', 'guarded');
        assert.equal(resolved, await fs.realpath(path.join(tmpRoot, 'empty')));
        assert.equal(isValidWorkspaceMarker(await fs.readFile(path.join(resolved, '.dacw-workspace'), 'utf-8')), true);
    });
    await ta('工作区闸门：带合法标记的目录可重复使用', async () => {
        await prepareWorkspace(tmpRoot, 'empty', 'guarded');
    });
    await ta('工作区闸门：非空且无标记必须拒绝', async () => {
        const dir = path.join(tmpRoot, 'dirty');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'keep.txt'), 'x');
        await rejects(() => prepareWorkspace(tmpRoot, 'dirty', 'guarded'));
    });
    await ta('工作区闸门：伪造标记（managedBy 不匹配）必须拒绝', async () => {
        const dir = path.join(tmpRoot, 'fake-marker');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, '.dacw-workspace'), '{"managedBy":"someone-else"}');
        await rejects(() => prepareWorkspace(tmpRoot, 'fake-marker', 'guarded'));
    });
    await ta('工作区闸门：allow 策略接受非空目录', async () => {
        const resolved = await prepareWorkspace(tmpRoot, 'dirty', 'allow');
        assert.equal(resolved, await fs.realpath(path.join(tmpRoot, 'dirty')));
    });
    await ta('工作区闸门：拒绝用户主目录', async () => rejects(() => prepareWorkspace(tmpRoot, os.homedir(), 'guarded')));
    await ta('工作区闸门：拒绝文件系统根', async () => rejects(() => prepareWorkspace(tmpRoot, path.parse(tmpRoot).root, 'guarded')));

    await ta('enumerateWorkspace：根级忽略、嵌套同名条目不忽略、路径 / 分隔、SHA256、符号链接拒绝', async () => {
        const dir = path.join(tmpRoot, 'enum-ws');
        await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
        await fs.mkdir(path.join(dir, 'node_modules', 'dep'), { recursive: true });
        await fs.mkdir(path.join(dir, '.git'), { recursive: true });
        await fs.mkdir(path.join(dir, 'sub', '.git'), { recursive: true });
        await fs.mkdir(path.join(dir, 'sub', 'node_modules'), { recursive: true });
        await fs.writeFile(path.join(dir, 'sub', 'a.txt'), 'hello');
        await fs.writeFile(path.join(dir, 'node_modules', 'dep', 'index.js'), 'dep');
        await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref');
        await fs.writeFile(path.join(dir, 'sub', '.git', 'config'), 'nested-git');
        await fs.writeFile(path.join(dir, 'sub', 'node_modules', 'nested.js'), 'nested');
        await fs.writeFile(path.join(dir, '.dacw-workspace'), '{}');
        await fs.writeFile(path.join(dir, 'root.txt'), 'r');
        const digest = await enumerateWorkspace(dir);
        // F1：根级 .git/node_modules/.dacw-workspace 不进入文件摘要；子目录同名条目正常纳入
        eq(Array.from(digest.keys()), ['root.txt', 'sub/.git/config', 'sub/a.txt', 'sub/node_modules/nested.js']);
        assert.equal(digest.get('sub/a.txt'), crypto.createHash('sha256').update('hello').digest('hex'));
        // 符号链接必须拒绝；Windows 非管理员可能无法创建链接（EPERM），此时跳过该断言
        let linked = false;
        try {
            await fs.symlink(path.join(dir, 'root.txt'), path.join(dir, 'link.txt'));
            linked = true;
        } catch { /* 无权限创建符号链接：跳过 */ }
        if (linked) await rejects(() => enumerateWorkspace(dir));
    });
    await ta('fingerprintProtectedDirs：只对顶层条目做指纹（内容变化不影响，增删条目即变化）', async () => {
        const dir = path.join(tmpRoot, 'fp-ws');
        await fs.mkdir(path.join(dir, 'node_modules', 'dep'), { recursive: true });
        await fs.mkdir(path.join(dir, '.git'), { recursive: true });
        await fs.writeFile(path.join(dir, 'node_modules', 'dep', 'index.js'), 'dep', 'utf8');
        await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref', 'utf8');
        const before = await fingerprintProtectedDirs(dir);
        eq(Array.from(before.keys()), ['.git', 'node_modules']);
        // 递归内容变化：顶层指纹不变
        await fs.writeFile(path.join(dir, 'node_modules', 'dep', 'index.js'), 'dep2', 'utf8');
        const same = await fingerprintProtectedDirs(dir);
        eq(Array.from(same.entries()), Array.from(before.entries()));
        // 顶层条目增删：指纹变化
        await fs.writeFile(path.join(dir, 'node_modules', 'injected.js'), 'x', 'utf8');
        const changed = await fingerprintProtectedDirs(dir);
        assert.notEqual(changed.get('node_modules'), before.get('node_modules'));
        // 目录缺失：不记录（缺失/新建由 diff 的 -/+ 表达）
        const missing = await fingerprintProtectedDirs(path.join(tmpRoot, 'fp-missing'));
        eq(Array.from(missing.keys()), []);
    });

    const makeIsolation = () => ({ enabled: true, restricted: new Set(), disposers: new Map(), applied: 0, failures: 0, lastError: '' });
    const quietLogger = () => ({ info() { }, warn() { }, error() { } });

    await ta('隔离：provider 未返回 childId → dispose 后抛错，不继续运行', async () => {
        let disposed = false;
        const subagents = {
            startActivation: async () => ({
                childId: '',
                dispose: async () => { disposed = true; },
                result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'should-not-run' }] }),
            }),
        };
        await assert.rejects(
            () => runSubagentChat({
                subagents,
                config: DEFAULT_PLUGIN_CONFIG,
                presets: { ready: true },
                isolation: makeIsolation(),
                agent: { id: 'parent' },
                workspaceDir: tmpRoot,
                signal: undefined,
                role: 'writer',
                text: 'x',
                dacwChildren: new Set(),
                logger: quietLogger(),
                roleModel: { agentOptions: null, label: 'inherit', source: 'inherit' },
            }),
            /未返回有效 childId/);
        assert.equal(disposed, true);
    });
    await ta('隔离：enforce=true 但 preset 不可用 → dispose 后抛错（allowInheritedPresets 不构成旁路）', async () => {
        let disposed = false;
        const subagents = {
            startActivation: async () => ({
                childId: 'child-inherited',
                dispose: async () => { disposed = true; },
                result: Promise.resolve({ stopReason: 'completed', output: [] }),
            }),
        };
        await assert.rejects(
            () => runSubagentChat({
                subagents,
                config: { ...DEFAULT_PLUGIN_CONFIG, allowInheritedPresets: true },
                presets: { ready: false, reason: '测试用：preset 注册失败' },
                isolation: makeIsolation(),
                agent: { id: 'parent' },
                workspaceDir: tmpRoot,
                signal: undefined,
                role: 'writer',
                text: 'x',
                dacwChildren: new Set(),
                logger: quietLogger(),
                roleModel: { agentOptions: null, label: 'inherit', source: 'inherit' },
            }),
            /preset 不可用/);
        assert.equal(disposed, true);
    });
    await ta('隔离：缺少 tools.schemas → 抛错、不计 applied、打"无法验证"日志', async () => {
        const ctx = { tools: { schemas: () => [{ name: 'dacw_run' }] } };
        const agent = { id: 'child-noschema', ctx: { tools: { restrict: () => () => { } } } };
        const isolation = makeIsolation();
        const errors = [];
        const logger = { info() { }, warn() { }, error: (message) => errors.push(message) };
        assert.throws(() => restrictChildTools(ctx, agent, isolation, logger), /tools\.schemas/);
        assert.equal(isolation.applied, 0);
        assert.equal(isolation.failures, 1);
        assert.equal(isolation.restricted.has('child-noschema'), false);
        assert.ok(errors.some((line) => line.includes('隔离已应用但无法验证')), JSON.stringify(errors));
    });
    await ta('隔离：allow:[] 不可用且宿主缺少 ctx.tools.schemas → 拒绝回退、抛错', async () => {
        const ctx = { tools: {} };
        const agent = { id: 'child-fallback', ctx: { tools: { restrict: () => { throw new Error('allow:[] unsupported'); } } } };
        const isolation = makeIsolation();
        assert.throws(() => restrictChildTools(ctx, agent, isolation, quietLogger()), /无法安全回退/);
        assert.equal(isolation.applied, 0);
        assert.equal(isolation.failures, 1);
    });
    await ta('隔离：restrict 成功且 schemas 返回空数组才记成功（applied=1，日志 0 个）', async () => {
        const ctx = { tools: { schemas: () => [{ name: 'dacw_run' }] } };
        const agent = { id: 'child-ok', ctx: { tools: { restrict: () => () => { }, schemas: () => [] } } };
        const isolation = makeIsolation();
        const infos = [];
        const logger = { info: (message) => infos.push(message), warn() { }, error() { } };
        restrictChildTools(ctx, agent, isolation, logger);
        assert.equal(isolation.applied, 1);
        assert.equal(isolation.failures, 0);
        assert.equal(isolation.restricted.has('child-ok'), true);
        assert.equal(isolation.disposers.size, 1);
        assert.ok(infos.some((line) => line.includes('隔离后可见工具 0 个')), JSON.stringify(infos));
    });

    await ta('运行机：blocked 策略拒绝执行测试（fail-closed，不启动任何进程）', async () => {
        const runner = new Runner(tmpRoot, { kind: 'blocked', reason: '测试用：Docker 不可用' });
        const result = await runner.run('npm', ['run', 'test'], 1000);
        assert.equal(result.success, false);
        assert.equal(result.timedOut, false);
        assert.match(result.output, /测试未执行/);
        assert.match(result.output, /运行机拒绝执行测试/);
    });
    await ta('运行机：非白名单命令一律拒绝（甚至不进入策略分支）', async () => {
        const runner = new Runner(tmpRoot, { kind: 'blocked', reason: '测试用' });
        const result = await runner.run('powershell', ['-Command', 'whoami'], 1000);
        assert.equal(result.success, false);
        assert.match(result.output, /未授权命令/);
    });
    await ta('运行机：host 策略可执行 node 并回传输出（显式 host 才走宿主）', async () => {
        const prevPath = process.env.PATH;
        process.env.PATH = path.dirname(process.execPath) + path.delimiter + (prevPath ?? '');
        try {
            const runner = new Runner(tmpRoot, { kind: 'host' });
            const result = await runner.run('node', ['-e', 'process.stdout.write("hello-host")'], 15000);
            assert.equal(result.success, true, result.output);
            assert.match(result.output, /hello-host/);
        } finally {
            process.env.PATH = prevPath;
        }
    });
    await ta('运行机：stdout 含 key → RunResult.output 已脱敏（C 组）', async () => {
        const prevPath = process.env.PATH;
        process.env.PATH = path.dirname(process.execPath) + path.delimiter + (prevPath ?? '');
        try {
            const rawKey = 'sk-' + 'c'.repeat(40);
            const runner = new Runner(tmpRoot, { kind: 'host' });
            const result = await runner.run('node', ['-e', `process.stdout.write(${JSON.stringify(rawKey)})`], 15000);
            assert.equal(result.success, true, result.output);
            assert.match(result.output, /\[REDACTED:OpenAI Key\]/);
            assert.ok(!result.output.includes(rawKey), 'RunResult.output 不得包含密钥原文');
        } finally {
            process.env.PATH = prevPath;
        }
    });
    await ta('回滚点：workspace 模式备份整目录（排除 .git/node_modules/.dacw-workspace）', async () => {
        const exists = async (p) => { try { await fs.access(p); return true; } catch { return false; } };
        const wsDir = path.join(tmpRoot, 'rollback-ws');
        await fs.mkdir(path.join(wsDir, 'node_modules'), { recursive: true });
        await fs.mkdir(path.join(wsDir, 'sub', '.git'), { recursive: true });
        await fs.writeFile(path.join(wsDir, 'a.txt'), 'alpha\n', 'utf8');
        await fs.writeFile(path.join(wsDir, 'b.txt'), 'beta\n', 'utf8');
        await fs.writeFile(path.join(wsDir, 'node_modules', 'dep.js'), 'dep\n', 'utf8');
        await fs.writeFile(path.join(wsDir, 'sub', '.git', 'config'), 'x\n', 'utf8');
        await fs.writeFile(path.join(wsDir, '.dacw-workspace'), '{"managedBy":"@stmcw1/dacw"}\n', 'utf8');
        const stateDir = path.join(tmpRoot, 'rollback-state');
        const point = await captureRollbackPoint(wsDir, stateDir, 'task-workspace-1');
        eq(point.mode, 'workspace');
        assert.match(point.ref, /^[0-9a-f]{8}$/);
        assert.ok(!Number.isNaN(Date.parse(point.capturedAt)), point.capturedAt);
        const backupDir = path.join(stateDir, 'backup', point.ref);
        assert.equal(await exists(backupDir), true, '备份目录应存在');
        eq(await fs.readFile(path.join(backupDir, 'a.txt'), 'utf8'), 'alpha\n');
        eq(await fs.readFile(path.join(backupDir, 'b.txt'), 'utf8'), 'beta\n');
        assert.equal(await exists(path.join(backupDir, 'node_modules')), false, 'node_modules 不应备份');
        assert.equal(await exists(path.join(backupDir, 'sub', '.git')), false, '.git 不应备份');
        assert.equal(await exists(path.join(backupDir, '.dacw-workspace')), false, '.dacw-workspace 不应备份');
        // 边界 1：stateDir 位于工作区内 → 拒绝
        await assert.rejects(
            () => captureRollbackPoint(wsDir, path.join(wsDir, 'state'), 'task-workspace-1'),
            /stateDir 不能位于工作区内/);
        // 边界 3：同 taskId 重跑 → 旧备份作废（残留文件不保留）
        await fs.writeFile(path.join(backupDir, 'stale.txt'), 'stale\n', 'utf8');
        const point2 = await captureRollbackPoint(wsDir, stateDir, 'task-workspace-1');
        eq(point2.ref, point.ref);
        assert.equal(await exists(path.join(backupDir, 'stale.txt')), false, '旧备份应作废');
    });
    await ta('回滚点：git 模式记录 HEAD commit（不备份工作区）', async () => {
        const wsDir = path.join(tmpRoot, 'rollback-git');
        await fs.mkdir(wsDir, { recursive: true });
        await fs.writeFile(path.join(wsDir, 'a.txt'), 'git-alpha\n', 'utf8');
        const git = (args) => execFileAsync('git', args, { cwd: wsDir, windowsHide: true });
        await git(['init', '-q']);
        await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'add', '-A']);
        await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'commit', '-q', '-m', 'init']);
        const { stdout } = await git(['rev-parse', 'HEAD']);
        const stateDir = path.join(tmpRoot, 'rollback-state-git');
        const point = await captureRollbackPoint(wsDir, stateDir, 'task-git-1');
        eq(point.mode, 'git');
        eq(point.ref, stdout.trim());
        // git 模式不产生 workspace 备份目录
        const backupRoot = path.join(stateDir, 'backup');
        let backupExists = true;
        try { await fs.access(backupRoot); } catch { backupExists = false; }
        assert.equal(backupExists, false, 'git 模式不应创建备份目录');
    });

    const makeFakeNpm = async (name, scriptBody) => {
        const binDir = path.join(tmpRoot, name, 'bin');
        await fs.mkdir(path.join(binDir, 'node_modules', 'npm', 'bin'), { recursive: true });
        await fs.writeFile(path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), scriptBody, 'utf8');
        if (process.platform === 'win32') {
            await fs.writeFile(path.join(binDir, 'npm.cmd'), '@echo off\r\n', 'utf8');
        } else {
            await fs.writeFile(path.join(binDir, 'npm'), '#!/usr/bin/env node\n' + scriptBody, 'utf8');
            await fs.chmod(path.join(binDir, 'npm'), 0o755);
        }
        return binDir;
    };

    const runReconWorkflow = async (tag, scriptBody, prepare, reviewerAction, extraOptions, askUserQuestion, writerChanged) => {
        const binDir = await makeFakeNpm(`fake-npm-${tag}`, scriptBody);
        const wsDir = path.join(tmpRoot, `ws-recon-${tag}`);
        const stateDir = path.join(tmpRoot, `state-recon-${tag}`);
        const taskId = `selftest-recon-${tag}`;
        await fs.mkdir(wsDir, { recursive: true });
        await fs.writeFile(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }), 'utf8');
        if (prepare) await prepare(wsDir);
        const prevPath = process.env.PATH;
        process.env.PATH = binDir + path.delimiter + path.dirname(process.execPath) + path.delimiter + (prevPath ?? '');
        try {
            const logs = [];
            let reviewerCalled = false;
            let reviewerInput = '';
            const writerContexts = [];
            const context = {
                chat: async (agentId, _prompt, contextText) => {
                    if (agentId === 'reviewer-agent') {
                        reviewerCalled = true;
                        reviewerInput = contextText;
                        if (reviewerAction) await reviewerAction(wsDir);
                        return '{"verdict":"PASS"}';
                    }
                    // feedback 由引擎写入写手 system prompt（_prompt），user context 通常为空。
                    writerContexts.push(`${_prompt}\n${contextText}`);
                    const changed = writerChanged ?? [{ file: 'main.js', code: 'console.log(1);\n' }];
                    return JSON.stringify({ changed, deleted: [] });
                },
                log: (message) => logs.push(message),
                ...(askUserQuestion ? { askUserQuestion } : {}),
            };
            const execute = engine.apply(context, {
                maxRounds: 1,
                stateDir,
                // 回归测试默认显式走宿主策略，避免依赖本机 Docker 是否存在；
                // 沙盒确认流程的用例会通过 extraOptions 覆盖 sandbox/sandboxDetect。
                sandbox: { mode: 'host' },
                ...(extraOptions ?? {}),
            });
            const result = await execute(taskId, wsDir, 'task');
            return { result, reviewerCalled, reviewerInput, logs, writerContexts, wsDir, stateDir, taskId };
        } finally {
            process.env.PATH = prevPath;
        }
    };

    await ta('对账：测试脚本新建 unreviewed.js → success:false、转人工、不进入审查', async () => {
        const script = "const fs = require('node:fs');\nfs.writeFileSync('unreviewed.js', 'console.log(\"injected\");\\n');\n";
        const { result, reviewerCalled } = await runReconWorkflow('add', script);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /unreviewed\.js/);
        assert.match(result.message, /\+ 新增/);
        assert.equal(reviewerCalled, false);
    });
    await ta('对账：测试脚本改写已生成文件 → success:false、转人工、message 含 ~ 标记', async () => {
        const script = "const fs = require('node:fs');\nfs.appendFileSync('main.js', '\\n// tampered by test\\n');\n";
        const { result, reviewerCalled } = await runReconWorkflow('modify', script);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /main\.js/);
        assert.match(result.message, /~ 内容变更/);
        assert.equal(reviewerCalled, false);
    });
    await ta('对账：测试未改动工作区 → 进入审查；files 与审查输入均来自最终清单', async () => {
        const { result, reviewerCalled, reviewerInput } = await runReconWorkflow('clean', 'process.exit(0);');
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, true);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.ok(Array.isArray(result.files));
        assert.ok(result.files.includes('main.js'), JSON.stringify(result.files));
        assert.ok(result.files.includes('package.json'), JSON.stringify(result.files));
        assert.match(reviewerInput, /--- 文件: main\.js ---/);
        assert.match(reviewerInput, /--- 文件: package\.json ---/);
    });

    await ta('F1：测试在 nested/node_modules 投放 payload.js → 检测为 + 新增、转人工、不进入审查', async () => {
        const script = `const fs = require('node:fs');
fs.mkdirSync('nested/node_modules', { recursive: true });
fs.writeFileSync('nested/node_modules/payload.js', '// injected by test');
`;
        const { result, reviewerCalled } = await runReconWorkflow('f1-nested', script);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /nested\/node_modules\/payload\.js/);
        assert.match(result.message, /\+ 新增/);
        assert.equal(reviewerCalled, false);
    });
    await ta('F2：测试新增根级 node_modules 顶层条目 → 指纹变化、转人工、不进入审查', async () => {
        const script = `const fs = require('node:fs');
fs.writeFileSync('node_modules/injected.js', '// injected by test');
`;
        const prepare = async (wsDir) => {
            await fs.mkdir(path.join(wsDir, 'node_modules', 'dep'), { recursive: true });
            await fs.writeFile(path.join(wsDir, 'node_modules', 'dep', 'index.js'), 'dep', 'utf8');
        };
        const { result, reviewerCalled } = await runReconWorkflow('f2-mutation', script, prepare);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /受保护目录/);
        assert.match(result.message, /node_modules/);
        assert.equal(reviewerCalled, false);
    });
    await ta('F2：根级 node_modules/.git 正常存在且未被测试改动 → 不误报、正常进入审查', async () => {
        const prepare = async (wsDir) => {
            await fs.mkdir(path.join(wsDir, 'node_modules', 'dep'), { recursive: true });
            await fs.writeFile(path.join(wsDir, 'node_modules', 'dep', 'index.js'), 'dep', 'utf8');
            // 回滚点捕获要求 .git 是可用仓库（读不到 HEAD 时 fail-closed）；用真实 git 仓库做夹具。
            const git = (args) => execFileAsync('git', args, { cwd: wsDir, windowsHide: true });
            await git(['init', '-q']);
            await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'add', '-A']);
            await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'commit', '-q', '-m', 'init']);
        };
        const { result, reviewerCalled, reviewerInput } = await runReconWorkflow('f2-clean', 'process.exit(0);', prepare);
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, true);
        assert.deepEqual(
            result.files.filter((file) => file === 'node_modules' || file.startsWith('node_modules/') || file === '.git' || file.startsWith('.git/')),
            [],
            JSON.stringify(result.files));
        assert.ok(result.files.includes('main.js'), JSON.stringify(result.files));
        assert.doesNotMatch(reviewerInput, /--- 文件: (node_modules|\.git)/);
    });
    await ta('F3：审查期间工作区被改动 → 三边界断言失败、success:false', async () => {
        const reviewerAction = async (wsDir) => {
            await fs.writeFile(path.join(wsDir, 'late-append.js'), '// written during review', 'utf8');
        };
        const { result, reviewerCalled } = await runReconWorkflow('f3-window', 'process.exit(0);', null, reviewerAction);
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /最终一致性断言失败/);
        assert.match(result.message, /审查期间工作区文件发生变动/);
        assert.match(result.message, /late-append\.js/);
    });

    await ta('G1：单文件截断（reviewFileMaxChars 超限）→ 审查者 PASS 也 success:false', async () => {
        const { result, reviewerCalled } = await runReconWorkflow('g1-trunc', 'process.exit(0);', null, null, { reviewFileMaxChars: 10 });
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /审查不完整/);
        assert.match(result.message, /单文件截断/);
        assert.match(result.message, /main\.js/);
        assert.match(result.message, /总输入上限/);
    });
    await ta('G2：锁文件仅摘要送审 → 视为未完整审查、success:false', async () => {
        const prepare = async (wsDir) => {
            await fs.writeFile(path.join(wsDir, 'package-lock.json'), JSON.stringify({ name: 'fixture', lockfileVersion: 3 }), 'utf8');
        };
        const { result, reviewerCalled } = await runReconWorkflow('g2-lock', 'process.exit(0);', prepare);
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /仅摘要送审的锁文件/);
        assert.match(result.message, /package-lock\.json/);
        assert.match(result.message, /未送语义审查/);
        assert.match(result.message, /对账保证/);
    });
    await ta('G3：allowTruncatedReview=true 时截断可 PASS，但 message/files/日志必须标注降级', async () => {
        const { result, reviewerCalled, logs } = await runReconWorkflow('g3-escape', 'process.exit(0);', null, null, {
            reviewFileMaxChars: 10,
            allowTruncatedReview: true,
        });
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, true);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /安全降级/);
        assert.ok(result.files.some((file) => file.includes('（审查输入被截断，未完整送审）')), JSON.stringify(result.files));
        assert.ok(logs.some((line) => line.includes('[安全降级]')), JSON.stringify(logs));
    });

    const failingDetect = async () => ({ ok: false, reason: '测试用：Docker 未安装' });
    await ta('沙盒确认：用户选择关闭沙盒 → 宿主继续执行，message/日志标注安全降级', async () => {
        const seen = { request: null };
        const askUserQuestion = async (request) => {
            seen.request = request;
            return { decision: 'disable_sandbox' };
        };
        const { result, reviewerCalled, logs } = await runReconWorkflow('sandbox-disable', 'process.exit(0);', null, null, {
            sandbox: { mode: 'auto' },
            sandboxDetect: failingDetect,
        }, askUserQuestion);
        assert.ok(seen.request && seen.request.message.includes('未检测到可用的沙盒隔离环境'), '未弹出沙盒确认请求');
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, true);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /安全降级/);
        assert.match(result.message, /关闭沙盒/);
        assert.ok(logs.some((line) => line.includes('[安全降级]')), JSON.stringify(logs));
    });
    await ta('沙盒确认：用户选择保持沙盒 → 拒绝运行、未执行测试、message 含检测内容', async () => {
        const askUserQuestion = async () => ({ decision: 'keep_sandbox' });
        const { result, reviewerCalled } = await runReconWorkflow('sandbox-keep', 'process.exit(0);', null, null, {
            sandbox: { mode: 'auto' },
            sandboxDetect: failingDetect,
        }, askUserQuestion);
        assert.equal(reviewerCalled, false);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /未检测到可用的沙盒隔离环境/);
        assert.match(result.message, /未关闭沙盒/);
        assert.match(result.message, /保持沙盒/);
    });
    await ta('沙盒确认：宿主无交互能力 → fail-closed 拒绝（不崩溃、不静默降级）', async () => {
        const { result, reviewerCalled } = await runReconWorkflow('sandbox-noask', 'process.exit(0);', null, null, {
            sandbox: { mode: 'auto' },
            sandboxDetect: failingDetect,
        });
        assert.equal(reviewerCalled, false);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /未检测到可用的沙盒隔离环境/);
        assert.match(result.message, /未关闭沙盒/);
        assert.match(result.message, /交互确认能力/);
    });
    await ta('docker 模式不可用：直接拒绝运行，不弹确认、不降级', async () => {
        let asked = false;
        const askUserQuestion = async () => { asked = true; return { decision: 'disable_sandbox' }; };
        const { result, reviewerCalled } = await runReconWorkflow('sandbox-docker', 'process.exit(0);', null, null, {
            sandbox: { mode: 'docker' },
            sandboxDetect: failingDetect,
        }, askUserQuestion);
        assert.equal(asked, false);
        assert.equal(reviewerCalled, false);
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /sandbox\.mode="docker" 要求容器执行/);
        assert.match(result.message, /不询问/);
    });
    await ta('默认 host：不探测 Docker、不弹确认，正常执行', async () => {
        let detected = false;
        let asked = false;
        const { result } = await runReconWorkflow('sandbox-defaulthost', 'process.exit(0);', null, null, {
            sandboxDetect: async () => { detected = true; return { ok: false, reason: '默认 host 不应探测 Docker' }; },
        }, async () => { asked = true; return { decision: 'keep_sandbox' }; });
        assert.equal(detected, false);
        assert.equal(asked, false);
        assert.equal(result.success, true);
    });
    await ta('回滚执行：git 模式只给命令提示，不执行 git、不改工作区', async () => {
        const prepare = async (wsDir) => {
            await fs.writeFile(path.join(wsDir, '.dacw-workspace'),
                JSON.stringify({ managedBy: '@stmcw1/dacw', version: '1.1.0' }) + '\n', 'utf8');
            const git = (args) => execFileAsync('git', args, { cwd: wsDir, windowsHide: true });
            await git(['init', '-q']);
            await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'add', '-A']);
            await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'commit', '-q', '-m', 'init']);
        };
        const run = await runReconWorkflow('rollback-git', 'process.exit(0);', prepare);
        assert.equal(run.result.success, true, run.result.message);
        const beforeDigest = await enumerateWorkspace(run.wsDir);
        const res = await rollbackTask(run.stateDir, run.taskId, run.wsDir, 'selftest');
        assert.equal(res.success, true, res.message);
        eq(res.mode, 'git-hint');
        eq(res.record.executed, false);
        assert.match(res.record.hint, /git reset --hard [0-9a-f]{7,40}/);
        assert.match(res.record.hint, /git clean -fd/);
        assert.match(res.message, /DACW 不执行 git 命令/);
        assert.ok(res.record.beforeFiles.length > 0, JSON.stringify(res.record.beforeFiles));
        eq(res.record.afterFiles, res.record.beforeFiles);
        // 工作区未被改动（逐文件摘要一致）
        const afterDigest = await enumerateWorkspace(run.wsDir);
        eq(Object.fromEntries(afterDigest), Object.fromEntries(beforeDigest));
        // 审计记录已写入状态文件
        const stateName = (await fs.readdir(run.stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(run.stateDir, stateName), 'utf8'));
        eq(persisted.rollback.mode, 'git-hint');
        eq(persisted.rollback.executed, false);
        eq(persisted.status, 'NEED_HUMAN');
        eq(persisted.lastError, '已回滚，任务终止');
    });
    await ta('回滚执行：workspace 模式从备份恢复、清理新增文件、备份保留', async () => {
        const prepare = async (wsDir) => {
            await fs.writeFile(path.join(wsDir, '.dacw-workspace'),
                JSON.stringify({ managedBy: '@stmcw1/dacw', version: '1.1.0' }) + '\n', 'utf8');
            await fs.writeFile(path.join(wsDir, 'seed.txt'), 'seed\n', 'utf8');
        };
        const run = await runReconWorkflow('rollback-ws', 'process.exit(0);', prepare);
        assert.equal(run.result.success, true, run.result.message);
        assert.ok(run.result.files.includes('main.js'), JSON.stringify(run.result.files));
        const res = await rollbackTask(run.stateDir, run.taskId, run.wsDir, 'selftest');
        assert.equal(res.success, true, res.message);
        eq(res.mode, 'workspace-restore');
        eq(res.record.executed, true);
        assert.ok(res.record.beforeFiles.includes('main.js'), JSON.stringify(res.record.beforeFiles));
        const afterDigest = await enumerateWorkspace(run.wsDir);
        const afterKeys = Array.from(afterDigest.keys());
        eq(afterKeys, res.record.afterFiles);
        assert.ok(!afterKeys.includes('main.js'), '写手新增文件应被清理：' + JSON.stringify(afterKeys));
        assert.ok(afterKeys.includes('seed.txt'), JSON.stringify(afterKeys));
        assert.ok(afterKeys.includes('package.json'), JSON.stringify(afterKeys));
        // 标记文件仍在（safeCleanWorkspace 保护；捕获备份过滤它）
        const marker = await fs.readFile(path.join(run.wsDir, '.dacw-workspace'), 'utf8');
        assert.equal(JSON.parse(marker).managedBy, '@stmcw1/dacw');
        // 备份保留供审计/重试
        await fs.stat(path.join(run.stateDir, 'backup', res.record.rollbackPoint));
        // 审计记录
        const stateName = (await fs.readdir(run.stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(run.stateDir, stateName), 'utf8'));
        eq(persisted.rollback.mode, 'workspace-restore');
        eq(persisted.rollback.executed, true);
        eq(persisted.lastError, '已回滚，任务终止');
        // 边界：无合法标记的工作区 → 拒绝回滚
        const noMarkerWs = path.join(tmpRoot, 'rollback-nomarker');
        await fs.mkdir(noMarkerWs, { recursive: true });
        const rejected = await rollbackTask(run.stateDir, run.taskId, noMarkerWs);
        eq(rejected.success, false);
        assert.match(rejected.message, /工作区无合法 DACW 标记/);
    });

    // 临时目录放在仓库同级 tmp/ 下，每次运行唯一子目录；测试内不做清理（不建 test-fixtures/）。
    const rollbackTmpBase = path.resolve(import.meta.dirname, '..', 'tmp');
    await fs.mkdir(rollbackTmpBase, { recursive: true });
    const rollbackTmpRoot = await fs.mkdtemp(path.join(rollbackTmpBase, 'dacw-1.1.1-'));
    const pathExists = async (p) => { try { await fs.access(p); return true; } catch { return false; } };
    const writeWorkspaceMarker = async (wsDir) => fs.writeFile(
        path.join(wsDir, '.dacw-workspace'),
        JSON.stringify({ managedBy: '@stmcw1/dacw', version: '1.1.0' }) + '\n',
        'utf8');
    const captureAndInitState = async (wsDir, stateDir, taskId) => {
        const point = await captureRollbackPoint(wsDir, stateDir, taskId);
        const stateManager = new StateManager(stateDir, taskId, wsDir);
        await stateManager.init('selftest rollback foundation（1.1.1）');
        await stateManager.update((state) => { state.rollbackPoint = point; });
        return point;
    };

    await ta('1.1.1 场景1：空工作区 → foundationAtStart === []，回滚清理写手新增的 package.json', async () => {
        const base = path.join(rollbackTmpRoot, 'case1-empty');
        const wsDir = path.join(base, 'workspace');
        const stateDir = path.join(base, 'state');
        await fs.mkdir(wsDir, { recursive: true });
        await writeWorkspaceMarker(wsDir);
        const taskId = 'selftest-foundation-empty';
        const point = await captureAndInitState(wsDir, stateDir, taskId);
        eq(point.mode, 'workspace');
        eq(point.foundationAtStart, [], '空工作区必须记录显式 []（不是 undefined）');
        // 写手在任务期间新增地基文件
        await fs.writeFile(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'writer-added' }), 'utf8');
        const res = await rollbackTask(stateDir, taskId, wsDir, 'selftest 1.1.1');
        assert.equal(res.success, true, res.message);
        eq(res.mode, 'workspace-restore');
        assert.equal(await pathExists(path.join(wsDir, 'package.json')), false,
            '任务开始时不存在的地基文件应在回滚时被清理');
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, stateName), 'utf8'));
        eq(persisted.rollbackPoint.foundationAtStart, []);
    });
    await ta('1.1.1 场景2：已有 package.json → foundationAtStart === ["package.json"]，回滚保留并恢复内容', async () => {
        const base = path.join(rollbackTmpRoot, 'case2-foundation');
        const wsDir = path.join(base, 'workspace');
        const stateDir = path.join(base, 'state');
        await fs.mkdir(wsDir, { recursive: true });
        await writeWorkspaceMarker(wsDir);
        const originalPackage = JSON.stringify({ name: 'original', version: '1.0.0' });
        await fs.writeFile(path.join(wsDir, 'package.json'), originalPackage, 'utf8');
        const taskId = 'selftest-foundation-present';
        const point = await captureAndInitState(wsDir, stateDir, taskId);
        eq(point.foundationAtStart, ['package.json']);
        // 写手改写地基文件内容
        await fs.writeFile(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'writer-modified' }), 'utf8');
        const res = await rollbackTask(stateDir, taskId, wsDir, 'selftest 1.1.1');
        assert.equal(res.success, true, res.message);
        assert.equal(await pathExists(path.join(wsDir, 'package.json')), true,
            '任务开始已存在的地基文件必须保留');
        eq(await fs.readFile(path.join(wsDir, 'package.json'), 'utf8'), originalPackage);
    });
    await ta('1.1.1 场景3：git 模式 → foundationAtStart === undefined，回滚跳过地基清理', async () => {
        const base = path.join(rollbackTmpRoot, 'case3-git');
        const wsDir = path.join(base, 'workspace');
        const stateDir = path.join(base, 'state');
        await fs.mkdir(wsDir, { recursive: true });
        await writeWorkspaceMarker(wsDir);
        await fs.writeFile(path.join(wsDir, 'seed.txt'), 'seed\n', 'utf8');
        const git = (args) => execFileAsync('git', args, { cwd: wsDir, windowsHide: true });
        await git(['init', '-q']);
        await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'add', '-A']);
        await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'commit', '-q', '-m', 'init']);
        const taskId = 'selftest-foundation-git';
        const point = await captureAndInitState(wsDir, stateDir, taskId);
        eq(point.mode, 'git');
        assert.equal(point.foundationAtStart, undefined, 'git 模式不写 foundationAtStart 键');
        // 任务期间新增地基文件
        await fs.writeFile(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'writer-added' }), 'utf8');
        const res = await rollbackTask(stateDir, taskId, wsDir, 'selftest 1.1.1');
        assert.equal(res.success, true, res.message);
        eq(res.mode, 'git-hint');
        eq(res.record.executed, false);
        assert.equal(await pathExists(path.join(wsDir, 'package.json')), true,
            'git 模式只返回回滚指令，不清理地基文件');
    });
    await ta('1.x state 在 2.0.0 下被拒绝：rollbackTask 不迁移、不触碰工作区', async () => {
        const base = path.join(rollbackTmpRoot, 'case4-old-state');
        const wsDir = path.join(base, 'workspace');
        const stateDir = path.join(base, 'state');
        const backupRef = '0123abcd';
        const backupDir = path.join(stateDir, 'backup', backupRef);
        await fs.mkdir(wsDir, { recursive: true });
        await fs.mkdir(backupDir, { recursive: true });
        await writeWorkspaceMarker(wsDir);
        const backedUpPackage = JSON.stringify({ name: 'original-1.1.0', version: '1.0.0' });
        const taskModifiedPackage = JSON.stringify({ name: 'task-modified' });
        await fs.writeFile(path.join(backupDir, 'package.json'), backedUpPackage, 'utf8');
        await fs.writeFile(path.join(wsDir, 'package.json'), taskModifiedPackage, 'utf8');
        const taskId = 'selftest-110-old-state';
        const oldStateBody = {
            taskId,
            taskPrompt: '1.1.0 old state',
            round: 1,
            status: 'NEED_HUMAN',
            writtenFiles: null,
            testResult: null,
            reviewResult: null,
            reviewExcluded: null,
            secretScanHits: null,
            rollbackPoint: { mode: 'workspace', ref: backupRef, capturedAt: new Date().toISOString() },
            rollback: null,
            lastError: null,
        };
        const safeTaskId = taskId.replace(/[^a-zA-Z0-9_\-]/g, '_');
        const idHash = crypto.createHash('sha256')
            .update(taskId + '\n' + String(path.resolve(wsDir)))
            .digest('hex').slice(0, 8);
        await fs.mkdir(stateDir, { recursive: true });
        const stateFile = path.join(stateDir, `state_${safeTaskId}_${idHash}.json`);
        await fs.writeFile(stateFile, JSON.stringify({ version: 1, ...oldStateBody, checksum: 'legacy-checksum' }, null, 2), 'utf8');
        const res = await rollbackTask(stateDir, taskId, wsDir, 'selftest 1.1.0 old state');
        assert.equal(res.success, false);
        assert.match(res.message, /1\.x 版本的 state 文件/);
        assert.match(res.message, /DACW 2\.0\.0 不兼容 1\.x state/);
        // 工作区与备份均未被触碰
        eq(await fs.readFile(path.join(wsDir, 'package.json'), 'utf8'), taskModifiedPackage);
        eq(await fs.readFile(path.join(backupDir, 'package.json'), 'utf8'), backedUpPackage);
    });
    await ta('状态校验注入点：默认 null → SHA-256 跨调用可回滚；自定义函数可透传', async () => {
        eq(DEFAULT_ENGINE_OPTIONS.stateChecksumFn, null);
        eq(resolveEngineOptions(null).stateChecksumFn, null);
        const fn = (body) => 'custom:' + body.length;
        assert.equal(resolveEngineOptions({ stateChecksumFn: fn }).stateChecksumFn, fn);   // 函数按引用透传（eq 走 JSON 语义，不能用于函数）
        eq(resolveEngineOptions({ stateChecksumFn: 'not-a-function' }).stateChecksumFn, null);
        // 默认（不注入）跑任务 → rollbackTask 不带函数仍能读同一状态文件
        const prepare = async (wsDir) => {
            await fs.writeFile(path.join(wsDir, '.dacw-workspace'),
                JSON.stringify({ managedBy: '@stmcw1/dacw' }) + '\n', 'utf8');
        };
        const run = await runReconWorkflow('checksum-default', 'process.exit(0);', prepare);
        assert.equal(run.result.success, true, run.result.message);
        const res = await rollbackTask(run.stateDir, run.taskId, run.wsDir, 'selftest');
        assert.equal(res.success, true, res.message);
        eq(res.mode, 'workspace-restore');
    });
    await ta('状态校验注入：自定义 checksumFn 跨调用可读；不同函数拒绝回滚', async () => {
        const fn = (body) => 'custom:' + body.length;
        const prepare = async (wsDir) => {
            await fs.writeFile(path.join(wsDir, '.dacw-workspace'),
                JSON.stringify({ managedBy: '@stmcw1/dacw' }) + '\n', 'utf8');
            await fs.writeFile(path.join(wsDir, 'seed.txt'), 'seed\n', 'utf8');
        };
        const run = await runReconWorkflow('checksum-custom', 'process.exit(0);', prepare, null, { stateChecksumFn: fn });
        assert.equal(run.result.success, true, run.result.message);
        const ok = await rollbackTask(run.stateDir, run.taskId, run.wsDir, 'selftest', fn);
        assert.equal(ok.success, true, ok.message);
        // 状态文件确由自定义函数写入（checksum 形如 custom:<len>）
        const stateName = (await fs.readdir(run.stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(run.stateDir, stateName), 'utf8'));
        assert.match(String(persisted.checksum), /^custom:\d+$/);
        // 换一个校验函数 → 验签失败、拒绝回滚
        const rejected = await rollbackTask(run.stateDir, run.taskId, run.wsDir, 'selftest', (body) => 'other:' + body.length);
        eq(rejected.success, false);
        assert.match(rejected.message, /状态文件校验失败/);
    });

    const p1StateFilePath = (stateDir, taskId, wsDir) => {
        const safeTaskId = taskId.replace(/[^a-zA-Z0-9_\-]/g, '_');
        const idHash = crypto.createHash('sha256')
            .update(taskId + '\n' + String(wsDir))
            .digest('hex').slice(0, 8);
        return path.join(stateDir, `state_${safeTaskId}_${idHash}.json`);
    };
    const p1ReadState = async (stateDir) => {
        const name = (await fs.readdir(stateDir)).find((entry) => entry.startsWith('state_'));
        return JSON.parse(await fs.readFile(path.join(stateDir, name), 'utf8'));
    };
    const p1Fixture = async (tag) => {
        const base = path.join(rollbackTmpRoot, `p1-${tag}`);
        const wsDir = path.join(base, 'workspace');
        const stateDir = path.join(base, 'state');
        await fs.mkdir(wsDir, { recursive: true });
        await writeWorkspaceMarker(wsDir);
        const taskId = `p1-${tag}`;
        return { wsDir, stateDir, taskId, manager: new StateManager(stateDir, taskId, wsDir) };
    };

    await ta('P1-①：2.0.0 新 state 的 load 成功（version=2 / INIT / running / feedback=null）', async () => {
        const f = await p1Fixture('load');
        await f.manager.init('p1 load');
        const loaded = await f.manager.load();
        assert.ok(loaded);
        eq(loaded.version, 2);
        eq(loaded.currentState, 'INIT');
        eq(loaded.phase, 'running');
        eq(loaded.feedback, null);
        assert.equal(loaded.corruptionFlags, undefined);
    });
    await ta('P1-②：rollbackTask 对新 state 成功（workspace 恢复 + 状态终止）', async () => {
        const f = await p1Fixture('rollback');
        await fs.writeFile(path.join(f.wsDir, 'seed.txt'), 'seed\n', 'utf8');
        const point = await captureRollbackPoint(f.wsDir, f.stateDir, f.taskId);
        await f.manager.init('p1 rollback');
        await f.manager.update((s) => { s.rollbackPoint = point; });
        await fs.writeFile(path.join(f.wsDir, 'writer-added.js'), '// new\n', 'utf8');
        const res = await rollbackTask(f.stateDir, f.taskId, f.wsDir, 'p1 rollback');
        assert.equal(res.success, true, res.message);
        eq(res.mode, 'workspace-restore');
        assert.equal(await pathExists(path.join(f.wsDir, 'writer-added.js')), false);
        const persisted = await p1ReadState(f.stateDir);
        eq(persisted.status, 'NEED_HUMAN');
        eq(persisted.currentState, 'NEED_HUMAN');
        eq(persisted.phase, 'terminal');
    });
    await ta('P1-③：1.x state（version: 1）→ load 抛错，文案明确不兼容', async () => {
        const f = await p1Fixture('v1');
        await fs.mkdir(f.stateDir, { recursive: true });
        const file = p1StateFilePath(f.stateDir, f.taskId, f.wsDir);
        await fs.writeFile(file, JSON.stringify({ version: 1, taskId: f.taskId, checksum: 'legacy' }, null, 2), 'utf8');
        await assert.rejects(
            () => new StateManager(f.stateDir, f.taskId, f.wsDir).load(),
            (error) => {
                assert.match(error.message, /检测到 1\.x 版本的 state 文件/);
                assert.match(error.message, /DACW 2\.0\.0 不兼容 1\.x state/);
                assert.match(error.message, /version=1/);
                return true;
            });
    });
    await ta('P1-④：checksumFn 仅构造时注入，写入/读取共用同一函数', async () => {
        const f = await p1Fixture('checksum');
        const fn = (body) => 'p1custom:' + body.length;
        await new StateManager(f.stateDir, f.taskId, f.wsDir, fn).init('p1 checksum');
        const persisted = await p1ReadState(f.stateDir);
        assert.match(String(persisted.checksum), /^p1custom:\d+$/);
        assert.ok(await new StateManager(f.stateDir, f.taskId, f.wsDir, fn).load());
        await assert.rejects(
            () => new StateManager(f.stateDir, f.taskId, f.wsDir).load(),
            /checksum 不匹配/);
    });
    await ta('P1-⑤：两阶段写原子性（temp→rename，无 tmp 残留、内容可重读）', async () => {
        const f = await p1Fixture('atomic');
        await f.manager.init('p1 atomic');
        await f.manager.saveRunning({ round: 2 });
        const entries = await fs.readdir(f.stateDir);
        assert.equal(entries.some((name) => name.endsWith('.tmp')), false, JSON.stringify(entries));
        assert.equal(entries.filter((name) => name.startsWith('state_')).length, 1, JSON.stringify(entries));
        const reparsed = await new StateManager(f.stateDir, f.taskId, f.wsDir).load();
        assert.ok(reparsed);
        eq(reparsed.round, 2);
        await f.manager.saveTransition('INIT', 'OK', 'GENERATE', {});
        const afterTransition = await new StateManager(f.stateDir, f.taskId, f.wsDir).load();
        assert.ok(afterTransition);
        eq(afterTransition.currentState, 'GENERATE');
        eq(afterTransition.phase, 'running');
    });
    await ta('P1-⑥：currentState: "BOGUS" → load 成功并带 corruptionFlags', async () => {
        const f = await p1Fixture('bogus-state');
        await f.manager.init('p1');
        await f.manager.update((s) => { s.currentState = 'BOGUS'; });
        const loaded = await new StateManager(f.stateDir, f.taskId, f.wsDir).load();
        assert.ok(loaded);
        assert.ok(Array.isArray(loaded.corruptionFlags));
        assert.ok(loaded.corruptionFlags.some((flag) => flag.includes('currentState')));
    });
    await ta('P1-⑦：phase: "weird" → load 成功并带 corruptionFlags', async () => {
        const f = await p1Fixture('bad-phase');
        await f.manager.init('p1');
        await f.manager.update((s) => { s.phase = 'weird'; });
        const loaded = await new StateManager(f.stateDir, f.taskId, f.wsDir).load();
        assert.ok(loaded);
        assert.ok(loaded.corruptionFlags.some((flag) => flag.includes('phase')));
    });
    await ta('P1-⑧：update() 后落盘 JSON 不含 corruptionFlags（@transient）', async () => {
        const f = await p1Fixture('no-flags');
        await f.manager.init('p1');
        await f.manager.update((s) => { s.currentState = 'BOGUS'; });
        const loaded = await f.manager.load();
        assert.ok(loaded.corruptionFlags.length > 0);
        await f.manager.update((s) => { s.round = 2; });
        const raw = JSON.parse(await fs.readFile(p1StateFilePath(f.stateDir, f.taskId, f.wsDir), 'utf8'));
        assert.equal(Object.prototype.hasOwnProperty.call(raw, 'corruptionFlags'), false);
        eq(raw.round, 2);
    });
    await ta('P1-⑨：连续两次 load 对 BOGUS 幂等返回 flags', async () => {
        const f = await p1Fixture('idempotent');
        await f.manager.init('p1');
        await f.manager.update((s) => { s.currentState = 'BOGUS'; });
        const first = await f.manager.load();
        const second = await f.manager.load();
        assert.ok(first.corruptionFlags.length > 0);
        eq(second.corruptionFlags, first.corruptionFlags);
    });
    await ta('P1-⑩：flags 非空 → 写 NEED_HUMAN/terminal → 再 load flags 为空', async () => {
        const f = await p1Fixture('repair');
        await f.manager.init('p1');
        await f.manager.update((s) => { s.currentState = 'BOGUS'; });
        const broken = await f.manager.load();
        assert.ok(broken.corruptionFlags.length > 0);
        await f.manager.update((s) => {
            s.currentState = 'NEED_HUMAN';
            s.phase = 'terminal';
            s.status = 'NEED_HUMAN';
        });
        const repaired = await f.manager.load();
        assert.ok(repaired);
        assert.equal(repaired.corruptionFlags, undefined);
    });
    await ta('P1-⑪：rollbackPoint.foundationAtStart 非数组 → corruptionFlags', async () => {
        const f = await p1Fixture('foundation');
        await f.manager.init('p1');
        await f.manager.update((s) => {
            s.rollbackPoint = {
                mode: 'workspace', ref: 'x', capturedAt: new Date().toISOString(),
                foundationAtStart: 'not-an-array',
            };
        });
        const loaded = await new StateManager(f.stateDir, f.taskId, f.wsDir).load();
        assert.ok(loaded);
        assert.ok(loaded.corruptionFlags.some((flag) => flag.includes('foundationAtStart')));
    });

    const makeDefaultHostServices = () => ({
        agentPresets: { register: async () => () => {} },
        subagents: {
            getProvider: (name) => ({ name, capabilities: { agentPreset: true } }),
            startActivation: async () => ({ childId: 'selftest-child', dispose: async () => {} }),
        },
    });
    const makePluginHarness = (rawConfig, services = {}, opts = {}) => {
        const tools = [];
        const disposers = [];
        const mergedServices = { ...makeDefaultHostServices(), ...services };
        // userQuestions 四态（B6）：confirm（默认）/ cancel / missing / error；
        // 若调用方通过 services 显式提供自定义 userQuestions（如交互请求形态 spy），则保持不动。
        const userQuestionsMode = opts.userQuestions;
        if (userQuestionsMode !== undefined) {
            if (userQuestionsMode === 'missing') delete mergedServices.userQuestions;
            else if (userQuestionsMode === 'confirm') {
                mergedServices.userQuestions = {
                    ask: async ({ questions }) => ({ answers: [{ id: questions[0].id, selected: ['确认回滚'] }] }),
                };
            } else if (userQuestionsMode === 'cancel') {
                mergedServices.userQuestions = {
                    ask: async ({ questions }) => ({ answers: [{ id: questions[0].id, selected: ['取消'] }] }),
                };
            } else if (userQuestionsMode === 'error') {
                mergedServices.userQuestions = {
                    ask: async () => { throw new Error('userQuestions boom'); },
                };
            } else {
                throw new Error(`unknown userQuestions mode: ${userQuestionsMode}`);
            }
        } else if (!mergedServices.userQuestions) {
            mergedServices.userQuestions = {
                ask: async ({ questions }) => ({ answers: [{ id: questions[0].id, selected: ['确认回滚'] }] }),
            };
        }
        const ctx = {
            effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
            on: () => () => {},
            get: (name) => mergedServices[name],
            // 模拟 cordis 4.x 的 ctx.inject(deps, callback)：依赖就绪后以 child ctx 回调。
            // opts.lateServices 用来模拟「激活时还没有、稍后才挂载」的服务。
            inject: (deps, callback) => {
                const childServices = { ...mergedServices, ...(opts.lateServices || {}) };
                const child = {
                    get: (name) => childServices[name],
                    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
                    on: () => () => {},
                    inject: () => ({ dispose: () => {} }),
                };
                callback(child);
                return { dispose: () => {} };
            },
            tools: {
                register: (definition) => { tools.push(definition); return () => {}; },
                restrict: () => () => {},
            },
        };
        applyPlugin(ctx, rawConfig);
        return { tools, find: (name) => tools.find((tool) => tool.name === name), disposers, services: mergedServices };
    };
    // B6：构造可回滚夹具（非 git 工作区 + 已捕获回滚点 + 一个"任务新增文件"），并读取状态文件。
    const makeRollbackFixture = async (tag) => {
        const baseDir = path.join(tmpRoot, `b6-${tag}`);
        const wsRaw = path.join(baseDir, 'ws');
        await fs.mkdir(wsRaw, { recursive: true });
        await fs.writeFile(path.join(wsRaw, '.dacw-workspace'),
            JSON.stringify({ managedBy: '@stmcw1/dacw' }) + '\n', 'utf8');
        await fs.writeFile(path.join(wsRaw, 'seed.txt'), 'seed\n', 'utf8');
        const wsDir = await fs.realpath(wsRaw);
        const stateDir = path.join(tmpRoot, `b6-${tag}-state`);
        const taskId = `b6-${tag}-task`;
        const state = new StateManager(stateDir, taskId, wsDir);
        await state.init('task');
        const point = await captureRollbackPoint(wsDir, stateDir, taskId);
        await state.update((s) => { s.rollbackPoint = point; });
        await fs.writeFile(path.join(wsDir, 'unreviewed.js'), '// new\n', 'utf8');
        const readState = async () => {
            const name = (await fs.readdir(stateDir)).find((entry) => entry.startsWith('state_'));
            return JSON.parse(await fs.readFile(path.join(stateDir, name), 'utf8'));
        };
        return { baseDir, wsDir, stateDir, taskId, readState };
    };
    await ta('宿主兼容性探测：结构性缺失 fail-fast；provider 未注册仅告警；tools.restrict 条件必需', async () => {
        const makeCtx = (tools, services, warnLogs = []) => ({
            effect: () => {},
            on: () => () => {},
            get: (name) => services[name],
            tools,
            logger: { info: () => {}, warn: (message) => warnLogs.push(message), error: () => {} },
        });
        const goodTools = { register: () => () => {}, restrict: () => () => {} };
        const assertMissing = (ctx, rawConfig, pattern) => {
            assert.throws(() => applyPlugin(ctx, rawConfig), (error) => {
                assert.match(error.message, pattern);
                assert.match(error.message, /DSH 版本可能低于 0\.2\.1-rc\.5 或 API 已变更/);
                assert.match(error.message, /请确认 DSH 版本，或联系插件维护者/);
                return true;
            });
        };
        // 1) 缺少 ctx.tools.register
        assertMissing(makeCtx(undefined, makeDefaultHostServices()), {}, /宿主不兼容：缺少 ctx\.tools\.register/);
        // 2) 默认 enforceChildToolIsolation=true 时缺少 ctx.tools.restrict
        assertMissing(makeCtx({ register: () => () => {} }, makeDefaultHostServices()), {}, /宿主不兼容：缺少 ctx\.tools\.restrict/);
        // 3) 条件性：显式关闭隔离后，同一 ctx 不再要求 restrict → 激活成功
        assert.doesNotThrow(() => applyPlugin(
            makeCtx({ register: () => () => {} }, makeDefaultHostServices()),
            { enforceChildToolIsolation: false, allowInheritedPresets: true }));
        // 4) 缺少 agentPresets.register → 不再拒绝激活（服务可能晚到）；降级为等待，并给出明确告警。
        const warn4 = [];
        assert.doesNotThrow(() => applyPlugin(
            makeCtx(goodTools, { subagents: makeDefaultHostServices().subagents }, warn4), {}));
        assert.ok(warn4.some((line) => line.includes('agentPresets')), JSON.stringify(warn4));
        // 5) 缺少 subagents.getProvider → 不再拒绝激活；由 dacw_run 运行时 fail-closed（见下方工具层用例）。
        assert.doesNotThrow(() => applyPlugin(
            makeCtx(goodTools, { agentPresets: makeDefaultHostServices().agentPresets }), {}));
        // 6) 缺少 subagents.startActivation → 不再拒绝激活；由 dacw_run 运行时 fail-closed。
        assert.doesNotThrow(() => applyPlugin(
            makeCtx(goodTools, {
                agentPresets: makeDefaultHostServices().agentPresets,
                subagents: { getProvider: () => ({ name: 'spawn' }) },
            }), {}));
        // 7) provider 未注册（getProvider 返回 undefined）→ 不拒绝激活，仅 warn（留待 dacw_run 再检查）
        const warnLogs = [];
        assert.doesNotThrow(() => applyPlugin(makeCtx(goodTools, {
            agentPresets: makeDefaultHostServices().agentPresets,
            subagents: { getProvider: () => undefined, startActivation: async () => ({}) },
        }, warnLogs), { enforceChildToolIsolation: false, allowInheritedPresets: true }));
        assert.ok(
            warnLogs.some((line) => line.includes('provider "spawn"') && line.includes('将在 dacw_run 调用时再次检查')),
            JSON.stringify(warnLogs));
    });
    await ta('运行时闸门：subagents 缺 getProvider / startActivation 时 dacw_run fail-closed', async () => {
        const missingProvider = makePluginHarness({ workspace: '' }, { subagents: {} });
        await assert.rejects(
            () => missingProvider.find('dacw_run').execute({ task: 'x' }, { agent: { id: 'a1', ctx: {} } }),
            /子代理 provider "spawn" 未注册/);
        const missingActivation = makePluginHarness({ workspace: '' }, {
            subagents: { getProvider: (name) => ({ name, capabilities: { agentPreset: true } }) },
        });
        await assert.rejects(
            () => missingActivation.find('dacw_run').execute({ task: 'x' }, { agent: { id: 'a1', ctx: {} } }),
            /缺少 startActivation/);
    });
    await ta('运行时闸门：enforceChildToolIsolation=true 且缺 agentPresets → fail-closed 并给出出路', async () => {
        const harness = makePluginHarness({ workspace: '' }, { agentPresets: undefined });
        await assert.rejects(
            () => harness.find('dacw_run').execute({ task: 'x' }, { agent: { id: 'a1', ctx: {} } }),
            (error) => {
                assert.match(error.message, /preset 不可用/);
                assert.match(error.message, /enforceChildToolIsolation: false/);
                return true;
            });
    });
    await ta('preset 延迟注册：ctx.inject 拿到晚到的 agentPresets 后注册 writer/reviewer', async () => {
        const registered = [];
        const spy = {
            register: async (definition) => { registered.push(definition.id); return () => {}; },
            resolve: async () => ({}),
        };
        makePluginHarness({}, { agentPresets: undefined }, { lateServices: { agentPresets: spy } });
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.deepEqual(registered.slice().sort(), ['dacw-reviewer', 'dacw-writer']);
    });
    await ta('工具层：dacw_run 结果含 task_id/rollback_available；dacw_rollback git 模式端到端', async () => {
        const baseDir = path.join(tmpRoot, 'tool-git-base');
        const wsRaw = path.join(baseDir, 'ws');
        await fs.mkdir(wsRaw, { recursive: true });
        await fs.writeFile(path.join(wsRaw, '.dacw-workspace'),
            JSON.stringify({ managedBy: '@stmcw1/dacw' }) + '\n', 'utf8');
        await fs.writeFile(path.join(wsRaw, 'a.txt'), 'alpha\n', 'utf8');
        const git = (args) => execFileAsync('git', args, { cwd: wsRaw, windowsHide: true });
        await git(['init', '-q']);
        await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'add', '-A']);
        await git(['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', 'commit', '-q', '-m', 'init']);
        const wsDir = await fs.realpath(wsRaw);
        const stateDir = path.join(tmpRoot, 'tool-git-state');
        const taskId = 'tool-git-task';
        const state = new StateManager(stateDir, taskId, wsDir);
        await state.init('task');
        const point = await captureRollbackPoint(wsDir, stateDir, taskId);
        eq(point.mode, 'git');
        await state.update((s) => { s.rollbackPoint = point; });
        const harness = makePluginHarness({ stateDir, workspace: '' }, {
            workingDirectory: { ensure: async () => baseDir },
        });
        const runTool = harness.find(DEFAULT_PLUGIN_CONFIG.toolName);
        const rollbackTool = harness.find('dacw_rollback');
        assert.ok(runTool && rollbackTool, JSON.stringify(harness.tools.map((tool) => tool.name)));
        // dacw_run 输出 schema 含新字段，required 覆盖
        assert.ok(runTool.output.schema.properties.task_id);
        assert.ok(runTool.output.schema.properties.rollback_available);
        assert.ok(runTool.output.schema.required.includes('task_id'));
        assert.ok(runTool.output.schema.required.includes('rollback_available'));
        const sample = {
            success: true, status: 'NEED_HUMAN', message: 'ok', workspace: wsDir,
            models: { writer: 'w', reviewer: 'r' }, round: 1, files: ['a.txt'], logs: [], elapsed_ms: 1,
            task_id: taskId, rollback_available: true,
        };
        const rendered = runTool.output.render([], sample)[0].text;
        assert.match(rendered, new RegExp(`回滚：可用（task_id: ${taskId}`));
        // 回滚工具端到端（workspace 相对 baseDir 解析，必须与建状态时一致）
        const value = await rollbackTool.execute({ task_id: taskId, workspace: 'ws', confirm: true }, { agent: { id: 'lead-agent' } });
        eq(value.success, true);
        eq(value.mode, 'git-hint');
        eq(value.task_id, taskId);
        eq(value.workspace, wsDir);
        eq(value.record.executed, false);
        assert.match(value.record.hint, /git reset --hard [0-9a-f]{7,40}/);
        assert.match(rollbackTool.output.render([], value)[0].text, /git reset --hard/);
        // git 提示模式不改工作区
        eq(await fs.readFile(path.join(wsDir, 'a.txt'), 'utf8'), 'alpha\n');
    });
    await ta('工具层：dacw_rollback workspace 模式端到端（新增文件清理、备份恢复）', async () => {
        const baseDir = path.join(tmpRoot, 'tool-ws-base');
        const wsRaw = path.join(baseDir, 'ws');
        await fs.mkdir(wsRaw, { recursive: true });
        await fs.writeFile(path.join(wsRaw, '.dacw-workspace'),
            JSON.stringify({ managedBy: '@stmcw1/dacw' }) + '\n', 'utf8');
        await fs.writeFile(path.join(wsRaw, 'seed.txt'), 'seed\n', 'utf8');
        const wsDir = await fs.realpath(wsRaw);
        const stateDir = path.join(tmpRoot, 'tool-ws-state');
        const taskId = 'tool-ws-task';
        const state = new StateManager(stateDir, taskId, wsDir);
        await state.init('task');
        const point = await captureRollbackPoint(wsDir, stateDir, taskId);
        eq(point.mode, 'workspace');
        await state.update((s) => { s.rollbackPoint = point; });
        // 模拟任务产出的新增文件
        await fs.writeFile(path.join(wsDir, 'unreviewed.js'), '// new\n', 'utf8');
        const harness = makePluginHarness({ stateDir, workspace: '' }, {
            workingDirectory: { ensure: async () => baseDir },
        });
        const rollbackTool = harness.find('dacw_rollback');
        const value = await rollbackTool.execute({ task_id: taskId, workspace: 'ws', confirm: true }, { agent: { id: 'lead-agent' } });
        eq(value.success, true);
        eq(value.mode, 'workspace-restore');
        eq(value.record.executed, true);
        // 新增文件被清理、备份内容恢复
        let newFileExists = true;
        try { await fs.access(path.join(wsDir, 'unreviewed.js')); } catch { newFileExists = false; }
        assert.equal(newFileExists, false, '任务新增文件应被清理');
        eq(await fs.readFile(path.join(wsDir, 'seed.txt'), 'utf8'), 'seed\n');
        // 审计已写入状态文件
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, stateName), 'utf8'));
        eq(persisted.rollback.mode, 'workspace-restore');
        eq(persisted.lastError, '已回滚，任务终止');
    });
    await ta('工具层：dacw_rollback 参数校验、找不到任务、误指无关工作区', async () => {
        const baseDir = path.join(tmpRoot, 'tool-err-base');
        const wsRaw = path.join(baseDir, 'ws');
        await fs.mkdir(wsRaw, { recursive: true });
        await fs.writeFile(path.join(wsRaw, '.dacw-workspace'),
            JSON.stringify({ managedBy: '@stmcw1/dacw' }) + '\n', 'utf8');
        const harness = makePluginHarness({}, { workingDirectory: { ensure: async () => baseDir } });
        const rollbackTool = harness.find('dacw_rollback');
        await assert.rejects(() => rollbackTool.execute({}, { agent: { id: 'lead-agent' } }), /task_id 必须是非空字符串/);
        await assert.rejects(
            () => rollbackTool.execute({ task_id: 't', reason: 'x'.repeat(501), confirm: true }, { agent: { id: 'lead-agent' } }),
            /reason 过长/);
        await assert.rejects(
            () => rollbackTool.execute({ task_id: 't', confirm: true }, { agent: null }),
            /只能由 Agent 调用/);
        // 不存在的 task_id → 抛错（不伪装成功），错误对象携带 dacwRollback
        let failure = null;
        try {
            await rollbackTool.execute({ task_id: 'no-such-task', workspace: 'ws', confirm: true }, { agent: { id: 'lead-agent' } });
        } catch (error) {
            failure = error;
        }
        assert.ok(failure, '应抛错');
        assert.match(failure.message, /回滚未成功/);
        assert.match(failure.message, /未找到任务/);
        eq(failure.dacwRollback.success, false);
        eq(failure.dacwRollback.task_id, 'no-such-task');
        // 指向无关非空目录 → prepareWorkspace 拒绝（防误回滚）
        const other = path.join(baseDir, 'other');
        await fs.mkdir(other, { recursive: true });
        await fs.writeFile(path.join(other, 'foreign.txt'), 'x\n', 'utf8');
        await assert.rejects(
            () => rollbackTool.execute({ task_id: 'x', workspace: 'other', confirm: true }, { agent: { id: 'lead-agent' } }),
            /安全拦截/);
    });
    await ta('B6-1 回滚确认：ask 返回无 answers/无 selected → fail-closed，工作区不变、rollback 未写入', async () => {
        const fixture = await makeRollbackFixture('confirm-missing');
        const digestBefore = await enumerateWorkspace(fixture.wsDir);
        const harness = makePluginHarness({ stateDir: fixture.stateDir, workspace: '' }, {
            workingDirectory: { ensure: async () => fixture.baseDir },
            userQuestions: { ask: async () => ({}) },   // 结构缺失：无 answers
        });
        const rollbackTool = harness.find('dacw_rollback');
        await assert.rejects(
            () => rollbackTool.execute({ task_id: fixture.taskId, workspace: 'ws', confirm: true }, { agent: { id: 'lead-agent' } }),
            /用户未确认回滚/);
        const digestAfter = await enumerateWorkspace(fixture.wsDir);
        eq(Object.fromEntries(digestAfter), Object.fromEntries(digestBefore));
        const persisted = await fixture.readState();
        eq(persisted.rollback, null);
        assert.ok(persisted.rollbackPoint, 'rollbackPoint 应仍在');
    });
    await ta('B6-2 回滚确认：用户选择取消 → fail-closed，工作区不变、rollback 未写入', async () => {
        const fixture = await makeRollbackFixture('cancel');
        const digestBefore = await enumerateWorkspace(fixture.wsDir);
        const harness = makePluginHarness({ stateDir: fixture.stateDir, workspace: '' }, {
            workingDirectory: { ensure: async () => fixture.baseDir },
        }, { userQuestions: 'cancel' });
        const rollbackTool = harness.find('dacw_rollback');
        await assert.rejects(
            () => rollbackTool.execute({ task_id: fixture.taskId, workspace: 'ws', confirm: true }, { agent: { id: 'lead-agent' } }),
            /用户未确认回滚/);
        const digestAfter = await enumerateWorkspace(fixture.wsDir);
        eq(Object.fromEntries(digestAfter), Object.fromEntries(digestBefore));
        eq((await fixture.readState()).rollback, null);
    });
    await ta('B6-3 回滚确认：无交互且未设置 token → fail-closed，工作区不变、rollback 未写入', async () => {
        const fixture = await makeRollbackFixture('no-token');
        const prevToken = process.env.DACW_ROLLBACK_TOKEN;
        try {
            delete process.env.DACW_ROLLBACK_TOKEN;
            const digestBefore = await enumerateWorkspace(fixture.wsDir);
            const harness = makePluginHarness({ stateDir: fixture.stateDir, workspace: '' }, {
                workingDirectory: { ensure: async () => fixture.baseDir },
            }, { userQuestions: 'missing' });
            const rollbackTool = harness.find('dacw_rollback');
            await assert.rejects(
                () => rollbackTool.execute({ task_id: fixture.taskId, workspace: 'ws', confirm: true }, { agent: { id: 'lead-agent' } }),
                /未设置 DACW_ROLLBACK_TOKEN/);
            const digestAfter = await enumerateWorkspace(fixture.wsDir);
            eq(Object.fromEntries(digestAfter), Object.fromEntries(digestBefore));
            eq((await fixture.readState()).rollback, null);
        } finally {
            if (prevToken === undefined) delete process.env.DACW_ROLLBACK_TOKEN;
            else process.env.DACW_ROLLBACK_TOKEN = prevToken;
        }
    });
    await ta('B6-4 回滚确认：交互请求形态（id/header/options/agent/signal/关键信息）', async () => {
        const fixture = await makeRollbackFixture('shape');
        let captured = null;
        const ask = async (request) => {
            captured = request;
            return { answers: [{ id: request.questions[0].id, selected: ['确认回滚'] }] };
        };
        const harness = makePluginHarness({ stateDir: fixture.stateDir, workspace: '' }, {
            workingDirectory: { ensure: async () => fixture.baseDir },
            userQuestions: { ask },
        });
        const rollbackTool = harness.find('dacw_rollback');
        const agent = { id: 'lead-agent' };
        const controller = new AbortController();
        const value = await rollbackTool.execute({ task_id: fixture.taskId, workspace: 'ws', confirm: true }, { agent, signal: controller.signal });
        eq(value.success, true);
        eq(value.mode, 'workspace-restore');
        assert.ok(captured, '应捕获交互请求');
        assert.equal(captured.agent, agent);
        assert.equal(captured.signal, controller.signal);
        eq(captured.questions.length, 1);
        const question = captured.questions[0];
        eq(question.id, 'dacw-rollback-confirm');
        eq(question.header, '确认回滚');
        eq(question.options.map((option) => option.label), ['确认回滚', '取消']);
        assert.ok(question.question.includes(fixture.taskId), question.question);
        assert.ok(question.question.includes(fixture.wsDir), question.question);
        assert.match(question.question, /回滚点/);
        // 确认后确实执行了回滚：任务新增文件被清理
        const after = await enumerateWorkspace(fixture.wsDir);
        assert.ok(!Array.from(after.keys()).includes('unreviewed.js'), JSON.stringify(Array.from(after.keys())));
    });
    await ta('B6-5 回滚确认：无交互但显式设置 DACW_ROLLBACK_TOKEN → 允许回滚（headless）', async () => {
        const fixture = await makeRollbackFixture('token');
        const prevToken = process.env.DACW_ROLLBACK_TOKEN;
        try {
            process.env.DACW_ROLLBACK_TOKEN = 'selftest-token';
            const harness = makePluginHarness({ stateDir: fixture.stateDir, workspace: '' }, {
                workingDirectory: { ensure: async () => fixture.baseDir },
            }, { userQuestions: 'missing' });
            const rollbackTool = harness.find('dacw_rollback');
            const value = await rollbackTool.execute({ task_id: fixture.taskId, workspace: 'ws', confirm: true }, { agent: { id: 'lead-agent' } });
            eq(value.success, true);
            eq(value.mode, 'workspace-restore');
            eq(value.record.executed, true);
            const after = await enumerateWorkspace(fixture.wsDir);
            assert.ok(!Array.from(after.keys()).includes('unreviewed.js'), JSON.stringify(Array.from(after.keys())));
            const persisted = await fixture.readState();
            eq(persisted.rollback.mode, 'workspace-restore');
            eq(persisted.lastError, '已回滚，任务终止');
        } finally {
            if (prevToken === undefined) delete process.env.DACW_ROLLBACK_TOKEN;
            else process.env.DACW_ROLLBACK_TOKEN = prevToken;
        }
    });
    await ta('C6-A dacw_rollback：缺 confirm 被拒，不触碰工作区、无 rollback 记录', async () => {
        const fixture = await makeRollbackFixture('confirm-required');
        const digestBefore = await enumerateWorkspace(fixture.wsDir);
        const harness = makePluginHarness({ stateDir: fixture.stateDir, workspace: '' }, {
            workingDirectory: { ensure: async () => fixture.baseDir },
        });
        const rollbackTool = harness.find('dacw_rollback');
        await assert.rejects(
            () => rollbackTool.execute({ task_id: fixture.taskId }, { agent: { id: 'lead-agent' } }),
            (error) => {
                assert.match(error.message, /请传 confirm: true/);
                assert.match(error.message, /git 工作区/);
                assert.match(error.message, /DACW_ROLLBACK_TOKEN/);
                return true;
            });
        const digestAfter = await enumerateWorkspace(fixture.wsDir);
        eq(Object.fromEntries(digestAfter), Object.fromEntries(digestBefore));
        eq((await fixture.readState()).rollback, null);
    });
    await ta('C6-B dacw_rollback：confirm 非字面量 true 一律被拒（最后防线）', async () => {
        const harness = makePluginHarness({}, {});
        const rollbackTool = harness.find('dacw_rollback');
        const exec = { agent: { id: 'lead-agent' } };
        for (const bad of [false, 'true', 1, {}, null, undefined]) {
            await assert.rejects(
                () => rollbackTool.execute({ task_id: 'some-task', confirm: bad }, exec),
                /请传 confirm: true/,
                `confirm=${String(bad)} 应被拒绝`);
        }
    });
    await ta('C6-C dacw_run：captureRollbackPoint 失败时 rollback_available=false', async () => {
        const baseDir = path.join(tmpRoot, 'c6-availability');
        const wsRaw = path.join(baseDir, 'ws');
        await fs.mkdir(wsRaw, { recursive: true });
        const wsDir = await fs.realpath(wsRaw);
        const stateDirInside = path.join(wsDir, '.state');
        const harness = makePluginHarness({
            stateDir: stateDirInside, workspace: '', allowInheritedPresets: true,
        }, {
            workingDirectory: { ensure: async () => baseDir },
        });
        const dacwRunTool = harness.find('dacw_run');
        assert.ok(dacwRunTool, 'dacw_run 应已注册');
        let failure = null;
        try {
            await dacwRunTool.execute({ task: 'selftest', workspace: wsDir }, { agent: { id: 'lead-agent' } });
        } catch (error) {
            failure = error;
        }
        assert.ok(failure, '应抛错');
        assert.ok(failure.dacw, '错误对象应含 .dacw');
        assert.equal(failure.dacw.success, false);
        assert.equal(failure.dacw.rollback_available, false, '回滚点未捕获时 rollback_available 应为 false');
        assert.match(failure.message, /回滚点|stateDir/);
    });
    await ta('敏感文件：不送模型审查、仍在交付清单、message 标注排除（F3 通过）', async () => {
        const { result, reviewerCalled, reviewerInput, logs } = await runReconWorkflow(
            'sensitive-excluded',
            'process.exit(0);',
            null,
            null,
            undefined,
            undefined,
            [
                { file: 'main.js', code: 'console.log(1);\n' },
                { file: '.env', code: 'API_KEY=SECRET_VALUE_123\n' },
            ]);
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, true);
        assert.equal(result.status, 'NEED_HUMAN');
        // D 组：敏感文件仍在交付清单，但带「敏感·未送审」后缀
        assert.ok(result.files.includes('.env（敏感·未送审）'), JSON.stringify(result.files));
        assert.ok(!result.files.includes('.env'), '敏感文件不应以裸名出现（避免看起来像已送审）');
        assert.ok(!reviewerInput.includes('SECRET_VALUE_123'), '敏感内容不应进入审查输入');
        assert.ok(!reviewerInput.includes('--- 文件: .env ---'), '敏感文件不应出现在审查输入');
        assert.match(result.message, /敏感文件未送模型审查/);
        assert.match(result.message, /\.env/);
        // D 组：finish message 行数汇总（main.js 2 行 + .env 2 行 + package.json 1 行 = 5 行）
        assert.match(result.message, /（交付 3 个文件，合计 5 行）/);
        assert.ok(logs.some((line) => line.includes('[审查排除]')), JSON.stringify(logs));
        // 审计可追溯：状态文件记录本轮被排除的敏感文件
        const stateDir = path.join(tmpRoot, 'state-recon-sensitive-excluded');
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, stateName), 'utf8'));
        eq(persisted.reviewExcluded, ['.env']);
        // D 组：buildManifest 条目含行数（writtenFiles 格式保持字符串清单）
        assert.match(String(persisted.writtenFiles), /main\.js \(\d+B, 2 行 sha8:[0-9a-f]{8}\)/);
        assert.match(String(persisted.writtenFiles), /\.env \(\d+B, 2 行 sha8:[0-9a-f]{8}\)/);
    });
    await ta('无 package.json 且无法推断 → 探测失败转人工，不回退 npm', async () => {
        // 删除 package.json 后工作区只剩 .env：不得回退 npm run test，应明确 fail-closed。
        const prepare = async (wsDir) => { await fs.rm(path.join(wsDir, 'package.json'), { force: true }); };
        const { result, reviewerCalled, logs } = await runReconWorkflow(
            'sensitive-zero',
            'process.exit(0);',
            prepare,
            null,
            undefined,
            undefined,
            [{ file: '.env', code: 'SECRET=1\n' }]);
        assert.equal(reviewerCalled, false, '探测失败不应进入审查');
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.ok(logs.some((line) => line.includes('无法自动探测测试命令')), JSON.stringify(logs));
    });
    await ta('截断 + 逃生门：截断点后的敏感文件不得被标成「未送审（审查输入上限）」', async () => {
        // 排序：a-large.js（触发总输入上限）< package.json < z-secret.pem（敏感，位于截断点之后）。
        const { result, logs } = await runReconWorkflow(
            'truncated-sensitive',
            'process.exit(0);',
            null,
            null,
            { reviewInputMaxChars: 100, allowTruncatedReview: true },
            undefined,
            [
                { file: 'a-large.js', code: 'x'.repeat(500) },
                { file: 'z-secret.pem', code: 'PRIVATE-KEY-MATERIAL\n' },
            ]);
        assert.equal(result.success, true);   // 逃生门开启：截断可放行
        // D 组：敏感文件仍交付，但带「敏感·未送审」后缀（不能标成截断/输入上限）
        assert.ok(result.files.includes('z-secret.pem（敏感·未送审）'), JSON.stringify(result.files));
        assert.equal(
            result.files.some((file) => file.startsWith('z-secret.pem（未送审') || file.startsWith('z-secret.pem（审查输入')),
            false, '敏感文件不应被标注为截断/未送审：' + JSON.stringify(result.files));
        assert.match(result.message, /敏感文件未送模型审查/);
        assert.match(result.message, /z-secret\.pem/);
        assert.match(result.message, /（交付 \d+ 个文件，合计 \d+ 行）/);
        assert.ok(logs.some((line) => line.includes('[安全降级]')), JSON.stringify(logs));
        const stateDir = path.join(tmpRoot, 'state-recon-truncated-sensitive');
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, stateName), 'utf8'));
        eq(persisted.reviewExcluded, ['z-secret.pem']);
    });
    await ta('秘密扫描：命中 → 本轮拒绝、feedback 含文件+类别不含原文、状态留痕', async () => {
        const apiKey = 'sk-' + 'a'.repeat(40);
        const { result, reviewerCalled, logs, writerContexts } = await runReconWorkflow(
            'secret-reject',
            'process.exit(0);',
            null,
            null,
            { maxRounds: 2 },
            undefined,
            [{ file: 'main.js', code: `const k = "${apiKey}";\n` }]);
        assert.equal(reviewerCalled, false, '命中轮次不应进入测试/审查');
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.ok(logs.some((line) => line.includes('[秘密扫描]')), JSON.stringify(logs));
        // 第二轮写手上下文应包含 feedback（文件 + 类别），且不含密钥原文
        assert.ok(writerContexts.length >= 2, JSON.stringify(writerContexts.length));
        const feedbackContext = writerContexts[1];
        assert.match(feedbackContext, /main\.js/);
        assert.match(feedbackContext, /OpenAI Key/);
        assert.ok(!feedbackContext.includes(apiKey), 'feedback 不得回显密钥原文');
        const stateDir = path.join(tmpRoot, 'state-recon-secret-reject');
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const rawState = await fs.readFile(path.join(stateDir, stateName), 'utf8');
        const persisted = JSON.parse(rawState);
        eq(persisted.secretScanHits, ['main.js:OpenAI Key']);
        assert.ok(!rawState.includes(apiKey), '状态文件不得记录密钥原文');
    });
    await ta('秘密扫描：sk-learn 等普通字符串不误报，正常通过', async () => {
        const { result, reviewerCalled } = await runReconWorkflow(
            'secret-no-false-positive',
            'process.exit(0);',
            null,
            null,
            undefined,
            undefined,
            [{ file: 'main.js', code: 'const s = "sk-learn";\n' }]);
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, true);
        const stateDir = path.join(tmpRoot, 'state-recon-secret-no-false-positive');
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, stateName), 'utf8'));
        eq(persisted.secretScanHits, null);
    });
    await ta('秘密扫描关闭：写 key 也通过，但日志【安全降级】+ 状态 lastError 留痕', async () => {
        const apiKey = 'sk-' + 'b'.repeat(40);
        const { result, reviewerCalled, logs } = await runReconWorkflow(
            'secret-scan-disabled',
            'process.exit(0);',
            null,
            null,
            { secretScanEnabled: false },
            undefined,
            [{ file: 'main.js', code: `const k = "${apiKey}";\n` }]);
        assert.equal(reviewerCalled, true);
        assert.equal(result.success, true);
        assert.ok(logs.some((line) => line.includes('安全降级') && line.includes('secretScanEnabled=false')),
            JSON.stringify(logs));
        const stateDir = path.join(tmpRoot, 'state-recon-secret-scan-disabled');
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const rawState = await fs.readFile(path.join(stateDir, stateName), 'utf8');
        const persisted = JSON.parse(rawState);
        assert.match(String(persisted.lastError), /secretScanEnabled=false/);
        eq(persisted.secretScanHits, null);
        assert.ok(!rawState.includes(apiKey), '状态文件不得记录密钥原文');
    });
    await ta('引擎：测试输出 key → testResult/feedback/日志均为脱敏文本（C 组）', async () => {
        const rawKey = 'sk-' + 'd'.repeat(40);
        // 假 npm：把 key 打到 stdout 后退出码 1，触发「测试失败 → feedback 含测试输出」链路。
        const scriptBody = `process.stdout.write(${JSON.stringify(rawKey)} + '\\n');\nprocess.exit(1);`;
        const { result, logs, writerContexts } = await runReconWorkflow(
            'runner-redaction',
            scriptBody,
            null,
            null,
            { maxRounds: 2 });
        assert.equal(result.success, false);
        // 状态文件 testResult 已脱敏
        const stateDir = path.join(tmpRoot, 'state-recon-runner-redaction');
        const stateName = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_'));
        const rawState = await fs.readFile(path.join(stateDir, stateName), 'utf8');
        const persisted = JSON.parse(rawState);
        assert.match(String(persisted.testResult), /\[REDACTED:OpenAI Key\]/);
        assert.ok(!rawState.includes(rawKey), '状态文件不得包含密钥原文');
        // feedback（下一轮写手 system prompt）已脱敏
        assert.ok(writerContexts.length >= 2, String(writerContexts.length));
        assert.match(writerContexts[1], /\[REDACTED:OpenAI Key\]/);
        assert.ok(!writerContexts[1].includes(rawKey), 'feedback 不得包含密钥原文');
        // 日志已脱敏
        const allLogs = logs.join('\n');
        assert.match(allLogs, /\[REDACTED:OpenAI Key\]/);
        assert.ok(!allLogs.includes(rawKey), '日志不得包含密钥原文');
    });

    await ta('引擎启动日志：显示写手/审查者模型配置', async () => {
        const logs = [];
        const context = { chat: async () => '不是 JSON', log: (message) => logs.push(message) };
        const execute = engine.apply(context, {
            maxRounds: 1,
            stateDir: path.join(tmpRoot, 'state'),
            roleModels: { writer: 'deepseek-account/deepseek-flash（插件配置）', reviewer: '继承父会话路由' },
        });
        const result = await execute('selftest-model-log', path.join(tmpRoot, 'ws'), 'task');
        assert.equal(result.status, 'NEED_HUMAN');
        assert.ok(
            logs.some((line) => line.includes('🧠 模型配置')
                && line.includes('deepseek-account/deepseek-flash（插件配置）')
                && line.includes('继承父会话路由')),
            `日志里没有模型配置行：${JSON.stringify(logs)}`,
        );
    });
    await ta('引擎审计日志：默认 host 策略；显式 auto 走容器；显式 host 出现红色警告', async () => {
        const runEngine = async (options, tag) => {
            const logs = [];
            const context = { chat: async () => '不是 JSON', log: (message) => logs.push(message) };
            const execute = engine.apply(context, {
                maxRounds: 1,
                stateDir: path.join(tmpRoot, `state-grading-${tag}`),
                sandboxDetect: async () => ({ ok: true, version: 'selftest' }),
                ...options,
            });
            await execute(`selftest-grading-${tag}`, path.join(tmpRoot, `ws-grading-${tag}`), 'task');
            return logs;
        };
        const defaultLogs = await runEngine({}, 'default');
        assert.ok(defaultLogs.some((line) => line.includes('测试执行策略')), JSON.stringify(defaultLogs));
        assert.ok(defaultLogs.some((line) => line.includes('宿主直接执行（无隔离）')), `缺默认 host 策略提示：${JSON.stringify(defaultLogs)}`);
        assert.equal(
            defaultLogs.some((line) => line.includes('你显式配置了 sandbox.mode="host"')),
            false, '默认值不应出现红色 host 警告');
        const autoLogs = await runEngine({ sandbox: { mode: 'auto' } }, 'auto');
        assert.ok(autoLogs.some((line) => line.includes('一次性 Docker 容器')), `缺 auto 容器策略提示：${JSON.stringify(autoLogs)}`);
        const explicitLogs = await runEngine({ sandbox: { mode: 'host' }, sandboxExplicit: true }, 'explicit');
        assert.ok(
            explicitLogs.some((line) => line.includes('你显式配置了 sandbox.mode="host"')),
            `缺显式 host 警告：${JSON.stringify(explicitLogs)}`);
    });
} finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
}

const P0_STATES = [
    'INIT', 'SANDBOX_CHECK', 'CAPTURE_ROLLBACK', 'GENERATE', 'MERGE', 'PRE_TEST_SNAPSHOT',
    'TEST', 'RECONCILE', 'REVIEW', 'HUMAN_GATE', 'NEED_HUMAN',
];
const P0_REASON_CODES = [
    'OK', 'WRITER_FAILED', 'PARSE_FAILED', 'SECRET_HIT', 'TEST_FAILED', 'REJECTED',
    'REVIEWER_FAILED', 'REVIEW_INCOMPLETE', 'ZERO_REVIEW', 'REVIEW_READ_FAILED',
    'SUSPICIOUS_SIGNAL', 'RECONCILE_FAILED', 'REVALIDATION_FAILED', 'SNAPSHOT_FAILED',
    'ROLLBACK_CAPTURE_FAILED', 'SANDBOX_BLOCKED', 'ABORTED', 'FATAL',
];
const P0_OUTPUT_KEYS = new Set([
    'baseFiles', 'finalFiles', 'sandboxPlan', 'runner',
    'rollbackPointCaptured', 'sandboxDisabledByConsent',
]);

function assertOutputKeys(output, state = null) {
    for (const key of Object.keys(output)) {
        if (key === 'resultMessage' && state === 'HUMAN_GATE') continue;
        if (!P0_OUTPUT_KEYS.has(key)) throw new IllegalStepOutputError(key);
    }
    return output;
}

function validateStepResult(result, state) {
    assert.ok(result && typeof result === 'object' && !Array.isArray(result), 'StepResult 必须是对象');
    assert.ok(result.output && typeof result.output === 'object' && !Array.isArray(result.output),
        'StepResult.output 必须是对象');
    assert.equal(typeof result.reasonCode, 'string', 'reasonCode 必须是字符串');
    assert.ok(P0_REASON_CODES.includes(result.reasonCode), `未知 reasonCode：${result.reasonCode}`);
    assert.equal(typeof result.success, 'boolean', 'success 必须是 boolean');
    assert.equal(result.success, state === 'HUMAN_GATE' && result.reasonCode === 'OK',
        `success 与 (state=${state}, reasonCode=${result.reasonCode}) 不一致`);
    assertOutputKeys(result.output, state);
    return result;
}

t('P0：State 无 ABORTED，ReasonCode 含 ABORTED', () => {
    assert.equal(P0_STATES.includes('ABORTED'), false);
    assert.equal(P0_REASON_CODES.includes('ABORTED'), true);
    assert.equal(P0_STATES.length, 11);
    assert.equal(P0_REASON_CODES.length, 18);
});

t('P0：非法 StepResult 被断言拒绝', () => {
    throws(() => validateStepResult({ output: {} }, 'HUMAN_GATE'), '缺 reasonCode/success');
    throws(() => validateStepResult({ output: {}, reasonCode: 'NOT_A_CODE', success: true }, 'HUMAN_GATE'), '未知 reasonCode');
    throws(() => validateStepResult({ output: null, reasonCode: 'OK', success: true }, 'HUMAN_GATE'), 'output 非对象');
    throws(() => validateStepResult({ output: {}, reasonCode: 'OK', success: 'yes' }, 'HUMAN_GATE'), 'success 非 boolean');
    throws(() => validateStepResult({ output: { success: true }, reasonCode: 'OK', success: true }, 'HUMAN_GATE'), 'output 含 success');
});

t('P0：success 仅 HUMAN_GATE + OK 为 true', () => {
    validateStepResult({ output: {}, reasonCode: 'OK', success: true }, 'HUMAN_GATE');
    throws(() => validateStepResult({ output: {}, reasonCode: 'OK', success: true }, 'TEST'));
    throws(() => validateStepResult({ output: {}, reasonCode: 'FATAL', success: true }, 'HUMAN_GATE'));
    throws(() => validateStepResult({ output: {}, reasonCode: 'OK', success: false }, 'HUMAN_GATE'));
    validateStepResult({ output: {}, reasonCode: 'ABORTED', success: false }, 'NEED_HUMAN');
});

t('P0：StepOutput 非法键抛 IllegalStepOutputError', () => {
    assertOutputKeys({
        baseFiles: new Map(), finalFiles: null, sandboxPlan: {}, runner: {},
        rollbackPointCaptured: false, sandboxDisabledByConsent: false,
    });
    assertOutputKeys({ resultMessage: 'done' }, 'HUMAN_GATE');
    assert.throws(() => assertOutputKeys({ success: true }), IllegalStepOutputError);
    assert.throws(() => assertOutputKeys({ resultMessage: 'x' }), IllegalStepOutputError);
    assert.throws(() => assertOutputKeys({ feedback: 'x' }), IllegalStepOutputError);
    assert.throws(() => assertOutputKeys({ diagnostics: {} }), IllegalStepOutputError);
    assert.throws(() => assertOutputKeys({ nope: 1 }), IllegalStepOutputError);
});

t('P0：diagnostics / feedback 任意键不触发 IllegalStepOutputError', () => {
    const result = {
        output: { finalFiles: null, rollbackPointCaptured: true },
        diagnostics: { any: 1, nested: { ok: true }, detail: 'detail' },
        feedback: '需要修正',
        reasonCode: 'TEST_FAILED',
        success: false,
    };
    validateStepResult(result, 'TEST');
    eq(Object.keys(result.output), ['finalFiles', 'rollbackPointCaptured']);
    assertOutputKeys(result.output);
});

const P3_PIPELINE = () => ({
    baseFiles: new Map(),
    finalFiles: null,
    sandboxPlan: { kind: 'host' },
    runner: {},
    rollbackPointCaptured: false,
    sandboxDisabledByConsent: false,
    resultMessage: null,
    success: false,
    writerDelta: null,
    preDigest: null,
    preProtected: null,
    postDigest: null,
    postProtected: null,
    review: null,
});

await ta('P3：runStateMachine 主干 ≤50 行', async () => {
    const src = await fs.readFile(path.join(import.meta.dirname, 'index.ts'), 'utf8');
    const start = src.indexOf('export async function runStateMachine');
    const open = src.indexOf('{', start);
    let depth = 0;
    let close = -1;
    for (let i = open; i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') { depth -= 1; if (depth === 0) { close = i; break; } }
    }
    const body = src.slice(open + 1, close).split('\n')
        .filter((line) => line.trim() && !line.trim().startsWith('//')).length;
    assert.ok(body <= 50, `runStateMachine 主干 ${body} 行`);
});

await ta('P3：mergeAndRebuild 拒绝 success/resultMessage/未知键，返回新对象', async () => {
    const base = P3_PIPELINE();
    const next = mergeAndRebuild(base, { baseFiles: new Map([['main.js', 'x']]) });
    assert.notEqual(next, base);
    assert.equal(base.baseFiles.size, 0);
    assert.equal(next.baseFiles.get('main.js'), 'x');
    assert.throws(() => mergeAndRebuild(base, { success: true }), IllegalStepOutputError);
    assert.throws(() => mergeAndRebuild(base, { resultMessage: 'x' }), IllegalStepOutputError);
    assert.throws(() => mergeAndRebuild(base, { nope: 1 }), IllegalStepOutputError);
    assert.throws(() => mergeAndRebuild(base, { feedback: 'x' }), IllegalStepOutputError);
    assert.throws(() => mergeAndRebuild(base, { diagnostics: {} }), IllegalStepOutputError);
    assert.equal('feedback' in base, false);
    assert.equal('diagnostics' in base, false);
});

await ta('P3：convertToWorkflowState 只映射 baseFiles→writtenFiles', async () => {
    const pipeline = P3_PIPELINE();
    pipeline.baseFiles = new Map([['main.js', 'console.log(1);']]);
    const partial = convertToWorkflowState(pipeline, DEFAULT_ENGINE_OPTIONS);
    eq(Object.keys(partial), ['writtenFiles']);
    assert.match(partial.writtenFiles, /main\.js/);
    assert.equal('success' in partial, false);
    assert.equal('finalFiles' in partial, false);
});

await ta('P3：迁移表（OK / 回边 / 终态 / 非法组合）', async () => {
    eq(nextStateFor('INIT', 'OK'), 'SANDBOX_CHECK');
    eq(nextStateFor('GENERATE', 'WRITER_FAILED'), 'GENERATE');
    eq(nextStateFor('TEST', 'TEST_FAILED'), 'GENERATE');
    eq(nextStateFor('REVIEW', 'REJECTED'), 'GENERATE');
    eq(nextStateFor('REVIEW', 'REVALIDATION_FAILED'), 'NEED_HUMAN');
    eq(nextStateFor('TEST', 'FATAL'), 'NEED_HUMAN');
    assert.equal(nextStateFor('INIT', 'TEST_FAILED'), undefined);
});

await ta('P3：success 仅 HUMAN_GATE + OK 为 true', async () => {
    assert.doesNotThrow(() => assertStepResult('HUMAN_GATE', { output: {}, reasonCode: 'OK', success: true }));
    assert.throws(() => assertStepResult('SANDBOX_CHECK', { output: {}, reasonCode: 'OK', success: true }), IllegalStepResultError);
    assert.throws(() => assertStepResult('HUMAN_GATE', { output: {}, reasonCode: 'OK', success: false }), IllegalStepResultError);
});

await ta('P3：rewriteCount 上限 → resultMessage=达到最大轮次', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p3-'));
    const ws = path.join(base, 'ws');
    const state = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    try {
        const execute = engine.apply({ chat: async () => { throw new Error('writer boom'); }, log: () => {} }, {
            maxRounds: 1,
            stateDir: state,
        });
        const result = await execute('p3-maxrounds', ws, 'task');
        assert.equal(result.status, 'NEED_HUMAN');
        assert.equal(result.success, false);
        assert.match(result.message, /达到最大轮次 \(1\)，需人工介入/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P3：非法迁移拦截（未知状态抛 IllegalTransitionError）', async () => {
    const run = {
        state: { currentState: 'BOGUS', corruptionFlags: [], status: 'RUNNING', phase: 'running', lastError: null, round: 1, feedback: null },
        pipeline: P3_PIPELINE(),
        stateManager: { update: async () => {}, saveRunning: async () => {}, saveTransition: async () => {} },
        options: DEFAULT_ENGINE_OPTIONS,
        workspaceDir: path.join(os.tmpdir(), 'dacw-p3-illegal'),
        taskId: 'p3-illegal',
        startTime: 0,
        conversation: { checkpoint() {}, discardSinceCheckpoint: async () => {} },
        rewriteCount: 0,
        host: {},
    };
    await assert.rejects(() => runStateMachine(run), IllegalTransitionError);
});
await ta('P3：corruptionFlags → NEED_HUMAN + resultMessage', async () => {
    const run = {
        state: { currentState: 'GENERATE', corruptionFlags: ['bad currentState'], status: 'RUNNING', phase: 'running', lastError: null, round: 1, feedback: null },
        pipeline: P3_PIPELINE(),
        stateManager: { update: async () => {}, saveRunning: async () => {}, saveTransition: async () => {} },
        options: DEFAULT_ENGINE_OPTIONS,
        workspaceDir: path.join(os.tmpdir(), 'dacw-p3-corrupt'),
        taskId: 'p3-corrupt',
        startTime: 0,
        conversation: { checkpoint() {}, discardSinceCheckpoint: async () => {} },
        rewriteCount: 0,
        host: {},
    };
    await runStateMachine(run);
    assert.equal(run.state.currentState, 'NEED_HUMAN');
    assert.equal(run.state.phase, 'terminal');
    assert.equal(run.pipeline.success, false);
    assert.match(run.pipeline.resultMessage, /状态文件损坏.*需人工介入/);
});
await ta('P3：FATAL 异常 → resultMessage 写异常描述', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p3-fatal-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'exit 0' } }), 'utf8');
    const originalRun = Runner.prototype.run;
    Runner.prototype.run = async () => { throw new Error('boom-runner'); };
    try {
        const execute = engine.apply({
            chat: async () => JSON.stringify({ changed: [{ file: 'main.js', code: 'console.log(1);' }], deleted: [] }),
            log: () => {},
        }, { maxRounds: 1, stateDir: path.join(base, 'state') });
        const result = await execute('p3-fatal', ws, 'task');
        assert.equal(result.success, false);
        assert.match(result.message, /工作流异常终止：boom-runner/);
    } finally {
        Runner.prototype.run = originalRun;
        await fs.rm(base, { recursive: true, force: true });
    }
});

// ===== P4：测试补齐 =====

const p4Log = { progress() { }, system() { }, success() { }, error() { } };
const p4StateManager = () => ({ update: async () => { }, saveRunning: async () => { }, saveTransition: async () => { }, load: async () => null });
const p4Host = (overrides = {}) => ({
    options: { ...DEFAULT_ENGINE_OPTIONS, ...(overrides.options ?? {}) },
    taskPrompt: 'p4',
    stateDir: os.tmpdir(),
    conversation: { checkpoint() { }, discardSinceCheckpoint: async () => { } },
    log: p4Log,
    safeChat: async () => ({ ok: true, text: '{}' }),
    buildWriterPrompt: () => '',
    chatTimeoutFor: () => 1,
    chatTimeoutForChars: () => 1,
    parseWriterDelta,
    mergeDelta,
    parseReviewVerdict,
    isSensitiveReviewFile,
    sniffTestCommand: () => ({ command: 'node', args: [] }),
    formatDigestDiff: (diffs) => diffs.join('\n'),
    buildManifest: () => '',
    foundationReviewFiles: [],
    lockReviewDigestFiles: [],
    lockReviewDigestSet: new Set(),
    suspiciousRe: /BYPASS/,
    reviewerPrompt: 'review',
    ...overrides,
});
const p4Ctx = (pipeline, host, extra = {}) => ({
    currentState: 'GENERATE',
    taskId: 'p4',
    workspaceDir: os.tmpdir(),
    stateManager: p4StateManager(),
    sandboxPlan: pipeline.sandboxPlan,
    round: 1,
    feedback: null,
    pipelineState: pipeline,
    host,
    ...extra,
});

await ta('P4：迁移表全量边（OK / 回边 / 终态 / 通配 / 表外）', async () => {
    const okEdges = [
        ['INIT', 'SANDBOX_CHECK'], ['SANDBOX_CHECK', 'CAPTURE_ROLLBACK'], ['CAPTURE_ROLLBACK', 'GENERATE'],
        ['GENERATE', 'MERGE'], ['MERGE', 'PRE_TEST_SNAPSHOT'], ['PRE_TEST_SNAPSHOT', 'TEST'],
        ['TEST', 'RECONCILE'], ['RECONCILE', 'REVIEW'], ['REVIEW', 'HUMAN_GATE'], ['HUMAN_GATE', 'NEED_HUMAN'],
    ];
    for (const [from, to] of okEdges) eq(nextStateFor(from, 'OK'), to, `${from}+OK`);
    const errorEdges = [
        ['SANDBOX_CHECK', 'SANDBOX_BLOCKED', 'NEED_HUMAN'],
        ['CAPTURE_ROLLBACK', 'ROLLBACK_CAPTURE_FAILED', 'NEED_HUMAN'],
        ['GENERATE', 'WRITER_FAILED', 'GENERATE'],
        ['GENERATE', 'PARSE_FAILED', 'GENERATE'],
        ['GENERATE', 'SECRET_HIT', 'GENERATE'],
        ['PRE_TEST_SNAPSHOT', 'SNAPSHOT_FAILED', 'NEED_HUMAN'],
        ['TEST', 'TEST_FAILED', 'GENERATE'],
        ['RECONCILE', 'RECONCILE_FAILED', 'NEED_HUMAN'],
        ['REVIEW', 'REVIEWER_FAILED', 'GENERATE'],
        ['REVIEW', 'REJECTED', 'GENERATE'],
        ['REVIEW', 'REVIEW_INCOMPLETE', 'NEED_HUMAN'],
        ['REVIEW', 'ZERO_REVIEW', 'NEED_HUMAN'],
        ['REVIEW', 'REVIEW_READ_FAILED', 'NEED_HUMAN'],
        ['REVIEW', 'SUSPICIOUS_SIGNAL', 'NEED_HUMAN'],
        ['REVIEW', 'REVALIDATION_FAILED', 'NEED_HUMAN'],
        ['HUMAN_GATE', 'REVALIDATION_FAILED', 'NEED_HUMAN'],
    ];
    for (const [from, reason, to] of errorEdges) eq(nextStateFor(from, reason), to, `${from}+${reason}`);
    for (const from of ['INIT', 'SANDBOX_CHECK', 'CAPTURE_ROLLBACK', 'GENERATE', 'MERGE', 'PRE_TEST_SNAPSHOT', 'TEST', 'RECONCILE', 'REVIEW', 'HUMAN_GATE', 'NEED_HUMAN']) {
        eq(nextStateFor(from, 'FATAL'), 'NEED_HUMAN', `${from}+FATAL`);
        eq(nextStateFor(from, 'ABORTED'), 'NEED_HUMAN', `${from}+ABORTED`);
    }
    assert.equal(nextStateFor('INIT', 'WRITER_FAILED'), undefined);
    assert.equal(nextStateFor('NEED_HUMAN', 'OK'), undefined);
});

await ta('P4：终态 NEED_HUMAN 起步不再执行 Step', async () => {
    let calls = 0;
    const run = {
        state: { currentState: 'NEED_HUMAN', corruptionFlags: [], status: 'NEED_HUMAN', phase: 'terminal', lastError: null, round: 1, feedback: null },
        pipeline: P3_PIPELINE(),
        stateManager: { update: async () => { calls += 1; }, saveRunning: async () => { calls += 1; }, saveTransition: async () => { calls += 1; } },
        options: DEFAULT_ENGINE_OPTIONS,
        workspaceDir: os.tmpdir(),
        taskId: 'p4-terminal',
        startTime: 0,
        conversation: { checkpoint() { }, discardSinceCheckpoint: async () => { } },
        rewriteCount: 0,
        host: {},
    };
    await runStateMachine(run);
    assert.equal(calls, 0);
    assert.equal(run.state.currentState, 'NEED_HUMAN');
});

await ta('P4：回边上限 maxRounds=3（连续 REJECTED 2 次后转 NEED_HUMAN）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-backedge-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'exit 0' } }), 'utf8');
    const originalRun = Runner.prototype.run;
    Runner.prototype.run = async () => ({ success: true, output: 'ok', timedOut: false });
    try {
        let writerCalls = 0;
        let reviewerCalls = 0;
        const execute = engine.apply({
            chat: async (agentId) => {
                if (agentId === 'writer-agent') {
                    writerCalls += 1;
                    return JSON.stringify({ changed: [{ file: 'main.js', code: 'console.log(1);' }], deleted: [] });
                }
                reviewerCalls += 1;
                return JSON.stringify({ verdict: 'REJECTED', reasons: ['no'] });
            },
            log: () => { },
        }, { maxRounds: 3, stateDir: path.join(base, 'state') });
        const result = await execute('p4-backedge', ws, 'task');
        assert.equal(result.success, false);
        assert.equal(result.round, 3);
        assert.equal(writerCalls, 3);
        assert.equal(reviewerCalls, 3);
        assert.match(result.message, /达到最大轮次 \(3\)/);
    } finally {
        Runner.prototype.run = originalRun;
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：saveRunning 持久化边界（7 个运行时字段不落盘）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-persist-'));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    try {
        const manager = new StateManager(stateDir, 'p4-persist', ws);
        await manager.init('p4');
        const pipeline = P3_PIPELINE();
        pipeline.baseFiles = new Map([['a.js', 'x']]);
        await manager.saveRunning({ ...convertToWorkflowState(pipeline, DEFAULT_ENGINE_OPTIONS), round: 1 });
        const name = (await fs.readdir(stateDir)).find((entry) => entry.startsWith('state_'));
        const raw = JSON.parse(await fs.readFile(path.join(stateDir, name), 'utf8'));
        for (const key of ['finalFiles', 'runner', 'sandboxPlan', 'rollbackPointCaptured', 'sandboxDisabledByConsent', 'resultMessage', 'success']) {
            assert.equal(Object.prototype.hasOwnProperty.call(raw, key), false, `不应落盘 ${key}`);
        }
        assert.ok(String(raw.writtenFiles).includes('a.js'));
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：feedback / diagnostics 通道（state 保存、pipeline 无键）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-channel-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    try {
        const manager = new StateManager(path.join(base, 'state'), 'p4-channel', ws);
        await manager.init('p4');
        await manager.saveRunning({ feedback: '上一轮失败原因', stepDiagnostics: { detail: 'diagnostic detail' } });
        const loaded = await manager.load();
        assert.equal(loaded.feedback, '上一轮失败原因');
        eq(loaded.stepDiagnostics, { detail: 'diagnostic detail' });
        assert.equal('feedback' in P3_PIPELINE(), false);
        assert.equal('diagnostics' in P3_PIPELINE(), false);
        assert.doesNotThrow(() => assertStepResult('SANDBOX_CHECK', {
            output: {}, reasonCode: 'OK', success: false, diagnostics: { detail: 'x' },
        }));
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：generate Step 成功（output.writerDelta / success=false）', async () => {
    const pipeline = P3_PIPELINE();
    const host = p4Host({
        options: { ...DEFAULT_ENGINE_OPTIONS, manifestMaxEntries: 20, writerOutputMaxChars: 1000, chatMaxAttempts: 1 },
        safeChat: async () => ({ ok: true, text: JSON.stringify({ changed: [{ file: 'a.js', code: 'x' }], deleted: [] }) }),
    });
    const res = await generateStep.run(p4Ctx(pipeline, host));
    eq(res.reasonCode, 'OK');
    assert.equal(res.success, false);
    eq(res.output.writerDelta.changed[0].file, 'a.js');
});

await ta('P4：generate Step 失败（WRITER_FAILED + feedback）', async () => {
    const pipeline = P3_PIPELINE();
    const host = p4Host({ safeChat: async () => ({ ok: false, reason: 'boom' }) });
    const res = await generateStep.run(p4Ctx(pipeline, host));
    eq(res.reasonCode, 'WRITER_FAILED');
    assert.equal(res.success, false);
    assert.match(res.feedback, /写手调用失败：boom/);
});

await ta('P4：secret_scan Step 命中（SECRET_HIT + feedback，不含原文）', async () => {
    const pipeline = P3_PIPELINE();
    pipeline.writerDelta = { changed: [{ file: 'a.js', code: 'AKIAABCDEFGHIJKLMNOP' }], deleted: [], legacyFull: false };
    const host = p4Host({ options: { ...DEFAULT_ENGINE_OPTIONS, secretScanEnabled: true } });
    const res = await secretScanStep.run(p4Ctx(pipeline, host));
    eq(res.reasonCode, 'SECRET_HIT');
    assert.equal(res.success, false);
    assert.match(res.feedback, /秘密扫描/);
    assert.ok(!res.feedback.includes('AKIAABCDEFGHIJKLMNOP'));
});

await ta('P4：human_gate Step（唯一 success=true）', async () => {
    const pipeline = P3_PIPELINE();
    pipeline.baseFiles = new Map([['a.js', 'x']]);
    pipeline.finalFiles = ['a.js'];
    pipeline.review = { escapedIncomplete: false, reviewExcluded: [], finalFiles: ['a.js'] };
    const host = p4Host({ options: { ...DEFAULT_ENGINE_OPTIONS, sandboxExplicit: false } });
    const res = await humanGateStep.run(p4Ctx(pipeline, host, { currentState: 'HUMAN_GATE' }));
    eq(res.reasonCode, 'OK');
    assert.equal(res.success, true);
    assert.match(res.message, /需人工确认合入/);
});

await ta('P4：merge Step 未预期异常直接上抛（FATAL 边界）', async () => {
    const pipeline = P3_PIPELINE();
    const host = p4Host({ mergeDelta: () => { throw new Error('merge boom'); } });
    await assert.rejects(() => mergeStep.run(p4Ctx(pipeline, host)), /工作区落盘崩溃，一致性已破坏：merge boom/);
});

await ta('P4：sandbox_check Step 阻断（SANDBOX_BLOCKED）', async () => {
    const pipeline = P3_PIPELINE();
    const host = p4Host({
        options: {
            ...DEFAULT_ENGINE_OPTIONS,
            sandbox: { mode: 'docker' },
            sandboxDetect: async () => ({ ok: false, reason: 'no docker' }),
        },
    });
    const res = await sandboxCheckStep.run(p4Ctx(pipeline, host, { currentState: 'SANDBOX_CHECK' }));
    eq(res.reasonCode, 'SANDBOX_BLOCKED');
    assert.equal(res.success, false);
    assert.match(res.message, /要求容器执行/);
});

await ta('P4：mergeAndRebuild 浅拷贝（旧引用反向修改不影响新 view）', async () => {
    const base = P3_PIPELINE();
    const next = mergeAndRebuild(base, { finalFiles: ['a.js'] });
    assert.notEqual(next, base);
    eq(next.finalFiles, ['a.js']);
    base.finalFiles = ['b.js'];
    eq(next.finalFiles, ['a.js']);
    assert.equal(next.baseFiles, base.baseFiles);
});

await ta('P4：崩溃恢复（phase=running 重启 → NEED_HUMAN，不执行 Step）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-crash-'));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    try {
        const manager = new StateManager(stateDir, 'p4-crash', ws);
        await manager.init('p4 crash');
        let chatCalls = 0;
        const execute = engine.apply({
            chat: async () => { chatCalls += 1; return '{}'; },
            log: () => { },
        }, { stateDir, maxRounds: 3 });
        const result = await execute('p4-crash', ws, 'task');
        assert.equal(chatCalls, 0, '崩溃恢复不应执行任何 Step');
        assert.equal(result.success, false);
        assert.match(result.message, /状态文件损坏.*crash_during_running/);
        const loaded = await manager.load();
        assert.equal(loaded.currentState, 'NEED_HUMAN');
        assert.equal(loaded.phase, 'terminal');
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

// ===== P5：旁路事件 + 跨进程锁 =====

const p5Exists = async (target) => { try { await fs.access(target); return true; } catch { return false; } };
const p5Run = async (tag, { verdict = 'PASS', writerFails = false, listeners = undefined } = {}) => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), `dacw-p5-${tag}-`));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'exit 0' } }), 'utf8');
    const originalRun = Runner.prototype.run;
    Runner.prototype.run = async () => ({ success: true, output: 'ok', timedOut: false });
    try {
        const execute = engine.apply({
            chat: async (agentId) => {
                if (writerFails) throw new Error('writer boom');
                if (agentId === 'writer-agent') {
                    return JSON.stringify({ changed: [{ file: 'main.js', code: 'console.log(1);' }], deleted: [] });
                }
                return JSON.stringify({ verdict, reasons: verdict === 'PASS' ? [] : ['no'] });
            },
            log: () => { },
        }, { maxRounds: 1, stateDir, transitionListeners: listeners });
        const result = await execute(tag, ws, 'task');
        return { base, ws, stateDir, taskId: tag, result };
    } finally {
        Runner.prototype.run = originalRun;
    }
};

await ta('P5：旁路事件 listener 抛错不中断主干', async () => {
    const seen = [];
    let afterThrow = 0;
    const ctx = await p5Run('events', {
        listeners: [
            (event) => { seen.push(event); throw new Error('listener boom'); },
            () => { afterThrow += 1; },
        ],
    });
    try {
        assert.equal(ctx.result.success, true, ctx.result.message);
        assert.ok(seen.length > 0);
        assert.equal(afterThrow, seen.length, '抛错 listener 之后的订阅者仍应收到事件');
        for (const event of seen) {
            assert.ok(event.from && event.event && event.to, JSON.stringify(event));
        }
        let direct = 0;
        emitTransition({ from: 'INIT', event: 'OK', to: 'SANDBOX_CHECK' }, [
            () => { direct += 1; throw new Error('direct boom'); },
            () => { direct += 1; },
        ]);
        assert.equal(direct, 2);
    } finally {
        await fs.rm(ctx.base, { recursive: true, force: true });
    }
});

await ta('P5：并发锁冲突 fail-closed；释放后可重新获取', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p5-lock-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    try {
        const first = new TaskLock(stateDir, 'p5-lock', ws);
        first.acquire();
        const second = new TaskLock(stateDir, 'p5-lock', ws);
        assert.throws(() => second.acquire(), /并发冲突/);
        first.release();
        assert.equal(await p5Exists(first.path), false);
        second.acquire();
        second.release();
        assert.equal(await p5Exists(second.path), false);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P5：成功流程结束后锁文件已释放', async () => {
    const ctx = await p5Run('release-success');
    try {
        assert.equal(ctx.result.success, true, ctx.result.message);
        const lock = new TaskLock(ctx.stateDir, ctx.taskId, ctx.ws);
        assert.equal(await p5Exists(lock.path), false);
    } finally {
        await fs.rm(ctx.base, { recursive: true, force: true });
    }
});

await ta('P5：异常流程结束后锁文件已释放', async () => {
    const ctx = await p5Run('release-failure', { writerFails: true });
    try {
        assert.equal(ctx.result.success, false);
        const lock = new TaskLock(ctx.stateDir, ctx.taskId, ctx.ws);
        assert.equal(await p5Exists(lock.path), false);
    } finally {
        await fs.rm(ctx.base, { recursive: true, force: true });
    }
});

await ta('P5：过期锁可被覆盖（宿主异常退出兜底）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p5-stale-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    try {
        const lock = new TaskLock(stateDir, 'p5-stale', ws);
        await fs.mkdir(path.dirname(lock.path), { recursive: true });
        await fs.writeFile(lock.path, 'stale', 'utf8');
        const old = new Date(Date.now() - LOCK_TTL_MS - 1_000);
        await fs.utimes(lock.path, old, old);
        lock.acquire();
        assert.equal(await p5Exists(lock.path), true);
        lock.release();
        assert.equal(await p5Exists(lock.path), false);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：capture_rollback Step（workspace 回滚点 + output）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-capture-'));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    try {
        const pipeline = P3_PIPELINE();
        let captured = null;
        const ctx = p4Ctx(pipeline, p4Host({ stateDir }), {
            workspaceDir: ws,
            taskId: 'p4-capture',
            currentState: 'CAPTURE_ROLLBACK',
            stateManager: { update: async (fn) => { const s = {}; await fn(s); captured = s; } },
        });
        const res = await captureRollbackStep.run(ctx);
        eq(res.reasonCode, 'OK');
        assert.equal(res.success, false);
        eq(res.output.rollbackPointCaptured, true);
        assert.ok(captured.rollbackPoint);
        assert.ok(['git', 'workspace'].includes(captured.rollbackPoint.mode));
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：pre_test_snapshot Step（SNAPSHOT_FAILED + diagnostics.detail）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-snapshot-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    try {
        const pipeline = P3_PIPELINE();
        pipeline.baseFiles = new Map([['main.js', 'expected']]);
        const ctx = p4Ctx(pipeline, p4Host(), { workspaceDir: ws, currentState: 'PRE_TEST_SNAPSHOT' });
        const res = await preTestSnapshotStep.run(ctx);
        eq(res.reasonCode, 'SNAPSHOT_FAILED');
        assert.equal(res.success, false);
        assert.match(res.diagnostics.detail, /main\.js/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：test Step（TEST_FAILED + feedback）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-test-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    try {
        const pipeline = P3_PIPELINE();
        pipeline.runner = { run: async () => ({ success: false, output: 'boom-test', timedOut: false }) };
        const ctx = p4Ctx(pipeline, p4Host(), { workspaceDir: ws, currentState: 'TEST' });
        const res = await testStep.run(ctx);
        eq(res.reasonCode, 'TEST_FAILED');
        assert.equal(res.success, false);
        assert.match(res.feedback, /boom-test/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：sniffTestCommand 特征推断（裸 .py → pytest / test.js → node / .NET → dotnet build + 产物重定向）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-sniff-'));
    const py = path.join(base, 'py');
    const js = path.join(base, 'js');
    const proj = path.join(base, 'proj');
    const sln = path.join(base, 'sln');
    for (const dir of [py, js, proj, sln]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(py, 'test_sample.py'), 'def test_x():\n    assert True\n', 'utf8');
    await fs.writeFile(path.join(js, 'test.js'), 'console.log(1);\n', 'utf8');
    // .csproj 没有测试入口，sniff 只给编译门禁；有 .sln 时优先它（dotnet 会因多工程歧义报错）。
    await fs.writeFile(path.join(proj, 'Demo.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />\n', 'utf8');
    await fs.writeFile(path.join(sln, 'Demo.sln'), '\n', 'utf8');
    await fs.writeFile(path.join(sln, 'Demo.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />\n', 'utf8');
    try {
        eq(sniffTestCommand(py), { command: 'pytest', args: ['-q'] });
        eq(sniffTestCommand(js), { command: 'node', args: ['test.js'] });
        eq(sniffTestCommand(proj), { command: 'dotnet', args: ['build', 'Demo.csproj'] });
        eq(sniffTestCommand(sln), { command: 'dotnet', args: ['build', 'Demo.sln'] });
        assert.ok(sandbox.TEST_TOOL_WHITELIST.includes('dotnet'), 'dotnet 必须在运行机白名单内');
        assert.match(sandbox.defaultImageForCommand('dotnet'), /dotnet/);
        const scratch = path.join(os.tmpdir(), 'dacw-scratch-probe');
        eq(testStep.dotnetScratchRedirectArgs(scratch), [
            `-p:BaseIntermediateOutputPath=${path.join(scratch, 'obj')}${path.sep}`,
            `-p:OutputPath=${path.join(scratch, 'bin')}${path.sep}`,
        ]);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});
await ta('P4：sniffTestCommand 空工作区 fail-closed（不回退 npm）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-sniff-empty-'));
    try {
        assert.throws(() => sniffTestCommand(base), /无法自动探测测试命令/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});
await ta('P4：test Step 探测失败 → TEST_FAILED + 明确提示', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-sniff-step-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    try {
        const ctx = p4Ctx(P3_PIPELINE(), p4Host({ sniffTestCommand }), { workspaceDir: ws, currentState: 'TEST' });
        const res = await testStep.run(ctx);
        eq(res.reasonCode, 'TEST_FAILED');
        assert.equal(res.success, false);
        assert.match(res.feedback, /无法自动探测测试命令/);
        assert.match(res.message, /无法自动探测测试命令/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：reconcile Step（RECONCILE_FAILED + message）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-reconcile-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    try {
        const pipeline = P3_PIPELINE();
        pipeline.preDigest = new Map([['a.js', 'different-digest']]);
        pipeline.preProtected = new Map();
        const ctx = p4Ctx(pipeline, p4Host(), { workspaceDir: ws, currentState: 'RECONCILE' });
        const res = await reconcileStep.run(ctx);
        eq(res.reasonCode, 'RECONCILE_FAILED');
        assert.equal(res.success, false);
        assert.match(res.message, /测试执行改变了交付物/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：review Step 零送审（ZERO_REVIEW，全部敏感排除）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-review-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    try {
        const pipeline = P3_PIPELINE();
        pipeline.postDigest = new Map([['.env', 'secret']]);
        pipeline.postProtected = new Map();
        const ctx = p4Ctx(pipeline, p4Host(), { workspaceDir: ws, currentState: 'REVIEW' });
        const res = await reviewStep.run(ctx);
        eq(res.reasonCode, 'ZERO_REVIEW');
        assert.equal(res.success, false);
        assert.match(res.message, /本次无任何文件送模型审查/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P4：feedback 跨轮真实流转（REJECTED → 下一轮 writer prompt）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p4-feedback-'));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'exit 0' } }), 'utf8');
    const originalRun = Runner.prototype.run;
    Runner.prototype.run = async () => ({ success: true, output: 'ok', timedOut: false });
    try {
        const writerPrompts = [];
        let reviewerCalls = 0;
        const execute = engine.apply({
            chat: async (agentId, prompt) => {
                if (agentId === 'writer-agent') {
                    writerPrompts.push(prompt);
                    return JSON.stringify({ changed: [{ file: 'main.js', code: 'console.log(1);' }], deleted: [] });
                }
                reviewerCalls += 1;
                return reviewerCalls === 1
                    ? JSON.stringify({ verdict: 'REJECTED', reasons: ['need fix X'] })
                    : JSON.stringify({ verdict: 'PASS', reasons: [] });
            },
            log: () => { },
        }, { maxRounds: 3, stateDir });
        const result = await execute('p4-feedback', ws, 'task');
        assert.equal(result.success, true, result.message);
        assert.equal(writerPrompts.length, 2);
        assert.match(writerPrompts[1], /need fix X/);
    } finally {
        Runner.prototype.run = originalRun;
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P5：真实子进程并发锁 fail-closed', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p5-multiproc-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const lock = new TaskLock(stateDir, 'p5-mp', ws);
    try {
        lock.acquire();
        const script = "import { TaskLock } from './dist/core/lock.js';"
            + " const lock = new TaskLock(process.env.LOCK_DIR, 'p5-mp', process.env.LOCK_WS);"
            + " try { lock.acquire(); console.log('ACQUIRED'); }"
            + " catch (e) { console.log('FAILED:' + e.message); }";
        const { stdout } = await execFileAsync('node', ['--input-type=module', '-e', script], {
            cwd: path.resolve(import.meta.dirname),
            env: { ...process.env, LOCK_DIR: stateDir, LOCK_WS: ws },
            windowsHide: true,
        });
        assert.match(stdout, /FAILED:.*并发冲突/);
    } finally {
        lock.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('P5：锁文件被外部删除后 release 不崩溃', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-p5-lockgone-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const lock = new TaskLock(stateDir, 'p5-lockgone', ws);
    try {
        lock.acquire();
        await fs.unlink(lock.path);
        assert.doesNotThrow(() => lock.release());
        assert.equal(await p5Exists(lock.path), false);
    } finally {
        lock.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

// ===== 2.0.2 Step 1：锁心跳 / UUID 防误删 / AbortSignal 穿透 =====

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readLockFile = async (lockPath) => JSON.parse(await fs.readFile(lockPath, 'utf8'));

await ta('2.0.2-1 ABA：B 抢锁后 A.release 不删锁文件', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-aba-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const holder = new TaskLock(stateDir, 'aba', ws, { ttlMs: 60, heartbeatIntervalMs: 60_000, uuid: 'uuid-A' });
    const rival = new TaskLock(stateDir, 'aba', ws, { ttlMs: 60, heartbeatIntervalMs: 60_000, uuid: 'uuid-B' });
    try {
        holder.acquire();
        await sleepMs(90);                       // holder 心跳不刷新 → 判残留
        rival.acquire();
        assert.equal((await readLockFile(holder.path)).uuid, 'uuid-B');
        holder.release();                        // 仍 held，但锁已换主
        assert.equal(await p5Exists(holder.path), true, 'ABA：A.release 不得删除 B 的锁');
        assert.equal((await readLockFile(holder.path)).uuid, 'uuid-B');
        assert.ok(holder.diagnostics.some((line) => line.includes('uuid-B')), JSON.stringify(holder.diagnostics));
    } finally {
        holder.release();
        rival.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-2 心跳保活：短 TTL 持锁期间他人持续冲突', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-heartbeat-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const holder = new TaskLock(stateDir, 'hb', ws, { ttlMs: 120, heartbeatIntervalMs: 20, uuid: 'uuid-HB' });
    try {
        holder.acquire();
        for (let i = 0; i < 6; i += 1) {
            await sleepMs(50);                   // 累计 300ms，远超 TTL=120ms
            assert.throws(
                () => new TaskLock(stateDir, 'hb', ws, { ttlMs: 120, heartbeatIntervalMs: 60_000 }).acquire(),
                /并发冲突/,
                `第 ${i + 1} 次抢占应被心跳挡住`,
            );
        }
        assert.equal((await readLockFile(holder.path)).uuid, 'uuid-HB');
        assert.equal(holder.signal.aborted, false);
    } finally {
        holder.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-3 TTL 强抢：B 接管后 A 的 signal abort 且 release 不删 B 锁', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-takeover-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const victim = new TaskLock(stateDir, 'takeover', ws, { ttlMs: 100, heartbeatIntervalMs: 220, uuid: 'uuid-A' });
    const rival = new TaskLock(stateDir, 'takeover', ws, { ttlMs: 100, heartbeatIntervalMs: 60_000, uuid: 'uuid-B' });
    try {
        victim.acquire();
        await sleepMs(150);                      // 超过 TTL，victim 心跳尚未到点
        rival.acquire();
        assert.equal((await readLockFile(rival.path)).uuid, 'uuid-B');
        await sleepMs(150);                      // 跨过 victim 的 220ms 心跳点
        assert.equal(victim.signal.aborted, true, '心跳发现 uuid 不符必须 abort');
        assert.ok(victim.signal.reason instanceof LockLostError, String(victim.signal.reason));
        victim.release();
        assert.equal(await p5Exists(victim.path), true, 'victim.release 不得删除 B 的锁');
        assert.equal((await readLockFile(victim.path)).uuid, 'uuid-B');
    } finally {
        victim.release();
        rival.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-4 signal 穿透：锁丢失终止子进程，Step 收到 LockLostError', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-signal-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const pidFile = path.join(ws, 'child.pid');
    const script = "require('fs').writeFileSync('child.pid', String(process.pid)); setInterval(() => { }, 1000);";
    try {
        const controller = new AbortController();
        const runner = new Runner(ws, { kind: 'host' }, controller.signal);
        const outcome = runner.run('node', ['-e', script], 30_000).then(() => null, (e) => e);
        for (let i = 0; i < 150 && !(await p5Exists(pidFile)); i += 1) await sleepMs(20);
        assert.equal(await p5Exists(pidFile), true, '测试子进程未启动');
        const childPid = Number(await fs.readFile(pidFile, 'utf8'));
        controller.abort(new LockLostError('测试：运行中锁丢失'));
        const caught = await outcome;
        assert.ok(caught instanceof LockLostError, `期望 LockLostError，实际 ${caught && caught.name}`);
        let alive = true;
        for (let i = 0; i < 50; i += 1) {
            try { process.kill(childPid, 0); } catch { alive = false; break; }
            await sleepMs(20);
        }
        assert.equal(alive, false, `锁丢失后子进程 ${childPid} 必须被终止`);

        // Step 层：AbortError 必须映射回 LockLostError 上抛，不得吞成 TEST_FAILED。
        const controller2 = new AbortController();
        const stepOutcome = testStep.run({
            currentState: 'TEST',
            taskId: 'lk-signal-step',
            workspaceDir: ws,
            stateManager: { update: async () => { } },
            sandboxPlan: { kind: 'host' },
            round: 1,
            feedback: null,
            lockSignal: controller2.signal,
            pipelineState: { baseFiles: new Map(), writerDelta: null, runner: new Runner(ws, { kind: 'host' }, controller2.signal) },
            host: {
                log: { progress() { }, system() { }, success() { }, error() { } },
                sniffTestCommand: () => ({ command: 'node', args: ['-e', script] }),
            },
        }).then(() => null, (e) => e);
        setTimeout(() => controller2.abort(new LockLostError('测试：Step 阶段锁丢失')), 300);
        const stepError = await stepOutcome;
        assert.ok(stepError instanceof LockLostError, `Step 应抛出 LockLostError，实际 ${stepError && stepError.name}`);
        assert.match(stepError.message, /锁丢失/);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-5 状态机：锁丢失转 NEED_HUMAN，WorkflowState 无新增落盘字段', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-statemachine-'));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'exit 0' } }), 'utf8');
    const originalRun = Runner.prototype.run;
    Runner.prototype.run = async () => { throw new LockLostError('模拟：锁在测试期间被抢占'); };
    try {
        const execute = engine.apply({
            chat: async (agentId) => (agentId === 'writer-agent'
                ? JSON.stringify({ changed: [{ file: 'main.js', code: 'console.log(1);' }], deleted: [] })
                : JSON.stringify({ verdict: 'PASS', reasons: [] })),
            log: () => { },
        }, { maxRounds: 1, stateDir });
        const result = await execute('lk-sm', ws, 'task');
        assert.equal(result.success, false);
        assert.equal(result.status, 'NEED_HUMAN');
        assert.match(result.message, /锁已丢失/);
        const stateFile = (await fs.readdir(stateDir)).find((name) => name.startsWith('state_lk-sm_'));
        assert.ok(stateFile, `未找到状态文件：${(await fs.readdir(stateDir)).join(', ')}`);
        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, stateFile), 'utf8'));
        assert.equal(persisted.currentState, 'NEED_HUMAN');
        assert.equal(persisted.phase, 'terminal');
        for (const key of ['lockSignal', 'lockController', 'controller', 'signal', 'heartbeatAt', 'heartbeatTimer']) {
            assert.equal(Object.prototype.hasOwnProperty.call(persisted, key), false, `落盘出现新字段 ${key}`);
        }
        eq(Object.keys(engine.convertToWorkflowState({
            baseFiles: new Map(), finalFiles: null, sandboxPlan: { kind: 'host' }, runner: {},
            rollbackPointCaptured: false, sandboxDisabledByConsent: false, resultMessage: null, success: false,
        }, { manifestMaxEntries: 10 })), ['writtenFiles']);
    } finally {
        Runner.prototype.run = originalRun;
        await fs.rm(base, { recursive: true, force: true });
    }
});

// ===== 2.0.2 Step 2：锁路径加 workspace 哈希 =====

await ta('2.0.2-6 跨 workspace 同 taskId：互不冲突（S1 修复）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-ws-iso-'));
    const stateDir = path.join(base, 'state');
    const lockA = new TaskLock(stateDir, 'shared-task', path.join(base, 'ws-a'));
    const lockB = new TaskLock(stateDir, 'shared-task', path.join(base, 'ws-b'));
    try {
        lockA.acquire();
        assert.notEqual(lockA.path, lockB.path, '不同 workspace 的锁路径必须不同');
        assert.doesNotThrow(() => lockB.acquire(), '不同 workspace 同 taskId 不得被判并发冲突');
        assert.equal(await p5Exists(lockA.path), true);
        assert.equal(await p5Exists(lockB.path), true);
    } finally {
        lockA.release();
        lockB.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-7 同 workspace 同 taskId：仍 fail-closed 并发冲突', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-ws-same-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const first = new TaskLock(stateDir, 'same-task', ws);
    const second = new TaskLock(stateDir, 'same-task', ws);
    try {
        first.acquire();
        assert.equal(first.path, second.path, '同 workspace 必须命中同一锁文件');
        assert.throws(() => second.acquire(), /并发冲突/);
    } finally {
        first.release();
        second.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-8 workspace 哈希稳定性：五种写法归一为同一 lockPath', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-ws-hash-'));
    const stateDir = path.join(base, 'state');
    const abs = path.join(base, 'ws');
    const variants = {
        absolute: abs,
        trailingSep: abs + path.sep,
        forwardSlash: abs.split(path.sep).join('/'),
        upperCase: abs.toUpperCase(),
        relative: path.relative(process.cwd(), abs),
    };
    try {
        const paths = {};
        for (const [name, value] of Object.entries(variants)) {
            paths[name] = new TaskLock(stateDir, 'hash-stable', value).path;
        }
        const unique = new Set(Object.values(paths));
        assert.equal(unique.size, 1, `写法未归一：${JSON.stringify(paths)}`);
        const other = new TaskLock(stateDir, 'hash-stable', path.join(base, 'ws-other')).path;
        assert.notEqual(other, paths.absolute, '不同 workspace 必须得到不同哈希');
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-9 旧锁路径不读：遗留 locks/<taskId>.lock 不影响抢锁', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-legacy-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const legacyPath = path.join(stateDir, 'locks', 'legacy-task.lock');
    await fs.mkdir(path.dirname(legacyPath), { recursive: true });
    // Step 1 格式的"活锁"：新逻辑若仍读旧路径，这里必然抛并发冲突。
    await fs.writeFile(legacyPath,
        JSON.stringify({ uuid: 'legacy', pid: process.pid, createdAt: Date.now(), heartbeatAt: Date.now() }), 'utf8');
    const lock = new TaskLock(stateDir, 'legacy-task', ws);
    try {
        assert.notEqual(lock.path, legacyPath, '新锁路径必须带 workspace 哈希');
        lock.acquire();
        assert.equal(await p5Exists(lock.path), true);
        assert.equal(await p5Exists(legacyPath), true, '旧锁文件不应被读取或删除');
        assert.equal(JSON.parse(await fs.readFile(legacyPath, 'utf8')).uuid, 'legacy');
    } finally {
        lock.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

// ===== 2.0.2 Step 3：baseFiles 冻结快照 + 副本 =====

/**
 * 跑一次真实工作流，并用 Object.freeze 探针捕获 makeStepContext 交付的快照。
 * makeStepContext / STEP_REGISTRY 均未导出（架构已知妥协：注册表私有），无法注入自定义 Step，
 * 因此用探针在真实交付点取证：若 makeStepContext 没有 freeze，探针永远不会被触发。
 */
const step3Run = async (tag, onSnapshot) => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), `dacw-s3-${tag}-`));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'exit 0' } }), 'utf8');
    const originalRun = Runner.prototype.run;
    const realFreeze = Object.freeze;
    const snapshots = [];
    Runner.prototype.run = async () => ({ success: true, output: 'ok', timedOut: false });
    Object.freeze = function (value) {
        const frozen = realFreeze(value);
        if (frozen && typeof frozen === 'object' && frozen.baseFiles instanceof Map) {
            snapshots.push(frozen);
            if (onSnapshot) onSnapshot(frozen, snapshots.length);
        }
        return frozen;
    };
    try {
        const execute = engine.apply({
            chat: async (agentId) => (agentId === 'writer-agent'
                ? JSON.stringify({ changed: [{ file: 'main.js', code: 'console.log(1);' }], deleted: [] })
                : JSON.stringify({ verdict: 'PASS', reasons: [] })),
            log: () => { },
        }, { maxRounds: 1, stateDir });
        const result = await execute(tag, ws, 'task');
        return { base, ws, stateDir, result, snapshots };
    } finally {
        Object.freeze = realFreeze;
        Runner.prototype.run = originalRun;
    }
};

await ta('2.0.2-10 冻结快照：交付的 pipelineState 被 freeze，越界赋值抛 TypeError', async () => {
    const ctx = await step3Run('freeze');
    try {
        assert.equal(ctx.result.success, true, ctx.result.message);
        assert.ok(ctx.snapshots.length >= 10, `探针只捕获到 ${ctx.snapshots.length} 个快照（预期 ≥10）`);
        const snap = ctx.snapshots[0];
        assert.equal(Object.isFrozen(snap), true, 'makeStepContext 交付的必须是冻结对象');
        assert.equal(snap.baseFiles instanceof Map, true);
        assert.throws(() => { snap.success = true; }, TypeError);
        assert.equal(snap.success, false, '越界赋值不得生效');
        assert.throws(() => { snap.resultMessage = 'x'; }, TypeError);
    } finally {
        await fs.rm(ctx.base, { recursive: true, force: true });
    }
});

await ta('2.0.2-11 副本隔离：篡改交付的 baseFiles 不落入 run.pipeline', async () => {
    const ctx = await step3Run('poison', (snap, index) => {
        // 只污染第 1 个快照（INIT 步）：模拟 rogue Step 就地增删。
        // 不碰 MERGE 的快照——那里污染会经 output 合法通道进入新基线，测的就不是「副本隔离」了。
        if (index === 1) snap.baseFiles.set('__poison__', 'x');
    });
    try {
        assert.equal(ctx.result.success, true, ctx.result.message);
        assert.equal(ctx.snapshots[0].baseFiles.has('__poison__'), true, '探针改写必须落在副本上（否则用例无意义）');
        assert.equal(ctx.result.files.includes('__poison__'), false, '副本篡改不得进入 run.pipeline / 最终交付');
    } finally {
        await fs.rm(ctx.base, { recursive: true, force: true });
    }
});

await ta('2.0.2-12 故意通道：output.baseFiles 仍可整体替换 pipeline', async () => {
    const base = P3_PIPELINE();
    const next = mergeAndRebuild(base, { baseFiles: new Map([['__intent__', 'y']]) });
    assert.notEqual(next.baseFiles, base.baseFiles);
    assert.deepEqual([...next.baseFiles.keys()], ['__intent__']);
    assert.equal(next.baseFiles.get('__intent__'), 'y');
    assert.equal(base.baseFiles.size, 0, '原 PipelineState 不受影响');
});

await ta('2.0.2-13 已知别名：REVIEW 返回的 finalFiles 与 pipelineState.finalFiles 内容相等', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-s3-alias-'));
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'a.js'), 'console.log(1);\n', 'utf8');
    try {
        const pipeline = P3_PIPELINE();
        pipeline.postDigest = await enumerateWorkspace(ws);
        pipeline.postProtected = await fingerprintProtectedDirs(ws);
        pipeline.finalFiles = Array.from(pipeline.postDigest.keys());
        const ctx = p4Ctx(pipeline, p4Host({ safeChat: async () => ({ ok: true, text: '{"verdict":"PASS"}' }) }),
            { workspaceDir: ws, currentState: 'REVIEW' });
        const res = await reviewStep.run(ctx);
        eq(res.reasonCode, 'OK');
        eq(res.output.finalFiles, pipeline.finalFiles);
        // 当前允许与 pipelineState.finalFiles 同实例（review.ts 只做局部重赋值，无就地 push）。
        // 若未来引入就地 push/修改，本断言应改为 assert.notEqual(res.output.finalFiles, pipeline.finalFiles)。
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-14 mergeAndRebuild 接收冻结 PipelineState 仍可重建（{...base} 覆盖）', async () => {
    const frozen = Object.freeze({ ...P3_PIPELINE(), baseFiles: new Map([['main.js', 'x']]) });
    assert.equal(Object.isFrozen(frozen), true);
    const next = mergeAndRebuild(frozen, { finalFiles: ['main.js'] });
    assert.notEqual(next, frozen);
    assert.equal(Object.isFrozen(next), false, '新 PipelineState 必须可写（主干要写 resultMessage/success）');
    eq(next.finalFiles, ['main.js']);
    assert.equal(next.baseFiles.get('main.js'), 'x');
});

// ===== 2.0.2 锁心跳韧性：瞬时 IO 冲突容忍（方案 B）=====

const fakeRecord = (uuid) => JSON.stringify({ uuid, pid: process.pid, createdAt: Date.now(), heartbeatAt: Date.now() });
const eperm = () => { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; return e; };

await ta('2.0.2-15 心跳韧性：rename 连续失败 2 次后成功 → 锁不丢', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-hbres-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const fsSync = await import('node:fs');
    let renameCalls = 0;
    const lock = new TaskLock(stateDir, 'hb-res', ws, {
        uuid: 'uuid-RES',
        ttlMs: 120,
        heartbeatIntervalMs: 20,
        fsOverride: {
            readFileSync: () => fakeRecord('uuid-RES'),
            renameSync: (from, to) => {
                renameCalls += 1;
                if (renameCalls <= 2) throw eperm();
                fsSync.renameSync(from, to);
            },
        },
    });
    try {
        lock.acquire();
        await sleepMs(140);
        assert.equal(lock.signal.aborted, false, JSON.stringify(lock.diagnostics));
        assert.ok(lock.diagnostics.some((n) => n.includes('心跳连续失败 1/3')), JSON.stringify(lock.diagnostics));
        assert.ok(lock.diagnostics.some((n) => n.includes('心跳连续失败 2/3')), JSON.stringify(lock.diagnostics));
        assert.ok(lock.diagnostics.some((n) => n.includes('心跳恢复（此前连续失败 2 次）')), JSON.stringify(lock.diagnostics));
        assert.equal(lock.diagnostics.filter((n) => n.includes('达到上限')).length, 0);
    } finally {
        lock.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-16 心跳韧性：rename 连续失败 3 次 → 判定锁丢失', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-hblost-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const lock = new TaskLock(stateDir, 'hb-lost', ws, {
        uuid: 'uuid-LOST',
        ttlMs: 160,
        heartbeatIntervalMs: 20,
        fsOverride: {
            readFileSync: () => fakeRecord('uuid-LOST'),
            renameSync: () => { throw eperm(); },
        },
    });
    try {
        lock.acquire();
        await sleepMs(140);
        assert.equal(lock.signal.aborted, true, JSON.stringify(lock.diagnostics));
        assert.ok(lock.signal.reason instanceof LockLostError, String(lock.signal.reason));
        assert.equal(lock.diagnostics.filter((n) => /心跳连续失败 \d+\/3: EPERM/.test(n)).length, 3, JSON.stringify(lock.diagnostics));
        assert.equal(lock.diagnostics.filter((n) => n.includes('心跳连续失败达到上限 3')).length, 1, JSON.stringify(lock.diagnostics));
    } finally {
        lock.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

await ta('2.0.2-17 心跳韧性：uuid 不匹配立即判定丢失（不计数）', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-lk-hbuuid-'));
    const stateDir = path.join(base, 'state');
    const ws = path.join(base, 'ws');
    const lock = new TaskLock(stateDir, 'hb-uuid', ws, {
        uuid: 'uuid-MINE',
        ttlMs: 160,
        heartbeatIntervalMs: 20,
        fsOverride: {
            readFileSync: () => fakeRecord('other-uuid'),
        },
    });
    try {
        lock.acquire();
        await sleepMs(80);
        assert.equal(lock.signal.aborted, true, JSON.stringify(lock.diagnostics));
        assert.ok(lock.signal.reason instanceof LockLostError, String(lock.signal.reason));
        assert.equal(lock.diagnostics.some((n) => n.includes('心跳连续失败')), false, JSON.stringify(lock.diagnostics));
    } finally {
        lock.release();
        await fs.rm(base, { recursive: true, force: true });
    }
});

// ===== 2.0.2 终态恢复：文案 + rollback_available + 锁释放 =====

await ta('2.0.2-18 终态恢复：文案改为「已结束」、rollback_available 正确、锁已释放', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dacw-terminal-'));
    const ws = path.join(base, 'ws');
    const stateDir = path.join(base, 'state');
    await fs.mkdir(ws, { recursive: true });
    const seedTerminal = async (taskId, rollbackPoint) => {
        const sm = new StateManager(stateDir, taskId, ws);
        await sm.init('task');
        await sm.update((s) => {
            s.currentState = 'NEED_HUMAN';
            s.status = 'NEED_HUMAN';
            s.phase = 'terminal';
            s.rollbackPoint = rollbackPoint;
        });
    };
    const listLocks = async () => {
        try { return await fs.readdir(path.join(stateDir, 'locks')); } catch { return []; }
    };
    const noChat = { chat: async () => { throw new Error('终态不应调用模型'); }, log: () => { } };
    try {
        // 用例 1：rollbackPoint 非空 → 应报「回滚可用」
        await seedTerminal('term-a', { mode: 'workspace', ref: 'deadbeef', capturedAt: new Date().toISOString() });
        const r1 = await engine.apply(noChat, { stateDir })('term-a', ws, 'task');
        assert.equal(r1.status, 'NEED_HUMAN');
        assert.equal(r1.success, false);
        assert.match(r1.message, /已结束/, r1.message);
        assert.match(r1.message, /请使用新的 task_id 或 workspace/, r1.message);
        assert.equal(r1.message.includes('pipeline 实现缺陷'), false, r1.message);
        assert.equal(r1.rollbackPointCaptured, true);
        assert.deepEqual(await listLocks(), [], '终态路径不得早退：锁必须已释放');

        // 用例 2：rollbackPoint 为空 → rollback_available=false，文案仍为「已结束」
        await seedTerminal('term-b', null);
        const r2 = await engine.apply(noChat, { stateDir })('term-b', ws, 'task');
        assert.match(r2.message, /已结束/, r2.message);
        assert.equal(r2.message.includes('pipeline 实现缺陷'), false, r2.message);
        assert.equal(r2.rollbackPointCaptured, false);
        assert.deepEqual(await listLocks(), [], '终态路径不得早退：锁必须已释放');
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

console.log(`\n结果：${pass} 通过，${fail} 失败`);process.exit(fail > 0 ? 1 : 0);
