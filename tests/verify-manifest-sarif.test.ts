import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMockServer, type MockServer } from '../src/mock.ts';
import {
  LIVE_SARIF_RULES,
  SARIF_FINGERPRINT_KEY,
  SARIF_INFORMATION_URI,
  SARIF_SCHEMA_URL,
  buildVerifyManifestSarif,
  formatSarifLog,
  sarifFingerprint,
  toSarifUri,
} from '../src/sarif.ts';
import {
  LIVE_RULE_DEFINITIONS,
  verifyManifest,
  type VerifyManifestReport,
} from '../src/verify-manifest.ts';
import { MOCK_PAY_TO, encodeChallenge, v2Challenge } from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');
const OTHER_PAY_TO = '0x1111111111111111111111111111111111111111';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tempRoot = mkdtempSync(join(tmpdir(), 'x402-doctor-verify-manifest-sarif-'));
let manifestCounter = 0;

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runCli(args: string[], options: { cwd?: string } = {}): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, join(ROOT, 'src/cli.ts'), ...args], {
    cwd: options.cwd ?? ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  const timer = setTimeout(() => proc.kill(), 15_000);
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
  query?: Record<string, unknown>;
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
    `name: ${options.name ?? 'verify-manifest-sarif-demo'}`,
    'display_name: Verify Manifest SARIF Demo Service',
    'description: "Fictional manifest used for offline verify-manifest SARIF tests only."',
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
    lines.push(`    summary: Endpoint used for offline verify-manifest SARIF tests`);
    lines.push(`    price_usd: "${endpoint.priceUsd ?? '0.001'}"`);
    if (endpoint.query) {
      lines.push('    example_request:');
      lines.push('      query:');
      for (const [key, value] of Object.entries(endpoint.query)) {
        lines.push(`        ${key}: ${JSON.stringify(value)}`);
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

let mock: MockServer;

beforeAll(() => {
  mock = startMockServer({ port: 0 });
});

afterAll(() => {
  mock.stop();
});

// ---------------------------------------------------------------------------
// Pure builder
// ---------------------------------------------------------------------------

describe('verify-manifest SARIF 2.1.0 generation', () => {
  test('driver.rules always lists LIVE-001..LIVE-005 with LIVE-005 as warning default', () => {
    expect(LIVE_SARIF_RULES.map((rule) => rule.id)).toEqual([
      'LIVE-001',
      'LIVE-002',
      'LIVE-003',
      'LIVE-004',
      'LIVE-005',
    ]);
    // Derived 1:1 from LIVE_RULE_DEFINITIONS (no hand-written duplicate titles).
    expect(LIVE_SARIF_RULES.map((rule) => rule.id)).toEqual(
      LIVE_RULE_DEFINITIONS.map((definition) => definition.id),
    );
    for (const [index, rule] of LIVE_SARIF_RULES.entries()) {
      const definition = LIVE_RULE_DEFINITIONS[index];
      expect(rule.name).toBe(definition.id);
      expect(rule.shortDescription.text).toBe(definition.title);
      expect(rule.fullDescription.text).toBe(definition.summary);
      expect(rule.helpUri).toBe(`${SARIF_INFORMATION_URI}/blob/main/README.md`);
      expect(rule.defaultConfiguration.level).toBe(rule.id === 'LIVE-005' ? 'warning' : 'error');
      expect(rule.properties).toMatchObject({ group: 'live', title: definition.title });
      expect(rule.properties.warnOnly).toBe(rule.id === 'LIVE-005' ? true : undefined);
    }
  });

  test('matching manifest with --base-url: only LIVE-005 warning is emitted, passes are omitted', async () => {
    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    const sarif = buildVerifyManifestSarif(report);

    expect(sarif.$schema).toBe(SARIF_SCHEMA_URL);
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
    const run = sarif.runs[0];
    expect(run.tool.driver).toMatchObject({
      name: 'x402-doctor',
      version: '0.1.0',
      informationUri: SARIF_INFORMATION_URI,
    });
    expect(run.automationDetails).toEqual({ id: 'x402-doctor/verify-manifest' });
    // All five LIVE rules are always advertised, even when only LIVE-005 appears in results.
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
      'LIVE-001',
      'LIVE-002',
      'LIVE-003',
      'LIVE-004',
      'LIVE-005',
    ]);
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'LIVE-005:warning',
    ]);
    // No pass results (4 pass findings on the endpoint) and no X402-* rules.
    expect(run.results.some((result) => result.properties.status === 'pass')).toBe(false);
    expect(run.tool.driver.rules.some((rule) => rule.id.startsWith('X402-'))).toBe(false);

    const uri = toSarifUri(file);
    expect(uri.startsWith('file:///')).toBe(true);
    const result = run.results[0];
    expect(result.ruleIndex).toBe(4);
    expect(run.tool.driver.rules[result.ruleIndex ?? -1].id).toBe('LIVE-005');
    const finding = report.endpoints[0].findings.find((entry) => entry.id === 'LIVE-005')!;
    expect(result.message.text).toBe(
      `[GET /v1/weather] ${finding.title}：${finding.message}`,
    );
    expect(result.message.text).toContain('请求目标与 manifest base_url 一致（仅提示）');
    expect(result.message.text).toContain('--base-url 覆盖到');
    expect(result.locations).toEqual([
      {
        physicalLocation: {
          artifactLocation: { uri },
          region: { startLine: 1 },
        },
      },
    ]);
    expect(result.properties).toMatchObject({
      endpointIndex: 0,
      endpointMethod: 'GET',
      endpointPath: '/v1/weather',
      endpointUrl: `${mock.baseUrl}/v1/weather`,
      httpStatus: 402,
      title: finding.title,
      status: 'warn',
      reason: 'BASE_URL_OVERRIDDEN',
      evidence: finding.evidence,
    });
    expect(result.properties.error).toBeUndefined();
    expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({
        ruleId: 'LIVE-005',
        method: 'GET',
        path: '/v1/weather',
        status: 'warn',
        reason: 'BASE_URL_OVERRIDDEN',
      }),
    );
    expect(run.artifacts).toEqual([{ location: { uri } }]);

    // Deterministic: repeated builds and JSON round-trips are identical.
    expect(buildVerifyManifestSarif(report)).toEqual(sarif);
    expect(parseJson(formatSarifLog(sarif)).version).toBe('2.1.0');
  });

  test('all-pass run (manifest base_url requested, injected fetch) emits zero results while still advertising the five rules', async () => {
    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] });
    const seen: string[] = [];
    const report = await verifyManifest({
      file,
      fetchImpl: async (input) => {
        seen.push(String(input));
        return new Response(JSON.stringify({}), {
          status: 402,
          headers: {
            'content-type': 'application/json',
            'PAYMENT-REQUIRED': encodeChallenge(v2Challenge()),
          },
        });
      },
    });
    // No override: LIVE-005 passes too (the manifest declares https://mock.example.com).
    expect(seen).toEqual(['https://mock.example.com/v1/weather']);
    expect(report.summary).toMatchObject({ pass: 5, warn: 0, fail: 0, verdict: 'pass' });
    const sarif = buildVerifyManifestSarif(report);
    const run = sarif.runs[0];
    expect(run.results).toEqual([]);
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
      'LIVE-001',
      'LIVE-002',
      'LIVE-003',
      'LIVE-004',
      'LIVE-005',
    ]);
    expect(run.artifacts).toBeUndefined();
  });

  test('skipped-only report emits no results and no artifacts', async () => {
    const file = writeManifest({ endpoints: [{ path: '/v1/cities/{city}', priceUsd: '0.001' }] });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    expect(report.endpoints[0].status).toBe('skipped');
    const sarif = buildVerifyManifestSarif(report);
    expect(sarif.runs[0].results).toEqual([]);
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(5);
    expect(sarif.runs[0].artifacts).toBeUndefined();
  });

  test('mismatch manifest: error/warning mapping, ruleId, properties and fingerprints for every LIVE rule', async () => {
    const file = writeManifest({
      payTo: OTHER_PAY_TO,
      endpoints: [
        { path: '/v1/weather', priceUsd: '0.002' },
        { path: '/v1/missing', priceUsd: '0.001' },
        { path: '/v1/cities/{city}', priceUsd: '0.001' },
      ],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    const sarif = buildVerifyManifestSarif(report);
    const run = sarif.runs[0];

    // endpoint 0: LIVE-002 fail, LIVE-004 fail, LIVE-005 warn; LIVE-001/003 pass omitted.
    // endpoint 1: HTTP 404 -> LIVE-001 fail (endpoint error).
    // endpoint 2: skipped -> no result.
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'LIVE-002:error',
      'LIVE-004:error',
      'LIVE-005:warning',
      'LIVE-001:error',
    ]);
    expect(run.results).toHaveLength(4);
    for (const result of run.results) {
      expect(run.tool.driver.rules[result.ruleIndex ?? -1].id).toBe(result.ruleId);
      expect(result.locations).toEqual([
        {
          physicalLocation: {
            artifactLocation: { uri: toSarifUri(file) },
            region: { startLine: 1 },
          },
        },
      ]);
      expect(result.message.text).toContain('：');
    }

    const [payResult, priceResult, baseResult, missingResult] = run.results;
    // LIVE-002: message contains Chinese explanation + manifest/challenge addresses.
    expect(payResult.message.text).toContain('[GET /v1/weather] manifest pay_to 与 challenge payTo 一致：');
    expect(payResult.message.text).toContain(OTHER_PAY_TO);
    expect(payResult.message.text).toContain(MOCK_PAY_TO);
    expect(payResult.properties).toMatchObject({
      endpointIndex: 0,
      endpointMethod: 'GET',
      endpointPath: '/v1/weather',
      httpStatus: 402,
      status: 'fail',
      reason: 'PAY_TO_MISMATCH',
    });
    // LIVE-004: message contains manifest price and on-chain converted amount.
    expect(priceResult.message.text).toContain('endpoint price_usd 与 challenge amount 一致');
    expect(priceResult.message.text).toContain('0.002');
    expect(priceResult.message.text).toContain('0.001');
    expect(priceResult.properties).toMatchObject({
      endpointPath: '/v1/weather',
      status: 'fail',
      reason: 'PRICE_MISMATCH',
    });
    // LIVE-005 warning for the verified endpoint only.
    expect(baseResult.properties).toMatchObject({
      endpointPath: '/v1/weather',
      status: 'warn',
      reason: 'BASE_URL_OVERRIDDEN',
    });
    expect(baseResult.properties.error).toBeUndefined();
    // LIVE-001 error for the 404 endpoint: no URL/query/header secrets in message.
    expect(missingResult.message.text).toContain('[GET /v1/missing] 端点返回可解析的 402 challenge：');
    expect(missingResult.message.text).toContain('HTTP 404');
    expect(missingResult.message.text).not.toContain('PAYMENT-REQUIRED');
    expect(missingResult.properties).toMatchObject({
      endpointIndex: 1,
      endpointMethod: 'GET',
      endpointPath: '/v1/missing',
      endpointUrl: `${mock.baseUrl}/v1/missing`,
      httpStatus: 404,
      status: 'fail',
      reason: 'NON_402_STATUS',
      error: { code: 'NON_402_STATUS', message: 'unpaid request returned HTTP 404 (expected 402)' },
    });
    expect(missingResult.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({
        ruleId: 'LIVE-001',
        method: 'GET',
        path: '/v1/missing',
        status: 'fail',
        reason: 'NON_402_STATUS',
      }),
    );
    expect(run.artifacts).toEqual([{ location: { uri: toSarifUri(file) } }]);
  });

  test('network mismatch: LIVE-003 fail is error, LIVE-002/004/005 warns are warnings', async () => {
    const file = writeManifest({
      status: 'live',
      network: 'eip155:2366',
      endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }],
    });
    const report = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
    const sarif = buildVerifyManifestSarif(report);
    expect(sarif.runs[0].results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'LIVE-002:warning',
      'LIVE-003:error',
      'LIVE-004:warning',
      'LIVE-005:warning',
    ]);
    const byRule = new Map(sarif.runs[0].results.map((result) => [result.ruleId, result]));
    expect(byRule.get('LIVE-002')!.properties.reason).toBe('NO_NETWORK_MATCH');
    expect(byRule.get('LIVE-004')!.properties.reason).toBe('NO_NETWORK_MATCH');
    expect(byRule.get('LIVE-003')!.properties.reason).toBe('NETWORK_MISMATCH');
    expect(byRule.get('LIVE-003')!.message.text).toContain('eip155:2366');
    expect(byRule.get('LIVE-003')!.message.text).toContain('eip155:2368');
  });

  test('unreachable endpoint and REQUEST_FAILED finding both produce a LIVE-001 error result', async () => {
    // Grab a port that is closed again (connection refused on 127.0.0.1).
    const closed = startMockServer({ port: 0 });
    const closedBase = closed.baseUrl;
    closed.stop();

    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] });
    const report = await verifyManifest({ file, baseUrlOverride: closedBase, timeoutMs: 500 });
    expect(report.endpoints[0]).toMatchObject({ status: 'error', httpStatus: null, error: { code: 'FETCH_FAILED' } });
    const sarif = buildVerifyManifestSarif(report);
    expect(sarif.runs[0].results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'LIVE-001:error',
    ]);
    const result = sarif.runs[0].results[0];
    expect(result.message.text).toContain('未支付请求失败');
    expect(result.message.text).toContain('FETCH_FAILED');
    expect(result.properties).toMatchObject({
      endpointPath: '/v1/weather',
      endpointUrl: `${closedBase}/v1/weather`,
      httpStatus: null,
      status: 'fail',
      reason: 'REQUEST_FAILED',
      error: { code: 'FETCH_FAILED' },
    });
    expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({
        ruleId: 'LIVE-001',
        method: 'GET',
        path: '/v1/weather',
        status: 'fail',
        reason: 'REQUEST_FAILED',
      }),
    );
  });

  test('fingerprints are stable across --base-url hosts/ports (message/URL excluded)', async () => {
    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.002' }] });
    const second = startMockServer({ port: 0 });
    try {
      const first = await verifyManifest({ file, baseUrlOverride: mock.baseUrl });
      const other = await verifyManifest({ file, baseUrlOverride: second.baseUrl });
      const firstSarif = buildVerifyManifestSarif(first);
      const secondSarif = buildVerifyManifestSarif(other);
      expect(second.baseUrl).not.toBe(mock.baseUrl);
      // LIVE-004 fail + LIVE-005 warn on both; messages/URLs differ only by port.
      expect(firstSarif.runs[0].results.map((result) => result.ruleId)).toEqual(['LIVE-004', 'LIVE-005']);
      expect(secondSarif.runs[0].results.map((result) => result.ruleId)).toEqual(['LIVE-004', 'LIVE-005']);
      for (let i = 0; i < 2; i += 1) {
        expect(secondSarif.runs[0].results[i].partialFingerprints).toEqual(
          firstSarif.runs[0].results[i].partialFingerprints,
        );
      }
      expect(firstSarif.runs[0].results[1].message.text).not.toBe(
        secondSarif.runs[0].results[1].message.text,
      );
    } finally {
      second.stop();
    }
  });

  test('artifact URIs follow toSarifUri: relative paths normalized, absolute paths as file:///', () => {
    // Reuse a real report and rewrite only the target path to exercise URI normalization.
    const base = (manifestFile: string): VerifyManifestReport => ({
      reportVersion: 1,
      tool: { name: 'x402-doctor', version: '0.1.0' },
      target: {
        manifestFile,
        name: 'uri-demo',
        baseUrl: 'https://mock.example.com',
        network: 'eip155:2368',
        payTo: MOCK_PAY_TO,
      },
      scope: {
        liveNetworkRequests: true,
        unpaidRequestsOnly: true,
        paymentsSent: false,
        onChainSettlementVerified: false,
      },
      options: { timeoutMs: 8000, concurrency: 4 },
      endpoints: [
        {
          index: 0,
          method: 'GET',
          path: '/v1/weather',
          url: 'http://127.0.0.1:4020/v1/weather',
          status: 'error',
          skipReason: null,
          httpStatus: null,
          challengeVersion: null,
          findings: [
            {
              id: 'LIVE-001',
              title: LIVE_RULE_DEFINITIONS[0].title,
              status: 'fail',
              message: '未支付请求失败',
              evidence: { reason: 'REQUEST_FAILED' },
            },
          ],
          summary: { pass: 0, warn: 0, fail: 1, total: 1, verdict: 'fail' },
          error: { code: 'FETCH_FAILED', message: 'fetch failed' },
        },
      ],
      skipped: [],
      summary: {
        endpointsTotal: 1,
        verified: 0,
        skipped: 0,
        errors: 1,
        pass: 0,
        warn: 0,
        fail: 1,
        verdict: 'fail',
      },
      notEvaluated: [],
    });

    const relative = buildVerifyManifestSarif(base('./services/my svc/service.yaml'));
    expect(
      relative.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe('services/my%20svc/service.yaml');
    expect(relative.runs[0].artifacts).toEqual([
      { location: { uri: 'services/my%20svc/service.yaml' } },
    ]);
    expect(relative.runs[0].results[0].message.text).not.toContain('<');
    expect(relative.runs[0].results[0].partialFingerprints[SARIF_FINGERPRINT_KEY]).toMatch(/^0x[0-9a-f]{32}$/);

    const bare = buildVerifyManifestSarif(base('service.yaml'));
    expect(
      bare.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe('service.yaml');

    const absolute = buildVerifyManifestSarif(base('/tmp/my service/service.yaml'));
    expect(
      absolute.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe('file:///tmp/my%20service/service.yaml');
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe('CLI verify-manifest --format sarif / --out', () => {
  test('--help and top-level --help document --format sarif and --out', async () => {
    const help = await runCli(['verify-manifest', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('--format human|json|sarif');
    expect(help.stdout).toContain('--out <file>');
    expect(help.stdout).toContain('SARIF 2.1.0');
    expect(help.stdout).toContain('x402-doctor/verify-manifest');
    expect(help.stdout).toContain('OUTPUT_WRITE_FAILED');
    expect(help.stdout).toContain('x402-verify.sarif');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('VERIFY-MANIFEST OPTIONS');
    expect(top.stdout).toContain('--format human|json|sarif');
    expect(top.stdout).toContain('--out <file>');
  });

  test('matching manifest via local mock: SARIF with only LIVE-005 warnings, exit 0; --fail-on-warn exits 1', async () => {
    mock.reset();
    const file = writeManifest({
      endpoints: [
        { path: '/v1/weather', priceUsd: '0.001' },
        { path: '/v1/weather-v1', priceUsd: '0.001' },
      ],
    });
    const result = await runCli(['verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'sarif']);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    const sarif = parseJson(result.stdout);
    expect(sarif.version).toBe('2.1.0');
    const run = sarif.runs[0];
    expect(run.automationDetails.id).toBe('x402-doctor/verify-manifest');
    expect(run.tool.driver.rules.map((rule: any) => rule.id)).toEqual([
      'LIVE-001',
      'LIVE-002',
      'LIVE-003',
      'LIVE-004',
      'LIVE-005',
    ]);
    expect(run.tool.driver.rules.map((rule: any) => rule.defaultConfiguration.level)).toEqual([
      'error',
      'error',
      'error',
      'error',
      'warning',
    ]);
    expect(run.results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
      'LIVE-005:warning',
      'LIVE-005:warning',
    ]);
    expect(run.results.map((entry: any) => entry.properties.endpointPath)).toEqual([
      '/v1/weather',
      '/v1/weather-v1',
    ]);
    expect(run.results.every((entry: any) => entry.ruleIndex === 4)).toBe(true);
    const uri = toSarifUri(file);
    for (const entry of run.results) {
      expect(entry.locations[0].physicalLocation).toEqual({
        artifactLocation: { uri },
        region: { startLine: 1 },
      });
      expect(entry.message.text).toContain('请求目标与 manifest base_url 一致（仅提示）');
    }
    expect(run.artifacts).toEqual([{ location: { uri } }]);

    const strict = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'sarif', '--fail-on-warn',
    ]);
    expect(strict.exitCode).toBe(1);
    expect(parseJson(strict.stdout).runs[0].results).toHaveLength(2);
  });

  test('skipped-only manifest via CLI: empty SARIF results, five rules advertised, exit 0 even with --fail-on-warn', async () => {
    mock.reset();
    // Manifest base_url must be https, so a local http mock is only reachable via --base-url.
    const file = writeManifest({
      endpoints: [{ path: '/v1/cities/{city}', priceUsd: '0.001' }],
    });
    const result = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'sarif', '--fail-on-warn',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    const sarif = parseJson(result.stdout);
    expect(sarif.runs[0].results).toEqual([]);
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(5);
    expect(sarif.runs[0].artifacts).toBeUndefined();
    expect(mock.state.sellerRequests).toHaveLength(0);
  });

  test('relative manifest path in cwd: artifactLocation.uri is the relative path (catalog convention)', async () => {
    mock.reset();
    const dir = mkdtempSync(join(tempRoot, 'relative-'));
    writeFileSync(
      join(dir, 'service.yaml'),
      manifestYaml({ endpoints: [{ path: '/v1/missing', priceUsd: '0.001' }] }),
      'utf8',
    );
    const result = await runCli(
      ['verify-manifest', 'service.yaml', '--base-url', mock.baseUrl, '--format', 'sarif'],
      { cwd: dir },
    );
    expect(result.exitCode).toBe(1);
    const sarif = parseJson(result.stdout);
    expect(sarif.runs[0].results).toHaveLength(1);
    expect(sarif.runs[0].results[0].locations[0].physicalLocation).toEqual({
      artifactLocation: { uri: 'service.yaml' },
      region: { startLine: 1 },
    });
    expect(sarif.runs[0].artifacts).toEqual([{ location: { uri: 'service.yaml' } }]);
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(5);
  });

  test('mismatches + 404 + skipped + unreachable: error/warning results, exit 1', async () => {
    const closed = startMockServer({ port: 0 });
    const closedBase = closed.baseUrl;
    closed.stop();
    const file = writeManifest({
      payTo: OTHER_PAY_TO,
      endpoints: [
        { path: '/v1/weather', priceUsd: '0.002' },
        { path: '/v1/missing', priceUsd: '0.001' },
        { path: '/v1/cities/{city}', priceUsd: '0.001' },
      ],
    });
    const result = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'sarif', '--timeout', '4000',
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('');
    const sarif = parseJson(result.stdout);
    const run = sarif.runs[0];
    expect(run.results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
      'LIVE-002:error',
      'LIVE-004:error',
      'LIVE-005:warning',
      'LIVE-001:error',
    ]);
    // Skipped endpoint produced no result and no request.
    expect(run.results.some((entry: any) => entry.properties.endpointPath === '/v1/cities/{city}')).toBe(false);
    const [pay, price, base, missing] = run.results;
    expect(pay.message.text).toContain('manifest pay_to 与 challenge payTo 一致');
    expect(pay.message.text).toContain('不一致');
    expect(pay.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'LIVE-002', method: 'GET', path: '/v1/weather', status: 'fail', reason: 'PAY_TO_MISMATCH' }),
    );
    expect(price.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'LIVE-004', method: 'GET', path: '/v1/weather', status: 'fail', reason: 'PRICE_MISMATCH' }),
    );
    expect(base.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'LIVE-005', method: 'GET', path: '/v1/weather', status: 'warn', reason: 'BASE_URL_OVERRIDDEN' }),
    );
    expect(missing.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'LIVE-001', method: 'GET', path: '/v1/missing', status: 'fail', reason: 'NON_402_STATUS' }),
    );
    expect(missing.properties.error).toEqual({
      code: 'NON_402_STATUS',
      message: 'unpaid request returned HTTP 404 (expected 402)',
    });

    // Unreachable override: every endpoint gets a LIVE-001 FETCH_FAILED error result.
    const down = await runCli([
      'verify-manifest', writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] }),
      '--base-url', closedBase, '--format', 'sarif', '--timeout', '500',
    ]);
    expect(down.exitCode).toBe(1);
    const downSarif = parseJson(down.stdout);
    expect(downSarif.runs[0].results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
      'LIVE-001:error',
    ]);
    expect(downSarif.runs[0].results[0].message.text).toContain('FETCH_FAILED');
    expect(downSarif.runs[0].results[0].properties.error.code).toBe('FETCH_FAILED');
  });

  test('--out writes human/json/sarif reports with empty stdout and preserves exit codes', async () => {
    mock.reset();
    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] });
    const dir = mkdtempSync(join(tempRoot, 'out-'));

    const sarifStdout = await runCli(['verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'sarif']);
    expect(sarifStdout.exitCode).toBe(0);
    const sarifOut = join(dir, 'verify.sarif');
    const sarifFile = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'sarif', '--out', sarifOut,
    ]);
    expect(sarifFile.exitCode).toBe(0);
    expect(sarifFile.stdout).toBe('');
    expect(sarifFile.stderr).toBe('');
    const written = readFileSync(sarifOut, 'utf8');
    expect(written).toBe(sarifStdout.stdout);
    expect(parseJson(written).runs[0].results).toHaveLength(1);

    const jsonOut = join(dir, 'verify.json');
    const jsonRun = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'json', '--out', jsonOut,
    ]);
    expect(jsonRun.exitCode).toBe(0);
    expect(jsonRun.stdout).toBe('');
    expect(parseJson(readFileSync(jsonOut, 'utf8')).reportVersion).toBe(1);

    const humanOut = join(dir, 'verify.txt');
    const humanRun = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--out', humanOut,
    ]);
    expect(humanRun.exitCode).toBe(0);
    expect(humanRun.stdout).toBe('');
    expect(readFileSync(humanOut, 'utf8')).toContain('结论      : PASS');

    // A failing verification still writes the SARIF report and exits 1.
    const failing = writeManifest({ payTo: OTHER_PAY_TO });
    const failOut = join(dir, 'fail.sarif');
    const failRun = await runCli([
      'verify-manifest', failing, '--base-url', mock.baseUrl, '--format', 'sarif', '--out', failOut,
    ]);
    expect(failRun.exitCode).toBe(1);
    expect(failRun.stdout).toBe('');
    const failSarif = parseJson(readFileSync(failOut, 'utf8'));
    expect(failSarif.runs[0].results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
      'LIVE-002:error',
      'LIVE-005:warning',
    ]);

    // --out=<file> inline form works too.
    const inlineOut = join(dir, 'inline.sarif');
    const inlineRun = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, `--format=sarif`, `--out=${inlineOut}`,
    ]);
    expect(inlineRun.exitCode).toBe(0);
    expect(inlineRun.stdout).toBe('');
    expect(parseJson(readFileSync(inlineOut, 'utf8')).version).toBe('2.1.0');
  });

  test('--out write failure exits 2 with OUTPUT_WRITE_FAILED (structured on stdout for json/sarif, stderr for human)', async () => {
    mock.reset();
    const file = writeManifest({ endpoints: [{ path: '/v1/weather', priceUsd: '0.001' }] });
    const badOut = join(tempRoot, 'missing-dir', 'out.sarif');

    const sarifFailed = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'sarif', '--out', badOut,
    ]);
    expect(sarifFailed.exitCode).toBe(2);
    expect(sarifFailed.stderr).toBe('');
    expect(parseJson(sarifFailed.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');
    expect(parseJson(sarifFailed.stdout).error.message).toContain(badOut);

    const jsonFailed = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--format', 'json', '--out', badOut,
    ]);
    expect(jsonFailed.exitCode).toBe(2);
    expect(parseJson(jsonFailed.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');

    const humanFailed = await runCli([
      'verify-manifest', file, '--base-url', mock.baseUrl, '--out', badOut,
    ]);
    expect(humanFailed.exitCode).toBe(2);
    expect(humanFailed.stdout).toBe('');
    expect(humanFailed.stderr).toContain('OUTPUT_WRITE_FAILED');
  });

  test('--format sarif operational errors exit 2 with structured JSON on stdout (no SARIF log)', async () => {
    const invalidManifest = writeRawFile(manifestYaml().replace('schema: 1', 'schema: 2'), 'yaml');
    const invalid = await runCli([
      'verify-manifest', invalidManifest, '--base-url', mock.baseUrl, '--format', 'sarif',
    ]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toBe('');
    const invalidBody = parseJson(invalid.stdout);
    expect(invalidBody.error.code).toBe('MANIFEST_INVALID');
    expect(invalidBody.runs).toBeUndefined();

    const missing = await runCli([
      'verify-manifest', join(tempRoot, 'no-such-manifest.yaml'), '--format', 'sarif',
    ]);
    expect(missing.exitCode).toBe(2);
    expect(parseJson(missing.stdout).error.code).toBe('FILE_READ_FAILED');

    const draftFile = writeManifest({ status: 'draft', baseUrl: null });
    const noBase = await runCli(['verify-manifest', draftFile, '--format', 'sarif']);
    expect(noBase.exitCode).toBe(2);
    expect(parseJson(noBase.stdout).error.code).toBe('MANIFEST_NO_BASE_URL');

    const badBase = await runCli([
      'verify-manifest', writeManifest({}), '--base-url', 'ftp://127.0.0.1:1', '--format', 'sarif',
    ]);
    expect(badBase.exitCode).toBe(2);
    expect(parseJson(badBase.stdout).error.code).toBe('INVALID_BASE_URL');

    const badConfig = await runCli([
      'verify-manifest',
      writeManifest({}),
      '--base-url', mock.baseUrl,
      '--format', 'sarif',
      '--config', writeRawFile('{"bogus": true}', 'json'),
    ]);
    expect(badConfig.exitCode).toBe(2);
    expect(parseJson(badConfig.stdout).error.code).toBe('CONFIG_INVALID');
  });

  test('usage errors with --format sarif / --out still exit 2 on stderr with empty stdout', async () => {
    const usageCases: string[][] = [
      ['verify-manifest', 'a.yaml', '--format', 'yaml'],
      ['verify-manifest', 'a.yaml', '--format', ''],
      ['verify-manifest', 'a.yaml', '--out'],
      ['verify-manifest'],
      ['verify-manifest', 'a.yaml', 'b.yaml'],
      ['verify-manifest', 'a.yaml', '--bogus'],
    ];
    for (const args of usageCases) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('error:');
    }

    const badTimeout = await runCli([
      'verify-manifest', 'a.yaml', '--format', 'sarif', '--timeout', '0',
    ]);
    expect(badTimeout.exitCode).toBe(2);
    expect(badTimeout.stdout).toBe('');
    expect(badTimeout.stderr).toContain('error:');
  });
});
