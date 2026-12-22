import { test, expect, describe } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DoctorOperationalError } from '../src/errors.ts';
import { parseManifestFile, parseManifestText } from '../src/manifest.ts';
import { RULE_DEFINITIONS } from '../src/rules.ts';
import {
  SARIF_FINGERPRINT_KEY,
  SARIF_INFORMATION_URI,
  SARIF_SCHEMA_URL,
  X402_NET_RULE_ID,
  buildManifestScanSarif,
  buildScanSarif,
  formatSarifLog,
  sarifFingerprint,
  toSarifUri,
} from '../src/sarif.ts';
import {
  MANIFEST_SCAN_NOT_EVALUATED,
  buildEndpointUrl,
  formatManifestScanHumanReport,
  formatManifestScanJsonReport,
  mapWithConcurrency,
  planEndpointTargets,
  scanManifest,
  type ManifestScanReport,
} from '../src/scan-manifest.ts';
import { scanUrl } from '../src/scanner.ts';
import {
  MOCK_PAY_TO,
  encodeChallenge,
  v2Accept,
  v2Challenge,
} from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');

// ---------------------------------------------------------------------------
// Helpers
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

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: string;
}

interface FixtureServer {
  baseUrl: string;
  requests: RecordedRequest[];
  getPeak: () => number;
  resetPeak: () => void;
  stop: () => void;
}

function startFixtureServer(): FixtureServer {
  const requests: RecordedRequest[] = [];
  let active = 0;
  let peak = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      active += 1;
      peak = Math.max(peak, active);
      const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
      requests.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        headers: Object.fromEntries(request.headers.entries()),
        body,
      });
      try {
        if (
          url.pathname === '/v1/clean' ||
          url.pathname === '/v1/clean-query' ||
          url.pathname === '/v1/clean-post' ||
          url.pathname.startsWith('/v1/delay-')
        ) {
          if (url.pathname.startsWith('/v1/delay-')) await Bun.sleep(60);
          return challengeResponse(v2Challenge());
        }
        if (url.pathname === '/v1/warn') {
          return challengeResponse(
            v2Challenge([v2Accept({ amount: '20000000000000000000000' })]),
          );
        }
        if (url.pathname === '/v1/broken') {
          return new Response(JSON.stringify({ error: 'no challenge here' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.pathname === '/v1/slow') {
          await Bun.sleep(250);
          return challengeResponse(v2Challenge());
        }
        return new Response(JSON.stringify({ error: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      } finally {
        active -= 1;
      }
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    getPeak: () => peak,
    resetPeak: () => {
      peak = 0;
      active = 0;
    },
    stop: () => server.stop(true),
  };
}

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

function makeManifest(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    schema: 1,
    name: 'mock-weather',
    display_name: 'Mock Weather Service',
    description: 'A synthetic manifest used for offline scan-manifest tests only.',
    maintainer: { github: 'x402-doctor-example' },
    status: 'testnet',
    base_url: 'https://seller.example.com',
    network: 'eip155:2368',
    pay_to: MOCK_PAY_TO,
    upstream: { name: 'mock-upstream', url: 'https://api.example.com', requires_api_key: false },
    endpoints: [endpoint('GET', '/v1/clean')],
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
  const dir = mkdtempSync(join(tmpdir(), 'x402-doctor-scan-manifest-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function expectOperational(
  promise: Promise<unknown>,
  code: string,
): Promise<DoctorOperationalError> {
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

function assertNoPaymentHeaders(request: RecordedRequest): void {
  for (const name of [
    'payment-signature',
    'payment-required',
    'x-payment',
    'authorization',
    'cookie',
    'x-secret-demo',
  ]) {
    expect(request.headers[name]).toBeUndefined();
  }
}

// ---------------------------------------------------------------------------
// buildEndpointUrl: URL joining, query params, placeholders
// ---------------------------------------------------------------------------

describe('buildEndpointUrl', () => {
  test('joins base_url and path without duplicating or dropping slashes', () => {
    expect(buildEndpointUrl('https://weather.example.com', '/v1/forecast')).toEqual({
      ok: true,
      url: 'https://weather.example.com/v1/forecast',
    });
    expect(buildEndpointUrl('https://weather.example.com/', '/v1/forecast')).toEqual({
      ok: true,
      url: 'https://weather.example.com/v1/forecast',
    });
    expect(buildEndpointUrl('http://127.0.0.1:4020', '/v1/weather')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:4020/v1/weather',
    });
  });

  test('appends primitive example_request.query values in order and ignores non-primitives', () => {
    const result = buildEndpointUrl('https://weather.example.com', '/v1/forecast', {
      city: 'New York',
      days: 3,
      metric: true,
      nested: { a: 1 },
      list: [1, 2],
      nothing: null,
      missing: undefined,
    });
    expect(result).toEqual({
      ok: true,
      url: 'https://weather.example.com/v1/forecast?city=New+York&days=3&metric=true',
    });
  });

  test('substitutes {name} path placeholders from example_request.query and consumes the key', () => {
    const result = buildEndpointUrl('https://weather.example.com', '/v1/forecast/{city}/now', {
      city: 'demo',
      units: 'metric',
    });
    expect(result).toEqual({
      ok: true,
      url: 'https://weather.example.com/v1/forecast/demo/now?units=metric',
    });
  });

  test('substitutes Express-style :name segments from example_request.query and consumes the key', () => {
    const result = buildEndpointUrl('https://weather.example.com', '/v1/users/:id/profile', {
      id: 'alice',
      verbose: false,
    });
    expect(result).toEqual({
      ok: true,
      url: 'https://weather.example.com/v1/users/alice/profile?verbose=false',
    });
  });

  test('substitutes multiple placeholders including numbers and percent-encodes values', () => {
    const result = buildEndpointUrl(
      'https://weather.example.com',
      '/v1/orgs/{org}/items/:itemId/files/{name}',
      { org: 'a b/c', itemId: 42, name: 'report{1}.txt' },
    );
    expect(result).toEqual({
      ok: true,
      url: 'https://weather.example.com/v1/orgs/a%20b%2Fc/items/42/files/report%7B1%7D.txt',
    });
  });

  test('skips unresolved {name} placeholders with a structured reason', () => {
    const result = buildEndpointUrl('https://weather.example.com', '/v1/forecast/{city}', {
      units: 'metric',
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected skip');
    expect(result.skipReason).toMatchObject({
      code: 'UNRESOLVED_PATH_PLACEHOLDER',
      placeholders: ['{city}'],
    });
    expect(result.skipReason.message).toContain('{city}');
  });

  test('skips unresolved :name segments with a structured reason', () => {
    const result = buildEndpointUrl('https://weather.example.com', '/v1/users/:id/items/:item');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected skip');
    expect(result.skipReason.code).toBe('UNRESOLVED_PATH_PLACEHOLDER');
    expect(result.skipReason.placeholders).toEqual([':id', ':item']);
  });

  test('skips when the replacement value is non-primitive, empty or blank', () => {
    for (const value of [{ nested: true }, ['x'], null, undefined, '', '   ', Number.NaN]) {
      const result = buildEndpointUrl('https://weather.example.com', '/v1/city/{city}', {
        city: value,
        extra: 'keep',
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected skip');
      expect(result.skipReason).toMatchObject({
        code: 'UNRESOLVED_PATH_PLACEHOLDER',
        placeholders: ['{city}'],
      });
    }
  });

  test('skips malformed brace tokens and leftover braces', () => {
    const badName = buildEndpointUrl('https://weather.example.com', '/v1/items/{123}');
    expect(badName.ok).toBe(false);
    if (badName.ok) throw new Error('expected skip');
    expect(badName.skipReason.code).toBe('UNRESOLVED_PATH_PLACEHOLDER');

    const dangling = buildEndpointUrl('https://weather.example.com', '/v1/items/{open');
    expect(dangling.ok).toBe(false);
    if (dangling.ok) throw new Error('expected skip');
    expect(dangling.skipReason.code).toBe('UNRESOLVED_PATH_PLACEHOLDER');
  });

  test('rejects paths that do not start with a slash as INVALID_ENDPOINT_URL', () => {
    const result = buildEndpointUrl('https://weather.example.com', 'v1/forecast');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected skip');
    expect(result.skipReason.code).toBe('INVALID_ENDPOINT_URL');
  });

  test('normalizes non-ASCII paths through URL serialization', () => {
    const result = buildEndpointUrl('https://weather.example.com', '/v1/café');
    expect(result).toEqual({ ok: true, url: 'https://weather.example.com/v1/caf%C3%A9' });
  });
});

// ---------------------------------------------------------------------------
// Manifest parsing extension + endpoint planning
// ---------------------------------------------------------------------------

describe('parseManifestText / parseManifestFile (typed manifest)', () => {
  test('returns typed endpoints, example_request and base_url alongside a passing check', () => {
    const manifest = makeManifest({
      endpoints: [
        endpoint('GET', '/v1/forecast', {
          example_request: { query: { city: 'demo' }, headers: { accept: 'application/json' }, body: { x: 1 } },
          pitfalls: ['demo'],
        }),
      ],
    });
    const outcome = parseManifestText(JSON.stringify(manifest), 'service.yaml');
    expect(outcome.check.ok).toBe(true);
    expect(outcome.manifest).not.toBeNull();
    expect(outcome.manifest).toMatchObject({
      file: 'service.yaml',
      name: 'mock-weather',
      status: 'testnet',
      network: 'eip155:2368',
      base_url: 'https://seller.example.com',
    });
    expect(outcome.manifest?.endpoints).toEqual([
      {
        method: 'GET',
        path: '/v1/forecast',
        summary: 'Synthetic endpoint GET /v1/forecast',
        price_usd: '0.001',
        example_request: {
          query: { city: 'demo' },
          headers: { accept: 'application/json' },
          body: { x: 1 },
        },
        pitfalls: ['demo'],
      },
    ]);
  });

  test('returns manifest: null and the same issues as checkManifestText for invalid input', () => {
    const bad = makeManifest({ name: 'Bad Name', endpoints: [] });
    const outcome = parseManifestText(JSON.stringify(bad), 'bad.yaml');
    expect(outcome.check.ok).toBe(false);
    expect(outcome.manifest).toBeNull();
    expect(outcome.check.errors.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(['$.name', '$.endpoints']),
    );
  });

  test('parses examples/service.yaml into the typed structure', () => {
    const outcome = parseManifestFile('examples/service.yaml');
    expect(outcome.check.ok).toBe(true);
    expect(outcome.manifest?.name).toBe('mock-weather');
    expect(outcome.manifest?.endpoints[0]).toMatchObject({
      method: 'GET',
      path: '/v1/forecast',
      example_request: { query: { city: 'demo' } },
    });
  });
});

describe('planEndpointTargets', () => {
  test('resolves every endpoint in manifest order and marks unresolved placeholders', () => {
    const manifest = makeManifest({
      endpoints: [
        endpoint('GET', '/v1/forecast', { example_request: { query: { city: 'demo' } } }),
        endpoint('POST', '/v1/users/{id}'),
        endpoint('GET', '/v1/users/:id/profile', { example_request: { query: { id: 'u1' } } }),
      ],
    });
    const parsed = parseManifestText(JSON.stringify(manifest), 'service.yaml').manifest!;
    const plans = planEndpointTargets(parsed);
    expect(plans.map((plan) => [plan.index, plan.method, plan.path])).toEqual([
      [0, 'GET', '/v1/forecast'],
      [1, 'POST', '/v1/users/{id}'],
      [2, 'GET', '/v1/users/:id/profile'],
    ]);
    expect(plans[0].target).toEqual({
      ok: true,
      url: 'https://seller.example.com/v1/forecast?city=demo',
    });
    expect(plans[1].target.ok).toBe(false);
    if (!plans[1].target.ok) {
      expect(plans[1].target.skipReason.code).toBe('UNRESOLVED_PATH_PLACEHOLDER');
    }
    expect(plans[2].target).toEqual({
      ok: true,
      url: 'https://seller.example.com/v1/users/u1/profile',
    });
  });

  test('throws MANIFEST_NO_BASE_URL for a draft manifest without base_url unless overridden', () => {
    const draft = makeManifest({ status: 'draft', base_url: undefined });
    delete draft.base_url;
    const parsed = parseManifestText(JSON.stringify(draft), 'draft.yaml').manifest!;
    let caught: unknown;
    try {
      planEndpointTargets(parsed);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DoctorOperationalError);
    expect((caught as DoctorOperationalError).code).toBe('MANIFEST_NO_BASE_URL');

    const overridden = planEndpointTargets(parsed, 'http://127.0.0.1:4020');
    expect(overridden[0].target).toEqual({
      ok: true,
      url: 'http://127.0.0.1:4020/v1/clean',
    });
  });
});

describe('mapWithConcurrency', () => {
  test('runs at most `limit` workers and preserves input order', async () => {
    let active = 0;
    let peak = 0;
    const inputs = [30, 10, 20, 5, 15];
    const results = await mapWithConcurrency(inputs, 2, async (delay, index) => {
      active += 1;
      peak = Math.max(peak, active);
      await Bun.sleep(delay);
      active -= 1;
      return `item-${index}`;
    });
    expect(peak).toBe(2);
    expect(results).toEqual(['item-0', 'item-1', 'item-2', 'item-3', 'item-4']);
  });
});

// ---------------------------------------------------------------------------
// scanManifest library behavior (local 127.0.0.1 fixture server only)
// ---------------------------------------------------------------------------

describe('scanManifest report construction', () => {
  test('scans a clean endpoint with the full report shape and sends no payment headers', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest());
        const report = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        expect(report.reportVersion).toBe(1);
        expect(report.tool).toEqual({ name: 'x402-doctor', version: '0.1.0' });
        expect(report.target).toEqual({
          file,
          name: 'mock-weather',
          display_name: 'Mock Weather Service',
          status: 'testnet',
          network: 'eip155:2368',
          base_url: server.baseUrl,
          base_url_source: 'override',
        });
        expect(report.scope).toEqual({
          liveNetworkRequests: true,
          unpaidRequestsOnly: true,
          paymentsSent: false,
          onChainSettlementVerified: false,
          readOnly: true,
        });
        expect(report.options).toEqual({ concurrency: 4, timeoutMs: 8000, includeReports: false });
        expect(report.endpoints).toHaveLength(1);
        const ep = report.endpoints[0];
        expect(ep).toMatchObject({
          index: 0,
          method: 'GET',
          path: '/v1/clean',
          url: `${server.baseUrl}/v1/clean`,
          status: 'scanned',
          skipReason: null,
          httpStatus: 402,
          scanSummary: { pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' },
          error: null,
          scanReport: null,
        });
        expect(ep.findings).toHaveLength(17);
        expect(ep.findings.find((finding) => finding.id === 'X402-001')?.status).toBe('pass');
        expect(report.summary).toEqual({
          endpointsTotal: 1,
          scanned: 1,
          skipped: 0,
          error: 0,
          pass: 17,
          warn: 0,
          fail: 0,
          verdict: 'pass',
        });
        expect(report.notEvaluated).toEqual(MANIFEST_SCAN_NOT_EVALUATED);
        expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
          'X402-016',
          'X402-017',
          'X402-020',
          'X402-021',
        ]);

        expect(server.requests).toHaveLength(1);
        expect(server.requests[0].method).toBe('GET');
        expect(server.requests[0].path).toBe('/v1/clean');
        assertNoPaymentHeaders(server.requests[0]);
      });
    } finally {
      server.stop();
    }
  });

  test('aggregates a mixed batch (pass/warn/fail/skipped/error) in stable manifest order', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(
          dir,
          makeManifest({
            endpoints: [
              endpoint('GET', '/v1/clean'),
              endpoint('GET', '/v1/broken'),
              endpoint('GET', '/v1/users/{id}'),
              endpoint('GET', '/v1/warn'),
              endpoint('GET', '/v1/slow'),
            ],
          }),
        );
        const report = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          timeoutMs: 60,
          concurrency: 2,
        });
        expect(report.endpoints.map((ep) => ep.path)).toEqual([
          '/v1/clean',
          '/v1/broken',
          '/v1/users/{id}',
          '/v1/warn',
          '/v1/slow',
        ]);
        expect(report.endpoints.map((ep) => ep.status)).toEqual([
          'scanned',
          'scanned',
          'skipped',
          'scanned',
          'error',
        ]);
        const [clean, broken, skipped, warn, slow] = report.endpoints;
        expect(clean.scanSummary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
        expect(broken.scanSummary).toEqual({ pass: 0, warn: 0, fail: 3, total: 3, verdict: 'fail' });
        expect(broken.httpStatus).toBe(200);
        expect(skipped.url).toBeNull();
        expect(skipped.skipReason).toMatchObject({
          code: 'UNRESOLVED_PATH_PLACEHOLDER',
          placeholders: ['{id}'],
        });
        expect(skipped.findings).toEqual([]);
        expect(warn.scanSummary).toEqual({ pass: 16, warn: 1, fail: 0, total: 17, verdict: 'warn' });
        expect(slow.url).toBe(`${server.baseUrl}/v1/slow`);
        expect(slow.httpStatus).toBeNull();
        expect(slow.findings).toEqual([]);
        expect(slow.error).toMatchObject({ code: 'FETCH_FAILED' });
        expect(slow.error?.message).toContain('timed out');

        expect(report.summary).toEqual({
          endpointsTotal: 5,
          scanned: 3,
          skipped: 1,
          error: 1,
          pass: 33,
          warn: 1,
          fail: 3,
          verdict: 'fail',
        });
        // Skipped endpoints never trigger a request.
        expect(server.requests.some((request) => request.path.includes('{id}'))).toBe(false);
      });
    } finally {
      server.stop();
    }
  });

  test('respects the concurrency limit while keeping result order stable', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const endpoints = [1, 2, 3, 4, 5, 6].map((n) => endpoint('GET', `/v1/delay-${n}`));
        const file = writeManifest(dir, makeManifest({ endpoints }));
        const report = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          concurrency: 2,
          timeoutMs: 3000,
        });
        expect(server.getPeak()).toBe(2);
        expect(report.endpoints.map((ep) => ep.index)).toEqual([0, 1, 2, 3, 4, 5]);
        expect(report.endpoints.map((ep) => ep.url)).toEqual(
          endpoints.map((item) => `${server.baseUrl}${item.path}`),
        );
        expect(report.endpoints.every((ep) => ep.status === 'scanned')).toBe(true);
        expect(report.summary).toMatchObject({
          endpointsTotal: 6,
          scanned: 6,
          error: 0,
          fail: 0,
          verdict: 'pass',
        });
      });
    } finally {
      server.stop();
    }
  });

  test('concurrency 1 serializes all requests', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const endpoints = [1, 2, 3].map((n) => endpoint('GET', `/v1/delay-${n}`));
        const file = writeManifest(dir, makeManifest({ endpoints }));
        const report = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          concurrency: 1,
          timeoutMs: 3000,
        });
        expect(server.getPeak()).toBe(1);
        expect(report.summary.scanned).toBe(3);
      });
    } finally {
      server.stop();
    }
  });

  test('uses the manifest method, passes query params and never sends example headers/body or credentials', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(
          dir,
          makeManifest({
            endpoints: [
              endpoint('POST', '/v1/clean-post', {
                example_request: {
                  query: { city: 'demo', limit: 2 },
                  headers: { authorization: 'Bearer should-not-be-sent', 'x-secret-demo': 'nope' },
                  body: { secret: true },
                },
              }),
            ],
          }),
        );
        const report = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        expect(report.endpoints[0]).toMatchObject({
          method: 'POST',
          url: `${server.baseUrl}/v1/clean-post?city=demo&limit=2`,
          status: 'scanned',
          httpStatus: 402,
        });
        expect(server.requests).toHaveLength(1);
        const request = server.requests[0];
        expect(request.method).toBe('POST');
        expect(request.path).toBe('/v1/clean-post');
        expect(request.search).toBe('?city=demo&limit=2');
        expect(request.body).toBe('');
        assertNoPaymentHeaders(request);
      });
    } finally {
      server.stop();
    }
  });

  test('consumes placeholder keys from the query string', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(
          dir,
          makeManifest({
            endpoints: [
              endpoint('GET', '/v1/clean/{city}', {
                example_request: { query: { city: 'demo', units: 'metric' } },
              }),
            ],
          }),
        );
        const report = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        expect(report.endpoints[0].url).toBe(`${server.baseUrl}/v1/clean/demo?units=metric`);
      });
    } finally {
      server.stop();
    }
  });

  test('a single endpoint timeout does not abort the batch', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(
          dir,
          makeManifest({
            endpoints: [endpoint('GET', '/v1/slow'), endpoint('GET', '/v1/clean')],
          }),
        );
        const report = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          timeoutMs: 50,
        });
        expect(report.endpoints[0].status).toBe('error');
        expect(report.endpoints[1].status).toBe('scanned');
        expect(report.endpoints[1].scanSummary?.pass).toBe(17);
        expect(report.summary.verdict).toBe('fail');
        expect(report.summary.error).toBe(1);
      });
    } finally {
      server.stop();
    }
  });

  test('embeds full ScanReports only when includeReports is true', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest());
        const compact = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        expect(compact.endpoints[0].scanReport).toBeNull();
        expect(compact.options.includeReports).toBe(false);

        const full = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          includeReports: true,
        });
        expect(full.options.includeReports).toBe(true);
        expect(full.endpoints[0].scanReport).not.toBeNull();
        expect(full.endpoints[0].scanReport?.reportVersion).toBe(1);
        expect(full.endpoints[0].scanReport?.target.url).toBe(`${server.baseUrl}/v1/clean`);
        expect(full.endpoints[0].scanReport?.summary.pass).toBe(17);
      });
    } finally {
      server.stop();
    }
  });

  test('supports an injected fetch and keeps the manifest https base_url', async () => {
    await withTempDir(async (dir) => {
      const file = writeManifest(dir, makeManifest());
      const calls: Array<{ url: string; init: RequestInit }> = [];
      const report = await scanManifest({
        file,
        fetchImpl: async (url, init) => {
          calls.push({ url, init: init ?? {} });
          return challengeResponse(v2Challenge());
        },
      });
      expect(report.target.base_url).toBe('https://seller.example.com');
      expect(report.target.base_url_source).toBe('manifest');
      expect(report.endpoints[0].url).toBe('https://seller.example.com/v1/clean');
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('https://seller.example.com/v1/clean');
      expect(calls[0].init.redirect).toBe('manual');
      const headers = calls[0].init.headers as Record<string, string>;
      expect(headers['PAYMENT-SIGNATURE']).toBeUndefined();
      expect(headers['X-Payment']).toBeUndefined();
    });
  });

  test('records an injected fetch rejection as an endpoint error without aborting the batch', async () => {
    await withTempDir(async (dir) => {
      const file = writeManifest(
        dir,
        makeManifest({
          endpoints: [endpoint('GET', '/v1/drop'), endpoint('GET', '/v1/clean')],
        }),
      );
      const report = await scanManifest({
        file,
        fetchImpl: async (url) => {
          if (url.endsWith('/v1/drop')) throw new TypeError('connection refused');
          return challengeResponse(v2Challenge());
        },
      });
      expect(report.endpoints[0].status).toBe('error');
      expect(report.endpoints[0].error?.code).toBe('FETCH_FAILED');
      expect(report.endpoints[0].error?.message).toContain('connection refused');
      expect(report.endpoints[1].status).toBe('scanned');
      expect(report.summary).toMatchObject({
        endpointsTotal: 2,
        scanned: 1,
        error: 1,
        verdict: 'fail',
      });
    });
  });

  test('validates options and fails with structured operational errors', async () => {
    await withTempDir(async (dir) => {
      const file = writeManifest(dir, makeManifest());
      await expectOperational(scanManifest({ file, concurrency: 0 }), 'INVALID_OPTIONS');
      await expectOperational(scanManifest({ file, concurrency: 17 }), 'INVALID_OPTIONS');
      await expectOperational(scanManifest({ file, concurrency: 1.5 }), 'INVALID_OPTIONS');
      await expectOperational(scanManifest({ file, timeoutMs: 0 }), 'INVALID_OPTIONS');
      await expectOperational(
        scanManifest({ file, baseUrlOverride: 'ftp://127.0.0.1/x' }),
        'INVALID_BASE_URL',
      );
      await expectOperational(
        scanManifest({ file, baseUrlOverride: 'not a url' }),
        'INVALID_BASE_URL',
      );
      await expectOperational(
        scanManifest({ file, baseUrlOverride: 'http://127.0.0.1:4020/?x=1' }),
        'INVALID_BASE_URL',
      );
    });
  });

  test('rejects invalid manifests, missing files and draft manifests without base_url', async () => {
    await withTempDir(async (dir) => {
      const invalidFile = writeManifest(dir, makeManifest({ name: 'Bad_Name' }), 'invalid.yaml');
      const invalidError = await expectOperational(
        scanManifest({ file: invalidFile }),
        'MANIFEST_INVALID',
      );
      expect(invalidError.message).toContain('1 error(s)');
      expect(invalidError.message).toContain('MF-VALUE@$.name');

      await expectOperational(
        scanManifest({ file: join(dir, 'missing.yaml') }),
        'FILE_READ_FAILED',
      );

      const draft = makeManifest({ status: 'draft' });
      delete draft.base_url;
      const draftFile = writeManifest(dir, draft, 'draft.yaml');
      await expectOperational(scanManifest({ file: draftFile }), 'MANIFEST_NO_BASE_URL');
    });
  });

  test('a draft manifest without base_url scans with a baseUrlOverride and records the source', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const draft = makeManifest({ status: 'draft' });
        delete draft.base_url;
        const file = writeManifest(dir, draft, 'draft.yaml');
        const report = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        expect(report.target.base_url).toBe(server.baseUrl);
        expect(report.target.base_url_source).toBe('override');
        expect(report.endpoints[0].status).toBe('scanned');
      });
    } finally {
      server.stop();
    }
  });

  test('invalid manifests never trigger any request', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const invalidFile = writeManifest(
          dir,
          makeManifest({ base_url: 'http://seller.example.com', endpoints: [] }),
          'invalid.yaml',
        );
        await expectOperational(
          scanManifest({ file: invalidFile, baseUrlOverride: server.baseUrl }),
          'MANIFEST_INVALID',
        );
        expect(server.requests).toHaveLength(0);
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Human / JSON formatters
// ---------------------------------------------------------------------------

describe('manifest scan formatters', () => {
  test('human formatter lists manifest info, per-endpoint lines, counts and scope disclaimer', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(
          dir,
          makeManifest({
            endpoints: [
              endpoint('GET', '/v1/clean'),
              endpoint('GET', '/v1/broken'),
              endpoint('GET', '/v1/users/{id}'),
              endpoint('GET', '/v1/slow'),
            ],
          }),
        );
        const report = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          timeoutMs: 50,
          concurrency: 2,
        });
        const text = formatManifestScanHumanReport(report);
        expect(text).toContain('x402-doctor v0.1.0 — service.yaml 批量端点扫描');
        expect(text).toContain(`Manifest  : ${file} · mock-weather · testnet · eip155:2368`);
        expect(text).toContain(`Base URL  : ${server.baseUrl}`);
        expect(text).toContain('由 --base-url 覆盖 manifest.base_url');
        expect(text).toContain('结论      : FAIL — 2 scanned / 1 skipped / 1 error · 17 pass / 0 warn / 3 fail');
        expect(text).toContain(`[1] GET ${server.baseUrl}/v1/clean → HTTP 402 · PASS (17 pass / 0 warn / 0 fail)`);
        expect(text).toContain(`[2] GET ${server.baseUrl}/v1/broken → HTTP 200 · FAIL (0 pass / 0 warn / 3 fail)`);
        expect(text).toContain('      [FAIL] X402-001');
        expect(text).toContain('[3] GET /v1/users/{id} → SKIPPED (UNRESOLVED_PATH_PLACEHOLDER:');
        expect(text).toContain(`[4] GET ${server.baseUrl}/v1/slow → ERROR (FETCH_FAILED:`);
        expect(text).toContain('未支付 HTTP 请求');
        expect(text).toContain('不发送支付凭证、不调用 /verify /settle');
        expect(text).toContain('未评估    : X402-016');
      });
    } finally {
      server.stop();
    }
  });

  test('JSON formatter output is parseable and round-trips the report', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest());
        const report = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        const parsed = parseJson<ManifestScanReport>(formatManifestScanJsonReport(report));
        expect(parsed).toEqual(report);
        expect(parsed.scope.paymentsSent).toBe(false);
      });
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// SARIF 2.1.0
// ---------------------------------------------------------------------------

describe('SARIF 2.1.0 generation', () => {
  test('maps fail to error, warn to warning, omits passes, and mirrors RULE_DEFINITIONS', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(
          dir,
          makeManifest({
            endpoints: [
              endpoint('GET', '/v1/clean'),
              endpoint('GET', '/v1/warn'),
              endpoint('GET', '/v1/broken'),
              endpoint('GET', '/v1/users/{id}'),
              endpoint('GET', '/v1/slow'),
            ],
          }),
        );
        const report = await scanManifest({
          file,
          baseUrlOverride: server.baseUrl,
          timeoutMs: 50,
          concurrency: 2,
        });
        const sarif = buildManifestScanSarif(report);
        expect(sarif.$schema).toBe(SARIF_SCHEMA_URL);
        expect(sarif.version).toBe('2.1.0');
        expect(sarif.runs).toHaveLength(1);
        const run = sarif.runs[0];
        expect(run.tool.driver).toMatchObject({
          name: 'x402-doctor',
          version: '0.1.0',
          informationUri: SARIF_INFORMATION_URI,
        });
        expect(run.automationDetails).toEqual({ id: 'x402-doctor/scan-manifest' });

        // Results: warn -> X402-007 warning, broken -> X402-001/002/003 errors, slow -> X402-NET error.
        expect(run.results.map((result) => result.ruleId)).toEqual([
          'X402-007',
          'X402-001',
          'X402-002',
          'X402-003',
          X402_NET_RULE_ID,
        ]);
        expect(run.results.map((result) => result.level)).toEqual([
          'warning',
          'error',
          'error',
          'error',
          'error',
        ]);
        // No pass results are emitted (clean endpoint has 17 passes).
        expect(run.results.some((result) => result.properties.status === 'pass')).toBe(false);

        // Rules: only rules that appear, in canonical RULE_DEFINITIONS order, plus X402-NET last.
        expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
          'X402-001',
          'X402-002',
          'X402-003',
          'X402-007',
          X402_NET_RULE_ID,
        ]);
        const definitionById = new Map(RULE_DEFINITIONS.map((def) => [def.id, def]));
        for (const rule of run.tool.driver.rules) {
          const definition = definitionById.get(rule.id);
          if (definition) {
            expect(rule.shortDescription.text).toBe(definition.title);
            expect(rule.fullDescription.text).toBe(definition.summary);
            expect(rule.name).toBe(definition.id);
            expect(rule.defaultConfiguration.level).toBe('error');
          } else {
            expect(rule.id).toBe(X402_NET_RULE_ID);
            expect(rule.properties.synthetic).toBe(true);
            expect(rule.defaultConfiguration.level).toBe('error');
          }
        }
        // ruleIndex is consistent with driver.rules.
        for (const result of run.results) {
          expect(run.tool.driver.rules[result.ruleIndex ?? -1].id).toBe(result.ruleId);
        }

        const warnResult = run.results[0];
        const warnFinding = report.endpoints[1].findings.find(
          (finding) => finding.id === 'X402-007',
        )!;
        expect(warnResult.message.text).toBe(
          `[GET /v1/warn] ${warnFinding.title}：${warnFinding.message}`,
        );
        expect(warnResult.message.text).toContain('amount 为正整数');
        expect(warnResult.locations).toEqual([
          {
            physicalLocation: {
              artifactLocation: { uri: toSarifUri(file) },
              region: { startLine: 1 },
            },
          },
        ]);
        expect(warnResult.properties).toMatchObject({
          endpointIndex: 1,
          endpointMethod: 'GET',
          endpointPath: '/v1/warn',
          endpointUrl: `${server.baseUrl}/v1/warn`,
          httpStatus: 402,
          status: 'warn',
        });
        expect(warnResult.properties.evidence).toBeDefined();
        expect(warnResult.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
          sarifFingerprint({
            ruleId: 'X402-007',
            endpoint: 'GET /v1/warn',
            status: 'warn',
            message: warnFinding.message,
          }),
        );

        const netResult = run.results[4];
        expect(netResult.ruleId).toBe(X402_NET_RULE_ID);
        expect(netResult.message.text).toContain('端点请求失败');
        expect(netResult.message.text).toContain('FETCH_FAILED');
        expect(netResult.properties).toMatchObject({
          endpointIndex: 4,
          endpointMethod: 'GET',
          endpointPath: '/v1/slow',
          status: 'error',
          error: { code: 'FETCH_FAILED' },
        });
        expect(run.artifacts).toEqual([{ location: { uri: toSarifUri(file) } }]);
        // Stable fingerprints across repeated builds.
        expect(buildManifestScanSarif(report)).toEqual(sarif);
      });
    } finally {
      server.stop();
    }
  });

  test('emits an empty results/rules array for an all-pass or all-skipped report', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest());
        const report = await scanManifest({ file, baseUrlOverride: server.baseUrl });
        const sarif = buildManifestScanSarif(report);
        expect(sarif.runs[0].results).toEqual([]);
        expect(sarif.runs[0].tool.driver.rules).toEqual([]);
        expect(sarif.runs[0].artifacts).toBeUndefined();
      });
    } finally {
      server.stop();
    }
  });

  test('normalizes artifactLocation URIs according to SARIF expectations', () => {
    expect(toSarifUri('examples/service.yaml')).toBe('examples/service.yaml');
    expect(toSarifUri('./services/my svc/service.yaml')).toBe('services/my%20svc/service.yaml');
    expect(toSarifUri('services\\win\\service.yaml')).toBe('services/win/service.yaml');
    expect(toSarifUri('/tmp/my service/service.yaml')).toBe('file:///tmp/my%20service/service.yaml');
    expect(toSarifUri('https://seller.example.com/v1/weather')).toBe(
      'https://seller.example.com/v1/weather',
    );
  });

  test('single scan SARIF uses the target URL as the artifact location', async () => {
    const server = startFixtureServer();
    try {
      const report = await scanUrl({ url: `${server.baseUrl}/v1/broken` });
      const sarif = buildScanSarif(report);
      expect(sarif.version).toBe('2.1.0');
      expect(sarif.runs[0].automationDetails.id).toBe('x402-doctor/scan');
      expect(sarif.runs[0].results.map((result) => result.ruleId)).toEqual([
        'X402-001',
        'X402-002',
        'X402-003',
      ]);
      expect(sarif.runs[0].results.every((result) => result.level === 'error')).toBe(true);
      expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
        `${server.baseUrl}/v1/broken`,
      );
      expect(sarif.runs[0].artifacts).toEqual([
        { location: { uri: `${server.baseUrl}/v1/broken` } },
      ]);

      const cleanReport = await scanUrl({ url: `${server.baseUrl}/v1/clean` });
      const cleanSarif = buildScanSarif(cleanReport);
      expect(cleanSarif.runs[0].results).toEqual([]);
      expect(cleanSarif.runs[0].tool.driver.rules).toEqual([]);
      expect(parseJson(formatSarifLog(sarif)).version).toBe('2.1.0');
    } finally {
      server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// CLI: scan-manifest (+ scan --format sarif)
// ---------------------------------------------------------------------------

describe('CLI scan-manifest', () => {
  test('--help documents scan-manifest and exits 0', async () => {
    const help = await runCli(['scan-manifest', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('x402-doctor scan-manifest <service.yaml>');
    expect(help.stdout).toContain('--concurrency');
    expect(help.stdout).toContain('--include-reports');
    expect(help.stdout).toContain('--base-url');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('x402-doctor scan-manifest <service.yaml> [options]');
  });

  test('human output for a clean manifest exits 0 and reports a PASS summary', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest());
        const result = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
        ]);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('x402-doctor v0.1.0 — service.yaml 批量端点扫描');
        expect(result.stdout).toContain('结论      : PASS — 1 scanned / 0 skipped / 0 error · 17 pass / 0 warn / 0 fail');
        expect(result.stdout).toContain(`[1] GET ${server.baseUrl}/v1/clean → HTTP 402 · PASS (17 pass / 0 warn / 0 fail)`);
        expect(result.stdout).toContain('未支付 HTTP 请求（不带支付凭证）');
        expect(server.requests).toHaveLength(1);
        assertNoPaymentHeaders(server.requests[0]);
      });
    } finally {
      server.stop();
    }
  });

  test('JSON output distinguishes pass, warn, endpoint errors and skipped endpoints; exit codes follow verdict', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const warnFile = writeManifest(
          dir,
          makeManifest({ endpoints: [endpoint('GET', '/v1/clean'), endpoint('GET', '/v1/warn')] }),
          'warn.yaml',
        );
        const warnRun = await runCli([
          'scan-manifest',
          warnFile,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--concurrency',
          '1',
          '--timeout',
          '3000',
        ]);
        expect(warnRun.exitCode).toBe(0);
        const warnReport = parseJson(warnRun.stdout);
        expect(warnReport.options).toEqual({ concurrency: 1, timeoutMs: 3000, includeReports: false });
        expect(warnReport.target.base_url_source).toBe('override');
        expect(warnReport.summary).toEqual({
          endpointsTotal: 2,
          scanned: 2,
          skipped: 0,
          error: 0,
          pass: 33,
          warn: 1,
          fail: 0,
          verdict: 'warn',
        });
        expect(warnReport.endpoints.map((ep: any) => ep.status)).toEqual(['scanned', 'scanned']);
        expect(warnReport.endpoints[1].scanSummary).toEqual({
          pass: 16,
          warn: 1,
          fail: 0,
          total: 17,
          verdict: 'warn',
        });

        const strictRun = await runCli([
          'scan-manifest',
          warnFile,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--fail-on-warn',
        ]);
        expect(strictRun.exitCode).toBe(1);
        expect(parseJson(strictRun.stdout).summary.verdict).toBe('warn');

        const mixedFile = writeManifest(
          dir,
          makeManifest({
            endpoints: [
              endpoint('GET', '/v1/clean'),
              endpoint('GET', '/v1/users/{id}'),
              endpoint('GET', '/v1/slow'),
              endpoint('GET', '/v1/broken'),
            ],
          }),
          'mixed.yaml',
        );
        const mixedRun = await runCli([
          'scan-manifest',
          mixedFile,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--timeout',
          '50',
        ]);
        expect(mixedRun.exitCode).toBe(1);
        const mixed = parseJson(mixedRun.stdout);
        expect(mixed.summary).toEqual({
          endpointsTotal: 4,
          scanned: 2,
          skipped: 1,
          error: 1,
          pass: 17,
          warn: 0,
          fail: 3,
          verdict: 'fail',
        });
        expect(mixed.endpoints[1]).toMatchObject({
          status: 'skipped',
          url: null,
          skipReason: { code: 'UNRESOLVED_PATH_PLACEHOLDER', placeholders: ['{id}'] },
        });
        expect(mixed.endpoints[2]).toMatchObject({
          status: 'error',
          error: { code: 'FETCH_FAILED' },
        });
        expect(mixed.scope.paymentsSent).toBe(false);
        expect(mixed.notEvaluated.map((item: any) => item.id)).toEqual([
          'X402-016',
          'X402-017',
          'X402-020',
          'X402-021',
        ]);

        const fullRun = await runCli([
          'scan-manifest',
          mixedFile,
          '--base-url',
          server.baseUrl,
          '--format',
          'json',
          '--timeout',
          '50',
          '--include-reports',
        ]);
        const full = parseJson(fullRun.stdout);
        expect(full.options.includeReports).toBe(true);
        expect(full.endpoints[0].scanReport.summary.pass).toBe(17);
        expect(full.endpoints[1].scanReport).toBeNull();
        expect(full.endpoints[2].scanReport).toBeNull();
      });
    } finally {
      server.stop();
    }
  });

  test('--format sarif emits a valid SARIF 2.1.0 log for a failing manifest', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(
          dir,
          makeManifest({
            endpoints: [
              endpoint('GET', '/v1/clean'),
              endpoint('GET', '/v1/broken'),
              endpoint('GET', '/v1/slow'),
            ],
          }),
        );
        const result = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--format',
          'sarif',
          '--timeout',
          '50',
        ]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toBe('');
        const sarif = parseJson(result.stdout);
        expect(sarif.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
        expect(sarif.version).toBe('2.1.0');
        const run = sarif.runs[0];
        expect(run.tool.driver.name).toBe('x402-doctor');
        expect(run.tool.driver.version).toBe('0.1.0');
        expect(run.results.map((item: any) => item.ruleId)).toEqual([
          'X402-001',
          'X402-002',
          'X402-003',
          X402_NET_RULE_ID,
        ]);
        expect(run.results.map((item: any) => item.level)).toEqual([
          'error',
          'error',
          'error',
          'error',
        ]);
        const expectedUri = toSarifUri(file);
        expect(expectedUri.startsWith('file://')).toBe(true);
        expect(run.results[0].locations[0].physicalLocation).toEqual({
          artifactLocation: { uri: expectedUri },
          region: { startLine: 1 },
        });
        expect(JSON.stringify(run.results[0].message.text)).toContain('X402');
        expect(run.results[0].properties.evidence).toBeDefined();
        expect(run.tool.driver.rules.map((rule: any) => rule.id)).toEqual([
          'X402-001',
          'X402-002',
          'X402-003',
          X402_NET_RULE_ID,
        ]);
      });
    } finally {
      server.stop();
    }
  });

  test('--format sarif on the clean example manifest exits 0 with zero results', async () => {
    // examples/service.yaml targets https://weather.example.com/v1/forecast; override to local fixture.
    const fixture = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/v1/forecast') return challengeResponse(v2Challenge());
        return new Response('{}', { status: 404 });
      },
    });
    try {
      const result = await runCli([
        'scan-manifest',
        'examples/service.yaml',
        '--base-url',
        `http://127.0.0.1:${fixture.port}`,
        '--format',
        'sarif',
      ]);
      expect(result.exitCode).toBe(0);
      const sarif = parseJson(result.stdout);
      expect(sarif.runs[0].results).toEqual([]);
      expect(sarif.runs[0].tool.driver.rules).toEqual([]);
    } finally {
      fixture.stop(true);
    }
  });

  test('--config is passed through to the rules (supportedSchemes override fails X402-013)', async () => {
    const server = startFixtureServer();
    try {
      await withTempDir(async (dir) => {
        const file = writeManifest(dir, makeManifest());
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ supportedSchemes: ['upto'] }), 'utf8');
        const result = await runCli([
          'scan-manifest',
          file,
          '--base-url',
          server.baseUrl,
          '--config',
          configPath,
          '--format',
          'json',
        ]);
        expect(result.exitCode).toBe(1);
        const report = parseJson(result.stdout);
        const failing = report.endpoints[0].findings.filter((f: any) => f.status === 'fail');
        expect(failing.map((f: any) => f.id)).toContain('X402-013');
        expect(report.summary.verdict).toBe('fail');
      });
    } finally {
      server.stop();
    }
  });

  test('invalid manifest, missing file and invalid config exit 2 with structured JSON errors', async () => {
    await withTempDir(async (dir) => {
      const invalidFile = writeManifest(dir, makeManifest({ endpoints: [] }), 'invalid.yaml');
      const invalid = await runCli(['scan-manifest', invalidFile, '--format', 'json']);
      expect(invalid.exitCode).toBe(2);
      const invalidError = parseJson(invalid.stdout).error;
      expect(invalidError.code).toBe('MANIFEST_INVALID');
      expect(invalidError.message).toContain('MF-VALUE@$.endpoints');

      const sarifError = await runCli(['scan-manifest', invalidFile, '--format', 'sarif']);
      expect(sarifError.exitCode).toBe(2);
      expect(parseJson(sarifError.stdout).error.code).toBe('MANIFEST_INVALID');

      const humanError = await runCli(['scan-manifest', invalidFile]);
      expect(humanError.exitCode).toBe(2);
      expect(humanError.stderr).toContain('MANIFEST_INVALID');

      const missing = await runCli(['scan-manifest', join(dir, 'nope.yaml'), '--format', 'json']);
      expect(missing.exitCode).toBe(2);
      expect(parseJson(missing.stdout).error.code).toBe('FILE_READ_FAILED');

      const validFile = writeManifest(dir, makeManifest(), 'valid.yaml');
      const badConfigPath = join(dir, 'bad-config.json');
      writeFileSync(badConfigPath, '{"bogus": true}', 'utf8');
      const badConfig = await runCli([
        'scan-manifest',
        validFile,
        '--config',
        badConfigPath,
        '--format',
        'json',
      ]);
      expect(badConfig.exitCode).toBe(2);
      expect(parseJson(badConfig.stdout).error.code).toBe('CONFIG_INVALID');

      const badBase = await runCli([
        'scan-manifest',
        validFile,
        '--base-url',
        'ftp://127.0.0.1:1',
        '--format',
        'json',
      ]);
      expect(badBase.exitCode).toBe(2);
      expect(parseJson(badBase.stdout).error.code).toBe('INVALID_BASE_URL');
    });
  });

  test('bad CLI arguments exit 2 with usage errors on stderr', async () => {
    const cases: string[][] = [
      ['scan-manifest'],
      ['scan-manifest', 'a.yaml', 'b.yaml'],
      ['scan-manifest', 'a.yaml', '--format', 'xml'],
      ['scan-manifest', 'a.yaml', '--concurrency', '0'],
      ['scan-manifest', 'a.yaml', '--concurrency', '17'],
      ['scan-manifest', 'a.yaml', '--concurrency', 'abc'],
      ['scan-manifest', 'a.yaml', '--timeout', '0'],
      ['scan-manifest', 'a.yaml', '--bogus'],
    ];
    for (const args of cases) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('error:');
    }
  });

  test('single scan supports --format sarif', async () => {
    const server = startFixtureServer();
    try {
      const broken = await runCli(['scan', `${server.baseUrl}/v1/broken`, '--format', 'sarif']);
      expect(broken.exitCode).toBe(1);
      const sarif = parseJson(broken.stdout);
      expect(sarif.version).toBe('2.1.0');
      expect(sarif.runs[0].automationDetails.id).toBe('x402-doctor/scan');
      expect(sarif.runs[0].results.map((item: any) => item.ruleId)).toEqual([
        'X402-001',
        'X402-002',
        'X402-003',
      ]);
      expect(sarif.runs[0].results[0].level).toBe('error');

      const clean = await runCli(['scan', `${server.baseUrl}/v1/clean`, '--format', 'sarif']);
      expect(clean.exitCode).toBe(0);
      expect(parseJson(clean.stdout).runs[0].results).toEqual([]);
    } finally {
      server.stop();
    }
  });
});
