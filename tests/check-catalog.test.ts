import { test, expect, describe } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CATALOG_SKIPPED_DIRECTORIES,
  checkCatalog,
  formatCatalogHumanReport,
  formatCatalogJsonReport,
  isCatalogManifestName,
  type CatalogReport,
} from '../src/check-catalog.ts';
import { DoctorOperationalError } from '../src/errors.ts';
import {
  CATALOG_SARIF_RULES,
  MANIFEST_SARIF_RULES,
  SARIF_FINGERPRINT_KEY,
  SARIF_INFORMATION_URI,
  SARIF_SCHEMA_URL,
  buildCatalogSarif,
  formatSarifLog,
} from '../src/sarif.ts';
import { MOCK_PAY_TO } from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runCli(args: string[], timeoutMs = 10_000): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, 'src/cli.ts', ...args], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  return Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => {
    clearTimeout(timer);
    return { stdout, stderr, exitCode };
  });
}

function validManifest(name: string, overrides: Record<string, any> = {}): Record<string, any> {
  return {
    schema: 1,
    name,
    display_name: `${name} Example Service`,
    description: `A sufficiently long synthetic description for the ${name} catalog test manifest.`,
    maintainer: { github: 'x402-doctor-example', contact: 'maintainers@example.com' },
    status: 'testnet',
    base_url: 'https://seller.example.com',
    network: 'eip155:2368',
    pay_to: MOCK_PAY_TO,
    upstream: { name: `${name}-upstream`, url: 'https://api.example.com', requires_api_key: false },
    endpoints: [
      {
        method: 'GET',
        path: '/v1/data',
        summary: `Return synthetic data for ${name}`,
        price_usd: '0.001',
      },
    ],
    categories: ['data'],
    tags: ['example'],
    source: 'custom',
    ...overrides,
  };
}

function invalidManifest(name: string, overrides: Record<string, any> = {}): Record<string, any> {
  const manifest = validManifest(name, overrides);
  delete manifest.description;
  manifest.schema = 2;
  return manifest;
}

function withTempCatalog<T>(fn: (dir: string) => T | Promise<T>): Promise<T> | T {
  const dir = mkdtempSync(join(tmpdir(), 'x402-doctor-catalog-'));
  const cleanup = (value: T | Promise<T>): T | Promise<T> => {
    if (value instanceof Promise) {
      return value.finally(() => rmSync(dir, { recursive: true, force: true }));
    }
    rmSync(dir, { recursive: true, force: true });
    return value;
  };
  try {
    return cleanup(fn(dir));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function writeFiles(dir: string, files: Record<string, Record<string, any> | string>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(dir, ...relativePath.split('/'));
    mkdirSync(dirname(absolute), { recursive: true });
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    writeFileSync(absolute, text, 'utf8');
  }
}

function expectOperationalError(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DoctorOperationalError);
  expect((caught as DoctorOperationalError).code).toBe(code);
}

describe('check-catalog manifest discovery', () => {
  test('recognizes only service.yaml and *.service.yaml filenames', () => {
    expect(isCatalogManifestName('service.yaml')).toBe(true);
    expect(isCatalogManifestName('forecast.service.yaml')).toBe(true);
    expect(isCatalogManifestName('SERVICE.YAML')).toBe(true);
    expect(isCatalogManifestName('Service.Yaml')).toBe(true);
    expect(isCatalogManifestName('service.yml')).toBe(false);
    expect(isCatalogManifestName('myservice.yaml')).toBe(false);
    expect(isCatalogManifestName('other.yaml')).toBe(false);
    expect(isCatalogManifestName('README.md')).toBe(false);
    expect(isCatalogManifestName('service.yaml.bak')).toBe(false);
  });

  test('all-pass catalog: nested, root and *.service.yaml manifests, unrelated YAML ignored, sorted order', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'zeta/service.yaml': {
          ...validManifest('zeta', {
            status: 'draft',
            network: 'eip155:2366',
          }),
        },
        'alpha/service.yaml': validManifest('alpha'),
        'beta/forecast.service.yaml': validManifest('beta', { status: 'live', network: 'eip155:2366' }),
        'root.yaml': { not: 'a manifest' },
        'alpha/notes.yaml': { ignored: true },
        'beta/package.service.yml': 'not: a manifest',
        'README.md': '# docs',
        'service.yaml': validManifest('root-service', { status: 'draft' }),
      });
      const report = checkCatalog({ directory: dir });
      expect(report.reportVersion).toBe(1);
      expect(report.tool.name).toBe('x402-doctor');
      expect(report.target).toEqual({ directory: dir });
      expect(report.scope).toEqual({
        staticManifestChecksOnly: true,
        networkRequestsSent: false,
        onChainSettlementVerified: false,
      });
      expect(report.options).toEqual({ failOnWarn: false });
      expect(report.files.map((file) => file.file)).toEqual([
        'alpha/service.yaml',
        'beta/forecast.service.yaml',
        'service.yaml',
        'zeta/service.yaml',
      ]);
      for (const file of report.files) {
        expect(file.ok).toBe(true);
        expect(file.errors).toEqual([]);
        expect(file.warnings).toEqual([]);
        expect(file.summary).toEqual({ errors: 0, warnings: 0 });
      }
      const alpha = report.files[0];
      expect(alpha).toMatchObject({
        name: 'alpha',
        status: 'testnet',
        network: 'eip155:2368',
        base_url: 'https://seller.example.com',
      });
      const beta = report.files[1];
      expect(beta).toMatchObject({
        name: 'beta',
        status: 'live',
        network: 'eip155:2366',
        base_url: 'https://seller.example.com',
      });
      expect(report.catalogFindings).toEqual([]);
      expect(report.summary).toEqual({
        filesTotal: 4,
        filesPass: 4,
        filesFail: 0,
        errors: 0,
        warnings: 0,
        catalogFindings: 0,
        catalogErrors: 0,
        catalogWarnings: 0,
        verdict: 'pass',
      });
    }));

  test('draft manifest without base_url reports base_url null and still passes', () =>
    withTempCatalog((dir) => {
      const draft = validManifest('draft-one', { status: 'draft' });
      delete draft.base_url;
      writeFiles(dir, { 'draft-one/service.yaml': draft });
      const report = checkCatalog({ directory: dir });
      expect(report.summary.verdict).toBe('pass');
      expect(report.files[0].base_url).toBeNull();
      expect(report.files[0].status).toBe('draft');
    }));

  test('skips .git and node_modules directories', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'ok/service.yaml': validManifest('ok'),
        '.git/service.yaml': 'not: [valid',
        'node_modules/pkg/service.yaml': 'not: [valid',
      });
      expect(CATALOG_SKIPPED_DIRECTORIES).toEqual(['.git', 'node_modules']);
      const report = checkCatalog({ directory: dir });
      expect(report.files.map((file) => file.file)).toEqual(['ok/service.yaml']);
      expect(report.summary.verdict).toBe('pass');
    }));

  test('sorting and output are stable regardless of creation order and across repeated calls', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'c/service.yaml': validManifest('c'),
        'a/service.yaml': validManifest('a'),
        'b/inner/service.yaml': validManifest('inner'),
        'b/service.yaml': validManifest('b'),
      });
      const first = formatCatalogJsonReport(checkCatalog({ directory: dir }));
      const second = formatCatalogJsonReport(checkCatalog({ directory: dir }));
      expect(first).toBe(second);
      const parsed = JSON.parse(first) as CatalogReport;
      expect(parsed.files.map((file) => file.file)).toEqual([
        'a/service.yaml',
        'b/inner/service.yaml',
        'b/service.yaml',
        'c/service.yaml',
      ]);
      expect(parsed.summary.catalogFindings).toBe(0);
    }));

  test('accepts a trailing slash on the directory argument', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, { 'a/service.yaml': validManifest('a') });
      const report = checkCatalog({ directory: `${dir}/` });
      expect(report.files.map((file) => file.file)).toEqual(['a/service.yaml']);
      expect(report.target.directory).toBe(`${dir}/`);
    }));
});

describe('check-catalog mixed results and catalog-level findings', () => {
  test('mixed pass/fail/warn: invalid manifest fails, mismatched directory name warns, verdict fail', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': validManifest('alpha'),
        'beta/service.yaml': invalidManifest('beta'),
        'gamma/service.yaml': validManifest('delta'),
      });
      const report = checkCatalog({ directory: dir });
      expect(report.files.map((file) => file.file)).toEqual([
        'alpha/service.yaml',
        'beta/service.yaml',
        'gamma/service.yaml',
      ]);
      expect(report.files[0].ok).toBe(true);
      expect(report.files[1].ok).toBe(false);
      expect(report.files[1].errors.map((entry) => entry.code)).toContain('MF-REQUIRED');
      expect(report.files[1].errors.map((entry) => entry.code)).toContain('MF-VALUE');
      expect(report.files[1].base_url).toBeNull();
      expect(report.files[2].ok).toBe(true);

      expect(report.catalogFindings).toEqual([
        {
          code: 'CATALOG-NAME-PATH-MISMATCH',
          severity: 'warning',
          name: 'delta',
          files: ['gamma/service.yaml'],
          message: expect.stringContaining('gamma'),
        },
      ]);
      expect(report.summary.filesTotal).toBe(3);
      expect(report.summary.filesPass).toBe(2);
      expect(report.summary.filesFail).toBe(1);
      expect(report.summary.errors).toBe(report.files[1].errors.length);
      expect(report.summary.warnings).toBe(0);
      expect(report.summary.catalogFindings).toBe(1);
      expect(report.summary.catalogErrors).toBe(0);
      expect(report.summary.catalogWarnings).toBe(1);
      expect(report.summary.verdict).toBe('fail');
    }));

  test('duplicate name is a catalog-level error listing every involved file in sorted order', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'dup/service.yaml': validManifest('dup'),
        'nested/dup/service.yaml': validManifest('dup'),
        'other/dup.service.yaml': validManifest('dup'),
        'unique/service.yaml': validManifest('unique'),
      });
      const report = checkCatalog({ directory: dir });
      expect(report.files.every((file) => file.ok)).toBe(true);
      const duplicate = report.catalogFindings.find((f) => f.code === 'CATALOG-DUPLICATE-NAME');
      expect(duplicate).toBeDefined();
      expect(duplicate?.severity).toBe('error');
      expect(duplicate?.name).toBe('dup');
      expect(duplicate?.files).toEqual([
        'dup/service.yaml',
        'nested/dup/service.yaml',
        'other/dup.service.yaml',
      ]);
      expect(duplicate?.message).toContain('dup/service.yaml');
      // other/dup.service.yaml has parent "other" != "dup" — the only mismatch finding.
      expect(
        report.catalogFindings.filter((f) => f.code === 'CATALOG-NAME-PATH-MISMATCH').map((f) => f.files),
      ).toEqual([['other/dup.service.yaml']]);
      expect(report.summary.catalogErrors).toBe(1);
      expect(report.summary.catalogWarnings).toBe(1);
      expect(report.summary.verdict).toBe('fail');
    }));

  test('multiple duplicate names are reported once each in sorted name order', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'zeta/service.yaml': validManifest('zeta'),
        'z2/zeta/service.yaml': validManifest('zeta'),
        'alpha/service.yaml': validManifest('alpha'),
        'a2/alpha/service.yaml': validManifest('alpha'),
      });
      const report = checkCatalog({ directory: dir });
      expect(report.catalogFindings.map((f) => `${f.code}:${f.name}`)).toEqual([
        'CATALOG-DUPLICATE-NAME:alpha',
        'CATALOG-DUPLICATE-NAME:zeta',
      ]);
      expect(report.catalogFindings[0].files).toEqual(['a2/alpha/service.yaml', 'alpha/service.yaml']);
      expect(report.summary.catalogErrors).toBe(2);
      expect(report.summary.verdict).toBe('fail');
    }));

  test('duplicate name is detected even when one of the manifests is otherwise invalid', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'shared/good.service.yaml': validManifest('shared'),
        'shared/bad.service.yaml': invalidManifest('shared'),
      });
      const report = checkCatalog({ directory: dir });
      expect(report.summary.filesFail).toBe(1);
      expect(report.catalogFindings.map((f) => f.code)).toEqual(['CATALOG-DUPLICATE-NAME']);
      expect(report.catalogFindings[0].files).toEqual(['shared/bad.service.yaml', 'shared/good.service.yaml']);
      expect(report.summary.verdict).toBe('fail');
    }));

  test('name/path mismatch alone is warning-only: verdict pass, catalogWarnings 1', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, { 'actual-dir/service.yaml': validManifest('actual-name') });
      const report = checkCatalog({ directory: dir, failOnWarn: true });
      expect(report.summary.verdict).toBe('pass');
      expect(report.summary.filesFail).toBe(0);
      expect(report.summary.catalogWarnings).toBe(1);
      expect(report.summary.catalogErrors).toBe(0);
      expect(report.catalogFindings[0]).toMatchObject({
        code: 'CATALOG-NAME-PATH-MISMATCH',
        severity: 'warning',
        name: 'actual-name',
        files: ['actual-dir/service.yaml'],
      });
      expect(report.options.failOnWarn).toBe(true);
    }));

  test('root-level service.yaml has no parent directory, so no path/name mismatch warning', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, { 'service.yaml': validManifest('anything') });
      const report = checkCatalog({ directory: dir });
      expect(report.catalogFindings).toEqual([]);
      expect(report.summary.catalogWarnings).toBe(0);
    }));
});

describe('check-catalog malformed manifests and operational errors', () => {
  test('malformed YAML, malformed JSON and empty manifest files are reported as MF-PARSE', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'yaml-broken/service.yaml': 'schema: 1\nname: [unclosed\n',
        'json-broken/service.yaml': '{ "schema": 1, "name": ',
        'empty/service.yaml': '   \n',
      });
      const report = checkCatalog({ directory: dir });
      expect(report.files.map((file) => file.file)).toEqual([
        'empty/service.yaml',
        'json-broken/service.yaml',
        'yaml-broken/service.yaml',
      ]);
      for (const file of report.files) {
        expect(file.ok).toBe(false);
        expect(file.name).toBeNull();
        expect(file.status).toBeNull();
        expect(file.network).toBeNull();
        expect(file.base_url).toBeNull();
        expect(file.errors[0].code).toBe('MF-PARSE');
        expect(file.errors[0].path).toBe('$');
      }
      expect(report.summary.filesFail).toBe(3);
      expect(report.summary.catalogFindings).toBe(0);
    }));

  test('non-mapping root and conditional schema errors flow through the existing manifest rules', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'list-root/service.yaml': '- just\n- a\n- list\n',
        'conditional/service.yaml': validManifest('conditional', {
          status: 'live',
          network: 'eip155:2368',
        }),
      });
      const report = checkCatalog({ directory: dir });
      const listRoot = report.files.find((file) => file.file === 'list-root/service.yaml');
      expect(listRoot?.errors[0]).toMatchObject({ code: 'MF-TYPE', path: '$' });
      const conditional = report.files.find((file) => file.file === 'conditional/service.yaml');
      const conditionalError = conditional?.errors.find((entry) => entry.code === 'MF-CONDITIONAL');
      expect(conditionalError).toMatchObject({ path: '$.network' });
      expect(report.summary.verdict).toBe('fail');
    }));

  test('missing directory, non-directory target and empty catalog throw structured operational errors', () =>
    withTempCatalog((dir) => {
      expectOperationalError(
        () => checkCatalog({ directory: join(dir, 'does-not-exist') }),
        'DIRECTORY_NOT_FOUND',
      );
      expectOperationalError(
        () => checkCatalog({ directory: join(ROOT, 'examples', 'service.yaml') }),
        'NOT_A_DIRECTORY',
      );
      const empty = join(dir, 'empty');
      mkdirSync(empty);
      expectOperationalError(() => checkCatalog({ directory: empty }), 'CATALOG_EMPTY');
      // Unrelated YAML files do not count as manifests.
      writeFiles(empty, {
        'other.yaml': 'a: 1\n',
        'config.yml': 'b: 2\n',
        'readme.md': '# hi\n',
      });
      expectOperationalError(() => checkCatalog({ directory: empty }), 'CATALOG_EMPTY');
    }));

  test('an empty directory path throws DIRECTORY_NOT_FOUND', () => {
    expectOperationalError(() => checkCatalog({ directory: '' }), 'DIRECTORY_NOT_FOUND');
  });

  test('examples/ directory (single root service.yaml) validates and passes', () => {
    const report = checkCatalog({ directory: 'examples' });
    expect(report.summary).toMatchObject({
      filesTotal: 1,
      filesPass: 1,
      filesFail: 0,
      catalogFindings: 0,
      verdict: 'pass',
    });
    expect(report.files[0].file).toBe('service.yaml');
    expect(report.files[0].name).toBe('mock-weather');
    expect(report.files[0].base_url).toBe('https://weather.example.com');
  });
});

describe('check-catalog human and JSON report formatting', () => {
  test('JSON report is deterministic, has no timestamp and contains the documented keys', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': validManifest('alpha'),
        'beta/service.yaml': invalidManifest('beta'),
        'gamma/service.yaml': validManifest('delta'),
      });
      const report = checkCatalog({ directory: dir });
      const json = formatCatalogJsonReport(report);
      expect(json).toBe(JSON.stringify(report, null, 2));
      const parsed = JSON.parse(json);
      expect(Object.keys(parsed)).toEqual([
        'reportVersion',
        'tool',
        'target',
        'scope',
        'options',
        'files',
        'catalogFindings',
        'summary',
      ]);
      expect(parsed.tool).toEqual({ name: 'x402-doctor', version: '0.1.0' });
      expect(parsed.files[1]).toMatchObject({
        file: 'beta/service.yaml',
        ok: false,
        name: 'beta',
        status: 'testnet',
        network: 'eip155:2368',
        base_url: null,
      });
      expect(parsed.files[1].summary.errors).toBe(parsed.files[1].errors.length);
      expect(Object.keys(parsed.summary)).toEqual([
        'filesTotal',
        'filesPass',
        'filesFail',
        'errors',
        'warnings',
        'catalogFindings',
        'catalogErrors',
        'catalogWarnings',
        'verdict',
      ]);
      expect(parsed.summary.verdict).toBe('fail');
    }));

  test('human report shows title, directory, per-file status, issue details, catalog findings and scope', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': validManifest('alpha'),
        'beta/service.yaml': invalidManifest('beta'),
        'gamma/service.yaml': validManifest('delta'),
      });
      const report = checkCatalog({ directory: dir });
      const human = formatCatalogHumanReport(report);
      expect(human).toContain('x402-doctor v0.1.0 — service.yaml 目录批量校验');
      expect(human).toContain(`目录      : ${dir}`);
      expect(human).toContain('结论      : FAIL — 3 个 manifest（2 pass / 1 fail）');
      expect(human).toContain('[PASS] alpha/service.yaml');
      expect(human).toContain('[FAIL] beta/service.yaml');
      expect(human).toContain('[PASS] gamma/service.yaml');
      expect(human).toContain('base_url=https://seller.example.com');
      expect(human).toContain('[ERROR] MF-REQUIRED $.description');
      expect(human).toContain('[ERROR] MF-VALUE $.schema');
      expect(human).toContain('目录级问题');
      expect(human).toContain('[WARN] CATALOG-NAME-PATH-MISMATCH');
      expect(human).toContain('filesTotal=3 filesPass=2 filesFail=1');
      expect(human).toContain('verdict=fail');
      expect(human).toContain('--fail-on-warn');
      expect(human).toContain('不发任何网络请求');
      expect(human).toContain('不验证链上结算');
      expect(human.endsWith('\n')).toBe(true);
    }));

  test('human report indicates warnings when present and lists duplicate names', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'dup/service.yaml': validManifest('dup'),
        'nested/dup/service.yaml': validManifest('dup'),
      });
      const human = formatCatalogHumanReport(checkCatalog({ directory: dir }));
      expect(human).toContain('[ERROR] CATALOG-DUPLICATE-NAME');
      expect(human).toContain('dup/service.yaml, nested/dup/service.yaml');
      expect(human).toContain('catalogErrors=1');
    }));

  test('human report truncates long issue lists per file while JSON keeps every issue', () =>
    withTempCatalog((dir) => {
      const noisy = validManifest('noisy');
      for (let i = 0; i < 25; i += 1) noisy[`extra_${i}`] = true;
      writeFiles(dir, { 'noisy/service.yaml': noisy });
      const report = checkCatalog({ directory: dir });
      expect(report.files[0].errors.length).toBe(25);
      const human = formatCatalogHumanReport(report);
      expect(human).toContain('… 还有 5 条 error');
      const errorLines = human.split('\n').filter((line) => line.startsWith('      [ERROR] '));
      expect(errorLines.length).toBe(20);
      expect(formatCatalogJsonReport(report)).toContain('extra_24');
    }));
});

describe('check-catalog SARIF 2.1.0', () => {
  test('SARIF rule metadata covers all MF-* codes and catalog rules', () => {
    const manifestIds = MANIFEST_SARIF_RULES.map((rule) => rule.id);
    expect(manifestIds).toEqual([
      'MF-PARSE',
      'MF-TYPE',
      'MF-REQUIRED',
      'MF-VALUE',
      'MF-CONDITIONAL',
      'MF-UNKNOWN-KEY',
    ]);
    expect(CATALOG_SARIF_RULES.map((rule) => rule.id)).toEqual([
      'CATALOG-DUPLICATE-NAME',
      'CATALOG-NAME-PATH-MISMATCH',
    ]);
    expect(CATALOG_SARIF_RULES[0].defaultConfiguration.level).toBe('error');
    expect(CATALOG_SARIF_RULES[1].defaultConfiguration.level).toBe('warning');
  });

  test('all-pass catalog produces an empty SARIF result list with automation details', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': validManifest('alpha'),
        'beta/service.yaml': validManifest('beta'),
      });
      const log = buildCatalogSarif(checkCatalog({ directory: dir }));
      expect(log.$schema).toBe(SARIF_SCHEMA_URL);
      expect(log.version).toBe('2.1.0');
      expect(log.runs).toHaveLength(1);
      const run = log.runs[0];
      expect(run.tool.driver.name).toBe('x402-doctor');
      expect(run.tool.driver.version).toBe('0.1.0');
      expect(run.tool.driver.informationUri).toBe(SARIF_INFORMATION_URI);
      expect(run.tool.driver.rules).toEqual([]);
      expect(run.automationDetails).toEqual({ id: 'x402-doctor/check-catalog' });
      expect(run.results).toEqual([]);
      expect(run.artifacts).toBeUndefined();
    }));

  test('SARIF maps manifest errors, catalog duplicate and mismatch to results with relative URIs', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': validManifest('alpha'),
        'beta/service.yaml': invalidManifest('beta'),
        'dup/service.yaml': validManifest('dup'),
        'nested/dup/service.yaml': validManifest('dup'),
        'gamma/service.yaml': validManifest('delta'),
      });
      const report = checkCatalog({ directory: dir });
      const log = buildCatalogSarif(report);
      const run = log.runs[0];
      const ruleIds = run.tool.driver.rules.map((rule) => rule.id);
      expect(ruleIds).toEqual([
        'MF-REQUIRED',
        'MF-VALUE',
        'CATALOG-DUPLICATE-NAME',
        'CATALOG-NAME-PATH-MISMATCH',
      ]);
      for (const rule of run.tool.driver.rules) {
        expect(rule.name).toBe(rule.id);
        expect(rule.helpUri).toBe(SARIF_INFORMATION_URI + '/blob/main/README.md');
        expect(rule.shortDescription.text.length).toBeGreaterThan(0);
        expect(rule.fullDescription.text.length).toBeGreaterThan(0);
      }

      // Beta: 1 MF-REQUIRED error + 1 MF-VALUE error.
      // Alpha passes (no result).
      const betaResults = run.results.filter(
        (result) => result.locations[0].physicalLocation.artifactLocation.uri === 'beta/service.yaml',
      );
      expect(betaResults.map((result) => result.ruleId).sort()).toEqual(['MF-REQUIRED', 'MF-VALUE']);
      for (const result of betaResults) {
        expect(result.level).toBe('error');
        expect(result.ruleIndex).toBe(ruleIds.indexOf(result.ruleId));
        expect(result.locations[0].physicalLocation.region.startLine).toBe(1);
        expect(result.locations[0].physicalLocation.artifactLocation.uri).toBe('beta/service.yaml');
        expect(result.message.text).toContain('[beta/service.yaml]');
        expect(result.properties.manifestFile).toBe('beta/service.yaml');
        expect(result.properties.name).toBe('beta');
        expect(result.properties.status).toBe('error');
        expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toMatch(/^0x[0-9a-f]{32}$/);
      }
      expect(betaResults.find((r) => r.ruleId === 'MF-REQUIRED')?.properties.path).toBe('$.description');

      // Duplicate name: one error-level result pointing at the first involved file.
      const duplicateResults = run.results.filter((r) => r.ruleId === 'CATALOG-DUPLICATE-NAME');
      expect(duplicateResults).toHaveLength(1);
      expect(duplicateResults[0].level).toBe('error');
      expect(duplicateResults[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
        'dup/service.yaml',
      );
      expect(duplicateResults[0].properties.files).toEqual([
        'dup/service.yaml',
        'nested/dup/service.yaml',
      ]);
      expect(duplicateResults[0].message.text).toContain('nested/dup/service.yaml');

      // Name/path mismatch: warning level.
      const mismatchResults = run.results.filter((r) => r.ruleId === 'CATALOG-NAME-PATH-MISMATCH');
      expect(mismatchResults).toHaveLength(1);
      expect(mismatchResults[0].level).toBe('warning');
      expect(mismatchResults[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
        'gamma/service.yaml',
      );
      const mismatchRule =
        run.tool.driver.rules[mismatchResults[0].ruleIndex ?? -1];
      expect(mismatchRule.defaultConfiguration.level).toBe('warning');
      expect(mismatchRule.properties.heuristic).toBe(true);

      // Relative URIs only; no absolute temp paths leak into the SARIF.
      const serialized = formatSarifLog(log);
      expect(serialized).not.toContain(dir);
      expect(serialized).not.toContain('file:///');
      expect(run.artifacts?.map((artifact) => artifact.location.uri)).toEqual([
        'beta/service.yaml',
        'dup/service.yaml',
        'gamma/service.yaml',
      ]);
    }));

  test('manifest warnings map to SARIF level "warning" and stay out of verdict fail', () => {
    const base = checkCatalog({ directory: join(ROOT, 'examples') });
    const synthetic: CatalogReport = {
      ...base,
      files: [
        {
          ...base.files[0],
          warnings: [{ code: 'MF-VALUE', path: '$.base_url', message: 'synthetic warning' }],
          summary: { errors: 0, warnings: 1 },
        },
      ],
      summary: { ...base.summary, warnings: 1 },
    };
    const log = buildCatalogSarif(synthetic);
    const run = log.runs[0];
    expect(run.results).toHaveLength(1);
    expect(run.results[0]).toMatchObject({
      ruleId: 'MF-VALUE',
      level: 'warning',
      properties: { status: 'warning', path: '$.base_url' },
    });
    expect(run.results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('service.yaml');
    expect(run.tool.driver.rules[0].defaultConfiguration.level).toBe('error');
  });

  test('SARIF output and fingerprints are stable across repeated runs', () =>
    withTempCatalog((dir) => {
      writeFiles(dir, { 'beta/service.yaml': invalidManifest('beta') });
      const first = formatSarifLog(buildCatalogSarif(checkCatalog({ directory: dir })));
      const second = formatSarifLog(buildCatalogSarif(checkCatalog({ directory: dir })));
      expect(first).toBe(second);
      expect(JSON.parse(first).version).toBe('2.1.0');
    }));
});

describe('CLI check-catalog', () => {
  test('passing catalog exits 0 in human, JSON and SARIF formats', () =>
    withTempCatalog(async (dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': validManifest('alpha'),
        'beta/service.yaml': validManifest('beta'),
      });
      const human = await runCli(['check-catalog', dir]);
      expect(human.exitCode).toBe(0);
      expect(human.stderr).toBe('');
      expect(human.stdout).toContain('结论      : PASS — 2 个 manifest（2 pass / 0 fail）');
      expect(human.stdout).toContain('[PASS] alpha/service.yaml');

      const json = await runCli(['check-catalog', dir, '--format', 'json']);
      expect(json.exitCode).toBe(0);
      const parsed = JSON.parse(json.stdout);
      expect(parsed.summary).toMatchObject({ filesTotal: 2, filesPass: 2, verdict: 'pass' });
      expect(parsed.files.map((file: any) => file.file)).toEqual([
        'alpha/service.yaml',
        'beta/service.yaml',
      ]);

      const sarif = await runCli(['check-catalog', dir, '--format', 'sarif']);
      expect(sarif.exitCode).toBe(0);
      const sarifLog = JSON.parse(sarif.stdout);
      expect(sarifLog.version).toBe('2.1.0');
      expect(sarifLog.runs[0].results).toEqual([]);
    }));

  test('failing manifest and duplicate name exit 1 with the expected details', () =>
    withTempCatalog(async (dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': invalidManifest('alpha'),
        'dup/service.yaml': validManifest('dup'),
        'nested/dup/service.yaml': validManifest('dup'),
      });
      const human = await runCli(['check-catalog', dir]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain('结论      : FAIL');
      expect(human.stdout).toContain('[ERROR] CATALOG-DUPLICATE-NAME');

      const json = await runCli(['check-catalog', dir, '--format', 'json']);
      expect(json.exitCode).toBe(1);
      const parsed = JSON.parse(json.stdout);
      expect(parsed.summary.verdict).toBe('fail');
      expect(parsed.summary.filesFail).toBe(1);
      expect(parsed.summary.catalogErrors).toBe(1);

      const sarif = await runCli(['check-catalog', dir, '--format', 'sarif']);
      expect(sarif.exitCode).toBe(1);
      const sarifLog = JSON.parse(sarif.stdout);
      expect(sarifLog.runs[0].results.length).toBeGreaterThanOrEqual(3);
      expect(sarifLog.runs[0].results.map((r: any) => r.ruleId)).toContain('CATALOG-DUPLICATE-NAME');
    }));

  test('warning-only catalog exits 0 by default and 1 with --fail-on-warn', () =>
    withTempCatalog(async (dir) => {
      writeFiles(dir, { 'actual-dir/service.yaml': validManifest('actual-name') });
      const normal = await runCli(['check-catalog', dir]);
      expect(normal.exitCode).toBe(0);
      expect(normal.stdout).toContain('结论      : PASS');
      expect(normal.stdout).toContain('[WARN] CATALOG-NAME-PATH-MISMATCH');

      const strict = await runCli(['check-catalog', dir, '--fail-on-warn']);
      expect(strict.exitCode).toBe(1);
      expect(strict.stdout).toContain('结论      : PASS');
      expect(strict.stdout).toContain('[WARN] CATALOG-NAME-PATH-MISMATCH');

      const strictJson = await runCli(['check-catalog', dir, '--format', 'json', '--fail-on-warn']);
      expect(strictJson.exitCode).toBe(1);
      expect(JSON.parse(strictJson.stdout).options.failOnWarn).toBe(true);
    }));

  test('--out writes the report to a file instead of stdout for json, human and sarif', () =>
    withTempCatalog(async (dir) => {
      writeFiles(dir, {
        'alpha/service.yaml': validManifest('alpha'),
        'beta/service.yaml': invalidManifest('beta'),
      });
      const outDir = join(dir, 'out');
      mkdirSync(outDir);

      const jsonOut = join(outDir, 'report.json');
      const jsonRun = await runCli(['check-catalog', dir, '--format', 'json', '--out', jsonOut]);
      expect(jsonRun.exitCode).toBe(1);
      expect(jsonRun.stdout).toBe('');
      expect(jsonRun.stderr).toBe('');
      const written = readFileSync(jsonOut, 'utf8');
      expect(written.endsWith('\n')).toBe(true);
      expect(JSON.parse(written).summary.filesFail).toBe(1);

      const humanOut = join(outDir, 'report.txt');
      const humanRun = await runCli(['check-catalog', dir, '--out', humanOut]);
      expect(humanRun.exitCode).toBe(1);
      expect(humanRun.stdout).toBe('');
      expect(readFileSync(humanOut, 'utf8')).toContain('service.yaml 目录批量校验');

      const sarifOut = join(outDir, 'report.sarif');
      const sarifRun = await runCli([
        'check-catalog',
        dir,
        '--format',
        'sarif',
        '--out',
        sarifOut,
      ]);
      expect(sarifRun.exitCode).toBe(1);
      expect(sarifRun.stdout).toBe('');
      expect(JSON.parse(readFileSync(sarifOut, 'utf8')).version).toBe('2.1.0');
    }));

  test('--out to an unwritable path exits 2 with OUTPUT_WRITE_FAILED in JSON mode', () =>
    withTempCatalog(async (dir) => {
      writeFiles(dir, { 'alpha/service.yaml': validManifest('alpha') });
      const result = await runCli([
        'check-catalog',
        dir,
        '--format',
        'json',
        '--out',
        join(dir, 'missing-parent', 'report.json'),
      ]);
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');
      expect(result.stderr).toBe('');
      expect(
        readFileSync(join(ROOT, 'examples', 'service.yaml'), 'utf8').length,
      ).toBeGreaterThan(0);
    }));

  test('missing directory, non-directory and empty catalog exit 2 with structured errors', () =>
    withTempCatalog(async (dir) => {
      const missing = join(dir, 'missing');
      const missingJson = await runCli(['check-catalog', missing, '--format', 'json']);
      expect(missingJson.exitCode).toBe(2);
      expect(JSON.parse(missingJson.stdout)).toEqual({
        error: {
          code: 'DIRECTORY_NOT_FOUND',
          message: expect.stringContaining(missing),
        },
      });

      const missingHuman = await runCli(['check-catalog', missing]);
      expect(missingHuman.exitCode).toBe(2);
      expect(missingHuman.stdout).toBe('');
      expect(missingHuman.stderr).toContain('error [DIRECTORY_NOT_FOUND]');

      const missingSarif = await runCli(['check-catalog', missing, '--format', 'sarif']);
      expect(missingSarif.exitCode).toBe(2);
      expect(JSON.parse(missingSarif.stdout).error.code).toBe('DIRECTORY_NOT_FOUND');

      const notDir = await runCli(['check-catalog', 'examples/service.yaml', '--format', 'json']);
      expect(notDir.exitCode).toBe(2);
      expect(JSON.parse(notDir.stdout).error.code).toBe('NOT_A_DIRECTORY');

      const emptyDir = join(dir, 'empty');
      mkdirSync(emptyDir);
      const empty = await runCli(['check-catalog', emptyDir, '--format', 'json']);
      expect(empty.exitCode).toBe(2);
      expect(JSON.parse(empty.stdout).error.code).toBe('CATALOG_EMPTY');
    }));

  test('usage errors exit 2 with a message on stderr', async () => {
    const cases: string[][] = [
      ['check-catalog'],
      ['check-catalog', 'a', 'b'],
      ['check-catalog', 'examples', '--format', 'xml'],
      ['check-catalog', 'examples', '--bogus'],
      ['check-catalog', 'examples', '--out'],
    ];
    for (const args of cases) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('error');
      expect(result.stdout).toBe('');
    }
  });

  test('help text documents check-catalog options and catalog-level findings', async () => {
    const sub = await runCli(['check-catalog', '--help']);
    expect(sub.exitCode).toBe(0);
    expect(sub.stderr).toBe('');
    expect(sub.stdout).toContain('x402-doctor check-catalog <dir> [options]');
    expect(sub.stdout).toContain('--format human|json|sarif');
    expect(sub.stdout).toContain('--out <file>');
    expect(sub.stdout).toContain('--fail-on-warn');
    expect(sub.stdout).toContain('CATALOG-DUPLICATE-NAME');
    expect(sub.stdout).toContain('CATALOG-NAME-PATH-MISMATCH');
    expect(sub.stdout).toContain('Exit codes:');
    expect(sub.stdout).toContain('no network requests');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('x402-doctor check-catalog <dir>');
    expect(top.stdout).toContain('CHECK-CATALOG OPTIONS');
    expect(top.stdout).toContain('check-catalog/rules are offline');
  });
});
