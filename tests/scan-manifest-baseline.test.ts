import { test, expect, describe } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DoctorOperationalError } from '../src/errors.ts';
import {
  MAX_HUMAN_COMPARISON_ITEMS,
  collectManifestIssues,
  compareManifestIssues,
  computeManifestComparison,
  formatManifestScanHumanReport,
  formatManifestScanJsonReport,
  loadScanManifestBaselineReport,
  manifestEndpointErrorKey,
  manifestFindingKey,
  manifestIssueBaselineStates,
  scanManifest,
  type ManifestComparisonItem,
  type ManifestScanReport,
} from '../src/scan-manifest.ts';
import {
  SARIF_FINGERPRINT_KEY,
  X402_NET_RULE_ID,
  buildManifestScanSarif,
  toSarifUri,
} from '../src/sarif.ts';
import { MOCK_PAY_TO, encodeChallenge, v2Accept, v2Challenge } from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');

// ---------------------------------------------------------------------------
// Local 127.0.0.1 fixture server (mutable routes, never touches external hosts)
// ---------------------------------------------------------------------------

function challengeResponse(challenge: unknown, status = 402): Response {
  return new Response(JSON.stringify({}), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      'PAYMENT-REQUIRED': encodeChallenge(challenge),
    },
  });
}

type RouteKind = 'clean' | 'warn' | 'broken' | 'slow';

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
}

interface FixtureServer {
  baseUrl: string;
  port: number;
  requests: RecordedRequest[];
  setRoute: (path: string, kind: RouteKind) => void;
  resetRequests: () => void;
  stop: () => void;
}

function startFixtureServer(): FixtureServer {
  const routes = new Map<string, RouteKind>();
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname, search: url.search });
      const kind = routes.get(url.pathname);
      if (kind === 'clean') return challengeResponse(v2Challenge());
      if (kind === 'warn') {
        return challengeResponse(
          v2Challenge([v2Accept({ amount: '20000000000000000000000' })]),
        );
      }
      if (kind === 'broken') {
        return new Response(JSON.stringify({ error: 'no challenge here' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (kind === 'slow') {
        await Bun.sleep(150);
        return challengeResponse(v2Challenge());
      }
      return new Response(JSON.stringify({ error: 'not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    port: server.port ?? 0,
    requests,
    setRoute: (path, kind) => {
      routes.set(path, kind);
    },
    resetRequests: () => {
      requests.length = 0;
    },
    stop: () => server.stop(true),
  };
}

/** Standard route set shared by most tests. */
function installDefaultRoutes(server: FixtureServer): void {
  server.setRoute('/v1/clean', 'clean');
  server.setRoute('/v1/warn', 'warn');
  server.setRoute('/v1/warn2', 'warn');
  server.setRoute('/v1/broken', 'broken');
  server.setRoute('/v1/new-fail', 'broken');
  server.setRoute('/v1/slow', 'slow');
  server.setRoute('/v1/clean-post', 'clean');
  server.setRoute('/v1/warn-post', 'warn');
}

// ---------------------------------------------------------------------------
// Manifest / CLI helpers
// ---------------------------------------------------------------------------

function endpoint(
  method: string,
  path: string,
  extra: Record<string, unknown> = {},
): Record<string, any> {
  return {
    method,
    path,
    summary: `Synthetic endpoint ${method} ${path}`,
    price_usd: '0.001',
    ...extra,
  };
}

function makeManifest(endpoints: Array<Record<string, any>>, overrides: Record<string, unknown> = {}) {
  return {
    schema: 1,
    name: 'mock-weather',
    display_name: 'Mock Weather Service',
    description: 'A synthetic manifest used for offline scan-manifest baseline tests only.',
    maintainer: { github: 'x402-doctor-example' },
    status: 'testnet',
    base_url: 'https://seller.example.com',
    network: 'eip155:2368',
    pay_to: MOCK_PAY_TO,
    upstream: { name: 'mock-upstream', url: 'https://api.example.com', requires_api_key: false },
    endpoints,
    categories: ['weather'],
    tags: ['mock'],
    source: 'custom',
    ...overrides,
  };
}

function writeManifest(dir: string, manifest: Record<string, unknown>, name = 'service.yaml'): string {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(manifest, null, 2), 'utf8');
  return file;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'x402-doctor-scan-manifest-baseline-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function expectOperational(promise: Promise<unknown>, code: string): Promise<DoctorOperationalError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DoctorOperationalError);
  expect((caught as DoctorOperationalError).code).toBe(code);
  return caught as DoctorOperationalError;
}

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runCli(args: string[], timeoutMs = 15_000): Promise<CliResult> {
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

function parseJson<T = any>(text: string): T {
  return JSON.parse(text) as T;
}

/**
 * Baseline snapshot used by CLI tests (5 endpoints, all with problems):
 *   GET  /v1/clean            -> 17 pass
 *   GET  /v1/warn             -> 1 warn  (X402-007)
 *   GET  /v1/broken           -> 3 fails (X402-001/002/003)
 *   GET  /v1/slow  (t=40ms)   -> endpoint error FETCH_FAILED
 *   GET  /v1/cities/{city}    -> skipped (never compared)
 * Comparable problems: 1 warn + 3 fails + 1 endpoint error = 5.
 */
function baselineManifest() {
  return makeManifest([
    endpoint('GET', '/v1/clean'),
    endpoint('GET', '/v1/warn'),
    endpoint('GET', '/v1/broken'),
    endpoint('GET', '/v1/slow'),
    endpoint('GET', '/v1/cities/{city}'),
  ]);
}

function minimalItem(
  key: string,
  overrides: Partial<ManifestComparisonItem> = {},
): ManifestComparisonItem {
  return {
    kind: 'finding-fail',
    severity: 'error',
    method: 'GET',
    path: '/v1/broken',
    ruleId: 'X402-001',
    status: 'fail',
    title: 'title',
    message: 'msg',
    key,
    ...overrides,
  };
}

/** Minimal structurally valid baseline JSON report (for loader validation tests). */
function minimalBaselineJson(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    reportVersion: 1,
    endpoints: [
      {
        method: 'GET',
        path: '/v1/clean',
        status: 'scanned',
        findings: [{ id: 'X402-001', title: 't', status: 'pass', message: 'ok' }],
      },
    ],
    summary: {
      endpointsTotal: 1,
      scanned: 1,
      skipped: 0,
      error: 0,
      pass: 1,
      warn: 0,
      fail: 0,
      verdict: 'pass',
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Unit: keys and multiset comparison
// ---------------------------------------------------------------------------

describe('manifest baseline keys and multiset comparison (unit)', () => {
  test('finding keys depend only on status + manifest method + path + rule id (no URL/query/port)', () => {
    const key = manifestFindingKey('fail', 'GET', '/v1/broken', 'X402-004');
    expect(key).toBe('finding:fail:["GET","/v1/broken","X402-004"]');
    // Method is normalized to uppercase.
    expect(manifestFindingKey('fail', 'get', '/v1/broken', 'X402-004')).toBe(key);
    // Status, method, path and rule id each change the key.
    expect(manifestFindingKey('warn', 'GET', '/v1/broken', 'X402-004')).not.toBe(key);
    expect(manifestFindingKey('fail', 'POST', '/v1/broken', 'X402-004')).not.toBe(key);
    expect(manifestFindingKey('fail', 'GET', '/v1/other', 'X402-004')).not.toBe(key);
    expect(manifestFindingKey('fail', 'GET', '/v1/broken', 'X402-005')).not.toBe(key);
    // No host, port, scheme, query or message text participates in the key.
    expect(key).not.toContain('127.0.0.1');
    expect(key).not.toContain('http');
    expect(key).not.toContain('?');
    expect(key).not.toContain('city');
    expect(key).not.toContain('字段');
  });

  test('endpoint error keys depend only on manifest method + path + error code', () => {
    const key = manifestEndpointErrorKey('GET', '/v1/slow', 'FETCH_FAILED');
    expect(key).toBe('endpoint:error:["GET","/v1/slow","FETCH_FAILED"]');
    expect(manifestEndpointErrorKey('get', '/v1/slow', 'FETCH_FAILED')).toBe(key);
    expect(manifestEndpointErrorKey('POST', '/v1/slow', 'FETCH_FAILED')).not.toBe(key);
    expect(manifestEndpointErrorKey('GET', '/v1/other', 'FETCH_FAILED')).not.toBe(key);
    expect(manifestEndpointErrorKey('GET', '/v1/slow', 'BODY_READ_FAILED')).not.toBe(key);
    expect(key).not.toContain('timed out');
    expect(key).not.toContain('http');
  });

  test('multiset comparison: extra current occurrences are new, matching ones unchanged, leftovers fixed', () => {
    const keyA = manifestFindingKey('fail', 'GET', '/v1/a', 'X402-001');
    const keyB = manifestFindingKey('warn', 'GET', '/v1/b', 'X402-007');
    const baseline = [
      minimalItem(keyA, { path: '/v1/a', message: 'baseline A' }),
      minimalItem(keyB, {
        kind: 'finding-warn',
        severity: 'warning',
        path: '/v1/b',
        ruleId: 'X402-007',
        status: 'warn',
        message: 'baseline B',
      }),
    ];
    const current = [
      minimalItem(keyA, { path: '/v1/a', message: 'current A1 (message changed)' }),
      minimalItem(keyA, { path: '/v1/a', message: 'current A2' }),
      minimalItem(keyA, { path: '/v1/a', message: 'current A3' }),
    ];
    const comparison = compareManifestIssues(current, baseline);
    // First A matches baseline A even though the message differs -> unchanged.
    expect(comparison.unchangedCount).toBe(1);
    expect(comparison.new.map((item) => item.message)).toEqual(['current A2', 'current A3']);
    expect(comparison.fixed.map((item) => item.message)).toEqual(['baseline B']);
    expect(comparison).toMatchObject({
      newFails: 2,
      newWarns: 0,
      newErrors: 0,
      resolvedFails: 0,
      resolvedWarns: 1,
      resolvedErrors: 0,
    });
  });

  test('multiset comparison counts duplicate keys and splits findings vs endpoint errors vs warns', () => {
    const failKey = manifestFindingKey('fail', 'GET', '/v1/broken', 'X402-001');
    const warnKey = manifestFindingKey('warn', 'GET', '/v1/warn', 'X402-007');
    const errorKey = manifestEndpointErrorKey('GET', '/v1/slow', 'FETCH_FAILED');
    const failItem = minimalItem(failKey);
    const warnItem = minimalItem(warnKey, {
      kind: 'finding-warn',
      severity: 'warning',
      path: '/v1/warn',
      ruleId: 'X402-007',
      status: 'warn',
    });
    const errorItem = minimalItem(errorKey, {
      kind: 'endpoint-error',
      path: '/v1/slow',
      ruleId: null,
      status: 'error',
      title: null,
      message: '端点请求失败（FETCH_FAILED）：timed out',
    });
    const baseline = [failItem, failItem, warnItem, warnItem, errorItem, errorItem];
    const current = [failItem, warnItem, errorItem, errorItem, errorItem];
    const comparison = compareManifestIssues(current, baseline);
    // 1 fail + 1 warn + 2 errors matched; 1 extra error new; 1 fail + 1 warn fixed.
    expect(comparison.unchangedCount).toBe(4);
    expect(comparison.new.map((item) => item.kind)).toEqual(['endpoint-error']);
    expect(comparison.fixed.map((item) => item.kind)).toEqual(['finding-fail', 'finding-warn']);
    expect(comparison).toMatchObject({
      newFails: 0,
      newWarns: 0,
      newErrors: 1,
      resolvedFails: 1,
      resolvedWarns: 1,
      resolvedErrors: 0,
    });
  });

  test('empty baseline marks every current problem new; empty current marks every baseline problem fixed', () => {
    const key = manifestFindingKey('fail', 'GET', '/v1/broken', 'X402-001');
    const item = minimalItem(key);
    const allNew = compareManifestIssues([item, item], []);
    expect(allNew.unchangedCount).toBe(0);
    expect(allNew.new).toHaveLength(2);
    expect(allNew.fixed).toEqual([]);
    expect(allNew.newFails).toBe(2);

    const allFixed = compareManifestIssues([], [item]);
    expect(allFixed.unchangedCount).toBe(0);
    expect(allFixed.new).toEqual([]);
    expect(allFixed.fixed).toHaveLength(1);
    expect(allFixed.resolvedFails).toBe(1);
  });

  test('collectManifestIssues uses canonical order, excludes pass findings and skipped endpoints', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, baselineManifest());
        const report = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          timeoutMs: 40,
          concurrency: 2,
        });
        expect(report.endpoints.map((ep) => ep.status)).toEqual([
          'scanned',
          'scanned',
          'scanned',
          'error',
          'skipped',
        ]);
        const items = collectManifestIssues(report);
        expect(items.map((item) => `${item.kind}:${item.method} ${item.path}:${item.ruleId}:${item.status}`)).toEqual([
          'finding-warn:GET /v1/warn:X402-007:warn',
          'finding-fail:GET /v1/broken:X402-001:fail',
          'finding-fail:GET /v1/broken:X402-002:fail',
          'finding-fail:GET /v1/broken:X402-003:fail',
          'endpoint-error:GET /v1/slow:null:error',
        ]);
        // pass findings (clean endpoint, broken endpoint's passes) and skipped never appear.
        expect(items.some((item) => item.path === '/v1/clean')).toBe(false);
        expect(items.some((item) => item.path === '/v1/cities/{city}')).toBe(false);
        expect(items.every((item) => item.severity === (item.kind === 'finding-warn' ? 'warning' : 'error'))).toBe(true);
        // Endpoint error message embeds the error code.
        const errorItem = items[4];
        expect(errorItem.message).toContain('FETCH_FAILED');
        expect(errorItem.key).toBe('endpoint:error:["GET","/v1/slow","FETCH_FAILED"]');
        // URL/port/query never leaks into keys.
        expect(items.every((item) => !item.key.includes(String(server.port)))).toBe(true);

        // Comparing the report with itself yields only unchanged problems.
        const self = computeManifestComparison(report, report);
        expect(self.new).toEqual([]);
        expect(self.fixed).toEqual([]);
        expect(self.unchangedCount).toBe(5);
        expect(self.newFails + self.newWarns + self.newErrors).toBe(0);
        expect(self.resolvedFails + self.resolvedWarns + self.resolvedErrors).toBe(0);

        // Without comparison there are no baseline states; with comparison all are unchanged.
        expect(manifestIssueBaselineStates(report)).toBeNull();
        report.comparison = self;
        expect(manifestIssueBaselineStates(report)).toEqual([
          'unchanged',
          'unchanged',
          'unchanged',
          'unchanged',
          'unchanged',
        ]);
      });
    } finally {
      server.stop();
    }
  });

  test('manifestIssueBaselineStates marks extra duplicate occurrences as new (matches new[] order)', () => {
    const f1 = {
      id: 'X402-004',
      title: '版本与字段名、网络格式一致',
      status: 'fail' as const,
      message: 'first occurrence',
      evidence: {},
    };
    const f2 = { ...f1, message: 'second occurrence' };
    const endpointResult = (findings: any[]) => ({
      index: 0,
      method: 'GET' as const,
      path: '/v1/dup',
      url: 'http://127.0.0.1:1/v1/dup',
      status: 'scanned' as const,
      skipReason: null,
      httpStatus: 402,
      scanSummary: null,
      findings,
      error: null,
      scanReport: null,
    });
    const summary = {
      endpointsTotal: 1,
      scanned: 1,
      skipped: 0,
      error: 0,
      pass: 0,
      warn: 0,
      fail: 2,
      verdict: 'fail' as const,
    };
    const base = {
      reportVersion: 1 as const,
      tool: { name: 'x402-doctor', version: '0.1.0' },
      target: {
        file: 'service.yaml',
        name: 'mock-weather',
        display_name: 'Mock',
        status: 'testnet' as const,
        network: 'eip155:2368' as const,
        base_url: 'https://seller.example.com',
        base_url_source: 'manifest' as const,
      },
      scope: {
        liveNetworkRequests: true as const,
        unpaidRequestsOnly: true as const,
        paymentsSent: false as const,
        onChainSettlementVerified: false as const,
        readOnly: true as const,
      },
      options: { concurrency: 4, timeoutMs: 8000, includeReports: false },
      summary,
      notEvaluated: [],
    };
    const current: ManifestScanReport = { ...base, endpoints: [endpointResult([f1, f2])] };
    const baseline: ManifestScanReport = { ...base, endpoints: [endpointResult([f1])] };
    current.comparison = computeManifestComparison(current, baseline);
    expect(current.comparison.new).toHaveLength(1);
    expect(current.comparison.new[0].message).toBe('second occurrence');
    expect(current.comparison.unchangedCount).toBe(1);
    expect(manifestIssueBaselineStates(current)).toEqual(['unchanged', 'new']);
  });
});

// ---------------------------------------------------------------------------
// Unit: baseline loading, validation and fail-fast behavior
// ---------------------------------------------------------------------------

describe('scan-manifest baseline loading and validation (unit)', () => {
  test('loadScanManifestBaselineReport throws BASELINE_READ_FAILED for missing, empty and directory paths', async () => {
    await withTempDir(async (dir) => {
      for (const path of [join(dir, 'missing.json'), '', '   ', dir]) {
        let caught: unknown;
        try {
          loadScanManifestBaselineReport(path);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DoctorOperationalError);
        expect((caught as DoctorOperationalError).code).toBe('BASELINE_READ_FAILED');
      }
      let caught: unknown;
      try {
        loadScanManifestBaselineReport(join(dir, 'missing.json'));
      } catch (error) {
        caught = error;
      }
      expect((caught as DoctorOperationalError).message).toContain('missing.json');
    });
  });

  test('loadScanManifestBaselineReport accepts a minimal valid report and returns it verbatim', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'baseline.json');
      const report = minimalBaselineJson();
      writeFileSync(file, JSON.stringify(report), 'utf8');
      const loaded = loadScanManifestBaselineReport(file);
      expect(loaded).toEqual(report as unknown as ManifestScanReport);
    });
  });

  test('loadScanManifestBaselineReport throws BASELINE_INVALID for bad JSON and non-object values', async () => {
    await withTempDir(async (dir) => {
      for (const raw of ['{not json', '', '[]', '"text"', '42', 'null']) {
        const file = join(dir, 'bad.json');
        writeFileSync(file, raw, 'utf8');
        const error = await expectOperational(
          Promise.resolve().then(() => loadScanManifestBaselineReport(file)),
          'BASELINE_INVALID',
        );
        expect(error.message).toContain('bad.json');
      }
    });
  });

  test('loadScanManifestBaselineReport rejects structurally invalid reports with BASELINE_INVALID', async () => {
    await withTempDir(async (dir) => {
      const cases: Array<{ label: string; mutate: (report: Record<string, any>) => void; reason: string }> = [
        { label: 'missing reportVersion', mutate: (r) => delete r.reportVersion, reason: 'reportVersion' },
        { label: 'wrong reportVersion', mutate: (r) => (r.reportVersion = 2), reason: 'reportVersion' },
        { label: 'missing endpoints', mutate: (r) => delete r.endpoints, reason: 'endpoints' },
        { label: 'endpoints not array', mutate: (r) => (r.endpoints = {}), reason: 'endpoints' },
        { label: 'missing summary', mutate: (r) => delete r.summary, reason: 'summary' },
        { label: 'summary not object', mutate: (r) => (r.summary = []), reason: 'summary' },
        { label: 'summary field string', mutate: (r) => (r.summary.scanned = '1'), reason: 'summary.scanned' },
        { label: 'summary field negative', mutate: (r) => (r.summary.fail = -1), reason: 'summary.fail' },
        { label: 'summary field float', mutate: (r) => (r.summary.pass = 1.5), reason: 'summary.pass' },
        { label: 'summary missing skipped', mutate: (r) => delete r.summary.skipped, reason: 'summary.skipped' },
        { label: 'bad verdict', mutate: (r) => (r.summary.verdict = 'ok'), reason: 'summary.verdict' },
        { label: 'endpoint not object', mutate: (r) => (r.endpoints = [null]), reason: 'endpoints[0]' },
        { label: 'empty method', mutate: (r) => (r.endpoints[0].method = ''), reason: 'endpoints[0].method' },
        { label: 'missing path', mutate: (r) => delete r.endpoints[0].path, reason: 'endpoints[0].path' },
        { label: 'bad status', mutate: (r) => (r.endpoints[0].status = 'verified'), reason: 'endpoints[0].status' },
        { label: 'findings not array', mutate: (r) => (r.endpoints[0].findings = null), reason: 'endpoints[0].findings' },
        { label: 'finding not object', mutate: (r) => (r.endpoints[0].findings = ['x']), reason: 'findings[0]' },
        { label: 'finding empty id', mutate: (r) => (r.endpoints[0].findings[0].id = ''), reason: 'findings[0].id' },
        { label: 'finding bad status', mutate: (r) => (r.endpoints[0].findings[0].status = 'error'), reason: 'findings[0].status' },
        { label: 'finding non-string message', mutate: (r) => (r.endpoints[0].findings[0].message = 1), reason: 'findings[0].message' },
        { label: 'finding non-string title', mutate: (r) => (r.endpoints[0].findings[0].title = 5), reason: 'findings[0].title' },
        {
          label: 'error endpoint without error object',
          mutate: (r) => {
            r.endpoints[0].status = 'error';
            r.endpoints[0].findings = [];
            r.endpoints[0].error = null;
          },
          reason: 'endpoints[0].error',
        },
        {
          label: 'error endpoint with empty code',
          mutate: (r) => {
            r.endpoints[0].status = 'error';
            r.endpoints[0].findings = [];
            r.endpoints[0].error = { code: '', message: 'x' };
          },
          reason: 'endpoints[0].error.code',
        },
        {
          label: 'error endpoint with non-string message',
          mutate: (r) => {
            r.endpoints[0].status = 'error';
            r.endpoints[0].findings = [];
            r.endpoints[0].error = { code: 'FETCH_FAILED', message: 7 };
          },
          reason: 'endpoints[0].error.message',
        },
      ];
      for (const entry of cases) {
        const report = minimalBaselineJson();
        entry.mutate(report);
        const file = join(dir, 'case.json');
        writeFileSync(file, JSON.stringify(report), 'utf8');
        let caught: unknown;
        try {
          loadScanManifestBaselineReport(file);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DoctorOperationalError);
        const operational = caught as DoctorOperationalError;
        expect(operational.code).toBe('BASELINE_INVALID');
        expect(operational.message).toContain(entry.reason);
      }
    });
  });

  test('scanManifest rejects failOnNew without baseline (BASELINE_REQUIRED) and bad baselines before any request', async () => {
    await withTempDir(async (dir) => {
      const file = writeManifest(dir, baselineManifest());
      let fetchCalls = 0;
      const fetchImpl = async () => {
        fetchCalls += 1;
        return challengeResponse(v2Challenge());
      };
      const required = await expectOperational(
        scanManifest({ file, failOnNew: true, fetchImpl }),
        'BASELINE_REQUIRED',
      );
      expect(required.message).toContain('baseline');
      expect(fetchCalls).toBe(0);

      const badBaseline = join(dir, 'bad.json');
      writeFileSync(badBaseline, '{"reportVersion":1,"endpoints":[],"summary":{}}', 'utf8');
      await expectOperational(scanManifest({ file, baseline: badBaseline, fetchImpl }), 'BASELINE_INVALID');
      await expectOperational(
        scanManifest({ file, baseline: join(dir, 'missing.json'), fetchImpl }),
        'BASELINE_READ_FAILED',
      );
      expect(fetchCalls).toBe(0);
    });
  });

  test('report structure is unchanged without a baseline and extended only with one', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest([endpoint('GET', '/v1/clean')]));
        const plain = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        expect('baseline' in plain).toBe(false);
        expect('comparison' in plain).toBe(false);
        expect('failOnNew' in plain.options).toBe(false);
        expect(Object.keys(plain.options)).toEqual(['concurrency', 'timeoutMs', 'includeReports']);

        const baselineFile = join(dir, 'baseline.json');
        writeFileSync(baselineFile, formatManifestScanJsonReport(plain), 'utf8');
        const compared = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          baseline: baselineFile,
          failOnNew: true,
        });
        expect(compared.options).toEqual({
          concurrency: 4,
          timeoutMs: 8000,
          includeReports: false,
          failOnNew: true,
        });
        expect(compared.baseline).toEqual({ file: baselineFile, summary: plain.summary });
        expect(compared.comparison).toEqual({
          new: [],
          fixed: [],
          unchangedCount: 0,
          newFails: 0,
          newWarns: 0,
          resolvedFails: 0,
          resolvedWarns: 0,
          newErrors: 0,
          resolvedErrors: 0,
        });
        expect(compared.endpoints).toEqual(plain.endpoints);
        expect(compared.summary).toEqual(plain.summary);
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// CLI: baseline generation, same-scenario rerun, URL independence
// ---------------------------------------------------------------------------

describe('CLI scan-manifest baseline comparison', () => {
  test('same scenario against its own baseline reports no new/fixed and only unchanged problems', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, baselineManifest());
        const baselineFile = join(dir, 'baseline.json');
        const first = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(first.exitCode).toBe(1);
        expect(first.stdout).toBe('');
        const baselineReport = parseJson(readFileSync(baselineFile, 'utf8'));
        expect(baselineReport.summary).toEqual({
          endpointsTotal: 5,
          scanned: 3,
          skipped: 1,
          error: 1,
          pass: 33,
          warn: 1,
          fail: 3,
          verdict: 'fail',
        });
        expect('baseline' in baselineReport).toBe(false);
        expect('comparison' in baselineReport).toBe(false);

        const second = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--baseline',
          baselineFile,
          '--format',
          'json',
        ]);
        // Without --fail-on-new the exit code keeps the full-report semantics (old fails still exit 1).
        expect(second.exitCode).toBe(1);
        const report = parseJson(second.stdout);
        expect(report.baseline).toEqual({ file: baselineFile, summary: baselineReport.summary });
        expect(report.comparison).toEqual({
          new: [],
          fixed: [],
          unchangedCount: 5,
          newFails: 0,
          newWarns: 0,
          resolvedFails: 0,
          resolvedWarns: 0,
          newErrors: 0,
          resolvedErrors: 0,
        });
        expect(report.options).toEqual({
          concurrency: 4,
          timeoutMs: 40,
          includeReports: false,
          failOnNew: false,
        });
        // The current summary still truthfully reports the old problems.
        expect(report.summary).toEqual(baselineReport.summary);

        // --fail-on-new ignores the unchanged old fail/warn/error problems -> exit 0.
        const gated = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(gated.exitCode).toBe(0);
        const gatedReport = parseJson(gated.stdout);
        expect(gatedReport.comparison.new).toEqual([]);
        expect(gatedReport.comparison.fixed).toEqual([]);
        expect(gatedReport.comparison.unchangedCount).toBe(5);
        expect(gatedReport.summary.verdict).toBe('fail');
        expect(gatedReport.summary.fail).toBe(3);
        expect(gatedReport.summary.error).toBe(1);

        // Deterministic output: identical inputs produce byte-identical JSON (no timestamps).
        const repeat = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(repeat.exitCode).toBe(0);
        expect(repeat.stdout).toBe(gated.stdout);
      });
    } finally {
      server.stop();
    }
  });

  test('changed fixture classifies new/fixed/unchanged problems and counts', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const baselineFileManifest = writeManifest(dir, baselineManifest(), 'baseline.yaml');
        const baselineRun = await runCli([
          'scan-manifest',
          baselineFileManifest,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(baselineRun.exitCode).toBe(1);

        // Current state: /v1/broken is fixed (now serves a clean challenge),
        // /v1/slow is fixed (timeout raised so it answers), /v1/warn unchanged,
        // add GET /v1/new-fail (3 new fails) and POST /v1/warn-post (1 new warn).
        server.setRoute('/v1/broken', 'clean');
        const currentFile = writeManifest(
          dir,
          makeManifest([
            endpoint('GET', '/v1/clean'),
            endpoint('GET', '/v1/warn'),
            endpoint('GET', '/v1/broken'),
            endpoint('GET', '/v1/slow'),
            endpoint('GET', '/v1/cities/{city}'),
            endpoint('GET', '/v1/new-fail'),
            endpoint('POST', '/v1/warn-post'),
          ]),
          'current.yaml',
        );
        const run = await runCli([
          'scan-manifest',
          currentFile,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '3000',
          '--baseline',
          baselineFile,
          '--format',
          'json',
        ]);
        // Without --fail-on-new the new fails keep the full semantics -> exit 1.
        expect(run.exitCode).toBe(1);
        const report = parseJson(run.stdout);
        const comparison = report.comparison;

        expect(comparison.new.map((item: any) => `${item.kind}|${item.method} ${item.path}|${item.ruleId}|${item.status}`)).toEqual([
          'finding-fail|GET /v1/new-fail|X402-001|fail',
          'finding-fail|GET /v1/new-fail|X402-002|fail',
          'finding-fail|GET /v1/new-fail|X402-003|fail',
          'finding-warn|POST /v1/warn-post|X402-007|warn',
        ]);
        expect(comparison.fixed.map((item: any) => `${item.kind}|${item.method} ${item.path}|${item.ruleId}|${item.status}`)).toEqual([
          'finding-fail|GET /v1/broken|X402-001|fail',
          'finding-fail|GET /v1/broken|X402-002|fail',
          'finding-fail|GET /v1/broken|X402-003|fail',
          'endpoint-error|GET /v1/slow|null|error',
        ]);
        expect(comparison).toMatchObject({
          unchangedCount: 1,
          newFails: 3,
          newWarns: 1,
          newErrors: 0,
          resolvedFails: 3,
          resolvedWarns: 0,
          resolvedErrors: 1,
        });
        expect(comparison.new).toHaveLength(4);
        expect(comparison.fixed).toHaveLength(4);

        // Item fields: endpoint path/method, rule id, status, title, message and stable key.
        const newFail = comparison.new[0];
        expect(newFail).toMatchObject({
          kind: 'finding-fail',
          severity: 'error',
          method: 'GET',
          path: '/v1/new-fail',
          ruleId: 'X402-001',
          status: 'fail',
          title: '402 响应包含可解析的 x402 challenge',
          key: 'finding:fail:["GET","/v1/new-fail","X402-001"]',
        });
        expect(typeof newFail.message).toBe('string');
        expect(newFail.message.length).toBeGreaterThan(0);
        const newWarn = comparison.new[3];
        expect(newWarn).toMatchObject({
          kind: 'finding-warn',
          severity: 'warning',
          method: 'POST',
          path: '/v1/warn-post',
          ruleId: 'X402-007',
          status: 'warn',
          key: 'finding:warn:["POST","/v1/warn-post","X402-007"]',
        });
        const fixedError = comparison.fixed[3];
        expect(fixedError).toMatchObject({
          kind: 'endpoint-error',
          severity: 'error',
          method: 'GET',
          path: '/v1/slow',
          ruleId: null,
          status: 'error',
          title: null,
          key: 'endpoint:error:["GET","/v1/slow","FETCH_FAILED"]',
        });
        expect(fixedError.message).toContain('FETCH_FAILED');

        // Current summary: clean 17 + warn 16p/1w + fixed broken 17p + fixed slow 17p +
        // new-fail 0p/3f + warn-post 16p/1w = 83 pass / 2 warn / 3 fail.
        expect(report.summary).toEqual({
          endpointsTotal: 7,
          scanned: 6,
          skipped: 1,
          error: 0,
          pass: 83,
          warn: 2,
          fail: 3,
          verdict: 'fail',
        });
        expect(report.baseline.summary.verdict).toBe('fail');

        // --fail-on-new blocks on the new fails -> exit 1.
        const gated = await runCli([
          'scan-manifest',
          currentFile,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '3000',
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(gated.exitCode).toBe(1);
        expect(parseJson(gated.stdout).comparison.newFails).toBe(3);
      });
    } finally {
      server.stop();
    }
  });

  test('keys are independent of --base-url host/port and endpoint query strings', async () => {
    const serverA = startFixtureServer();
    const serverB = startFixtureServer();
    installDefaultRoutes(serverA);
    installDefaultRoutes(serverB);
    try {
      expect(serverA.port).not.toBe(serverB.port);
      await withTempDir(async (dir) => {
        const manifest = makeManifest([
          endpoint('GET', '/v1/clean', { example_request: { query: { city: 'demo' } } }),
          endpoint('GET', '/v1/warn', { example_request: { query: { units: 'metric' } } }),
          endpoint('GET', '/v1/broken'),
          endpoint('GET', '/v1/slow'),
        ]);
        const baselineFile = join(dir, 'baseline.json');
        // Baseline scanned against server A (port A).
        const baselineRun = await runCli([
          'scan-manifest',
          writeManifest(dir, manifest, 'baseline.yaml'),
          '--base-url',
          serverA.baseUrl,
          '--timeout',
          '40',
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(baselineRun.exitCode).toBe(1);
        const baselineReport = parseJson(readFileSync(baselineFile, 'utf8'));
        expect(baselineReport.target.base_url).toBe(serverA.baseUrl);
        expect(baselineReport.endpoints[0].url).toBe(`${serverA.baseUrl}/v1/clean?city=demo`);

        // Current run scanned against server B (different port) with the same manifest.
        const currentRun = await runCli([
          'scan-manifest',
          writeManifest(dir, manifest, 'current.yaml'),
          '--base-url',
          serverB.baseUrl,
          '--timeout',
          '40',
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(currentRun.exitCode).toBe(0);
        const currentReport = parseJson(currentRun.stdout);
        expect(currentReport.target.base_url).toBe(serverB.baseUrl);
        expect(currentReport.endpoints[0].url).toBe(`${serverB.baseUrl}/v1/clean?city=demo`);
        expect(currentReport.endpoints[0].url).not.toBe(baselineReport.endpoints[0].url);
        // Every problem matched despite the different host/port and query strings.
        expect(currentReport.comparison.new).toEqual([]);
        expect(currentReport.comparison.fixed).toEqual([]);
        expect(currentReport.comparison.unchangedCount).toBe(5);
        expect(currentReport.comparison.newFails).toBe(0);
        expect(currentReport.comparison.newWarns).toBe(0);
        expect(currentReport.comparison.newErrors).toBe(0);
        // No key contains the port or URL.
        const allKeys = [
          ...collectManifestIssues(currentReport as ManifestScanReport).map((item) => item.key),
        ];
        expect(allKeys.every((key) => !key.includes(String(serverA.port)) && !key.includes(String(serverB.port)))).toBe(true);
        expect(allKeys.every((key) => !key.includes('city=demo'))).toBe(true);
      });
    } finally {
      serverA.stop();
      serverB.stop();
    }
  });

  test('reordered endpoints and changed messages do not change matching', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const baselineRun = await runCli([
          'scan-manifest',
          writeManifest(dir, baselineManifest(), 'baseline.yaml'),
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(baselineRun.exitCode).toBe(1);

        // Reverse endpoint order; index changes, method+path stay the same.
        const reversed = makeManifest([
          endpoint('GET', '/v1/cities/{city}'),
          endpoint('GET', '/v1/slow'),
          endpoint('GET', '/v1/broken'),
          endpoint('GET', '/v1/warn'),
          endpoint('GET', '/v1/clean'),
        ]);
        const run = await runCli([
          'scan-manifest',
          writeManifest(dir, reversed, 'reversed.yaml'),
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(run.exitCode).toBe(0);
        const report = parseJson(run.stdout);
        expect(report.comparison.new).toEqual([]);
        expect(report.comparison.fixed).toEqual([]);
        expect(report.comparison.unchangedCount).toBe(5);
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// CLI: --fail-on-new exit-code semantics
// ---------------------------------------------------------------------------

describe('CLI scan-manifest --fail-on-new exit codes', () => {
  test('old unchanged problems never block; new warn only blocks with --fail-on-warn', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const baselineManifestPath = writeManifest(
          dir,
          makeManifest([endpoint('GET', '/v1/warn'), endpoint('GET', '/v1/broken')]),
          'baseline.yaml',
        );
        const baselineRun = await runCli([
          'scan-manifest',
          baselineManifestPath,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(baselineRun.exitCode).toBe(1);

        // Same manifest: old warn (X402-007) + old 3 fails are unchanged.
        const same = await runCli([
          'scan-manifest',
          baselineManifestPath,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(same.exitCode).toBe(0);
        const sameReport = parseJson(same.stdout);
        expect(sameReport.comparison).toMatchObject({ unchangedCount: 4, newFails: 0, newWarns: 0, newErrors: 0 });
        expect(sameReport.summary.verdict).toBe('fail');

        // Same manifest with --fail-on-new --fail-on-warn: old warnings still do not block.
        const sameStrict = await runCli([
          'scan-manifest',
          baselineManifestPath,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--fail-on-warn',
          '--format',
          'json',
        ]);
        expect(sameStrict.exitCode).toBe(0);

        // Same manifest WITHOUT --fail-on-new keeps the full semantics (old fails / old warn block).
        const full = await runCli([
          'scan-manifest',
          baselineManifestPath,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--format',
          'json',
        ]);
        expect(full.exitCode).toBe(1);
        expect(parseJson(full.stdout).comparison.unchangedCount).toBe(4);
        const fullStrict = await runCli([
          'scan-manifest',
          baselineManifestPath,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--fail-on-warn',
          '--format',
          'json',
        ]);
        expect(fullStrict.exitCode).toBe(1);

        // Add a new warn endpoint only: newWarns=1, newFails=0, newErrors=0.
        const withNewWarn = writeManifest(
          dir,
          makeManifest([
            endpoint('GET', '/v1/warn'),
            endpoint('GET', '/v1/broken'),
            endpoint('GET', '/v1/warn2'),
          ]),
          'with-new-warn.yaml',
        );
        const gatedWarn = await runCli([
          'scan-manifest',
          withNewWarn,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(gatedWarn.exitCode).toBe(0);
        const gatedWarnReport = parseJson(gatedWarn.stdout);
        expect(gatedWarnReport.comparison).toMatchObject({
          unchangedCount: 4,
          newFails: 0,
          newWarns: 1,
          newErrors: 0,
          resolvedFails: 0,
          resolvedWarns: 0,
          resolvedErrors: 0,
        });
        expect(gatedWarnReport.comparison.new.map((item: any) => item.key)).toEqual([
          'finding:warn:["GET","/v1/warn2","X402-007"]',
        ]);

        const strictWarn = await runCli([
          'scan-manifest',
          withNewWarn,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--fail-on-warn',
          '--format',
          'json',
        ]);
        expect(strictWarn.exitCode).toBe(1);
        expect(parseJson(strictWarn.stdout).comparison.newWarns).toBe(1);
      });
    } finally {
      server.stop();
    }
  });

  test('old unchanged warnings alone do not block with --fail-on-new + --fail-on-warn', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest([endpoint('GET', '/v1/warn')]));
        const baselineFile = join(dir, 'baseline.json');
        const first = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        // warn only -> full semantics exit 0.
        expect(first.exitCode).toBe(0);
        expect(parseJson(readFileSync(baselineFile, 'utf8')).summary.verdict).toBe('warn');

        const gated = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--fail-on-warn',
          '--format',
          'json',
        ]);
        expect(gated.exitCode).toBe(0);
        expect(parseJson(gated.stdout).comparison).toMatchObject({
          unchangedCount: 1,
          newFails: 0,
          newWarns: 0,
          newErrors: 0,
        });

        // Without --fail-on-new, --fail-on-warn still blocks on the current warning.
        const strictFull = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--baseline',
          baselineFile,
          '--fail-on-warn',
          '--format',
          'json',
        ]);
        expect(strictFull.exitCode).toBe(1);
      });
    } finally {
      server.stop();
    }
  });

  test('new endpoint errors block with --fail-on-new; unchanged old endpoint errors do not', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const cleanBaseline = writeManifest(
          dir,
          makeManifest([endpoint('GET', '/v1/clean')]),
          'clean.yaml',
        );
        const first = await runCli([
          'scan-manifest',
          cleanBaseline,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(first.exitCode).toBe(0);

        const withSlow = writeManifest(
          dir,
          makeManifest([endpoint('GET', '/v1/clean'), endpoint('GET', '/v1/slow')]),
          'with-slow.yaml',
        );
        const newError = await runCli([
          'scan-manifest',
          withSlow,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(newError.exitCode).toBe(1);
        const newErrorReport = parseJson(newError.stdout);
        expect(newErrorReport.comparison).toMatchObject({
          unchangedCount: 0,
          newFails: 0,
          newWarns: 0,
          newErrors: 1,
          resolvedErrors: 0,
        });
        expect(newErrorReport.comparison.new[0]).toMatchObject({
          kind: 'endpoint-error',
          method: 'GET',
          path: '/v1/slow',
          ruleId: null,
          status: 'error',
          key: 'endpoint:error:["GET","/v1/slow","FETCH_FAILED"]',
        });
        // New endpoint error also blocks without --fail-on-warn.
        expect(newErrorReport.summary.error).toBe(1);

        // Baseline that already contains the endpoint error: unchanged error does not block.
        const errorBaselineFile = join(dir, 'error-baseline.json');
        const errorBaselineRun = await runCli([
          'scan-manifest',
          withSlow,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--format',
          'json',
          '--out',
          errorBaselineFile,
        ]);
        expect(errorBaselineRun.exitCode).toBe(1);
        const unchangedError = await runCli([
          'scan-manifest',
          withSlow,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--baseline',
          errorBaselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(unchangedError.exitCode).toBe(0);
        const unchangedReport = parseJson(unchangedError.stdout);
        expect(unchangedReport.comparison).toMatchObject({
          unchangedCount: 1,
          newFails: 0,
          newWarns: 0,
          newErrors: 0,
        });
        expect(unchangedReport.summary.verdict).toBe('fail');
      });
    } finally {
      server.stop();
    }
  });

  test('--fail-on-new without --baseline is a usage error (exit 2) and sends no requests', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest([endpoint('GET', '/v1/clean')]));
        for (const args of [
          ['scan-manifest', file, '--fail-on-new', '--base-url', server.baseUrl],
          ['scan-manifest', file, '--fail-on-new', '--format', 'json', '--base-url', server.baseUrl],
          ['scan-manifest', file, '--fail-on-new', '--format', 'sarif', '--base-url', server.baseUrl],
        ]) {
          const result = await runCli(args);
          expect(result.exitCode).toBe(2);
          expect(result.stderr).toContain('--fail-on-new requires --baseline <file>');
          expect(result.stdout).toBe('');
        }
        expect(server.requests).toHaveLength(0);
      });
    } finally {
      server.stop();
    }
  });

  test('--config and --fail-on-new together: a config-induced new fail blocks; --concurrency/--include-reports combine', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest([endpoint('GET', '/v1/clean')]));
        const baselineFile = join(dir, 'baseline.json');
        const first = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(first.exitCode).toBe(0);

        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ supportedSchemes: ['upto'] }), 'utf8');
        const run = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--config',
          configPath,
          '--concurrency',
          '1',
          '--include-reports',
          '--baseline',
          baselineFile,
          '--fail-on-new',
          '--format',
          'json',
        ]);
        expect(run.exitCode).toBe(1);
        const report = parseJson(run.stdout);
        expect(report.options).toEqual({
          concurrency: 1,
          timeoutMs: 8000,
          includeReports: true,
          failOnNew: true,
        });
        expect(report.endpoints[0].scanReport).not.toBeNull();
        expect(report.comparison.newFails).toBe(1);
        expect(report.comparison.newWarns).toBe(0);
        expect(report.comparison.newErrors).toBe(0);
        expect(report.comparison.new[0]).toMatchObject({
          ruleId: 'X402-013',
          path: '/v1/clean',
          kind: 'finding-fail',
        });
        expect(report.comparison.new[0].message).not.toBe('');
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// CLI: baseline errors
// ---------------------------------------------------------------------------

describe('CLI scan-manifest baseline errors', () => {
  test('missing baseline file exits 2 with BASELINE_READ_FAILED in json/sarif/human modes and sends no requests', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest([endpoint('GET', '/v1/clean')]));
        const missing = join(dir, 'missing-baseline.json');

        const json = await runCli(['scan-manifest', file, '--base-url', server.baseUrl, '--baseline', missing, '--format', 'json']);
        expect(json.exitCode).toBe(2);
        expect(parseJson(json.stdout).error.code).toBe('BASELINE_READ_FAILED');
        expect(parseJson(json.stdout).error.message).toContain('missing-baseline.json');

        const sarif = await runCli(['scan-manifest', file, '--base-url', server.baseUrl, '--baseline', missing, '--format', 'sarif']);
        expect(sarif.exitCode).toBe(2);
        expect(parseJson(sarif.stdout).error.code).toBe('BASELINE_READ_FAILED');

        const human = await runCli(['scan-manifest', file, '--base-url', server.baseUrl, '--baseline', missing]);
        expect(human.exitCode).toBe(2);
        expect(human.stdout).toBe('');
        expect(human.stderr).toContain('BASELINE_READ_FAILED');

        // Empty --baseline= value is a read failure, not a crash.
        const empty = await runCli(['scan-manifest', file, '--base-url', server.baseUrl, '--baseline=', '--format', 'json']);
        expect(empty.exitCode).toBe(2);
        expect(parseJson(empty.stdout).error.code).toBe('BASELINE_READ_FAILED');

        // --baseline without a value is a usage error on stderr.
        const missingValue = await runCli(['scan-manifest', file, '--baseline']);
        expect(missingValue.exitCode).toBe(2);
        expect(missingValue.stderr).toContain('--baseline requires a value');

        expect(server.requests).toHaveLength(0);
      });
    } finally {
      server.stop();
    }
  });

  test('bad baseline JSON and structurally invalid baselines exit 2 with BASELINE_INVALID', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest([endpoint('GET', '/v1/clean')]));

        const badJson = join(dir, 'bad.json');
        writeFileSync(badJson, '{definitely not json', 'utf8');
        const badJsonRun = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--baseline', badJson, '--fail-on-new', '--format', 'json',
        ]);
        expect(badJsonRun.exitCode).toBe(2);
        expect(parseJson(badJsonRun.stdout).error.code).toBe('BASELINE_INVALID');
        expect(parseJson(badJsonRun.stdout).error.message).toContain('bad.json');

        const wrongShape = join(dir, 'wrong-shape.json');
        writeFileSync(wrongShape, JSON.stringify({ reportVersion: 1, endpoints: [], summary: { verdict: 'pass' } }), 'utf8');
        const wrongShapeRun = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--baseline', wrongShape, '--format', 'json',
        ]);
        expect(wrongShapeRun.exitCode).toBe(2);
        expect(parseJson(wrongShapeRun.stdout).error.code).toBe('BASELINE_INVALID');
        expect(parseJson(wrongShapeRun.stdout).error.message).toContain('summary.endpointsTotal');

        // A check-catalog report (different report shape) is not a valid scan-manifest baseline.
        const catalogShape = join(dir, 'catalog.json');
        writeFileSync(
          catalogShape,
          JSON.stringify({
            reportVersion: 1,
            target: { directory: 'services' },
            files: [],
            catalogFindings: [],
            summary: { filesTotal: 0, filesPass: 0, filesFail: 0, errors: 0, warnings: 0, catalogFindings: 0, catalogErrors: 0, catalogWarnings: 0, verdict: 'pass' },
          }),
          'utf8',
        );
        const catalogShapeRun = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--baseline', catalogShape, '--format', 'json',
        ]);
        expect(catalogShapeRun.exitCode).toBe(2);
        expect(parseJson(catalogShapeRun.stdout).error.code).toBe('BASELINE_INVALID');

        const human = await runCli(['scan-manifest', file, '--base-url', server.baseUrl, '--baseline', badJson]);
        expect(human.exitCode).toBe(2);
        expect(human.stderr).toContain('BASELINE_INVALID');

        const sarif = await runCli(['scan-manifest', file, '--base-url', server.baseUrl, '--baseline', badJson, '--format', 'sarif']);
        expect(sarif.exitCode).toBe(2);
        expect(parseJson(sarif.stdout).error.code).toBe('BASELINE_INVALID');

        // Invalid baseline fails before any endpoint request is sent.
        expect(server.requests).toHaveLength(0);
      });
    } finally {
      server.stop();
    }
  });

  test('report generated with a baseline can itself be used as the next baseline (chained)', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest([endpoint('GET', '/v1/warn'), endpoint('GET', '/v1/broken')]));
        const firstBaseline = join(dir, 'b1.json');
        const run1 = await runCli(['scan-manifest', file, '--base-url', server.baseUrl, '--format', 'json', '--out', firstBaseline]);
        expect(run1.exitCode).toBe(1);
        const second = join(dir, 'b2.json');
        const run2 = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--baseline', firstBaseline, '--format', 'json', '--out', second,
        ]);
        expect(run2.exitCode).toBe(1);
        const b2 = parseJson(readFileSync(second, 'utf8'));
        expect(b2.comparison.unchangedCount).toBe(4);
        expect(b2.baseline.file).toBe(firstBaseline);

        // b2 contains baseline/comparison fields but is still accepted as a baseline input.
        const run3 = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--baseline', second, '--fail-on-new', '--format', 'json',
        ]);
        expect(run3.exitCode).toBe(0);
        const report3 = parseJson(run3.stdout);
        expect(report3.baseline.file).toBe(second);
        expect(report3.baseline.summary).toEqual(b2.summary);
        expect(report3.comparison.unchangedCount).toBe(4);
        expect(report3.comparison.new).toEqual([]);
        expect(report3.comparison.fixed).toEqual([]);
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// SARIF with baseline
// ---------------------------------------------------------------------------

describe('scan-manifest SARIF baselineState and run properties', () => {
  test('changed scenario: results carry baselineState, fixed problems are only in run properties', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const baselineManifestPath = writeManifest(dir, baselineManifest(), 'baseline.yaml');
        const baselineRun = await runCli([
          'scan-manifest', baselineManifestPath, '--base-url', server.baseUrl, '--timeout', '40', '--format', 'json', '--out', baselineFile,
        ]);
        expect(baselineRun.exitCode).toBe(1);

        // /v1/broken now serves a clean challenge; /v1/slow answers within the timeout.
        server.setRoute('/v1/broken', 'clean');
        const currentFile = writeManifest(
          dir,
          makeManifest([
            endpoint('GET', '/v1/clean'),
            endpoint('GET', '/v1/warn'),
            endpoint('GET', '/v1/broken'),
            endpoint('GET', '/v1/slow'),
            endpoint('GET', '/v1/new-fail'),
          ]),
          'current.yaml',
        );
        // Without baseline (timeout high enough that /v1/slow answers cleanly).
        const plainRun = await runCli([
          'scan-manifest', currentFile, '--base-url', server.baseUrl, '--timeout', '3000', '--format', 'sarif',
        ]);
        expect(plainRun.exitCode).toBe(1);
        const plainSarif = parseJson(plainRun.stdout);
        expect(plainSarif.runs[0].properties).toBeUndefined();
        expect(plainSarif.runs[0].results.every((result: any) => !('baselineState' in result))).toBe(true);

        const baselineSarifRun = await runCli([
          'scan-manifest', currentFile, '--base-url', server.baseUrl, '--timeout', '3000', '--baseline', baselineFile, '--format', 'sarif',
        ]);
        // Without --fail-on-new, new fails still exit 1 (full semantics).
        expect(baselineSarifRun.exitCode).toBe(1);
        const sarif = parseJson(baselineSarifRun.stdout);
        const run = sarif.runs[0];
        // Current problems: 1 unchanged warn (/v1/warn) + 3 new fails (/v1/new-fail).
        // Fixed baseline problems (/v1/broken fails + /v1/slow error) are NOT results.
        expect(run.results.map((result: any) => `${result.ruleId}:${result.properties.endpointPath}`)).toEqual([
          'X402-007:/v1/warn',
          'X402-001:/v1/new-fail',
          'X402-002:/v1/new-fail',
          'X402-003:/v1/new-fail',
        ]);
        expect(run.results.map((result: any) => result.baselineState)).toEqual([
          'unchanged',
          'new',
          'new',
          'new',
        ]);
        expect(run.results.map((result: any) => result.level)).toEqual(['warning', 'error', 'error', 'error']);
        expect(run.results.some((result: any) => result.properties.endpointPath === '/v1/broken')).toBe(false);
        expect(run.results.some((result: any) => result.ruleId === X402_NET_RULE_ID)).toBe(false);
        expect(run.tool.driver.rules.map((rule: any) => rule.id)).toEqual(['X402-001', 'X402-002', 'X402-003', 'X402-007']);
        for (const result of run.results) {
          expect(run.tool.driver.rules[result.ruleIndex ?? -1].id).toBe(result.ruleId);
        }

        const baselineProps = run.properties['x402Doctor/baseline'];
        expect(baselineProps).toMatchObject({
          file: baselineFile,
          newCount: 3,
          fixedCount: 4,
          unchangedCount: 1,
          newFails: 3,
          newWarns: 0,
          resolvedFails: 3,
          resolvedWarns: 0,
          newErrors: 0,
          resolvedErrors: 1,
        });
        expect(baselineProps.fixed.map((item: any) => `${item.kind}|${item.method} ${item.path}|${item.ruleId}`)).toEqual([
          'finding-fail|GET /v1/broken|X402-001',
          'finding-fail|GET /v1/broken|X402-002',
          'finding-fail|GET /v1/broken|X402-003',
          'endpoint-error|GET /v1/slow|null',
        ]);
        // locations/artifacts/fingerprints/ruleIndex are identical to the no-baseline SARIF.
        expect(run.results.map((result: any) => result.partialFingerprints)).toEqual(
          plainSarif.runs[0].results.map((result: any) => result.partialFingerprints),
        );
        expect(run.results.map((result: any) => result.locations)).toEqual(
          plainSarif.runs[0].results.map((result: any) => result.locations),
        );
        expect(run.artifacts).toEqual(plainSarif.runs[0].artifacts);
        for (const result of run.results) {
          expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBeDefined();
          expect(result.locations[0].physicalLocation.artifactLocation.uri).toBe(toSarifUri(currentFile));
        }

        // --fail-on-new --format sarif exits 1 (new fails) but still emits the same annotated log.
        const gated = await runCli([
          'scan-manifest', currentFile, '--base-url', server.baseUrl, '--timeout', '3000', '--baseline', baselineFile, '--fail-on-new', '--format', 'sarif',
        ]);
        expect(gated.exitCode).toBe(1);
        expect(parseJson(gated.stdout)).toEqual(sarif);
      });
    } finally {
      server.stop();
    }
  });

  test('all unchanged: SARIF results are unchanged and --fail-on-new exits 0', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const file = writeManifest(dir, baselineManifest());
        const first = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40', '--format', 'json', '--out', baselineFile,
        ]);
        expect(first.exitCode).toBe(1);

        const run = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40', '--baseline', baselineFile, '--fail-on-new', '--format', 'sarif',
        ]);
        expect(run.exitCode).toBe(0);
        const sarif = parseJson(run.stdout);
        const results = sarif.runs[0].results;
        expect(results).toHaveLength(5);
        expect(results.every((result: any) => result.baselineState === 'unchanged')).toBe(true);
        expect(sarif.runs[0].properties['x402Doctor/baseline']).toMatchObject({
          file: baselineFile,
          newCount: 0,
          fixedCount: 0,
          unchangedCount: 5,
          newFails: 0,
          newWarns: 0,
          newErrors: 0,
          resolvedFails: 0,
          resolvedWarns: 0,
          resolvedErrors: 0,
          fixed: [],
        });
      });
    } finally {
      server.stop();
    }
  });

  test('all fixed: SARIF has no results/artifacts but records fixed problems in run properties', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        // Baseline problems: 3 fails on GET /v1/broken + 1 endpoint error on GET /v1/slow.
        const brokenManifest = writeManifest(
          dir,
          makeManifest([endpoint('GET', '/v1/broken'), endpoint('GET', '/v1/slow')]),
          'broken.yaml',
        );
        const baselineFile = join(dir, 'baseline.json');
        const first = await runCli([
          'scan-manifest', brokenManifest, '--base-url', server.baseUrl, '--timeout', '40', '--format', 'json', '--out', baselineFile,
        ]);
        expect(first.exitCode).toBe(1);
        const baselineReport = parseJson(readFileSync(baselineFile, 'utf8'));
        expect(baselineReport.summary).toMatchObject({ error: 1, fail: 3, warn: 0 });

        // Everything is fixed: /v1/broken now serves a clean challenge and /v1/slow answers.
        server.setRoute('/v1/broken', 'clean');
        const plainRun = await runCli([
          'scan-manifest', brokenManifest, '--base-url', server.baseUrl, '--timeout', '3000', '--format', 'sarif',
        ]);
        expect(plainRun.exitCode).toBe(0);
        expect(parseJson(plainRun.stdout).runs[0].results).toEqual([]);

        const run = await runCli([
          'scan-manifest', brokenManifest, '--base-url', server.baseUrl, '--timeout', '3000',
          '--baseline', baselineFile, '--fail-on-new', '--format', 'sarif',
        ]);
        expect(run.exitCode).toBe(0);
        const sarif = parseJson(run.stdout);
        const runEntry = sarif.runs[0];
        expect(runEntry.results).toEqual([]);
        expect(runEntry.tool.driver.rules).toEqual([]);
        expect(runEntry.artifacts).toBeUndefined();
        const baselineProps = runEntry.properties['x402Doctor/baseline'];
        expect(baselineProps).toMatchObject({
          file: baselineFile,
          newCount: 0,
          fixedCount: 4,
          unchangedCount: 0,
          newFails: 0,
          newWarns: 0,
          newErrors: 0,
          resolvedFails: 3,
          resolvedWarns: 0,
          resolvedErrors: 1,
        });
        expect(baselineProps.fixed.map((item: any) => `${item.kind}|${item.method} ${item.path}|${item.ruleId}`)).toEqual([
          'finding-fail|GET /v1/broken|X402-001',
          'finding-fail|GET /v1/broken|X402-002',
          'finding-fail|GET /v1/broken|X402-003',
          'endpoint-error|GET /v1/slow|null',
        ]);
        // JSON companion: comparison.fixed mirrors the SARIF run properties.
        const jsonRun = await runCli([
          'scan-manifest', brokenManifest, '--base-url', server.baseUrl, '--timeout', '3000',
          '--baseline', baselineFile, '--fail-on-new', '--format', 'json',
        ]);
        expect(jsonRun.exitCode).toBe(0);
        const jsonReport = parseJson(jsonRun.stdout);
        expect(jsonReport.comparison).toEqual({
          new: [],
          fixed: baselineProps.fixed,
          unchangedCount: 0,
          newFails: 0,
          newWarns: 0,
          resolvedFails: 3,
          resolvedWarns: 0,
          newErrors: 0,
          resolvedErrors: 1,
        });
        expect(jsonReport.summary).toMatchObject({ error: 0, fail: 0, warn: 0, verdict: 'pass' });
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Human output and --out
// ---------------------------------------------------------------------------

describe('scan-manifest baseline human output and --out', () => {
  test('human output appends a 基线对比 section with counts and details', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const baselineRun = await runCli([
          'scan-manifest',
          writeManifest(dir, baselineManifest(), 'baseline.yaml'),
          '--base-url',
          server.baseUrl,
          '--timeout',
          '40',
          '--format',
          'json',
          '--out',
          baselineFile,
        ]);
        expect(baselineRun.exitCode).toBe(1);

        const currentFile = writeManifest(
          dir,
          makeManifest([
            endpoint('GET', '/v1/warn'),
            endpoint('GET', '/v1/new-fail'),
            endpoint('GET', '/v1/slow'),
          ]),
          'current.yaml',
        );
        const human = await runCli([
          'scan-manifest',
          currentFile,
          '--base-url',
          server.baseUrl,
          '--timeout',
          '3000',
          '--baseline',
          baselineFile,
        ]);
        expect(human.exitCode).toBe(1);
        expect(human.stderr).toBe('');
        expect(human.stdout).toContain('基线对比');
        expect(human.stdout).toContain(`基线文件  : ${baselineFile}`);
        expect(human.stdout).toContain(
          '基线汇总  : endpointsTotal=5 scanned=3 skipped=1 error=1 pass=33 warn=1 fail=3 verdict=fail',
        );
        // New: 3 fails on /v1/new-fail; fixed: 3 fails on /v1/broken + endpoint error on /v1/slow.
        expect(human.stdout).toContain(
          '对比计数  : new=3（fail 3 / warn 0 / error 0）· fixed=4（fail 3 / warn 0 / error 1）· unchanged=1',
        );
        expect(human.stdout).toContain('新增明细:');
        expect(human.stdout).toContain('[FAIL] GET /v1/new-fail X402-001 402 响应包含可解析的 x402 challenge');
        expect(human.stdout).toContain('[FAIL] GET /v1/new-fail X402-002');
        expect(human.stdout).toContain('[FAIL] GET /v1/new-fail X402-003');
        expect(human.stdout).toContain('已修复明细:');
        expect(human.stdout).toContain('[FAIL] GET /v1/broken X402-001');
        // Endpoint error fixed entry uses the [ERROR] label and endpoint-error marker.
        expect(human.stdout).toContain('[ERROR] GET /v1/slow endpoint-error: 端点请求失败（FETCH_FAILED）');
        // Baseline section comes after the endpoint results / 未评估 line.
        expect(human.stdout.indexOf('基线对比')).toBeGreaterThan(human.stdout.indexOf('未评估'));

        // Same manifest against its own baseline: empty new/fixed details render 无.
        const sameBaseline = join(dir, 'same-baseline.json');
        const sameFirst = await runCli([
          'scan-manifest', currentFile, '--base-url', server.baseUrl, '--timeout', '3000', '--format', 'json', '--out', sameBaseline,
        ]);
        expect(sameFirst.exitCode).toBe(1);
        const sameHuman = await runCli([
          'scan-manifest', currentFile, '--base-url', server.baseUrl, '--timeout', '3000', '--baseline', sameBaseline,
        ]);
        expect(sameHuman.stdout).toContain('对比计数  : new=0（fail 0 / warn 0 / error 0）· fixed=0（fail 0 / warn 0 / error 0）· unchanged=4');
        expect(sameHuman.stdout).toContain('新增明细: 无');
        expect(sameHuman.stdout).toContain('已修复明细: 无');
      });
    } finally {
      server.stop();
    }
  });

  test('human comparison details are capped at 20 items per section', () => {
    expect(MAX_HUMAN_COMPARISON_ITEMS).toBe(20);
    const newItems: ManifestComparisonItem[] = Array.from({ length: 25 }, (_, index) =>
      minimalItem(manifestFindingKey('fail', 'GET', `/v1/p${index}`, 'X402-001'), {
        path: `/v1/p${index}`,
        title: '标题',
        message: `问题 ${index}`,
      }),
    );
    const emptySummary = {
      endpointsTotal: 0,
      scanned: 0,
      skipped: 0,
      error: 0,
      pass: 0,
      warn: 0,
      fail: 0,
      verdict: 'pass' as const,
    };
    const report: ManifestScanReport = {
      reportVersion: 1,
      tool: { name: 'x402-doctor', version: '0.1.0' },
      target: {
        file: 'service.yaml',
        name: 'mock-weather',
        display_name: 'Mock',
        status: 'testnet',
        network: 'eip155:2368',
        base_url: 'https://seller.example.com',
        base_url_source: 'manifest',
      },
      scope: {
        liveNetworkRequests: true,
        unpaidRequestsOnly: true,
        paymentsSent: false,
        onChainSettlementVerified: false,
        readOnly: true,
      },
      options: { concurrency: 4, timeoutMs: 8000, includeReports: false, failOnNew: true },
      endpoints: [],
      summary: emptySummary,
      notEvaluated: [],
      baseline: { file: 'baseline.json', summary: emptySummary },
      comparison: {
        new: newItems,
        fixed: [],
        unchangedCount: 0,
        newFails: 25,
        newWarns: 0,
        resolvedFails: 0,
        resolvedWarns: 0,
        newErrors: 0,
        resolvedErrors: 0,
      },
    };
    const text = formatManifestScanHumanReport(report);
    const newLines = text.split('\n').filter((line) => line.includes('[FAIL] GET /v1/p'));
    expect(newLines).toHaveLength(20);
    expect(text).toContain('… 还有 5 条（完整列表见 --format json）');
    expect(text).toContain('新增明细:');
    expect(text).toContain('对比计数  : new=25（fail 25 / warn 0 / error 0）· fixed=0（fail 0 / warn 0 / error 0）· unchanged=0');
    expect(text).toContain('已修复明细: 无');
    // Full data stays available in JSON.
    const parsed = parseJson<ManifestScanReport>(formatManifestScanJsonReport(report));
    expect(parsed.comparison?.new).toHaveLength(25);
  });

  test('--out writes json/sarif/human reports (stdout empty) and write failures exit 2 with OUTPUT_WRITE_FAILED', async () => {
    const server = startFixtureServer();
    installDefaultRoutes(server);
    try {
      await withTempDir(async (dir) => {
        const baselineFile = join(dir, 'baseline.json');
        const file = writeManifest(dir, baselineManifest());
        const first = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40', '--format', 'json', '--out', baselineFile,
        ]);
        expect(first.exitCode).toBe(1);
        expect(first.stdout).toBe('');

        const jsonOut = join(dir, 'out.json');
        const jsonRun = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40',
          '--baseline', baselineFile, '--fail-on-new', '--format', 'json', '--out', jsonOut,
        ]);
        expect(jsonRun.exitCode).toBe(0);
        expect(jsonRun.stdout).toBe('');
        const written = parseJson(readFileSync(jsonOut, 'utf8'));
        expect(written.baseline.file).toBe(baselineFile);
        expect(written.comparison.unchangedCount).toBe(5);
        expect(written.comparison.new).toEqual([]);

        const sarifOut = join(dir, 'out.sarif');
        const sarifRun = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40',
          '--baseline', baselineFile, '--fail-on-new', '--format', 'sarif', '--out', sarifOut,
        ]);
        expect(sarifRun.exitCode).toBe(0);
        expect(sarifRun.stdout).toBe('');
        const sarif = parseJson(readFileSync(sarifOut, 'utf8'));
        expect(sarif.version).toBe('2.1.0');
        expect(sarif.runs[0].results.every((result: any) => result.baselineState === 'unchanged')).toBe(true);
        expect(sarif.runs[0].properties['x402Doctor/baseline'].unchangedCount).toBe(5);

        const humanOut = join(dir, 'out.txt');
        const humanRun = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40',
          '--baseline', baselineFile, '--fail-on-new', '--format', 'human', '--out', humanOut,
        ]);
        expect(humanRun.exitCode).toBe(0);
        expect(humanRun.stdout).toBe('');
        expect(readFileSync(humanOut, 'utf8')).toContain('基线对比');

        // Unwritable output path -> OUTPUT_WRITE_FAILED (exit 2, structured error in json mode).
        const badOut = join(dir, 'missing-dir', 'out.json');
        const failed = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40',
          '--baseline', baselineFile, '--format', 'json', '--out', badOut,
        ]);
        expect(failed.exitCode).toBe(2);
        expect(parseJson(failed.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');

        const failedHuman = await runCli([
          'scan-manifest', file, '--base-url', server.baseUrl, '--timeout', '40', '--out', badOut,
        ]);
        expect(failedHuman.exitCode).toBe(2);
        expect(failedHuman.stderr).toContain('OUTPUT_WRITE_FAILED');
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

describe('scan-manifest baseline help text', () => {
  test('scan-manifest --help and top-level --help document --baseline, --fail-on-new and --out', async () => {
    const help = await runCli(['scan-manifest', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('--baseline <file>');
    expect(help.stdout).toContain('--fail-on-new');
    expect(help.stdout).toContain('--out <file>');
    expect(help.stdout).toContain('baselineState');
    expect(help.stdout).toContain('BASELINE_READ_FAILED');
    expect(help.stdout).toContain('endpoint errors');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    // Both check-catalog and scan-manifest document --baseline in the top-level help.
    expect(top.stdout.match(/--baseline <file>/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(top.stdout).toContain('scan-manifest --baseline --fail-on-new');
  });
});
