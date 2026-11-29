/**
 * 构建 DSH Host 插件：用 Node 内置类型擦除生成 dist/，并将无扩展名的相对 import 重写为 `.js`。
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(root, 'dist');

const SOURCES = [
  'index.ts', 'core/state_manager.ts', 'core/lock.ts', 'core/runner.ts',
  'infra/sandbox.ts', 'infra/secrets.ts',
  'workspace/marker.ts', 'workspace/workspace_fs.ts', 'workspace/rollback.ts',
  'plugin.ts', 'contract_checks.ts',
  'steps/shared.ts', 'steps/sandbox_check.ts', 'steps/capture_rollback.ts', 'steps/generate.ts', 'steps/secret_scan.ts',
  'steps/merge.ts', 'steps/pre_test_snapshot.ts', 'steps/test.ts', 'steps/reconcile.ts', 'steps/review.ts', 'steps/human_gate.ts',
];

const RELATIVE_IMPORT = /((?:from|import)\s*\(?\s*['"])(\.{1,2}\/[^'"]+?)(['"]\s*\)?)/g;

/** 给无扩展名的相对 specifier 补 `.js`，否则 Node ESM 无法解析。 */
export function rewriteRelativeImports(code) {
  return code.replace(RELATIVE_IMPORT, (match, head, specifier, tail) => {
    if (/\.(?:js|mjs|cjs|json)$/.test(specifier)) return match;
    return head + specifier + '.js' + tail;
  });
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const file of SOURCES) {
  const source = readFileSync(path.join(root, file), 'utf8');
  const stripped = stripTypeScriptTypes(source, { mode: 'transform' });
  const output = rewriteRelativeImports(stripped);
  const outPath = path.join(outDir, file.replace(/\.ts$/, '.js'));
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, output, 'utf8');
}

// 生成后立即 import 一次：构建期暴露坏模块，而不是等到宿主激活时。
const engine = await import(pathToFileURL(path.join(outDir, 'index.js')));
const plugin = await import(pathToFileURL(path.join(outDir, 'plugin.js')));
const secrets = await import(pathToFileURL(path.join(outDir, 'infra', 'secrets.js')));

for (const name of ['scanWriterOutputForSecrets', 'redactSecretsInText']) {
  if (typeof secrets[name] !== 'function') throw new Error(`build: dist/infra/secrets.js does not export ${name}()`);
}
if (!Array.isArray(secrets.SECRET_PATTERNS) || secrets.SECRET_PATTERNS.length !== 5) {
  throw new Error('build: dist/infra/secrets.js must export 5 SECRET_PATTERNS');
}

for (const name of ['apply', 'parseWriterDelta', 'mergeDelta', 'parseReviewVerdict', 'enumerateWorkspace', 'fingerprintProtectedDirs', 'diffDigest', 'isSensitiveReviewFile', 'scanWriterOutputForSecrets', 'captureRollbackPoint', 'rollbackTask', 'isValidWorkspaceMarker']) {
  if (typeof engine[name] !== 'function') throw new Error(`build: dist/index.js does not export ${name}()`);
}
for (const name of ['apply', 'normalizePluginConfig', 'extractTextBlocks', 'buildActivationSpec', 'restrictChildTools', 'runSubagentChat']) {
  if (typeof plugin[name] !== 'function') throw new Error(`build: dist/plugin.js does not export ${name}()`);
}
if (!Array.isArray(plugin.inject) || !plugin.inject.includes('tools')) throw new Error('build: dist/plugin.js must export inject = [\'tools\']');

console.log(`build: ${SOURCES.length} modules -> ${path.relative(root, outDir)}/ (smoke check passed)`);
