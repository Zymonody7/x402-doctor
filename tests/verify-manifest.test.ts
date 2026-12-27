import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG, applyConfigOverrides } from '../src/config.ts';
import { DoctorOperationalError } from '../src/errors.ts';
import { startMockServer, type MockServer } from '../src/mock.ts';
import type { RuleFinding } from '../src/rules.ts';
import type { FetchLike } from '../src/scanner.ts';
import {
  LIVE_RULE_DEFINITIONS,
  VERIFY_MANIFEST_CONCURRENCY,
  evaluateLiveChecks,
  formatVerifyManifestHumanReport,
  formatVerifyManifestJsonReport,
  liveRequestErrorFinding,
  normalizeDecimalString,
  verifyManifest,
  type LiveEvaluationContext,
  type LiveRequestObservation,
  type VerifyManifestReport,
} from '../src/verify-manifest.ts';
import {
  MOCK_PAY_TO,
  USDCE,
  encodeChallenge,
  mainnetAccept,
  v1Accept,
  v1Challenge,
  v2Accept,
  v2Challenge,
} from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');
const OTHER_PAY_TO = '0x1111111111111111111111111111111111111111';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tempRoot = mkdtempSync(join(tmpdir(), 'x402-doctor-verify-manifest-'));
let manifestCounter = 0;

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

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

interface FixtureEndpoint {
  method?: string;
  path: string;
  priceUsd?: string;
  summary?: string;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
}

interface ManifestFixtureOptions {
  name?: string;
  status?: 'draft' | 'testnet' | 'live';
  network?: 'eip155:2366' | 'eip155:2368';
  payTo?: string;
  /** `undefined` -> default https://mock.example.com; `null` -> omit base_url (draft only). */
  baseUrl?: string | null;
  endpoints?: FixtureEndpoint[];
}

function manifestYaml(options: ManifestFixtureOptions = {}): string {
  const status = options.status ?? 'testnet';
  const network = options.network ?? 'eip155:2368';
  const baseUrl = options.baseUrl === undefined ? 'https://mock.example.com' : options.baseUrl;
  const endpoints: FixtureEndpoint[] = options.endpoints ?? [{ path: '/v1/weather', priceUsd: '0.001' }];
  const lines: string[] = [
    'schema: 1',
    `name: ${options.name ?? 'verify-manifest-demo'}`,
    'display_name: Verify Manifest Demo Service',
    'description: "Fictional manifest used for offline verify-manifest tests only."',
    'maintainer:',
    '  github: x402-doctor-example',
    '  contact: maintainers@example.com',
    `status: ${status}`,
  ];
  if (baseUrl !== null) lines.push(`base_url: ${baseUrl}`);
  lines.push(
    `network: ${network}`,
    `pay_to: "${options.payTo ?? MOCK_PAY_TO}"`,
    'upstream:',
    '  name: mock-weather-api',
    '  url: https://api.example.com',
    '  requires_api_key: false',
    'endpoints:',
  );
  for (const endpoint of endpoints) {
    lines.push(`  - method: ${endpoint.method ?? 'GET'}`);
    lines.push(`    path: ${endpoint.path}`);
    lines.push(`    summary: ${endpoint.summary ?? 'Endpoint used for offline verify-manifest tests'}`);
    lines.push(`    price_usd: "${endpoint.priceUsd ?? '0.001'}"`);
    if (endpoint.query || endpoint.headers) {
      lines.push('    example_request:');
      if (endpoint.query) {
        lines.push('      query:');
        for (const [key, value] of Object.entries(endpoint.query)) {
          lines.push(`        ${key}: ${JSON.stringify(value)}`);
        }
      }
      if (endpoint.headers) {
        lines.push('      headers:');
        for (const [key, value] of Object.entries(endpoint.headers)) {
          lines.push(`        ${key}: ${JSON.stringify(value)}`);
        }
      }
    }
  }
  lines.push('categories:', '  - weather', 'tags:', '  - example', 'source: custom');
  return `${lines.join('\n')}\n`;
}

function writeManifest(options: ManifestFixtureOptions = {}, filename?: string): string {
  manifestCounter += 1;
  const file = join(tempRoot, filename ?? `manifest-${manifestCounter}.yaml`);
  writeFileSync(file, manifestYaml(options), 'utf8');
  return file;
}

function writeRawFile(content: string, extension: string): string {
  manifestCounter += 1;
  const file = join(tempRoot, `raw-${manifestCounter}.${extension}`);
  writeFileSync(file, content, 'utf8');
  return file;
}

function findingById(report: VerifyManifestReport, endpointIndex: number, id: string): RuleFinding {
  const finding = report.endpoints[endpointIndex].findings.find((entry) => entry.id === id);
  if (!finding) throw new Error(`finding ${id} not found on endpoint ${endpointIndex}`);
  return finding;
}

function findingStatuses(report: VerifyManifestReport, endpointIndex: number): string[] {
  return report.endpoints[endpointIndex].findings.map((entry) => `${entry.id}:${entry.status}`);
}

function evidence(finding: RuleFinding): any {
  return finding.evidence;
}

async function expectOperationalError(
  promise: Promise<unknown>,
  code: string,
): Promise<DoctorOperationalError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DoctorOperationalError);
    const operational = error as DoctorOperationalError;
    expect(operational.code).toBe(code);
    return operational;
  }
  throw new Error(`expected DoctorOperationalError(${code}) but the call resolved`);
}

function challengeHeaderResponse(challenge: unknown, status = 402): Response {
  return new Response(JSON.stringify({}), {
    status,
    headers: {
      'content-type': 'application/json',
      'PAYMENT-REQUIRED': encodeChallenge(challenge),
    },
  });
}

function v1BodyResponse(accepts: unknown[], status = 402): Response {
  return new Response(JSON.stringify(v1Challenge(accepts)), {
    status,
    headers: { 'content-type': 'application/json' },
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
  stop: () => void;
}

function startFixtureServer(
  handler: (request: Request, url: URL) => Response | Promise<Response>,
): FixtureServer {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
      requests.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        headers: Object.fromEntries(request.headers.entries()),
        body,
      });
      return handler(request, url);
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}

function baseContext(overrides: Partial<LiveEvaluationContext> = {}): LiveEvaluationContext {
  return {
    manifestNetwork: 'eip155:2368',
    manifestPayTo: MOCK_PAY_TO,
    priceUsd: '0.001',
    manifestBaseUrl: 'https://mock.example.com',
    effectiveBaseUrl: 'https://mock.example.com',
    baseUrlSource: 'manifest',
    config: DEFAULT_CONFIG,
    method: 'GET',
    url: 'https://mock.example.com/v1/weather',
    ...overrides,
  };
}

function observation(overrides: Partial<LiveRequestObservation> = {}): LiveRequestObservation {
  const options = overrides.options ?? [
    { index: 0, network: 'eip155:2368', payTo: MOCK_PAY_TO, amount: '1000000000000000' },
  ];
  return {
    httpStatus: 402,
    challengeParseable: true,
    challengeSource: 'header',
    x402Version: 2,
    optionCount: options.length,
    options,
    decodeErrors: [],
    headerPresent: true,
    bodyBytesRead: 64,
    bodyTruncated: false,
    ...overrides,
  };
}

let mock: MockServer;

beforeAll(() => {
  mock = startMockServer({ port: 0 });
});

afterAll(() => {
  mock.stop();
});

// ---------------------------------------------------------------------------
// Pure helpers and LIVE rule catalog
// ---------------------------------------------------------------------------

describe('verify-manifest: LIVE catalog and pure helpers', () => {
  test('LIVE_RULE_DEFINITIONS defines five unique LIVE-* checks separate from X402-*', () => {
    const ids = LIVE_RULE_DEFINITIONS.map((definition) => definition.id);
    expect(ids).toEqual(['LIVE-001', 'LIVE-002', 'LIVE-003', 'LIVE-004', 'LIVE-005']);
    expect(new Set(ids).size).toBe(5);
    for (const definition of LIVE_RULE_DEFINITIONS) {
      expect(definition.id.startsWith('X402-')).toBe(false);
      expect(definition.title.length).toBeGreaterThan(3);
      expect(definition.summary.length).toBeGreaterThan(20);
    }
    expect(LIVE_RULE_DEFINITIONS[0].title).toBe('端点返回可解析的 402 challenge');
    expect(LIVE_RULE_DEFINITIONS[1].title).toBe('manifest pay_to 与 challenge payTo 一致');
    expect(LIVE_RULE_DEFINITIONS[2].title).toBe('manifest network 与 challenge network 一致');
    expect(LIVE_RULE_DEFINITIONS[3].title).toBe('endpoint price_usd 与 challenge amount 一致');
    expect(LIVE_RULE_DEFINITIONS[4].title).toBe('请求目标与 manifest base_url 一致（仅提示）');
    expect(VERIFY_MANIFEST_CONCURRENCY).toBe(4);
  });

  test('normalizeDecimalString strips insignificant trailing zeros without floating point', () => {
    expect(normalizeDecimalString('0.001000')).toBe('0.001');
    expect(normalizeDecimalString('1.000')).toBe('1');
    expect(normalizeDecimalString('0.000')).toBe('0');
    expect(normalizeDecimalString('10.1000')).toBe('10.1');
    expect(normalizeDecimalString('0.100000')).toBe('0.1');
    expect(normalizeDecimalString('0.000001')).toBe('0.000001');
    expect(normalizeDecimalString('1000')).toBe('1000');
    expect(normalizeDecimalString('0')).toBe('0');
  });

  test('mainnet manifest (6 decimals): amount 1000 equals price_usd 0.001 and 2000 fails', () => {
    const context = baseContext({ manifestNetwork: 'eip155:2366', priceUsd: '0.001' });
    const passing = evaluateLiveChecks(
      context,
      observation({
        options: [{ index: 0, network: 'eip155:2366', payTo: MOCK_PAY_TO, amount: '1000' }],
      }),
    );
    expect(passing.map((f) => `${f.id}:${f.status}`)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:pass',
    ]);
    const live004 = passing[3];
    expect(evidence(live004).decimals).toBe(6);
    expect(evidence(live004).options[0].chainAmount).toBe('0.001');
    expect(live004.message).toContain('1000 / 10^6 = 0.001');

    const failing = evaluateLiveChecks(
      context,
      observation({
        options: [{ index: 0, network: 'eip155:2366', payTo: MOCK_PAY_TO, amount: '2000' }],
      }),
    );
    const failed004 = failing[3];
    expect(failed004.status).toBe('fail');
    expect(evidence(failed004).reason).toBe('PRICE_MISMATCH');
    expect(evidence(failed004).options[0].chainAmount).toBe('0.002');
    expect(failed004.message).toContain('0.002');
    expect(failed004.message).toContain('0.001');
  });

  test('trailing zeros are insignificant on both sides (0.1 == "0.100000")', () => {
    const options = [
      { index: 0, network: 'eip155:2368', payTo: MOCK_PAY_TO, amount: '100000000000000000' },
    ];
    const withZeros = evaluateLiveChecks(baseContext({ priceUsd: '0.100000' }), observation({ options }));
    expect(withZeros[3].status).toBe('pass');
    expect(evidence(withZeros[3]).options[0].chainAmount).toBe('0.1');
    const plain = evaluateLiveChecks(baseContext({ priceUsd: '0.1' }), observation({ options }));
    expect(plain[3].status).toBe('pass');
    const off = evaluateLiveChecks(
      baseContext({ priceUsd: '0.100001' }),
      observation({ options }),
    );
    expect(off[3].status).toBe('fail');
  });

  test('amount with more precision than price_usd fails the exact decimal comparison', () => {
    const findings = evaluateLiveChecks(
      baseContext({ priceUsd: '0.001' }),
      observation({
        options: [
          { index: 0, network: 'eip155:2368', payTo: MOCK_PAY_TO, amount: '1000000000000001' },
        ],
      }),
    );
    expect(findings[3].status).toBe('fail');
    expect(evidence(findings[3]).options[0].chainAmount).toBe('0.001000000000000001');
    expect(findings[3].message).toContain('0.001000000000000001');
  });

  test('invalid payTo and invalid amount are reported as INVALID_PAY_TO / INVALID_AMOUNT', () => {
    const invalidPayTo = evaluateLiveChecks(
      baseContext(),
      observation({
        options: [{ index: 0, network: 'eip155:2368', payTo: '0x1234', amount: '1000000000000000' }],
      }),
    );
    expect(invalidPayTo[1].status).toBe('fail');
    expect(evidence(invalidPayTo[1]).reason).toBe('INVALID_PAY_TO');
    expect(evidence(invalidPayTo[1]).options[0].validAddress).toBe(false);
    expect(invalidPayTo[1].message).toContain('不是合法地址');

    for (const badAmount of [1000000000000000, '0.001', '001', '-1', '', null, undefined]) {
      const findings = evaluateLiveChecks(
        baseContext(),
        observation({
          options: [{ index: 0, network: 'eip155:2368', payTo: MOCK_PAY_TO, amount: badAmount }],
        }),
      );
      expect(findings[3].status).toBe('fail');
      expect(evidence(findings[3]).reason).toBe('INVALID_AMOUNT');
      expect(evidence(findings[3]).options[0].validAmount).toBe(false);
      expect(findings[3].message).toContain('不是合法非负整数字符串');
    }

    const badField = evaluateLiveChecks(
      baseContext(),
      observation({
        options: [{ index: 0, network: 'eip155:2368', payTo: null, amount: '1000000000000000' }],
      }),
    );
    expect(badField[1].status).toBe('fail');
    expect(evidence(badField[1]).reason).toBe('INVALID_PAY_TO');
  });

  test('multi accepts: only options matching the manifest network are compared', () => {
    const findings = evaluateLiveChecks(
      baseContext({ manifestNetwork: 'eip155:2368', priceUsd: '0.001' }),
      observation({
        options: [
          { index: 0, network: 'eip155:2368', payTo: MOCK_PAY_TO, amount: '1000000000000000' },
          // Mainnet option with a different payTo and price must be ignored for a testnet manifest.
          { index: 1, network: 'eip155:2366', payTo: OTHER_PAY_TO, amount: '5000' },
        ],
        optionCount: 2,
      }),
    );
    expect(findings.map((f) => `${f.id}:${f.status}`)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:pass',
    ]);
    expect(evidence(findings[1]).matchedOptionIndexes).toEqual([0]);
    expect(evidence(findings[1]).options).toHaveLength(1);
    expect(evidence(findings[3]).matchedOptionIndexes).toEqual([0]);
    expect(evidence(findings[3]).options).toHaveLength(1);
    expect(evidence(findings[2]).optionCount).toBe(2);
    expect(evidence(findings[2]).options).toEqual([
      { index: 0, network: 'eip155:2368', resolvedNetwork: 'eip155:2368' },
      { index: 1, network: 'eip155:2366', resolvedNetwork: 'eip155:2366' },
    ]);
  });

  test('multi accepts: every matching-network option must agree on payTo and price', () => {
    const context = baseContext();
    const allMatching = evaluateLiveChecks(
      context,
      observation({
        options: [
          { index: 0, network: 'eip155:2368', payTo: MOCK_PAY_TO, amount: '1000000000000000' },
          {
            index: 1,
            network: 'eip155:2368',
            payTo: MOCK_PAY_TO.toLowerCase(),
            amount: '1000000000000000',
          },
        ],
        optionCount: 2,
      }),
    );
    expect(allMatching[1].status).toBe('pass');
    expect(allMatching[3].status).toBe('pass');
    expect(evidence(allMatching[1]).matchedOptionIndexes).toEqual([0, 1]);
    expect(evidence(allMatching[3]).matchedCount).toBe(2);

    const mixed = evaluateLiveChecks(
      context,
      observation({
        options: [
          { index: 0, network: 'eip155:2368', payTo: MOCK_PAY_TO, amount: '1000000000000000' },
          { index: 1, network: 'eip155:2368', payTo: OTHER_PAY_TO, amount: '2000000000000000' },
        ],
        optionCount: 2,
      }),
    );
    expect(mixed[1].status).toBe('fail');
    expect(evidence(mixed[1]).reason).toBe('PAY_TO_MISMATCH');
    expect(evidence(mixed[1]).mismatchedCount).toBe(1);
    expect(mixed[1].message).toContain('选项 1');
    expect(mixed[1].message).toContain(OTHER_PAY_TO);
    expect(mixed[3].status).toBe('fail');
    expect(evidence(mixed[3]).reason).toBe('PRICE_MISMATCH');
    expect(evidence(mixed[3]).mismatchedCount).toBe(1);
    expect(mixed[3].message).toContain('选项 1');
    expect(mixed[3].message).toContain('0.002');
    expect(evidence(mixed[3]).options.map((option: any) => option.matches)).toEqual([true, false]);
  });

  test('LIVE-005 passes for manifest base_url, warns on a differing override, passes on the same override', () => {
    const plain = evaluateLiveChecks(baseContext(), observation());
    expect(plain[4].status).toBe('pass');
    expect(evidence(plain[4]).reason).toBe('MANIFEST_BASE_URL_USED');
    expect(evidence(plain[4]).baseUrlSource).toBe('manifest');
    expect(evidence(plain[4]).overrideApplied).toBe(false);
    expect(evidence(plain[4]).manifestBaseUrlRequested).toBe(true);

    const overridden = evaluateLiveChecks(
      baseContext({ baseUrlSource: 'override', effectiveBaseUrl: 'http://127.0.0.1:4020' }),
      observation(),
    );
    expect(overridden[4].status).toBe('warn');
    expect(evidence(overridden[4]).reason).toBe('BASE_URL_OVERRIDDEN');
    expect(evidence(overridden[4]).manifestBaseUrl).toBe('https://mock.example.com');
    expect(evidence(overridden[4]).effectiveBaseUrl).toBe('http://127.0.0.1:4020');
    expect(evidence(overridden[4]).overrideApplied).toBe(true);
    expect(evidence(overridden[4]).manifestBaseUrlRequested).toBe(false);
    expect(overridden[4].message).toContain('未校验 manifest.base_url');

    const sameOverride = evaluateLiveChecks(
      baseContext({ baseUrlSource: 'override', effectiveBaseUrl: 'https://mock.example.com' }),
      observation(),
    );
    expect(sameOverride[4].status).toBe('pass');
    expect(evidence(sameOverride[4]).reason).toBe('BASE_URL_OVERRIDE_SAME_AS_MANIFEST');
    expect(evidence(sameOverride[4]).manifestBaseUrlRequested).toBe(true);

    const draftOverride = evaluateLiveChecks(
      baseContext({
        manifestBaseUrl: null,
        baseUrlSource: 'override',
        effectiveBaseUrl: 'http://127.0.0.1:4020',
      }),
      observation(),
    );
    expect(draftOverride[4].status).toBe('warn');
    expect(evidence(draftOverride[4]).reason).toBe('MANIFEST_BASE_URL_MISSING');
    expect(draftOverride[4].message).toContain('manifest 未声明 base_url');
  });

  test('a failing LIVE-001 is the only finding returned (no downstream comparisons)', () => {
    const failed = evaluateLiveChecks(baseContext(), observation({ httpStatus: 404 }));
    expect(failed).toHaveLength(1);
    expect(failed[0].id).toBe('LIVE-001');
    expect(failed[0].status).toBe('fail');
    expect(evidence(failed[0]).reason).toBe('NON_402_STATUS');
    expect(evidence(failed[0]).expectedStatus).toBe(402);
    expect(evidence(failed[0]).httpStatus).toBe(404);

    const errorFinding = liveRequestErrorFinding('GET', 'http://127.0.0.1:1/v1/weather', {
      code: 'FETCH_FAILED',
      message: 'request to http://127.0.0.1:1/v1/weather failed: connection refused',
    });
    expect(errorFinding.id).toBe('LIVE-001');
    expect(errorFinding.status).toBe('fail');
    expect(errorFinding.title).toBe(LIVE_RULE_DEFINITIONS[0].title);
    expect(evidence(errorFinding).reason).toBe('REQUEST_FAILED');
    expect(evidence(errorFinding).error.code).toBe('FETCH_FAILED');
    expect(errorFinding.message).toContain('FETCH_FAILED');
  });
});

// ---------------------------------------------------------------------------
// verifyManifest against the real local mock seller (all 127.0.0.1)
// ---------------------------------------------------------------------------

describe('verify-manifest against local mock seller', () => {
  test('matching v2 manifest: LIVE-001..004 pass, LIVE-005 warns about the override, verdict pass', async () => {
    mock.reset();
    const file = writeManifest({
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });

    expect(report.reportVersion).toBe(1);
    expect(report.tool).toEqual({ name: 'x402-doctor', version: '0.1.0' });
    expect(report.scope).toEqual({
      liveNetworkRequests: true,
      unpaidRequestsOnly: true,
      paymentsSent: false,
      onChainSettlementVerified: false,
    });
    expect(report.target).toEqual({
      manifestFile: file,
      name: 'verify-manifest-demo',
      baseUrl: 'https://mock.example.com',
      network: 'eip155:2368',
      payTo: MOCK_PAY_TO,
      overrideBaseUrl: mock.baseUrl,
    });
    expect(report.options).toEqual({ timeoutMs: 8000, concurrency: VERIFY_MANIFEST_CONCURRENCY });
    expect(report.skipped).toEqual([]);
    expect(report.notEvaluated).toEqual([]);
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 4,
      warn: 1,
      fail: 0,
      verdict: 'pass',
    });

    expect(report.endpoints).toHaveLength(1);
    const endpoint = report.endpoints[0];
    expect(endpoint.index).toBe(0);
    expect(endpoint.method).toBe('GET');
    expect(endpoint.path).toBe('/v1/weather');
    expect(endpoint.url).toBe(`${mock.baseUrl}/v1/weather`);
    expect(endpoint.status).toBe('verified');
    expect(endpoint.skipReason).toBeNull();
    expect(endpoint.httpStatus).toBe(402);
    expect(endpoint.challengeVersion).toBe(2);
    expect(endpoint.error).toBeNull();
    expect(endpoint.summary).toEqual({ pass: 4, warn: 1, fail: 0, total: 5, verdict: 'warn' });
    expect(findingStatuses(report, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:warn',
    ]);
    for (const finding of endpoint.findings) {
      const definition = LIVE_RULE_DEFINITIONS.find((entry) => entry.id === finding.id);
      expect(definition).toBeDefined();
      expect(finding.title).toBe(definition?.title);
    }

    const live001 = findingById(report, 0, 'LIVE-001');
    expect(evidence(live001)).toMatchObject({
      reason: 'OK',
      expectedStatus: 402,
      httpStatus: 402,
      challengeParseable: true,
      headerPresent: true,
      challengeSource: 'header',
      x402Version: 2,
      optionCount: 1,
      decodeErrors: [],
      bodyTruncated: false,
      request: { method: 'GET', url: `${mock.baseUrl}/v1/weather` },
    });
    const live002 = findingById(report, 0, 'LIVE-002');
    expect(evidence(live002)).toEqual({
      reason: 'PAY_TO_MATCH',
      manifestPayTo: MOCK_PAY_TO,
      manifestNetwork: 'eip155:2368',
      matchedOptionIndexes: [0],
      matchedCount: 1,
      mismatchedCount: 0,
      options: [{ index: 0, payTo: MOCK_PAY_TO, validAddress: true, matches: true }],
    });
    const live003 = findingById(report, 0, 'LIVE-003');
    expect(evidence(live003)).toEqual({
      reason: 'NETWORK_MATCH',
      manifestNetwork: 'eip155:2368',
      x402Version: 2,
      optionCount: 1,
      matchedOptionIndexes: [0],
      matchedCount: 1,
      options: [{ index: 0, network: 'eip155:2368', resolvedNetwork: 'eip155:2368' }],
    });
    const live004 = findingById(report, 0, 'LIVE-004');
    expect(evidence(live004)).toEqual({
      reason: 'PRICE_MATCH',
      manifestPriceUsd: '0.001',
      normalizedManifestPriceUsd: '0.001',
      manifestNetwork: 'eip155:2368',
      decimals: 18,
      amountField: 'amount',
      matchedOptionIndexes: [0],
      matchedCount: 1,
      mismatchedCount: 0,
      options: [
        {
          index: 0,
          amountField: 'amount',
          amount: '1000000000000000',
          validAmount: true,
          chainAmount: '0.001',
          normalizedChainAmount: '0.001',
          matches: true,
          reason: 'AMOUNT_MATCH',
        },
      ],
    });
    const live005 = findingById(report, 0, 'LIVE-005');
    expect(live005.status).toBe('warn');
    expect(evidence(live005)).toEqual({
      reason: 'BASE_URL_OVERRIDDEN',
      baseUrlSource: 'override',
      manifestBaseUrl: 'https://mock.example.com',
      effectiveBaseUrl: mock.baseUrl,
      overrideApplied: true,
      manifestBaseUrlRequested: false,
    });
    expect(live005.message).toContain('https://mock.example.com');
    expect(live005.message).toContain(mock.baseUrl);

    expect(mock.state.sellerRequests).toHaveLength(1);
    expect(mock.state.sellerRequests[0]).toMatchObject({
      method: 'GET',
      path: '/v1/weather',
      paidHeaderPresent: false,
    });
  });

  test('matching v1 endpoint: JSON body challenge, kite-testnet alias and maxAmountRequired', async () => {
    const file = writeManifest({
      endpoints: [{ path: '/v1/weather-v1', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 4,
      warn: 1,
      fail: 0,
      verdict: 'pass',
    });
    const endpoint = report.endpoints[0];
    expect(endpoint.status).toBe('verified');
    expect(endpoint.httpStatus).toBe(402);
    expect(endpoint.challengeVersion).toBe(1);
    expect(findingStatuses(report, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:warn',
    ]);
    const live001 = findingById(report, 0, 'LIVE-001');
    expect(evidence(live001)).toMatchObject({
      reason: 'OK',
      challengeSource: 'body',
      headerPresent: false,
      x402Version: 1,
      optionCount: 1,
    });
    const live003 = findingById(report, 0, 'LIVE-003');
    expect(evidence(live003).options).toEqual([
      { index: 0, network: 'kite-testnet', resolvedNetwork: 'eip155:2368' },
    ]);
    expect(evidence(live003).x402Version).toBe(1);
    const live004 = findingById(report, 0, 'LIVE-004');
    expect(evidence(live004)).toMatchObject({
      reason: 'PRICE_MATCH',
      decimals: 18,
      amountField: 'maxAmountRequired',
      options: [
        {
          index: 0,
          amountField: 'maxAmountRequired',
          amount: '1000000000000000',
          validAmount: true,
          chainAmount: '0.001',
          matches: true,
          reason: 'AMOUNT_MATCH',
        },
      ],
    });
    expect(live004.message).toContain('1000000000000000 / 10^18 = 0.001');
  });

  test('case-insensitive pay_to: a lowercase manifest address matches the checksummed challenge payTo', async () => {
    const file = writeManifest({
      payTo: MOCK_PAY_TO.toLowerCase(),
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    const live002 = findingById(report, 0, 'LIVE-002');
    expect(live002.status).toBe('pass');
    expect(evidence(live002).manifestPayTo).toBe(MOCK_PAY_TO.toLowerCase());
    expect(evidence(live002).options[0].matches).toBe(true);
    expect(report.summary.fail).toBe(0);
    expect(report.summary.verdict).toBe('pass');
  });

  test('pay_to mismatch fails LIVE-002 while network and price still pass', async () => {
    const file = writeManifest({
      payTo: OTHER_PAY_TO,
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(report.endpoints[0].status).toBe('verified');
    expect(report.endpoints[0].error).toBeNull();
    expect(findingStatuses(report, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:fail',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:warn',
    ]);
    const live002 = findingById(report, 0, 'LIVE-002');
    expect(evidence(live002)).toMatchObject({
      reason: 'PAY_TO_MISMATCH',
      manifestPayTo: OTHER_PAY_TO,
      matchedOptionIndexes: [0],
      matchedCount: 1,
      mismatchedCount: 1,
      options: [{ index: 0, payTo: MOCK_PAY_TO, validAddress: true, matches: false }],
    });
    expect(live002.message).toContain(OTHER_PAY_TO);
    expect(live002.message).toContain(MOCK_PAY_TO);
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 3,
      warn: 1,
      fail: 1,
      verdict: 'fail',
    });
  });

  test('manifest network eip155:2366 against the testnet mock fails LIVE-003; LIVE-002/004 warn "cannot confirm"', async () => {
    const file = writeManifest({
      status: 'live',
      network: 'eip155:2366',
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(report.endpoints[0].status).toBe('verified');
    expect(report.endpoints[0].challengeVersion).toBe(2);
    expect(findingStatuses(report, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:warn',
      'LIVE-003:fail',
      'LIVE-004:warn',
      'LIVE-005:warn',
    ]);
    const live002 = findingById(report, 0, 'LIVE-002');
    expect(evidence(live002).reason).toBe('NO_NETWORK_MATCH');
    expect(evidence(live002).matchedOptionIndexes).toEqual([]);
    expect(live002.message).toContain('无法确认 pay_to');
    const live003 = findingById(report, 0, 'LIVE-003');
    expect(evidence(live003)).toMatchObject({
      reason: 'NETWORK_MISMATCH',
      manifestNetwork: 'eip155:2366',
      matchedOptionIndexes: [],
      matchedCount: 0,
      options: [{ index: 0, network: 'eip155:2368', resolvedNetwork: 'eip155:2368' }],
    });
    expect(live003.message).toContain('eip155:2366');
    expect(live003.message).toContain('eip155:2368');
    const live004 = findingById(report, 0, 'LIVE-004');
    expect(evidence(live004).reason).toBe('NO_NETWORK_MATCH');
    expect(evidence(live004).decimals).toBe(6);
    expect(live004.message).toContain('无法确认价格');
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 1,
      warn: 3,
      fail: 1,
      verdict: 'fail',
    });
  });

  test('price_usd mismatch fails LIVE-004 with manifest and on-chain quantities in the message', async () => {
    const file = writeManifest({
      endpoints: [{ path: '/v1/weather', priceUsd: '0.002' }],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(findingStatuses(report, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:fail',
      'LIVE-005:warn',
    ]);
    const live004 = findingById(report, 0, 'LIVE-004');
    expect(evidence(live004)).toMatchObject({
      reason: 'PRICE_MISMATCH',
      manifestPriceUsd: '0.002',
      normalizedManifestPriceUsd: '0.002',
      decimals: 18,
      mismatchedCount: 1,
      options: [
        {
          index: 0,
          amount: '1000000000000000',
          chainAmount: '0.001',
          normalizedChainAmount: '0.001',
          matches: false,
          reason: 'AMOUNT_MISMATCH',
        },
      ],
    });
    expect(live004.message).toContain('manifest price_usd 0.002');
    expect(live004.message).toContain('实际 0.001');
    expect(live004.message).toContain('1000000000000000 / 10^18');
    expect(report.summary.fail).toBe(1);
    expect(report.summary.verdict).toBe('fail');
  });

  test('non-default mock amount: "0.100000" matches 0.1, and extra precision fails', async () => {
    const tenth = startMockServer({ port: 0, amount: '100000000000000000' });
    try {
      const file = writeManifest({
        endpoints: [{ path: '/v1/weather', priceUsd: '0.100000' }],
      });
      const report = await verifyManifest({ file, baseUrlOverride: tenth.baseUrl });
      const live004 = findingById(report, 0, 'LIVE-004');
      expect(live004.status).toBe('pass');
      expect(evidence(live004).options[0].chainAmount).toBe('0.1');
      expect(evidence(live004).normalizedManifestPriceUsd).toBe('0.1');
      expect(report.summary.verdict).toBe('pass');
    } finally {
      tenth.stop();
    }

    const precise = startMockServer({ port: 0, amount: '1000000000000001' });
    try {
      const file = writeManifest({
        endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
      });
      const report = await verifyManifest({ file, baseUrlOverride: precise.baseUrl });
      const live004 = findingById(report, 0, 'LIVE-004');
      expect(live004.status).toBe('fail');
      expect(evidence(live004).options[0].chainAmount).toBe('0.001000000000000001');
      expect(live004.message).toContain('0.001000000000000001');
      expect(report.summary.verdict).toBe('fail');
    } finally {
      precise.stop();
    }
  });

  test('mainnet mock seller (eip155:2366, 6 decimals, amount 1000) matches a live manifest', async () => {
    const mainnet = startMockServer({ port: 0, network: 'eip155:2366' });
    try {
      const file = writeManifest({
        status: 'live',
        network: 'eip155:2366',
        endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
      });
      const report = await verifyManifest({ file, baseUrlOverride: mainnet.baseUrl });
      expect(report.target.network).toBe('eip155:2366');
      expect(report.endpoints[0].status).toBe('verified');
      expect(findingStatuses(report, 0)).toEqual([
        'LIVE-001:pass',
        'LIVE-002:pass',
        'LIVE-003:pass',
        'LIVE-004:pass',
        'LIVE-005:warn',
      ]);
      const live004 = findingById(report, 0, 'LIVE-004');
      expect(evidence(live004)).toMatchObject({
        reason: 'PRICE_MATCH',
        manifestNetwork: 'eip155:2366',
        decimals: 6,
        options: [
          {
            amount: '1000',
            chainAmount: '0.001',
            normalizedChainAmount: '0.001',
            matches: true,
            reason: 'AMOUNT_MATCH',
          },
        ],
      });
      expect(report.summary).toEqual({
        endpointsTotal: 1,
        verified: 1,
        skipped: 0,
        errors: 0,
        pass: 4,
        warn: 1,
        fail: 0,
        verdict: 'pass',
      });
    } finally {
      mainnet.stop();
    }
  });

  test('placeholder endpoints are skipped without requests; query values are forwarded like scan-manifest', async () => {
    mock.reset();
    const file = writeManifest({
      endpoints: [
        {
          path: '/v1/weather',
          priceUsd: '0.001',
          query: {
            city: 'demo',
            units: 'metric',
            count: 3,
            flag: true,
            ignored: null,
            nested: { a: 1 },
          },
        },
        { path: '/v1/cities/:id', priceUsd: '0.001' },
      ],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(report.endpoints[0].url).toBe(
      `${mock.baseUrl}/v1/weather?city=demo&units=metric&count=3&flag=true`,
    );
    expect(report.endpoints[0].status).toBe('verified');
    expect(report.endpoints[1]).toMatchObject({
      index: 1,
      method: 'GET',
      path: '/v1/cities/:id',
      url: null,
      status: 'skipped',
      httpStatus: null,
      challengeVersion: null,
      findings: [],
      summary: { pass: 0, warn: 0, fail: 0, total: 0, verdict: 'skipped' },
      error: null,
    });
    expect(report.endpoints[1].skipReason).toMatchObject({
      code: 'UNRESOLVED_PATH_PLACEHOLDER',
      placeholders: [':id'],
    });
    expect(report.skipped).toEqual([
      {
        index: 1,
        method: 'GET',
        path: '/v1/cities/:id',
        skipReason: report.endpoints[1].skipReason as any,
      },
    ]);
    expect(report.summary).toEqual({
      endpointsTotal: 2,
      verified: 1,
      skipped: 1,
      errors: 0,
      pass: 4,
      warn: 1,
      fail: 0,
      verdict: 'pass',
    });
    expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
      'LIVE-001',
      'LIVE-002',
      'LIVE-003',
      'LIVE-004',
      'LIVE-005',
    ]);
    for (const entry of report.notEvaluated) {
      expect(entry.endpointIndex).toBe(1);
      expect(entry.endpoint).toBe('GET /v1/cities/:id');
      expect(entry.reason).toContain('UNRESOLVED_PATH_PLACEHOLDER');
    }
    expect(mock.state.sellerRequests).toHaveLength(1);
    expect(mock.state.sellerRequests[0].path).toBe('/v1/weather');
  });

  test('resolved path placeholders are substituted and consumed from the query string', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return challengeHeaderResponse(v2Challenge());
    };
    const file = writeManifest({
      endpoints: [
        {
          path: '/v1/cities/{city}/forecast',
          priceUsd: '0.001',
          query: { city: 'new york', days: 2 },
        },
      ],
    });
    const report = await verifyManifest({ file, fetchImpl });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://mock.example.com/v1/cities/new%20york/forecast?days=2');
    expect(report.endpoints[0].status).toBe('verified');
    expect(report.endpoints[0].url).toBe(calls[0].url);
    const live002 = findingById(report, 0, 'LIVE-002');
    expect(live002.status).toBe('pass');
    // Without --base-url the manifest base_url is used, so LIVE-005 passes and there are no warns.
    const live005 = findingById(report, 0, 'LIVE-005');
    expect(live005.status).toBe('pass');
    expect(evidence(live005).reason).toBe('MANIFEST_BASE_URL_USED');
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 5,
      warn: 0,
      fail: 0,
      verdict: 'pass',
    });
    expect(report.target.overrideBaseUrl).toBeUndefined();
    expect('overrideBaseUrl' in report.target).toBe(false);
  });

  test('unreachable mock (stopped server) is recorded as endpoint error with FETCH_FAILED and a LIVE-001 fail', async () => {
    const stopped = startMockServer({ port: 0 });
    const deadBaseUrl = stopped.baseUrl;
    stopped.stop();
    const file = writeManifest({
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({
      file,
      baseUrlOverride: deadBaseUrl,
      timeoutMs: 2000,
    });
    const endpoint = report.endpoints[0];
    expect(endpoint.status).toBe('error');
    expect(endpoint.url).toBe(`${deadBaseUrl}/v1/weather`);
    expect(endpoint.httpStatus).toBeNull();
    expect(endpoint.challengeVersion).toBeNull();
    expect(endpoint.error?.code).toBe('FETCH_FAILED');
    expect(endpoint.error?.message).toContain(`request to ${deadBaseUrl}/v1/weather failed`);
    expect(findingStatuses(report, 0)).toEqual(['LIVE-001:fail']);
    const live001 = findingById(report, 0, 'LIVE-001');
    expect(evidence(live001)).toMatchObject({
      reason: 'REQUEST_FAILED',
      request: { method: 'GET', url: `${deadBaseUrl}/v1/weather` },
      error: { code: 'FETCH_FAILED' },
    });
    expect(endpoint.summary).toEqual({ pass: 0, warn: 0, fail: 1, total: 1, verdict: 'fail' });
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 0,
      skipped: 0,
      errors: 1,
      pass: 0,
      warn: 0,
      fail: 1,
      verdict: 'fail',
    });
    expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
      'LIVE-002',
      'LIVE-003',
      'LIVE-004',
      'LIVE-005',
    ]);
    for (const entry of report.notEvaluated) {
      expect(entry.reason).toContain('LIVE-001 未通过（FETCH_FAILED）');
    }
  });

  test('multi-endpoint manifest keeps manifest order and aggregates mixed results', async () => {
    mock.reset();
    const file = writeManifest({
      endpoints: [
        { path: '/v1/weather', priceUsd: '0.001' },
        { path: '/v1/does-not-exist', priceUsd: '0.001' },
        { path: '/v1/cities/{city}', priceUsd: '0.001' },
        { path: '/v1/weather-v1', priceUsd: '0.001' },
        { path: '/v1/weather', priceUsd: '0.005' },
      ],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(report.endpoints.map((endpoint) => endpoint.path)).toEqual([
      '/v1/weather',
      '/v1/does-not-exist',
      '/v1/cities/{city}',
      '/v1/weather-v1',
      '/v1/weather',
    ]);
    expect(report.endpoints.map((endpoint) => endpoint.index)).toEqual([0, 1, 2, 3, 4]);
    expect(report.endpoints.map((endpoint) => endpoint.status)).toEqual([
      'verified',
      'error',
      'skipped',
      'verified',
      'verified',
    ]);
    expect(report.endpoints.map((endpoint) => endpoint.summary.verdict)).toEqual([
      'warn',
      'fail',
      'skipped',
      'warn',
      'fail',
    ]);
    expect(report.summary).toEqual({
      endpointsTotal: 5,
      verified: 3,
      skipped: 1,
      errors: 1,
      pass: 11,
      warn: 3,
      fail: 2,
      verdict: 'fail',
    });
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]).toMatchObject({ index: 2, method: 'GET', path: '/v1/cities/{city}' });
    expect(report.skipped[0].skipReason.code).toBe('UNRESOLVED_PATH_PLACEHOLDER');
    // Error endpoint (index 1): LIVE-002..005 not evaluated; skipped endpoint (index 2): all five.
    expect(report.notEvaluated).toHaveLength(9);
    expect(report.notEvaluated.slice(0, 4).map((entry) => `${entry.endpointIndex}:${entry.id}`)).toEqual([
      '1:LIVE-002',
      '1:LIVE-003',
      '1:LIVE-004',
      '1:LIVE-005',
    ]);
    expect(report.notEvaluated.slice(4).map((entry) => `${entry.endpointIndex}:${entry.id}`)).toEqual([
      '2:LIVE-001',
      '2:LIVE-002',
      '2:LIVE-003',
      '2:LIVE-004',
      '2:LIVE-005',
    ]);
    // The skipped endpoint never triggered a request; the other three scannable
    // endpoints that reach the mock seller handler did (all unpaid). The 404
    // path is answered by the mock's generic not_found branch before
    // sellerRequests is recorded (its endpoint.httpStatus === 404 proves the request).
    expect(report.endpoints[1].httpStatus).toBe(404);
    expect(mock.state.sellerRequests).toHaveLength(3);
    expect(mock.state.sellerRequests.map((entry) => entry.path).sort()).toEqual([
      '/v1/weather',
      '/v1/weather',
      '/v1/weather-v1',
    ]);
    expect(mock.state.sellerRequests.every((entry) => entry.paidHeaderPresent === false)).toBe(true);
  });

  test('local mock run sends no credentials, no body and never calls facilitator or upstream', async () => {
    mock.reset();
    const file = writeManifest({
      endpoints: [
        { path: '/v1/weather', priceUsd: '0.001' },
        { path: '/v1/weather-v1', priceUsd: '0.001' },
      ],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(report.summary.verified).toBe(2);
    expect(mock.state.sellerRequests).toHaveLength(2);
    expect(mock.state.sellerRequests.every((entry) => entry.paidHeaderPresent === false)).toBe(true);
    expect(mock.state.facilitatorCalls).toEqual([]);
    expect(mock.state.upstreamRequests).toEqual([]);
    expect(mock.state.settledNonces.size).toBe(0);
    const json = formatVerifyManifestJsonReport(report);
    expect(json).not.toContain('PAYMENT-SIGNATURE');
    expect(json).not.toContain('X-Payment');
    expect(json).not.toContain('payment-signature');
  });

  test('reports are deterministic (no timestamps) and both formatters render the same data', async () => {
    const file = writeManifest({
      endpoints: [
        { path: '/v1/weather', priceUsd: '0.001' },
        { path: '/v1/weather-v1', priceUsd: '0.001' },
      ],
    });
    const first = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    const second = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(formatVerifyManifestJsonReport(second)).toBe(formatVerifyManifestJsonReport(first));
    expect(formatVerifyManifestJsonReport(first)).toBe(JSON.stringify(first, null, 2));
    expect(formatVerifyManifestJsonReport(first)).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(parseJson(formatVerifyManifestJsonReport(first))).toEqual(first);

    const human = formatVerifyManifestHumanReport(first);
    expect(human).toContain('x402-doctor v0.1.0 — service.yaml 声明 vs 实际 402 challenge 核验');
    expect(human).toContain(`Manifest  : ${file} · verify-manifest-demo · eip155:2368`);
    expect(human).toContain(`pay_to    : ${MOCK_PAY_TO}`);
    expect(human).toContain('Base URL  : https://mock.example.com');
    expect(human).toContain(`覆盖地址  : ${mock.baseUrl}（--base-url 覆盖，用于本次请求）`);
    expect(human).toContain('（未校验 manifest 声明的 base_url 是否可达或指向同一服务；见 LIVE-005）');
    expect(human).toContain('请求范围  : 未支付 HTTP 请求（不带支付凭证）· timeout=8000ms · concurrency=4');
    expect(human).toContain('结论      : PASS — 2 verified / 0 skipped / 0 error · 8 pass / 2 warn / 0 fail');
    expect(human).toContain(
      `[1] GET ${mock.baseUrl}/v1/weather → HTTP 402 · x402 v2 · WARN (4 pass / 1 warn / 0 fail)`,
    );
    expect(human).toContain(
      `[2] GET ${mock.baseUrl}/v1/weather-v1 → HTTP 402 · x402 v1 · WARN (4 pass / 1 warn / 0 fail)`,
    );
    expect(human).toContain('[PASS] LIVE-001  端点返回可解析的 402 challenge');
    expect(human).toContain('[PASS] LIVE-002  manifest pay_to 与 challenge payTo 一致');
    expect(human).toContain('[PASS] LIVE-003  manifest network 与 challenge network 一致');
    expect(human).toContain('[PASS] LIVE-004  endpoint price_usd 与 challenge amount 一致');
    expect(human).toContain('[WARN] LIVE-005  请求目标与 manifest base_url 一致（仅提示）');
    expect(human).toContain('证据: {');
    expect(human).toContain(
      '范围说明  : 仅对 manifest 端点发送显式 live 只读未支付请求并比对 402 challenge；不发送支付凭证、不调用 /verify /settle、不签名、不广播交易，也不代表链上结算。',
    );
    expect(human).toContain(
      '汇总      : endpointsTotal=2 verified=2 skipped=0 errors=0 pass=8 warn=2 fail=0 verdict=pass',
    );
    expect(human.endsWith('\n')).toBe(true);
  });

  test('human output renders ERROR, SKIPPED, 跳过 and 未评估 sections for a failing manifest', async () => {
    const file = writeManifest({
      payTo: OTHER_PAY_TO,
      endpoints: [
        { path: '/v1/weather', priceUsd: '0.002' },
        { path: '/v1/does-not-exist', priceUsd: '0.001' },
        { path: '/v1/cities/{city}', priceUsd: '0.001' },
      ],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    const human = formatVerifyManifestHumanReport(report);
    expect(human).toContain('结论      : FAIL — 1 verified / 1 skipped / 1 error · 2 pass / 1 warn / 3 fail');
    expect(human).toContain(`[1] GET ${mock.baseUrl}/v1/weather → HTTP 402 · x402 v2 · FAIL (2 pass / 1 warn / 2 fail)`);
    expect(human).toContain('[FAIL] LIVE-002  manifest pay_to 与 challenge payTo 一致');
    expect(human).toContain('[FAIL] LIVE-004  endpoint price_usd 与 challenge amount 一致');
    expect(human).toContain(
      `[2] GET ${mock.baseUrl}/v1/does-not-exist → HTTP 404 · ERROR (NON_402_STATUS: unpaid request returned HTTP 404 (expected 402))`,
    );
    expect(human).toContain('[3] GET /v1/cities/{city} → SKIPPED (UNRESOLVED_PATH_PLACEHOLDER:');
    expect(human).toContain('跳过      : [3] GET /v1/cities/{city} — UNRESOLVED_PATH_PLACEHOLDER:');
    expect(human).toContain('未评估    : LIVE-002（[2] GET /v1/does-not-exist：LIVE-001 未通过（NON_402_STATUS）');
    expect(human).toContain('LIVE-001（[3] GET /v1/cities/{city}：端点已跳过（UNRESOLVED_PATH_PLACEHOLDER）');
    expect(human).toContain(
      '汇总      : endpointsTotal=3 verified=1 skipped=1 errors=1 pass=2 warn=1 fail=3 verdict=fail',
    );
  });
});

// ---------------------------------------------------------------------------
// HTTP edge cases via injected fetch or a local Bun.serve fixture
// ---------------------------------------------------------------------------

describe('verify-manifest: HTTP and challenge edge cases', () => {
  test('LIVE-005 passes when no override is used: requests hit manifest.base_url (injected fetch)', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return challengeHeaderResponse(v2Challenge());
    };
    const file = writeManifest({
      baseUrl: 'https://weather.example.com',
      endpoints: [{ path: '/v1/forecast', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({ file, fetchImpl });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://weather.example.com/v1/forecast');
    const init = calls[0].init;
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('manual');
    expect(init?.body).toBeUndefined();
    expect(Object.keys((init?.headers ?? {}) as Record<string, string>).sort()).toEqual([
      'Accept',
      'User-Agent',
    ]);
    expect((init?.headers as Record<string, string>)['User-Agent']).toBe('x402-doctor/0.1.0');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(report.target).toEqual({
      manifestFile: file,
      name: 'verify-manifest-demo',
      baseUrl: 'https://weather.example.com',
      network: 'eip155:2368',
      payTo: MOCK_PAY_TO,
    });
    expect(findingStatuses(report, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:pass',
    ]);
    const live005 = findingById(report, 0, 'LIVE-005');
    expect(evidence(live005).reason).toBe('MANIFEST_BASE_URL_USED');
    expect(live005.message).toContain('按 manifest.base_url 发起请求（https://weather.example.com）');
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 5,
      warn: 0,
      fail: 0,
      verdict: 'pass',
    });
    expect(report.notEvaluated).toEqual([]);
  });

  test('LIVE-005 passes when --base-url equals manifest.base_url (trailing slash normalized)', async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      return challengeHeaderResponse(v2Challenge());
    };
    const file = writeManifest({
      baseUrl: 'https://weather.example.com',
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({
      file,
      fetchImpl,
      baseUrlOverride: 'https://weather.example.com/',
    });
    expect(calls).toEqual(['https://weather.example.com/v1/weather']);
    expect(report.target.overrideBaseUrl).toBe('https://weather.example.com');
    const live005 = findingById(report, 0, 'LIVE-005');
    expect(live005.status).toBe('pass');
    expect(evidence(live005).reason).toBe('BASE_URL_OVERRIDE_SAME_AS_MANIFEST');
    expect(evidence(live005).overrideApplied).toBe(true);
    expect(evidence(live005).manifestBaseUrlRequested).toBe(true);
    expect(report.summary.warn).toBe(0);
    expect(report.summary.verdict).toBe('pass');
  });

  test('draft manifest without base_url: MANIFEST_NO_BASE_URL, and --base-url override verifies with LIVE-005 warn', async () => {
    const file = writeManifest({
      status: 'draft',
      baseUrl: null,
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    let fetchCalled = 0;
    const fetchImpl: FetchLike = async () => {
      fetchCalled += 1;
      return challengeHeaderResponse(v2Challenge());
    };
    await expectOperationalError(verifyManifest({ file, fetchImpl }), 'MANIFEST_NO_BASE_URL');
    expect(fetchCalled).toBe(0);

    const report = await verifyManifest({ file, fetchImpl, baseUrlOverride: mock.baseUrl });
    expect(fetchCalled).toBe(1);
    expect(report.target).toEqual({
      manifestFile: file,
      name: 'verify-manifest-demo',
      baseUrl: null,
      network: 'eip155:2368',
      payTo: MOCK_PAY_TO,
      overrideBaseUrl: mock.baseUrl,
    });
    const live005 = findingById(report, 0, 'LIVE-005');
    expect(live005.status).toBe('warn');
    expect(evidence(live005)).toMatchObject({
      reason: 'MANIFEST_BASE_URL_MISSING',
      manifestBaseUrl: null,
      effectiveBaseUrl: mock.baseUrl,
      overrideApplied: true,
      manifestBaseUrlRequested: false,
    });
    expect(live005.message).toContain('manifest 未声明 base_url');
    expect(findingStatuses(report, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:warn',
    ]);
    expect(report.summary.verdict).toBe('pass');
  });

  test('non-402 response with a parseable challenge fails LIVE-001 with NON_402_STATUS', async () => {
    const fetchImpl: FetchLike = async () => challengeHeaderResponse(v2Challenge(), 200);
    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] });
    const report = await verifyManifest({ file, fetchImpl });
    const endpoint = report.endpoints[0];
    expect(endpoint.status).toBe('error');
    expect(endpoint.httpStatus).toBe(200);
    expect(endpoint.challengeVersion).toBe(2);
    expect(endpoint.error).toEqual({
      code: 'NON_402_STATUS',
      message: 'unpaid request returned HTTP 200 (expected 402)',
    });
    expect(findingStatuses(report, 0)).toEqual(['LIVE-001:fail']);
    const live001 = findingById(report, 0, 'LIVE-001');
    expect(evidence(live001)).toMatchObject({
      reason: 'NON_402_STATUS',
      expectedStatus: 402,
      httpStatus: 200,
      challengeParseable: true,
      x402Version: 2,
      optionCount: 1,
    });
    expect(live001.message).toContain('HTTP 200（期望 402）');
    expect(live001.message).toContain('状态码不是 402');
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 0,
      skipped: 0,
      errors: 1,
      pass: 0,
      warn: 0,
      fail: 1,
      verdict: 'fail',
    });
    expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
      'LIVE-002',
      'LIVE-003',
      'LIVE-004',
      'LIVE-005',
    ]);
  });

  test('HTTP 402 with unparseable challenges fails LIVE-001 (CHALLENGE_UNPARSEABLE): JSON error body and bad PAYMENT-REQUIRED', async () => {
    const server = startFixtureServer((_request, url) => {
      if (url.pathname === '/v1/nochallenge') {
        return new Response(JSON.stringify({ error: 'payment_required' }), {
          status: 402,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname === '/v1/badheader') {
        return new Response('', {
          status: 402,
          headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': '%%%not-base64%%%' },
        });
      }
      if (url.pathname === '/v1/emptyaccepts') {
        return challengeHeaderResponse({ x402Version: 2, accepts: [] }, 402);
      }
      return new Response('not found', { status: 404 });
    });
    try {
      const file = writeManifest({
        endpoints: [
          { path: '/v1/nochallenge', priceUsd: '0.001' },
          { path: '/v1/badheader', priceUsd: '0.001' },
          { path: '/v1/emptyaccepts', priceUsd: '0.001' },
        ],
      });
      const report = await verifyManifest({ file, baseUrlOverride: server.baseUrl });
      expect(report.endpoints.map((endpoint) => endpoint.status)).toEqual(['error', 'error', 'error']);
      expect(report.endpoints.map((endpoint) => endpoint.httpStatus)).toEqual([402, 402, 402]);
      expect(report.endpoints.map((endpoint) => endpoint.challengeVersion)).toEqual([null, null, null]);
      expect(findingStatuses(report, 0)).toEqual(['LIVE-001:fail']);
      expect(findingStatuses(report, 1)).toEqual(['LIVE-001:fail']);
      expect(findingStatuses(report, 2)).toEqual(['LIVE-001:fail']);

      const first = findingById(report, 0, 'LIVE-001');
      expect(evidence(first).reason).toBe('CHALLENGE_UNPARSEABLE');
      expect(evidence(first).headerPresent).toBe(false);
      expect(evidence(first).httpStatus).toBe(402);
      expect(evidence(first).decodeErrors.map((issue: any) => issue.code)).toEqual([
        'MISSING_X402_VERSION',
        'ACCEPTS_NOT_ARRAY',
      ]);
      expect(first.message).toContain('HTTP 402 但未返回可解析的 x402 challenge');
      expect(first.message).toContain('challenge 缺少 x402Version');
      expect(report.endpoints[0].error).toEqual({
        code: 'CHALLENGE_UNPARSEABLE',
        message: 'HTTP 402 response did not contain a parseable x402 challenge (MISSING_X402_VERSION, ACCEPTS_NOT_ARRAY)',
      });

      const second = findingById(report, 1, 'LIVE-001');
      expect(evidence(second).reason).toBe('CHALLENGE_UNPARSEABLE');
      expect(evidence(second).headerPresent).toBe(true);
      expect(evidence(second).decodeErrors.map((issue: any) => issue.code)).toEqual(['BASE64_INVALID']);
      expect(second.message).toContain('不是合法 base64');
      expect(report.endpoints[1].error).toEqual({
        code: 'CHALLENGE_UNPARSEABLE',
        message: 'HTTP 402 response did not contain a parseable x402 challenge (BASE64_INVALID)',
      });

      const third = findingById(report, 2, 'LIVE-001');
      expect(evidence(third).decodeErrors.map((issue: any) => issue.code)).toEqual(['ACCEPTS_EMPTY']);
      expect(third.message).toContain('challenge.accepts 为空');

      expect(report.summary).toEqual({
        endpointsTotal: 3,
        verified: 0,
        skipped: 0,
        errors: 3,
        pass: 0,
        warn: 0,
        fail: 3,
        verdict: 'fail',
      });
      expect(report.notEvaluated).toHaveLength(12);
      expect(server.requests.map((entry) => entry.path)).toEqual([
        '/v1/nochallenge',
        '/v1/badheader',
        '/v1/emptyaccepts',
      ]);
    } finally {
      server.stop();
    }
  });

  test('per-endpoint timeout is isolated and reported as FETCH_FAILED with "request timed out"', async () => {
    const server = startFixtureServer(async (_request, url) => {
      if (url.pathname === '/v1/slow') {
        await Bun.sleep(300);
        return challengeHeaderResponse(v2Challenge());
      }
      return challengeHeaderResponse(v2Challenge());
    });
    try {
      const file = writeManifest({
        endpoints: [
          { path: '/v1/slow', priceUsd: '0.001' },
          { path: '/v1/weather', priceUsd: '0.001' },
        ],
      });
      const started = Date.now();
      const report = await verifyManifest({
        file,
        baseUrlOverride: server.baseUrl,
        timeoutMs: 80,
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(2000);
      expect(report.endpoints[0].status).toBe('error');
      expect(report.endpoints[0].httpStatus).toBeNull();
      expect(report.endpoints[0].error?.code).toBe('FETCH_FAILED');
      expect(report.endpoints[0].error?.message).toContain('request timed out');
      expect(findingStatuses(report, 0)).toEqual(['LIVE-001:fail']);
      expect(evidence(findingById(report, 0, 'LIVE-001')).reason).toBe('REQUEST_FAILED');
      // The fast endpoint in the same manifest still verifies.
      expect(report.endpoints[1].status).toBe('verified');
      expect(report.endpoints[1].summary.fail).toBe(0);
      expect(report.summary).toMatchObject({
        endpointsTotal: 2,
        verified: 1,
        skipped: 0,
        errors: 1,
        fail: 1,
        verdict: 'fail',
      });
      expect(report.options.timeoutMs).toBe(80);
    } finally {
      server.stop();
    }
  });

  test('request shape: manifest method and query are used; example_request.headers, credentials and body are not sent', async () => {
    const server = startFixtureServer(() => challengeHeaderResponse(v2Challenge()));
    try {
      const file = writeManifest({
        endpoints: [
          {
            method: 'POST',
            path: '/v1/record',
            priceUsd: '0.001',
            query: { city: 'demo' },
            headers: { 'x-secret': 'do-not-send-me', authorization: 'Bearer nope' },
          },
          { path: '/v1/items/{id}', priceUsd: '0.001' },
        ],
      });
      const report = await verifyManifest({ file, baseUrlOverride: server.baseUrl });
      expect(server.requests).toHaveLength(1);
      const request = server.requests[0];
      expect(request.method).toBe('POST');
      expect(request.path).toBe('/v1/record');
      expect(request.search).toBe('?city=demo');
      expect(request.body).toBe('');
      expect(request.headers['x-secret']).toBeUndefined();
      expect(request.headers['authorization']).toBeUndefined();
      expect(request.headers['payment-signature']).toBeUndefined();
      expect(request.headers['x-payment']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      expect(request.headers['user-agent']).toBe('x402-doctor/0.1.0');
      expect(request.headers['accept']).toContain('application/json');
      expect(report.endpoints[0].url).toBe(`${server.baseUrl}/v1/record?city=demo`);
      expect(report.endpoints[0].method).toBe('POST');
      expect(report.endpoints[0].status).toBe('verified');
      expect(findingById(report, 0, 'LIVE-001').evidence).toMatchObject({
        request: { method: 'POST', url: `${server.baseUrl}/v1/record?city=demo` },
      });
      expect(report.endpoints[1].status).toBe('skipped');
      const json = formatVerifyManifestJsonReport(report);
      expect(json).not.toContain('do-not-send-me');
      expect(json).not.toContain('Bearer nope');
    } finally {
      server.stop();
    }
  });

  test('multi accepts via real HTTP: matching options only; any matching option mismatch fails', async () => {
    let challenge = v2Challenge([
      v2Accept(),
      mainnetAccept({ payTo: OTHER_PAY_TO, amount: '5000' }),
    ]);
    const server = startFixtureServer(() => challengeHeaderResponse(challenge));
    try {
      const file = writeManifest({
        status: 'testnet',
        network: 'eip155:2368',
        endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
      });
      const first = await verifyManifest({ file, baseUrlOverride: server.baseUrl });
      expect(findingStatuses(first, 0)).toEqual([
        'LIVE-001:pass',
        'LIVE-002:pass',
        'LIVE-003:pass',
        'LIVE-004:pass',
        'LIVE-005:warn',
      ]);
      expect(evidence(findingById(first, 0, 'LIVE-002')).matchedOptionIndexes).toEqual([0]);
      expect(evidence(findingById(first, 0, 'LIVE-003')).optionCount).toBe(2);
      expect(evidence(findingById(first, 0, 'LIVE-004')).matchedOptionIndexes).toEqual([0]);
      expect(first.summary).toEqual({
        endpointsTotal: 1,
        verified: 1,
        skipped: 0,
        errors: 0,
        pass: 4,
        warn: 1,
        fail: 0,
        verdict: 'pass',
      });

      // Second matching-network option has a different payTo and price -> both fail.
      challenge = v2Challenge([
        v2Accept(),
        v2Accept({ payTo: OTHER_PAY_TO, amount: '2000000000000000' }),
      ]);
      const second = await verifyManifest({ file, baseUrlOverride: server.baseUrl });
      expect(findingStatuses(second, 0)).toEqual([
        'LIVE-001:pass',
        'LIVE-002:fail',
        'LIVE-003:pass',
        'LIVE-004:fail',
        'LIVE-005:warn',
      ]);
      expect(evidence(findingById(second, 0, 'LIVE-002')).matchedOptionIndexes).toEqual([0, 1]);
      expect(second.summary).toEqual({
        endpointsTotal: 1,
        verified: 1,
        skipped: 0,
        errors: 0,
        pass: 2,
        warn: 1,
        fail: 2,
        verdict: 'fail',
      });
    } finally {
      server.stop();
    }
  });

  test('v1 network aliases use config.v1Aliases (custom alias, uppercase alias, unknown alias)', async () => {
    const config = applyConfigOverrides(DEFAULT_CONFIG, {
      v1Aliases: { 'custom-kite': 'eip155:2368' },
    });
    const file = writeManifest({ endpoints: [{ path: '/v1/weather-v1', priceUsd: '0.001' }] });

    const custom = await verifyManifest({
      file,
      config,
      fetchImpl: async () => v1BodyResponse([v1Accept({ network: 'custom-kite' })]),
    });
    expect(findingStatuses(custom, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:pass',
    ]);
    expect(evidence(findingById(custom, 0, 'LIVE-003')).options).toEqual([
      { index: 0, network: 'custom-kite', resolvedNetwork: 'eip155:2368' },
    ]);

    const uppercase = await verifyManifest({
      file,
      fetchImpl: async () => v1BodyResponse([v1Accept({ network: 'KITE-TESTNET' })]),
    });
    expect(findingById(uppercase, 0, 'LIVE-003').status).toBe('pass');
    expect(evidence(findingById(uppercase, 0, 'LIVE-003')).options[0]).toEqual({
      index: 0,
      network: 'KITE-TESTNET',
      resolvedNetwork: 'eip155:2368',
    });

    const unknown = await verifyManifest({
      file,
      fetchImpl: async () => v1BodyResponse([v1Accept({ network: 'kite-unknown' })]),
    });
    expect(findingStatuses(unknown, 0)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:warn',
      'LIVE-003:fail',
      'LIVE-004:warn',
      'LIVE-005:pass',
    ]);
    const live003 = findingById(unknown, 0, 'LIVE-003');
    expect(live003.message).toContain('kite-unknown（未解析到 Kite 网络）');
    expect(evidence(live003).options).toEqual([
      { index: 0, network: 'kite-unknown', resolvedNetwork: null },
    ]);
    expect(unknown.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 2,
      warn: 2,
      fail: 1,
      verdict: 'fail',
    });
  });

  test('config.chains[network].decimals override drives LIVE-004 unit conversion', async () => {
    const config = applyConfigOverrides(DEFAULT_CONFIG, {
      chains: { 'eip155:2368': { decimals: 6 } },
    });
    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] });
    const report = await verifyManifest({
      file,
      config,
      fetchImpl: async () => challengeHeaderResponse(v2Challenge([v2Accept({ amount: '1000' })])),
    });
    const live004 = findingById(report, 0, 'LIVE-004');
    expect(live004.status).toBe('pass');
    expect(evidence(live004)).toMatchObject({
      decimals: 6,
      options: [{ amount: '1000', chainAmount: '0.001', matches: true }],
    });
    expect(report.summary.fail).toBe(0);
    expect(report.summary.verdict).toBe('pass');
  });

  test('invalid manifest, missing file, bad options and bad base-url fail before any request is sent', async () => {
    let fetchCalls = 0;
    const fetchImpl: FetchLike = async () => {
      fetchCalls += 1;
      return challengeHeaderResponse(v2Challenge());
    };

    await expectOperationalError(
      verifyManifest({ file: join(tempRoot, 'missing.yaml'), fetchImpl }),
      'FILE_READ_FAILED',
    );

    const invalidFile = writeRawFile(
      manifestYaml().replace('schema: 1', 'schema: 2'),
      'yaml',
    );
    const invalid = await expectOperationalError(
      verifyManifest({ file: invalidFile, fetchImpl, baseUrlOverride: mock.baseUrl }),
      'MANIFEST_INVALID',
    );
    expect(invalid.message).toContain('1 error(s)');

    const brokenYaml = writeRawFile('schema: [unclosed\nname: x', 'yaml');
    await expectOperationalError(
      verifyManifest({ file: brokenYaml, fetchImpl, baseUrlOverride: mock.baseUrl }),
      'MANIFEST_INVALID',
    );

    const draftFile = writeManifest({ status: 'draft', baseUrl: null });
    await expectOperationalError(verifyManifest({ file: draftFile, fetchImpl }), 'MANIFEST_NO_BASE_URL');

    const validFile = writeManifest({});
    for (const badBase of ['ftp://127.0.0.1:4020', 'not a url', 'http://127.0.0.1:4020?x=1', 'http://127.0.0.1:4020#frag']) {
      await expectOperationalError(
        verifyManifest({ file: validFile, fetchImpl, baseUrlOverride: badBase }),
        'INVALID_BASE_URL',
      );
    }

    for (const badTimeout of [0, -5, 1.5, Number.NaN, 600_001]) {
      await expectOperationalError(
        verifyManifest({ file: validFile, fetchImpl, baseUrlOverride: mock.baseUrl, timeoutMs: badTimeout }),
        'INVALID_OPTIONS',
      );
    }
    expect(fetchCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// CLI: verify-manifest subprocess exit codes, JSON/human output and help
// ---------------------------------------------------------------------------

describe('CLI verify-manifest', () => {
  test('--help documents verify-manifest and LIVE-001..LIVE-005; top-level --help lists the command', async () => {
    const help = await runCli(['verify-manifest', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('x402-doctor verify-manifest <service.yaml> [options]');
    for (const id of ['LIVE-001', 'LIVE-002', 'LIVE-003', 'LIVE-004', 'LIVE-005']) {
      expect(help.stdout).toContain(id);
    }
    expect(help.stdout).toContain('--base-url <url>');
    expect(help.stdout).toContain('--format human|json|sarif');
    expect(help.stdout).toContain('--out <file>');
    expect(help.stdout).toContain('--timeout <ms>');
    expect(help.stdout).toContain('--config <file>');
    expect(help.stdout).toContain('--fail-on-warn');
    expect(help.stdout).toContain('Exit codes: 0 no LIVE fail');
    expect(help.stdout).toContain('SARIF 2.1.0');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('x402-doctor verify-manifest <service.yaml> [options]');
    expect(top.stdout).toContain('VERIFY-MANIFEST OPTIONS');
    expect(top.stdout).toContain('LIVE-001..LIVE-005');
  });

  test('matching manifest: human exit 0, JSON exit 0; --fail-on-warn exits 1 because of the LIVE-005 override warn', async () => {
    mock.reset();
    const file = writeManifest({
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });

    const human = await runCli(['verify-manifest', file, '--base-url', mock.baseUrl]);
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe('');
    expect(human.stdout).toContain('x402-doctor v0.1.0 — service.yaml 声明 vs 实际 402 challenge 核验');
    expect(human.stdout).toContain('结论      : PASS — 1 verified / 0 skipped / 0 error · 4 pass / 1 warn / 0 fail');
    expect(human.stdout).toContain('[PASS] LIVE-001  端点返回可解析的 402 challenge');
    expect(human.stdout).toContain('[WARN] LIVE-005  请求目标与 manifest base_url 一致（仅提示）');

    const json = await runCli([
      'verify-manifest',
      file,
      '--base-url',
      mock.baseUrl,
      '--format',
      'json',
    ]);
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    const report = parseJson<VerifyManifestReport>(json.stdout);
    expect(report.reportVersion).toBe(1);
    expect(report.target.manifestFile).toBe(file);
    expect(report.target.overrideBaseUrl).toBe(mock.baseUrl);
    expect(report.scope).toEqual({
      liveNetworkRequests: true,
      unpaidRequestsOnly: true,
      paymentsSent: false,
      onChainSettlementVerified: false,
    });
    expect(report.options).toEqual({ timeoutMs: 8000, concurrency: 4 });
    expect(report.endpoints).toHaveLength(1);
    expect(report.endpoints[0]).toMatchObject({
      index: 0,
      method: 'GET',
      path: '/v1/weather',
      url: `${mock.baseUrl}/v1/weather`,
      status: 'verified',
      httpStatus: 402,
      challengeVersion: 2,
      skipReason: null,
      error: null,
    });
    expect(report.endpoints[0].summary).toEqual({ pass: 4, warn: 1, fail: 0, total: 5, verdict: 'warn' });
    expect(report.endpoints[0].findings.map((entry) => `${entry.id}:${entry.status}`)).toEqual([
      'LIVE-001:pass',
      'LIVE-002:pass',
      'LIVE-003:pass',
      'LIVE-004:pass',
      'LIVE-005:warn',
    ]);
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 4,
      warn: 1,
      fail: 0,
      verdict: 'pass',
    });
    expect(Array.isArray(report.skipped)).toBe(true);
    expect(Array.isArray(report.notEvaluated)).toBe(true);

    const strict = await runCli([
      'verify-manifest',
      file,
      '--base-url',
      mock.baseUrl,
      '--format',
      'json',
      '--fail-on-warn',
    ]);
    expect(strict.exitCode).toBe(1);
    expect(parseJson<VerifyManifestReport>(strict.stdout).summary.warn).toBe(1);
    expect(parseJson<VerifyManifestReport>(strict.stdout).summary.verdict).toBe('pass');
  });

  test('mismatches exit 1: pay_to, network, price and a 404 endpoint', async () => {
    const payFile = writeManifest({
      payTo: OTHER_PAY_TO,
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const pay = await runCli(['verify-manifest', payFile, '--base-url', mock.baseUrl, '--format', 'json']);
    expect(pay.exitCode).toBe(1);
    const payReport = parseJson<VerifyManifestReport>(pay.stdout);
    expect(findingById(payReport, 0, 'LIVE-002').status).toBe('fail');
    expect(payReport.summary.verdict).toBe('fail');

    const networkFile = writeManifest({
      status: 'live',
      network: 'eip155:2366',
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const network = await runCli(['verify-manifest', networkFile, '--base-url', mock.baseUrl, '--format', 'json']);
    expect(network.exitCode).toBe(1);
    const networkReport = parseJson<VerifyManifestReport>(network.stdout);
    expect(findingById(networkReport, 0, 'LIVE-003').status).toBe('fail');
    expect(networkReport.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 1,
      warn: 3,
      fail: 1,
      verdict: 'fail',
    });

    const priceFile = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.002' }] });
    const price = await runCli(['verify-manifest', priceFile, '--base-url', mock.baseUrl, '--format', 'json']);
    expect(price.exitCode).toBe(1);
    const priceReport = parseJson<VerifyManifestReport>(price.stdout);
    expect(findingById(priceReport, 0, 'LIVE-004').status).toBe('fail');

    const missingFile = writeManifest({ endpoints: [{ path: '/v1/not-found', priceUsd: '0.001' }] });
    const missing = await runCli(['verify-manifest', missingFile, '--base-url', mock.baseUrl, '--format', 'json']);
    expect(missing.exitCode).toBe(1);
    const missingReport = parseJson<VerifyManifestReport>(missing.stdout);
    expect(missingReport.endpoints[0]).toMatchObject({
      status: 'error',
      httpStatus: 404,
      challengeVersion: null,
      error: { code: 'NON_402_STATUS', message: 'unpaid request returned HTTP 404 (expected 402)' },
    });
    expect(missingReport.endpoints[0].findings.map((entry) => `${entry.id}:${entry.status}`)).toEqual([
      'LIVE-001:fail',
    ]);
    expect(missingReport.summary.errors).toBe(1);
    expect(missingReport.summary.verdict).toBe('fail');
  });

  test('skipped-only manifest exits 0, sends no request and reports the structured skip', async () => {
    mock.reset();
    const file = writeManifest({
      endpoints: [{ path: '/v1/cities/{city}', priceUsd: '0.001' }],
    });
    const result = await runCli(['verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'json']);
    expect(result.exitCode).toBe(0);
    const report = parseJson<VerifyManifestReport>(result.stdout);
    expect(report.endpoints[0]).toMatchObject({
      path: '/v1/cities/{city}',
      url: null,
      status: 'skipped',
      httpStatus: null,
      challengeVersion: null,
      findings: [],
      summary: { pass: 0, warn: 0, fail: 0, total: 0, verdict: 'skipped' },
      error: null,
    });
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0].skipReason.code).toBe('UNRESOLVED_PATH_PLACEHOLDER');
    expect(report.summary).toEqual({
      endpointsTotal: 1,
      verified: 0,
      skipped: 1,
      errors: 0,
      pass: 0,
      warn: 0,
      fail: 0,
      verdict: 'pass',
    });
    expect(report.notEvaluated).toHaveLength(5);
    expect(mock.state.sellerRequests).toHaveLength(0);
  });

  test('CLI --base-url trailing slash is normalized and --config overrides are honored', async () => {
    const file = writeManifest({
      endpoints: [{ path: '/v1/weather', priceUsd: '1' }],
    });
    // Default 18 decimals: 1000000000000000 / 10^18 = 0.001 != 1 -> LIVE-004 fails.
    const withoutConfig = await runCli([
      'verify-manifest',
      file,
      '--base-url',
      `${mock.baseUrl}/`,
      '--format',
      'json',
    ]);
    expect(withoutConfig.exitCode).toBe(1);
    const failed = parseJson<VerifyManifestReport>(withoutConfig.stdout);
    expect(failed.target.overrideBaseUrl).toBe(mock.baseUrl);
    expect(failed.endpoints[0].url).toBe(`${mock.baseUrl}/v1/weather`);
    expect(findingById(failed, 0, 'LIVE-004').status).toBe('fail');

    // With decimals=15 the same amount is 1 token -> LIVE-004 passes.
    const configFile = writeRawFile(
      JSON.stringify({ chains: { 'eip155:2368': { decimals: 15 } } }),
      'json',
    );
    const withConfig = await runCli([
      'verify-manifest',
      file,
      '--base-url',
      `${mock.baseUrl}/`,
      '--config',
      configFile,
      '--format',
      'json',
    ]);
    expect(withConfig.exitCode).toBe(0);
    const passed = parseJson<VerifyManifestReport>(withConfig.stdout);
    expect(passed.target.overrideBaseUrl).toBe(mock.baseUrl);
    expect(findingById(passed, 0, 'LIVE-004').status).toBe('pass');
    expect(evidence(findingById(passed, 0, 'LIVE-004')).decimals).toBe(15);
    expect(evidence(findingById(passed, 0, 'LIVE-004')).options[0].chainAmount).toBe('1');
    expect(passed.summary).toEqual({
      endpointsTotal: 1,
      verified: 1,
      skipped: 0,
      errors: 0,
      pass: 4,
      warn: 1,
      fail: 0,
      verdict: 'pass',
    });
  });

  test('CLI operational errors exit 2 with structured JSON on stdout; usage errors exit 2 on stderr', async () => {
    const invalidManifest = writeRawFile(manifestYaml().replace('schema: 1', 'schema: 2'), 'yaml');
    const invalid = await runCli(['verify-manifest', invalidManifest, '--base-url', mock.baseUrl, '--format', 'json']);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toBe('');
    expect(parseJson(invalid.stdout).error.code).toBe('MANIFEST_INVALID');
    expect(parseJson(invalid.stdout).error.message).toContain('1 error(s)');

    const missing = await runCli([
      'verify-manifest',
      join(tempRoot, 'no-such-manifest.yaml'),
      '--format',
      'json',
    ]);
    expect(missing.exitCode).toBe(2);
    expect(parseJson(missing.stdout).error.code).toBe('FILE_READ_FAILED');

    const draftFile = writeManifest({ status: 'draft', baseUrl: null });
    const noBase = await runCli(['verify-manifest', draftFile, '--format', 'json']);
    expect(noBase.exitCode).toBe(2);
    expect(parseJson(noBase.stdout).error.code).toBe('MANIFEST_NO_BASE_URL');

    const validFile = writeManifest({});
    const badBase = await runCli([
      'verify-manifest',
      validFile,
      '--base-url',
      'ftp://127.0.0.1:1',
      '--format',
      'json',
    ]);
    expect(badBase.exitCode).toBe(2);
    expect(parseJson(badBase.stdout).error.code).toBe('INVALID_BASE_URL');

    const badConfigFile = writeRawFile('{"bogus": true}', 'json');
    const badConfig = await runCli([
      'verify-manifest',
      validFile,
      '--base-url',
      mock.baseUrl,
      '--config',
      badConfigFile,
      '--format',
      'json',
    ]);
    expect(badConfig.exitCode).toBe(2);
    expect(parseJson(badConfig.stdout).error.code).toBe('CONFIG_INVALID');

    const missingConfig = await runCli([
      'verify-manifest',
      validFile,
      '--config',
      join(tempRoot, 'no-such-config.json'),
      '--format',
      'json',
    ]);
    expect(missingConfig.exitCode).toBe(2);
    expect(parseJson(missingConfig.stdout).error.code).toBe('CONFIG_READ_FAILED');

    const humanMissing = await runCli(['verify-manifest', join(tempRoot, 'no-such-manifest.yaml')]);
    expect(humanMissing.exitCode).toBe(2);
    expect(humanMissing.stdout).toBe('');
    expect(humanMissing.stderr).toContain('error [FILE_READ_FAILED]');

    const usageCases: string[][] = [
      ['verify-manifest'],
      ['verify-manifest', 'a.yaml', 'b.yaml'],
      ['verify-manifest', 'a.yaml', '--format', 'xml'],
      ['verify-manifest', 'a.yaml', '--format', 'yaml'],
      ['verify-manifest', 'a.yaml', '--format', 'sarif', '--timeout', '0'],
      ['verify-manifest', 'a.yaml', '--out'],
      ['verify-manifest', 'a.yaml', '--timeout', '0'],
      ['verify-manifest', 'a.yaml', '--timeout', 'abc'],
      ['verify-manifest', 'a.yaml', '--bogus'],
    ];
    for (const args of usageCases) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('error:');
    }
  });
});
