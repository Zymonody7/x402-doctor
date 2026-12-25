import { test, expect, describe } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  MAX_HUMAN_COMPARISON_ITEMS,
  catalogFindingKey,
  checkCatalog,
  collectCatalogIssues,
  compareCatalogIssues,
  computeCatalogComparison,
  formatCatalogHumanReport,
  formatCatalogJsonReport,
  loadBaselineReport,
  manifestIssueKey,
  type CatalogComparisonItem,
  type CatalogReport,
} from '../src/check-catalog.ts';
import { DoctorOperationalError } from '../src/errors.ts';
import {
  SARIF_FINGERPRINT_KEY,
  buildCatalogSarif,
  formatSarifLog,
} from '../src/sarif.ts';
import { MOCK_PAY_TO } from './helpers.ts';

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runCli(args: string[], timeoutMs = 15_000): Promise<CliResult> {
  const root = join(import.meta.dir, '..');
  const proc = Bun.spawn([process.execPath, 'src/cli.ts', ...args], {
    cwd: root,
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

/** Temp workspace with an empty `root` directory (catalog/ and baseline files live under it). */
function withTempWorkspace<T>(fn: (root: string) => T | Promise<T>): Promise<T> | T {
  const root = mkdtempSync(join(tmpdir(), 'x402-doctor-baseline-'));
  const cleanup = (value: T | Promise<T>): T | Promise<T> => {
    if (value instanceof Promise) {
      return value.finally(() => rmSync(root, { recursive: true, force: true }));
    }
    rmSync(root, { recursive: true, force: true });
    return value;
  };
  try {
    return cleanup(fn(root));
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function writeFiles(dir: string, files: Record<string, Record<string, any> | string>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(dir, ...relativePath.split('/'));
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  }
}

/**
 * Base fixture (5 files):
 *   alpha/service.yaml        valid (pass)
 *   beta/service.yaml         invalid: MF-REQUIRED $.description + MF-VALUE $.schema
 *   delta/service.yaml        valid name "gamma" -> CATALOG-NAME-PATH-MISMATCH warning
 *   dup/service.yaml          valid name "dup" -> CATALOG-DUPLICATE-NAME error
 *   nested/dup/service.yaml   valid name "dup"
 * Current issues: 2 manifest errors + 1 catalog error + 1 catalog warning = 4.
 */
function writeBaseFixture(catalogDir: string): void {
  writeFiles(catalogDir, {
    'alpha/service.yaml': validManifest('alpha'),
    'beta/service.yaml': invalidManifest('beta'),
    'delta/service.yaml': validManifest('gamma'),
    'dup/service.yaml': validManifest('dup'),
    'nested/dup/service.yaml': validManifest('dup'),
  });
}

/** Base fixture plus one new invalid manifest and one new mismatch warning; beta fixed. */
function writeChangedFixture(catalogDir: string): void {
  writeFiles(catalogDir, {
    'alpha/service.yaml': validManifest('alpha'),
    'beta/service.yaml': validManifest('beta'), // fixed (was invalid)
    'delta/service.yaml': validManifest('gamma'),
    'dup/service.yaml': validManifest('dup'),
    'nested/dup/service.yaml': validManifest('dup'),
    'epsilon/service.yaml': invalidManifest('epsilon'), // new 2 manifest errors
    'epsilon2/service.yaml': validManifest('other'), // new mismatch warning
  });
}

function issueFromKey(key: string, overrides: Partial<CatalogComparisonItem> = {}): CatalogComparisonItem {
  return {
    kind: 'manifest-error',
    severity: 'error',
    code: 'MF-VALUE',
    file: 'x/service.yaml',
    files: ['x/service.yaml'],
    path: '$.schema',
    name: 'x',
    message: 'msg',
    key,
    ...overrides,
  };
}

describe('catalog baseline keys and multiset comparison (unit)', () => {
  test('manifest keys depend only on severity + relative file + code + JSONPath, not message or location', () => {
    const a = manifestIssueKey('error', 'beta/service.yaml', 'MF-REQUIRED', '$.description');
    const b = manifestIssueKey('error', 'beta/service.yaml', 'MF-REQUIRED', '$.description');
    expect(a).toBe(b);
    expect(a).toContain('beta/service.yaml');
    expect(a).toContain('MF-REQUIRED');
    expect(a).toContain('$.description');
    expect(manifestIssueKey('warning', 'beta/service.yaml', 'MF-REQUIRED', '$.description')).not.toBe(a);
    expect(manifestIssueKey('error', 'other/service.yaml', 'MF-REQUIRED', '$.description')).not.toBe(a);
    expect(manifestIssueKey('error', 'beta/service.yaml', 'MF-VALUE', '$.description')).not.toBe(a);
    expect(manifestIssueKey('error', 'beta/service.yaml', 'MF-REQUIRED', '$.schema')).not.toBe(a);
    expect(a).not.toContain('description is required');
  });

  test('catalog finding keys normalize involved files order and ignore message', () => {
    const a = catalogFindingKey('error', 'CATALOG-DUPLICATE-NAME', 'dup', [
      'nested/dup/service.yaml',
      'dup/service.yaml',
    ]);
    const b = catalogFindingKey('error', 'CATALOG-DUPLICATE-NAME', 'dup', [
      'dup/service.yaml',
      'nested/dup/service.yaml',
    ]);
    expect(a).toBe(b);
    expect(catalogFindingKey('warning', 'CATALOG-DUPLICATE-NAME', 'dup', ['a', 'b'])).not.toBe(a);
    expect(catalogFindingKey('error', 'CATALOG-NAME-PATH-MISMATCH', 'dup', ['a', 'b'])).not.toBe(a);
    expect(catalogFindingKey('error', 'CATALOG-DUPLICATE-NAME', 'other', ['a', 'b'])).not.toBe(a);
    expect(catalogFindingKey('error', 'CATALOG-DUPLICATE-NAME', 'dup', ['a', 'c'])).not.toBe(a);
    expect(catalogFindingKey('error', 'CATALOG-DUPLICATE-NAME', null, ['a', 'b'])).not.toBe(a);
  });

  test('multiset comparison: extra current occurrences are new, matching ones unchanged, leftovers fixed', () => {
    const keyA = manifestIssueKey('error', 'a/service.yaml', 'MF-VALUE', '$.schema');
    const keyB = manifestIssueKey('warning', 'b/service.yaml', 'MF-VALUE', '$.base_url');
    const baseline = [
      issueFromKey(keyA, { file: 'a/service.yaml', files: ['a/service.yaml'], message: 'baseline A' }),
      issueFromKey(keyB, {
        kind: 'manifest-warning',
        severity: 'warning',
        file: 'b/service.yaml',
        files: ['b/service.yaml'],
        path: '$.base_url',
        message: 'baseline B',
      }),
    ];
    const current = [
      issueFromKey(keyA, { file: 'a/service.yaml', files: ['a/service.yaml'], message: 'current A1' }),
      issueFromKey(keyA, { file: 'a/service.yaml', files: ['a/service.yaml'], message: 'current A2' }),
      issueFromKey(keyA, { file: 'a/service.yaml', files: ['a/service.yaml'], message: 'current A3' }),
    ];
    const comparison = compareCatalogIssues(current, baseline);
    // First A matches baseline A (message differs, key same) -> unchanged.
    expect(comparison.unchangedCount).toBe(1);
    expect(comparison.new.map((item) => item.message)).toEqual(['current A2', 'current A3']);
    expect(comparison.fixed.map((item) => item.message)).toEqual(['baseline B']);
    expect(comparison.newErrors).toBe(2);
    expect(comparison.newWarnings).toBe(0);
    expect(comparison.resolvedErrors).toBe(0);
    expect(comparison.resolvedWarnings).toBe(1);
  });

  test('multiset comparison counts duplicate baseline occurrences as fixed/resolved', () => {
    const keyA = manifestIssueKey('error', 'a/service.yaml', 'MF-VALUE', '$.schema');
    const keyB = catalogFindingKey('warning', 'CATALOG-NAME-PATH-MISMATCH', 'x', ['x/service.yaml']);
    const baseline = [
      issueFromKey(keyA),
      issueFromKey(keyA),
      issueFromKey(keyB, { kind: 'catalog-warning', severity: 'warning', path: null }),
      issueFromKey(keyB, { kind: 'catalog-warning', severity: 'warning', path: null }),
    ];
    const current = [issueFromKey(keyA)];
    const comparison = compareCatalogIssues(current, baseline);
    expect(comparison.unchangedCount).toBe(1);
    expect(comparison.new).toEqual([]);
    expect(comparison.fixed).toHaveLength(3);
    expect(comparison.newErrors).toBe(0);
    expect(comparison.newWarnings).toBe(0);
    expect(comparison.resolvedErrors).toBe(1);
    expect(comparison.resolvedWarnings).toBe(2);
  });

  test('empty baseline marks every current issue new; empty current marks every baseline issue fixed', () => {
    const key = manifestIssueKey('error', 'a/service.yaml', 'MF-VALUE', '$.schema');
    const item = issueFromKey(key);
    const allNew = compareCatalogIssues([item, item], []);
    expect(allNew.unchangedCount).toBe(0);
    expect(allNew.new).toHaveLength(2);
    expect(allNew.fixed).toEqual([]);
    const allFixed = compareCatalogIssues([], [item]);
    expect(allFixed.unchangedCount).toBe(0);
    expect(allFixed.new).toEqual([]);
    expect(allFixed.fixed).toHaveLength(1);
    expect(allFixed.resolvedErrors).toBe(1);
  });

  test('collectCatalogIssues emits issues in canonical report order with kind/severity', () => {
    withTempWorkspace((root) => {
      const catalogDir = join(root, 'catalog');
      writeBaseFixture(catalogDir);
      const report = checkCatalog({ directory: catalogDir });
      const items = collectCatalogIssues(report);
      expect(items.map((item) => `${item.kind}:${item.code}:${item.file}`)).toEqual([
        'manifest-error:MF-REQUIRED:beta/service.yaml',
        'manifest-error:MF-VALUE:beta/service.yaml',
        'catalog-error:CATALOG-DUPLICATE-NAME:dup/service.yaml',
        'catalog-warning:CATALOG-NAME-PATH-MISMATCH:delta/service.yaml',
      ]);
      expect(items[0]).toMatchObject({
        severity: 'error',
        path: '$.description',
        name: 'beta',
        files: ['beta/service.yaml'],
      });
      expect(items[2]).toMatchObject({
        path: null,
        name: 'dup',
        files: ['dup/service.yaml', 'nested/dup/service.yaml'],
      });
      // Same report compared against itself: everything is unchanged.
      const self = computeCatalogComparison(report, report);
      expect(self.new).toEqual([]);
      expect(self.fixed).toEqual([]);
      expect(self.unchangedCount).toBe(4);
    });
  });
});

describe('baseline validation and loading (unit)', () => {
  test('loadBaselineReport throws BASELINE_READ_FAILED for missing, empty, directory paths', () => {
    withTempWorkspace((root) => {
      expect(() => loadBaselineReport(join(root, 'missing.json'))).toThrow(DoctorOperationalError);
      try {
        loadBaselineReport(join(root, 'missing.json'));
      } catch (error) {
        expect((error as DoctorOperationalError).code).toBe('BASELINE_READ_FAILED');
        expect((error as DoctorOperationalError).message).toContain('missing.json');
      }
      for (const path of ['', '   ', root]) {
        try {
          loadBaselineReport(path);
          throw new Error('expected failure');
        } catch (error) {
          expect(error).toBeInstanceOf(DoctorOperationalError);
          expect((error as DoctorOperationalError).code).toBe('BASELINE_READ_FAILED');
        }
      }
    });
  });

  test('loadBaselineReport throws BASELINE_INVALID for malformed JSON and wrong structures', () => {
    withTempWorkspace((root) => {
      const validText = formatCatalogJsonReport(
        checkCatalog({ directory: join(import.meta.dir, '..', 'examples') }),
      );
      const valid = JSON.parse(validText);
      const cases: Array<{ name: string; text: string; reason: RegExp }> = [
        { name: 'bad json', text: '{"reportVersion": 1,', reason: /not valid JSON/ },
        { name: 'array root', text: '[]', reason: /top-level value must be a JSON object/ },
        { name: 'missing reportVersion', text: JSON.stringify({ ...valid, reportVersion: undefined }), reason: /reportVersion must be 1/ },
        { name: 'wrong reportVersion', text: JSON.stringify({ ...valid, reportVersion: 2 }), reason: /reportVersion must be 1/ },
        { name: 'missing files', text: JSON.stringify({ ...valid, files: undefined }), reason: /files must be an array/ },
        { name: 'missing summary', text: JSON.stringify({ ...valid, summary: undefined }), reason: /summary must be an object/ },
        { name: 'missing catalogFindings', text: JSON.stringify({ ...valid, catalogFindings: undefined }), reason: /catalogFindings must be an array/ },
        { name: 'bad summary verdict', text: JSON.stringify({ ...valid, summary: { ...valid.summary, verdict: 'maybe' } }), reason: /summary\.verdict/ },
        { name: 'bad summary count', text: JSON.stringify({ ...valid, summary: { ...valid.summary, errors: -1 } }), reason: /summary\.errors/ },
        {
          name: 'bad file entry',
          text: JSON.stringify({ ...valid, files: [{ ...valid.files[0], errors: 'nope' }] }),
          reason: /files\[0\]\.errors must be an array/,
        },
        {
          name: 'bad issue entry',
          text: JSON.stringify({
            ...valid,
            files: [{ ...valid.files[0], errors: [{ code: 'MF-VALUE' }] }],
          }),
          reason: /must have string code, path and message/,
        },
        {
          name: 'bad catalog finding',
          text: JSON.stringify({
            ...valid,
            catalogFindings: [{ code: 'X', severity: 'fatal', files: [], name: null, message: 'm' }],
          }),
          reason: /severity must be "error" or "warning"/,
        },
      ];
      for (const entry of cases) {
        const file = join(root, `${entry.name.replace(/\s+/g, '-')}.json`);
        writeFileSync(file, entry.text, 'utf8');
        try {
          loadBaselineReport(file);
          throw new Error(`expected BASELINE_INVALID for ${entry.name}`);
        } catch (error) {
          expect(error).toBeInstanceOf(DoctorOperationalError);
          expect((error as DoctorOperationalError).code).toBe('BASELINE_INVALID');
          expect((error as DoctorOperationalError).message).toMatch(entry.reason);
        }
      }
    });
  });

  test('checkCatalog(failOnNew) without baseline throws BASELINE_REQUIRED', () => {
    expect(() => checkCatalog({ directory: 'examples', failOnNew: true })).toThrow(DoctorOperationalError);
    try {
      checkCatalog({ directory: 'examples', failOnNew: true });
    } catch (error) {
      expect((error as DoctorOperationalError).code).toBe('BASELINE_REQUIRED');
    }
  });
});

describe('check-catalog --baseline CLI: identical catalog', () => {
  test('generating a baseline with --out and re-running produces no new/fixed and exit 0 with --fail-on-new', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      // Skip the unrelated folder name so only the fixture catalog is scanned.
      const baselineRun = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--out',
        baselinePath,
      ]);
      expect(baselineRun.exitCode).toBe(1);
      expect(baselineRun.stdout).toBe('');
      const baselineText = readFileSync(baselinePath, 'utf8');
      expect(baselineText.endsWith('\n')).toBe(true);
      const baselineJson = JSON.parse(baselineText);
      // A plain report keeps the v1 shape without baseline/comparison keys.
      expect(Object.keys(baselineJson)).toEqual([
        'reportVersion',
        'tool',
        'target',
        'scope',
        'options',
        'files',
        'catalogFindings',
        'summary',
      ]);
      expect(baselineJson.options).toEqual({ failOnWarn: false });
      expect(baselineJson.summary).toMatchObject({
        filesTotal: 5,
        filesFail: 1,
        errors: 2,
        warnings: 0,
        catalogFindings: 2,
        catalogErrors: 1,
        catalogWarnings: 1,
        verdict: 'fail',
      });

      const compared = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(compared.exitCode).toBe(0);
      expect(compared.stderr).toBe('');
      const parsed = JSON.parse(compared.stdout);
      expect(Object.keys(parsed)).toEqual([
        'reportVersion',
        'tool',
        'target',
        'scope',
        'options',
        'files',
        'catalogFindings',
        'summary',
        'baseline',
        'comparison',
      ]);
      expect(parsed.options).toEqual({ failOnWarn: false, failOnNew: true });
      expect(parsed.baseline).toEqual({ file: baselinePath, summary: baselineJson.summary });
      expect(Object.keys(parsed.comparison)).toEqual([
        'new',
        'fixed',
        'unchangedCount',
        'newErrors',
        'newWarnings',
        'resolvedErrors',
        'resolvedWarnings',
      ]);
      expect(parsed.comparison).toEqual({
        new: [],
        fixed: [],
        unchangedCount: 4,
        newErrors: 0,
        newWarnings: 0,
        resolvedErrors: 0,
        resolvedWarnings: 0,
      });
      // Full-report semantics (no --fail-on-new) remain exit 1 because verdict is fail.
      const fullSemantics = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
      ]);
      expect(fullSemantics.exitCode).toBe(1);
      expect(JSON.parse(fullSemantics.stdout).options).toEqual({
        failOnWarn: false,
        failOnNew: false,
      });
    }));

  test('comparison output is deterministic (no timestamps) and human report adds 基线对比 after 汇总', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');

      const first = await runCli(['check-catalog', catalogDir, '--format', 'json', '--baseline', baselinePath]);
      const second = await runCli(['check-catalog', catalogDir, '--format', 'json', '--baseline', baselinePath]);
      expect(first.stdout).toBe(second.stdout);
      expect(first.stdout).not.toContain('comparedAt');

      const human = await runCli(['check-catalog', catalogDir, '--baseline', baselinePath, '--fail-on-new']);
      expect(human.exitCode).toBe(0);
      expect(human.stdout).toContain('汇总      : filesTotal=5 filesPass=4 filesFail=1 errors=2 warnings=0');
      const summaryIndex = human.stdout.indexOf('汇总      :');
      const baselineIndex = human.stdout.indexOf('基线对比');
      const evidenceIndex = human.stdout.indexOf('校验依据:');
      expect(summaryIndex).toBeGreaterThan(-1);
      expect(baselineIndex).toBeGreaterThan(summaryIndex);
      expect(evidenceIndex).toBeGreaterThan(baselineIndex);
      expect(human.stdout).toContain(`基线文件  : ${baselinePath}`);
      expect(human.stdout).toContain(
        '基线汇总  : filesTotal=5 filesPass=4 filesFail=1 errors=2 warnings=0 catalogFindings=2 catalogErrors=1 catalogWarnings=1 verdict=fail',
      );
      expect(human.stdout).toContain(
        '对比计数  : new=0（error 0 / warning 0）· fixed=0（error 0 / warning 0）· unchanged=4',
      );
      expect(human.stdout).toContain('新增明细: 无');
      expect(human.stdout).toContain('已修复明细: 无');
      expect(human.stdout.endsWith('\n')).toBe(true);
    }));

  test('SARIF with baseline marks every result unchanged and records empty fixed summary in run properties', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');

      const withoutBaseline = await runCli(['check-catalog', catalogDir, '--format', 'sarif']);
      const withBaseline = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'sarif',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(withoutBaseline.exitCode).toBe(1);
      expect(withBaseline.exitCode).toBe(0); // --fail-on-new: no new issues, verdict is still fail
      const plainLog = JSON.parse(withoutBaseline.stdout);
      for (const result of plainLog.runs[0].results) {
        expect(result.baselineState).toBeUndefined();
      }
      expect(plainLog.runs[0].properties).toBeUndefined();

      const log = JSON.parse(withBaseline.stdout);
      expect(log.runs[0].results).toHaveLength(4);
      for (const result of log.runs[0].results) {
        expect(result.baselineState).toBe('unchanged');
      }
      expect(log.runs[0].properties).toEqual({
        'x402Doctor/baseline': {
          file: baselinePath,
          newCount: 0,
          fixedCount: 0,
          unchangedCount: 4,
          newErrors: 0,
          newWarnings: 0,
          resolvedErrors: 0,
          resolvedWarnings: 0,
          fixed: [],
        },
      });
      // Fingerprints and locations are unchanged by baseline annotation.
      expect(log.runs[0].results.map((result: any) => result.partialFingerprints[SARIF_FINGERPRINT_KEY])).toEqual(
        plainLog.runs[0].results.map((result: any) => result.partialFingerprints[SARIF_FINGERPRINT_KEY]),
      );
      expect(log.runs[0].artifacts).toEqual(plainLog.runs[0].artifacts);
    }));

  test('catalog finding files order and issue messages do not create new issues', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      const baseline = checkCatalog({ directory: catalogDir });
      const baselineJson = JSON.parse(formatCatalogJsonReport(baseline));
      // Reorder the duplicate-name finding's files and rewrite every message.
      const dupFinding = baselineJson.catalogFindings.find(
        (finding: any) => finding.code === 'CATALOG-DUPLICATE-NAME',
      );
      dupFinding.files = [...dupFinding.files].reverse();
      dupFinding.message = 'changed wording, same identity';
      for (const file of baselineJson.files) {
        for (const issue of [...file.errors, ...file.warnings]) {
          issue.message = `${issue.message} (reworded)`;
        }
      }
      for (const finding of baselineJson.catalogFindings) {
        finding.message = `${finding.message} (reworded)`;
      }
      writeFileSync(baselinePath, JSON.stringify(baselineJson, null, 2), 'utf8');

      const result = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.comparison).toEqual({
        new: [],
        fixed: [],
        unchangedCount: 4,
        newErrors: 0,
        newWarnings: 0,
        resolvedErrors: 0,
        resolvedWarnings: 0,
      });
    }));
});

describe('check-catalog --baseline CLI: added, fixed and surviving issues', () => {
  test('classifies new errors, a new warning, fixed errors and unchanged issues in JSON and human output', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');
      writeChangedFixture(catalogDir);

      const json = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(json.exitCode).toBe(1);
      expect(json.stderr).toBe('');
      const parsed = JSON.parse(json.stdout);
      expect(parsed.baseline.file).toBe(baselinePath);
      expect(parsed.baseline.summary.filesTotal).toBe(5);
      expect(parsed.summary.filesTotal).toBe(7);

      const comparison = parsed.comparison;
      expect(comparison.newErrors).toBe(2);
      expect(comparison.newWarnings).toBe(1);
      expect(comparison.resolvedErrors).toBe(2);
      expect(comparison.resolvedWarnings).toBe(0);
      expect(comparison.unchangedCount).toBe(2);
      expect(comparison.new.map((item: any) => `${item.kind}:${item.file}:${item.code}:${item.path}`)).toEqual([
        'manifest-error:epsilon/service.yaml:MF-REQUIRED:$.description',
        'manifest-error:epsilon/service.yaml:MF-VALUE:$.schema',
        'catalog-warning:epsilon2/service.yaml:CATALOG-NAME-PATH-MISMATCH:null',
      ]);
      expect(comparison.new[2]).toMatchObject({
        severity: 'warning',
        name: 'other',
        files: ['epsilon2/service.yaml'],
        message: expect.stringContaining('epsilon2'),
        key: expect.stringContaining('CATALOG-NAME-PATH-MISMATCH'),
      });
      expect(comparison.fixed.map((item: any) => `${item.kind}:${item.file}:${item.code}:${item.path}`)).toEqual([
        'manifest-error:beta/service.yaml:MF-REQUIRED:$.description',
        'manifest-error:beta/service.yaml:MF-VALUE:$.schema',
      ]);
      // Unchanged issues (duplicate name error, delta mismatch warning) are not listed.
      expect(JSON.stringify(comparison.new)).not.toContain('CATALOG-DUPLICATE-NAME');
      expect(JSON.stringify(comparison.fixed)).not.toContain('CATALOG-DUPLICATE-NAME');

      const human = await runCli([
        'check-catalog',
        catalogDir,
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain(
        '对比计数  : new=3（error 2 / warning 1）· fixed=2（error 2 / warning 0）· unchanged=2',
      );
      expect(human.stdout).toContain('新增明细:');
      expect(human.stdout).toContain(
        '[ERROR] manifest epsilon/service.yaml MF-REQUIRED $.description: description is required',
      );
      expect(human.stdout).toContain(
        '[ERROR] manifest epsilon/service.yaml MF-VALUE $.schema: must be the integer 1',
      );
      expect(human.stdout).toContain('[WARN] catalog CATALOG-NAME-PATH-MISMATCH (epsilon2/service.yaml):');
      expect(human.stdout).toContain('已修复明细:');
      expect(human.stdout).toContain(
        '[ERROR] manifest beta/service.yaml MF-REQUIRED $.description: description is required',
      );
      expect(human.stdout).not.toContain('manifest alpha/service.yaml');
    }));

  test('SARIF annotates new vs unchanged baselineState, omits fixed results and records fixed details', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');
      writeChangedFixture(catalogDir);

      const sarif = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'sarif',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(sarif.exitCode).toBe(1);
      const log = JSON.parse(sarif.stdout);
      const run = log.runs[0];
      expect(
        run.results.map((result: any) => `${result.ruleId}:${result.baselineState}:${result.locations[0].physicalLocation.artifactLocation.uri}`),
      ).toEqual([
        'MF-REQUIRED:new:epsilon/service.yaml',
        'MF-VALUE:new:epsilon/service.yaml',
        'CATALOG-DUPLICATE-NAME:unchanged:dup/service.yaml',
        'CATALOG-NAME-PATH-MISMATCH:unchanged:delta/service.yaml',
        'CATALOG-NAME-PATH-MISMATCH:new:epsilon2/service.yaml',
      ]);
      // Fixed beta manifest errors are not emitted as results.
      expect(run.results.some((result: any) => result.locations[0].physicalLocation.artifactLocation.uri === 'beta/service.yaml')).toBe(false);
      expect(run.tool.driver.rules.map((rule: any) => rule.id)).toEqual([
        'MF-REQUIRED',
        'MF-VALUE',
        'CATALOG-DUPLICATE-NAME',
        'CATALOG-NAME-PATH-MISMATCH',
      ]);
      expect(run.artifacts.map((artifact: any) => artifact.location.uri)).toEqual([
        'epsilon/service.yaml',
        'dup/service.yaml',
        'delta/service.yaml',
        'epsilon2/service.yaml',
      ]);
      const baselineProps = run.properties['x402Doctor/baseline'];
      expect(baselineProps).toMatchObject({
        file: baselinePath,
        newCount: 3,
        fixedCount: 2,
        unchangedCount: 2,
        newErrors: 2,
        newWarnings: 1,
        resolvedErrors: 2,
        resolvedWarnings: 0,
      });
      expect(baselineProps.fixed.map((item: any) => `${item.file}:${item.code}:${item.path}`)).toEqual([
        'beta/service.yaml:MF-REQUIRED:$.description',
        'beta/service.yaml:MF-VALUE:$.schema',
      ]);
      expect(baselineProps.fixed[0].key).toContain('MF-REQUIRED');
    }));

  test('SARIF multiset: duplicate current issues split into unchanged then new in canonical order', () => {
    withTempWorkspace((root) => {
      const catalogDir = join(root, 'catalog');
      writeFiles(catalogDir, { 'beta/service.yaml': invalidManifest('beta') });
      const baseline = checkCatalog({ directory: catalogDir });
      const current = structuredClone(baseline);
      // Duplicate the first error (identical key) in the current report.
      const duplicate = structuredClone(current.files[0].errors[0]);
      current.files[0].errors.push(duplicate);
      current.files[0].summary.errors += 1;
      current.summary.errors += 1;
      current.baseline = { file: 'synthetic-baseline.json', summary: { ...baseline.summary } };
      current.comparison = computeCatalogComparison(current, baseline);
      expect(current.comparison.unchangedCount).toBe(2);
      expect(current.comparison.new).toHaveLength(1);
      expect(current.comparison.new[0].code).toBe('MF-REQUIRED');
      const log = buildCatalogSarif(current);
      expect(log.runs[0].results.map((result) => `${result.ruleId}:${result.baselineState}`)).toEqual([
        'MF-REQUIRED:unchanged',
        'MF-VALUE:unchanged',
        'MF-REQUIRED:new',
      ]);
      expect(log.runs[0].properties?.['x402Doctor/baseline']).toMatchObject({
        newCount: 1,
        fixedCount: 0,
        unchangedCount: 2,
        newErrors: 1,
        resolvedErrors: 0,
      });
    });
  });
});

describe('check-catalog --fail-on-new exit-code semantics', () => {
  test('existing failures/warnings alone exit 0 with --fail-on-new (even with --fail-on-warn)', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');

      for (const extraArgs of [[], ['--fail-on-warn']]) {
        for (const format of ['human', 'json', 'sarif']) {
          const result = await runCli([
            'check-catalog',
            catalogDir,
            '--format',
            format,
            '--baseline',
            baselinePath,
            '--fail-on-new',
            ...extraArgs,
          ]);
          expect(result.exitCode).toBe(0);
        }
      }
      // Without --fail-on-new the existing full-report semantics apply (fail -> 1).
      const full = await runCli(['check-catalog', catalogDir, '--format', 'json', '--baseline', baselinePath]);
      expect(full.exitCode).toBe(1);
      const fullWarn = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-warn',
      ]);
      expect(fullWarn.exitCode).toBe(1);
      // Sanity: verdict in the report is still fail even though exit code is 0.
      const strict = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(JSON.parse(strict.stdout).summary.verdict).toBe('fail');
    }));

  test('a new warning exits 0 without --fail-on-warn and 1 with --fail-on-warn', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');
      // Only add a new catalog warning (new mismatched directory); no new errors.
      writeFiles(catalogDir, { 'fresh/service.yaml': validManifest('different-name') });
      const report = checkCatalog({ directory: catalogDir, baseline: baselinePath });
      expect(report.comparison).toMatchObject({
        newErrors: 0,
        newWarnings: 1,
        resolvedErrors: 0,
        resolvedWarnings: 0,
        unchangedCount: 4,
      });
      expect(report.comparison?.new[0]).toMatchObject({
        kind: 'catalog-warning',
        code: 'CATALOG-NAME-PATH-MISMATCH',
        files: ['fresh/service.yaml'],
      });

      const normal = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(normal.exitCode).toBe(0);
      expect(JSON.parse(normal.stdout).comparison.newWarnings).toBe(1);

      for (const format of ['human', 'json', 'sarif']) {
        const strict = await runCli([
          'check-catalog',
          catalogDir,
          '--format',
          format,
          '--baseline',
          baselinePath,
          '--fail-on-new',
          '--fail-on-warn',
        ]);
        expect(strict.exitCode).toBe(1);
      }
    }));

  test('a new error exits 1 under --fail-on-new with or without --fail-on-warn', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');
      writeFiles(catalogDir, { 'fresh/service.yaml': invalidManifest('fresh') });

      for (const extraArgs of [[], ['--fail-on-warn']]) {
        for (const format of ['human', 'json', 'sarif']) {
          const result = await runCli([
            'check-catalog',
            catalogDir,
            '--format',
            format,
            '--baseline',
            baselinePath,
            '--fail-on-new',
            ...extraArgs,
          ]);
          expect(result.exitCode).toBe(1);
        }
      }
    }));

  test('a new duplicate name (catalog error) is counted in newErrors and exits 1 under --fail-on-new', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeFiles(catalogDir, { 'alpha/service.yaml': validManifest('alpha') });
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');
      writeFiles(catalogDir, { 'beta/service.yaml': validManifest('alpha') });

      const result = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.comparison.newErrors).toBe(1);
      expect(parsed.comparison.newWarnings).toBe(1); // beta dir != alpha name
      expect(parsed.comparison.new.map((item: any) => item.kind).sort()).toEqual([
        'catalog-error',
        'catalog-warning',
      ]);
      expect(
        parsed.comparison.new.find((item: any) => item.kind === 'catalog-error'),
      ).toMatchObject({ code: 'CATALOG-DUPLICATE-NAME', name: 'alpha', files: ['alpha/service.yaml', 'beta/service.yaml'] });
    }));
});

describe('check-catalog --baseline errors and usage', () => {
  test('missing baseline file exits 2 with BASELINE_READ_FAILED in human, JSON and SARIF modes', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      writeBaseFixture(catalogDir);
      const missing = join(root, 'missing-baseline.json');

      const human = await runCli(['check-catalog', catalogDir, '--baseline', missing]);
      expect(human.exitCode).toBe(2);
      expect(human.stdout).toBe('');
      expect(human.stderr).toContain('error [BASELINE_READ_FAILED]');
      expect(human.stderr).toContain(missing);

      for (const format of ['json', 'sarif']) {
        const result = await runCli([
          'check-catalog',
          catalogDir,
          '--format',
          format,
          '--baseline',
          missing,
        ]);
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toBe('');
        expect(JSON.parse(result.stdout)).toEqual({
          error: {
            code: 'BASELINE_READ_FAILED',
            message: expect.stringContaining(missing),
          },
        });
      }

      // A directory path is unreadable as a baseline file too.
      const dirBaseline = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        root,
      ]);
      expect(dirBaseline.exitCode).toBe(2);
      expect(JSON.parse(dirBaseline.stdout).error.code).toBe('BASELINE_READ_FAILED');
    }));

  test('invalid JSON and structurally invalid baseline files exit 2 with BASELINE_INVALID', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      writeBaseFixture(catalogDir);
      const cases: Array<{ name: string; content: string; reason: RegExp }> = [
        { name: 'broken', content: '{"reportVersion": 1,', reason: /not valid JSON/ },
        { name: 'empty', content: '', reason: /not valid JSON/ },
        { name: 'no-version', content: JSON.stringify({ files: [], catalogFindings: [], summary: {} }), reason: /reportVersion must be 1/ },
        { name: 'no-files', content: JSON.stringify({ reportVersion: 1, catalogFindings: [], summary: {} }), reason: /files must be an array/ },
        {
          name: 'no-summary',
          content: JSON.stringify({ reportVersion: 1, files: [], catalogFindings: [] }),
          reason: /summary must be an object/,
        },
      ];
      for (const entry of cases) {
        const baselinePath = join(root, `${entry.name}.json`);
        writeFileSync(baselinePath, entry.content, 'utf8');
        const human = await runCli(['check-catalog', catalogDir, '--baseline', baselinePath]);
        expect(human.exitCode).toBe(2);
        expect(human.stdout).toBe('');
        expect(human.stderr).toContain('error [BASELINE_INVALID]');

        const json = await runCli([
          'check-catalog',
          catalogDir,
          '--format',
          'json',
          '--baseline',
          baselinePath,
        ]);
        expect(json.exitCode).toBe(2);
        const parsed = JSON.parse(json.stdout);
        expect(parsed.error.code).toBe('BASELINE_INVALID');
        expect(parsed.error.message).toMatch(entry.reason);
        expect(parsed.error.message).toContain(baselinePath);
      }
    }));

  test('--fail-on-new without --baseline is a usage error (exit 2, stderr, no report)', async () => {
    for (const args of [
      ['check-catalog', 'examples', '--fail-on-new'],
      ['check-catalog', 'examples', '--format', 'json', '--fail-on-new'],
      ['check-catalog', 'examples', '--format', 'sarif', '--fail-on-new', '--fail-on-warn'],
    ]) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('--fail-on-new requires --baseline');
    }
  });

  test('--baseline without a value and combined --baseline= form usage/reading', async () => {
    const missingValue = await runCli(['check-catalog', 'examples', '--baseline']);
    expect(missingValue.exitCode).toBe(2);
    expect(missingValue.stdout).toBe('');
    expect(missingValue.stderr).toContain('option --baseline requires a value');

    const emptyValue = await runCli(['check-catalog', 'examples', '--baseline=', '--format', 'json']);
    expect(emptyValue.exitCode).toBe(2);
    expect(JSON.parse(emptyValue.stdout).error.code).toBe('BASELINE_READ_FAILED');
  });

  test('--baseline errors take precedence over report output; unwritable --out still reports OUTPUT_WRITE_FAILED', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');

      const unwritable = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
        '--out',
        join(root, 'missing-dir', 'out.json'),
      ]);
      expect(unwritable.exitCode).toBe(2);
      expect(JSON.parse(unwritable.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');
    }));
});

describe('check-catalog --baseline with --out, truncation and help', () => {
  test('--out writes baseline comparison for json, human and sarif with empty stdout', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeBaseFixture(catalogDir);
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');
      writeChangedFixture(catalogDir);
      const outDir = join(root, 'out');
      mkdirSync(outDir);

      const jsonOut = join(outDir, 'report.json');
      const jsonRun = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
        '--out',
        jsonOut,
      ]);
      expect(jsonRun.exitCode).toBe(1);
      expect(jsonRun.stdout).toBe('');
      expect(jsonRun.stderr).toBe('');
      const writtenJson = JSON.parse(readFileSync(jsonOut, 'utf8'));
      expect(writtenJson.baseline.file).toBe(baselinePath);
      expect(writtenJson.comparison.newErrors).toBe(2);

      const humanOut = join(outDir, 'report.txt');
      const humanRun = await runCli([
        'check-catalog',
        catalogDir,
        '--baseline',
        baselinePath,
        '--out',
        humanOut,
      ]);
      expect(humanRun.exitCode).toBe(1);
      expect(humanRun.stdout).toBe('');
      const writtenHuman = readFileSync(humanOut, 'utf8');
      expect(writtenHuman).toContain('基线对比');
      expect(writtenHuman).toContain('对比计数  : new=3（error 2 / warning 1）· fixed=2');

      const sarifOut = join(outDir, 'report.sarif');
      const sarifRun = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'sarif',
        '--baseline',
        baselinePath,
        '--fail-on-new',
        '--fail-on-warn',
        '--out',
        sarifOut,
      ]);
      expect(sarifRun.exitCode).toBe(1);
      expect(sarifRun.stdout).toBe('');
      const writtenSarif = JSON.parse(readFileSync(sarifOut, 'utf8'));
      expect(writtenSarif.runs[0].results.filter((result: any) => result.baselineState === 'new')).toHaveLength(3);
      expect(writtenSarif.runs[0].results.filter((result: any) => result.baselineState === 'unchanged')).toHaveLength(2);
    }));

  test('human report truncates new/fixed comparison details at MAX_HUMAN_COMPARISON_ITEMS while JSON keeps all', async () =>
    withTempWorkspace(async (root) => {
      const catalogDir = join(root, 'catalog');
      const baselinePath = join(root, 'baseline.json');
      writeFiles(catalogDir, { 'alpha/service.yaml': validManifest('alpha') });
      writeFileSync(baselinePath, formatCatalogJsonReport(checkCatalog({ directory: catalogDir })), 'utf8');
      const noisy = validManifest('alpha');
      for (let i = 0; i < 25; i += 1) noisy[`extra_${i}`] = true;
      writeFiles(catalogDir, { 'alpha/service.yaml': noisy });

      const report = checkCatalog({ directory: catalogDir, baseline: baselinePath, failOnNew: true });
      expect(MAX_HUMAN_COMPARISON_ITEMS).toBe(20);
      expect(report.comparison?.new).toHaveLength(25);
      expect(report.comparison?.newErrors).toBe(25);
      expect(report.comparison?.unchangedCount).toBe(0);
      const human = formatCatalogHumanReport(report);
      expect(human).toContain('对比计数  : new=25（error 25 / warning 0）· fixed=0（error 0 / warning 0）· unchanged=0');
      expect(human).toContain('… 还有 5 条（完整列表见 --format json）');
      const detailLines = human.split('\n').filter((line) => line.startsWith('      [ERROR] manifest alpha/service.yaml MF-UNKNOWN-KEY'));
      expect(detailLines).toHaveLength(20);
      const json = JSON.parse(formatCatalogJsonReport(report));
      expect(json.comparison.new).toHaveLength(25);

      const cli = await runCli([
        'check-catalog',
        catalogDir,
        '--format',
        'json',
        '--baseline',
        baselinePath,
        '--fail-on-new',
      ]);
      expect(cli.exitCode).toBe(1);
      expect(JSON.parse(cli.stdout).comparison.newErrors).toBe(25);
    }));

  test('help text documents --baseline, --fail-on-new, baseline errors and comparison fields', async () => {
    const sub = await runCli(['check-catalog', '--help']);
    expect(sub.exitCode).toBe(0);
    expect(sub.stderr).toBe('');
    expect(sub.stdout).toContain('--baseline <file>');
    expect(sub.stdout).toContain('--fail-on-new');
    expect(sub.stdout).toContain('requires --baseline');
    expect(sub.stdout).toContain('BASELINE_READ_FAILED');
    expect(sub.stdout).toContain('BASELINE_INVALID');
    expect(sub.stdout).toContain('comparison{new,fixed,unchangedCount');
    expect(sub.stdout).toContain('baselineState');
    expect(sub.stdout).toContain('x402Doctor/baseline');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('--baseline <file>');
    expect(top.stdout).toContain('--fail-on-new');
    expect(top.stdout).toContain('BASELINE_READ_FAILED');
  });

  test('plain checkCatalog reports omit baseline/comparison keys and keep options shape', () => {
    const report = checkCatalog({ directory: 'examples' });
    expect(report.baseline).toBeUndefined();
    expect(report.comparison).toBeUndefined();
    expect(report.options).toEqual({ failOnWarn: false });
    const parsed: CatalogReport = JSON.parse(formatCatalogJsonReport(report));
    expect('baseline' in parsed).toBe(false);
    expect('comparison' in parsed).toBe(false);
    // Pure helper returns null states without comparison.
    expect(report.comparison).toBeUndefined();
  });
});
