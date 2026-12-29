import { test, expect, describe } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG, type KiteNetwork } from '../src/config.ts';
import { domainSeparatorHex } from '../src/crypto/eip712.ts';
import {
  checkFacilitatorSupported,
  type FacilitatorCheckReport,
} from '../src/facilitator-check.ts';
import {
  EIP1967_IMPLEMENTATION_SLOT,
  ERC20_CALL_SELECTORS,
  checkChain,
  type ChainCheckReport,
} from '../src/chain-check.ts';
import {
  CHAIN_SARIF_RULES,
  FAC_SARIF_RULES,
  SARIF_FINGERPRINT_KEY,
  SARIF_INFORMATION_URI,
  SARIF_SCHEMA_URL,
  buildChainCheckSarif,
  buildFacilitatorSarif,
  formatSarifLog,
  sarifFingerprint,
  toSarifUri,
} from '../src/sarif.ts';

const ROOT = resolve(import.meta.dir, '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'x402-doctor-fac-chain-sarif-'));

process.on('exit', () => {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(args: string[], timeoutMs = 15_000): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, join(ROOT, 'src/cli.ts'), ...args], {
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function compliantSupportedDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kinds: [
      { x402Version: 2, scheme: 'exact', network: 'eip155:8453' },
      { x402Version: 2, scheme: 'exact', network: 'eip155:2368' },
      { x402Version: 2, scheme: 'exact', network: 'eip155:2366' },
    ],
    extensions: [],
    signers: { 'eip155:*': ['0x12343e649e6b2b2b77649DFAb88f103c02F3C78b'] },
    ...overrides,
  };
}

async function withFacilitatorServer<T>(
  routes: Record<string, () => Response>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url);
      const handler = routes[url.pathname];
      if (handler) return handler();
      return new Response('not found', { status: 404 });
    },
  });
  try {
    return await fn(`http://127.0.0.1:${server.port}`);
  } finally {
    server.stop(true);
  }
}

async function facilitatorReport(
  document: Record<string, unknown> | null,
  options: { status?: number; base?: string } = {},
): Promise<FacilitatorCheckReport> {
  const base = options.base ?? 'https://facilitator.example/v2';
  return checkFacilitatorSupported({
    url: base,
    fetchImpl: async () =>
      jsonResponse(document ?? { error: 'not-json' }, options.status ?? 200),
  });
}

// --- offline mock JSON-RPC fixtures (test data only, not chain facts) ------

function hexWord(value: bigint | number): string {
  return BigInt(value).toString(16).padStart(64, '0');
}

function encodeAbiString(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  const paddedLength = Math.ceil(bytes.length / 32) * 32;
  return `0x${hexWord(32)}${hexWord(bytes.length)}${hex.padEnd(paddedLength * 2, '0')}`;
}

function encodeAbiUint(value: bigint | number): string {
  return `0x${hexWord(value)}`;
}

function expectedDomainSeparator(network: KiteNetwork = 'eip155:2368'): string {
  const chain = DEFAULT_CONFIG.chains[network];
  return domainSeparatorHex({
    name: chain.eip712.name,
    version: chain.eip712.version,
    chainId: chain.chainId,
    verifyingContract: chain.asset,
  });
}

type RpcOverride =
  | { kind: 'result'; value: unknown }
  | { kind: 'error'; code?: number | string; message?: string };

interface MockRpcOptions {
  network?: KiteNetwork;
  chainId?: RpcOverride;
  name?: RpcOverride;
  version?: RpcOverride;
  decimals?: RpcOverride;
  domainSeparator?: RpcOverride;
  symbol?: RpcOverride;
  assetCode?: RpcOverride;
  implementationSlot?: RpcOverride;
  implementationCode?: RpcOverride;
}

const MOCK_ASSET_CODE =
  '0x6080604052348015600f57600080fd5b506004361060285760003560e01c8063';
const ZERO_WORD = `0x${'00'.repeat(32)}`;

function applyOverride(id: unknown, override: RpcOverride, defaultValue: unknown): Response {
  if (override.kind === 'result') {
    return jsonResponse({ jsonrpc: '2.0', id, result: override.value });
  }
  return jsonResponse({
    jsonrpc: '2.0',
    id,
    error: { code: override.code ?? -32000, message: override.message ?? 'execution reverted' },
  });
}

function createMockRpc(options: MockRpcOptions = {}) {
  const network = options.network ?? 'eip155:2368';
  const chain = DEFAULT_CONFIG.chains[network];
  const defaultsBySelector: Record<string, { key: keyof MockRpcOptions; value: unknown }> = {
    [ERC20_CALL_SELECTORS.name]: { key: 'name', value: encodeAbiString(chain.eip712.name) },
    [ERC20_CALL_SELECTORS.version]: { key: 'version', value: encodeAbiString(chain.eip712.version) },
    [ERC20_CALL_SELECTORS.decimals]: { key: 'decimals', value: encodeAbiUint(chain.decimals) },
    [ERC20_CALL_SELECTORS.domainSeparator]: {
      key: 'domainSeparator',
      value: expectedDomainSeparator(network),
    },
    [ERC20_CALL_SELECTORS.symbol]: { key: 'symbol', value: encodeAbiString(chain.symbol) },
  };
  const defaultChainId = network === 'eip155:2366' ? '0x93e' : '0x940';

  const respond = (raw: any): Response => {
    const id = raw?.id;
    if (raw?.method === 'eth_chainId') {
      if (options.chainId) return applyOverride(id, options.chainId, defaultChainId);
      return jsonResponse({ jsonrpc: '2.0', id, result: defaultChainId });
    }
    if (raw?.method === 'eth_call') {
      const selector = raw?.params?.[0]?.data;
      const entry = defaultsBySelector[selector];
      if (!entry) {
        return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32000, message: 'unknown selector' } });
      }
      const override = options[entry.key] as RpcOverride | undefined;
      if (override) return applyOverride(id, override, entry.value);
      return jsonResponse({ jsonrpc: '2.0', id, result: entry.value });
    }
    if (raw?.method === 'eth_getCode') {
      if (options.assetCode) return applyOverride(id, options.assetCode, MOCK_ASSET_CODE);
      return jsonResponse({ jsonrpc: '2.0', id, result: MOCK_ASSET_CODE });
    }
    if (raw?.method === 'eth_getStorageAt') {
      const slot = String(raw?.params?.[1] ?? '').toLowerCase();
      if (slot !== EIP1967_IMPLEMENTATION_SLOT) {
        return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unexpected slot' } });
      }
      if (options.implementationSlot) {
        return applyOverride(id, options.implementationSlot, ZERO_WORD);
      }
      return jsonResponse({ jsonrpc: '2.0', id, result: ZERO_WORD });
    }
    return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
  };

  const fetchImpl = async (_input: string, init?: RequestInit): Promise<Response> => {
    const raw = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    return respond(raw);
  };

  return { fetchImpl, respond };
}

async function withRpcServer<T>(
  options: MockRpcOptions,
  fn: (rpcUrl: string, server: ReturnType<typeof Bun.serve>) => Promise<T>,
): Promise<T> {
  const mock = createMockRpc(options);
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return mock.respond(await request.json());
    },
  });
  try {
    return await fn(`http://127.0.0.1:${server.port}`, server);
  } finally {
    server.stop(true);
  }
}

async function withTwoRpcServers<T>(
  primaryOptions: MockRpcOptions,
  secondaryOptions: MockRpcOptions,
  fn: (primaryUrl: string, secondaryUrl: string) => Promise<T>,
): Promise<T> {
  const primary = createMockRpc(primaryOptions);
  const secondary = createMockRpc(secondaryOptions);
  const a = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      return primary.respond(await request.json());
    },
  });
  const b = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      return secondary.respond(await request.json());
    },
  });
  try {
    return await fn(
      `http://127.0.0.1:${a.port}`,
      `http://127.0.0.1:${b.port}`,
    );
  } finally {
    a.stop(true);
    b.stop(true);
  }
}

// ---------------------------------------------------------------------------
// facilitator SARIF (pure builder)
// ---------------------------------------------------------------------------

describe('facilitator SARIF 2.1.0 generation', () => {
  test('FAC_SARIF_RULES always lists FAC-001..FAC-007 with FAC-007 as warning default', () => {
    expect(FAC_SARIF_RULES.map((rule) => rule.id)).toEqual([
      'FAC-001',
      'FAC-002',
      'FAC-003',
      'FAC-004',
      'FAC-005',
      'FAC-006',
      'FAC-007',
    ]);
    for (const rule of FAC_SARIF_RULES) {
      expect(rule.name).toBe(rule.id);
      expect(rule.shortDescription.text.length).toBeGreaterThan(0);
      expect(rule.fullDescription.text.length).toBeGreaterThan(0);
      expect(rule.helpUri).toBe(`${SARIF_INFORMATION_URI}/blob/main/README.md`);
      expect(rule.defaultConfiguration.level).toBe(rule.id === 'FAC-007' ? 'warning' : 'error');
      expect(rule.properties).toMatchObject({
        group: 'facilitator',
        when: 'get-supported',
        title: rule.shortDescription.text,
      });
      expect(rule.properties.warnOnly).toBe(rule.id === 'FAC-007' ? true : undefined);
    }
    expect(FAC_SARIF_RULES[6].shortDescription.text).toContain('signers');
  });

  test('compliant /supported document: zero results, all seven rules advertised, top-level fields intact', async () => {
    const report = await facilitatorReport(compliantSupportedDocument());
    expect(report.summary).toMatchObject({ pass: 7, warn: 0, fail: 0, verdict: 'pass' });
    const sarif = buildFacilitatorSarif(report);
    expect(sarif.$schema).toBe(SARIF_SCHEMA_URL);
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
    const run = sarif.runs[0];
    expect(run.tool.driver).toMatchObject({
      name: 'x402-doctor',
      version: '0.1.0',
      informationUri: SARIF_INFORMATION_URI,
    });
    expect(run.automationDetails).toEqual({ id: 'x402-doctor/facilitator' });
    expect(run.tool.driver.rules).toHaveLength(7);
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual(FAC_SARIF_RULES.map((rule) => rule.id));
    expect(run.results).toEqual([]);
    expect(run.artifacts).toBeUndefined();
    // No X402 / LIVE / CHAIN / MF rules leak into the facilitator log.
    expect(run.tool.driver.rules.every((rule) => rule.id.startsWith('FAC-'))).toBe(true);
  });

  test('missing Kite networks produce FAC-004/FAC-005 error results with URI, properties and stable fingerprints', async () => {
    const report = await facilitatorReport(
      compliantSupportedDocument({
        kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
      }),
    );
    expect(report.summary.fail).toBe(2);
    const sarif = buildFacilitatorSarif(report);
    const run = sarif.runs[0];
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'FAC-004:error',
      'FAC-005:error',
    ]);
    const uri = toSarifUri(report.target.supportedUrl);
    expect(uri).toBe('https://facilitator.example/v2/supported');
    for (const result of run.results) {
      expect(run.tool.driver.rules[result.ruleIndex ?? -1].id).toBe(result.ruleId);
      expect(result.locations).toEqual([
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine: 1 },
          },
        },
      ]);
      expect(result.message.text).toContain('：');
      expect(result.message.text).toContain('（证据：');
      expect(result.message.text).not.toContain('Bearer');
      expect(result.properties).toMatchObject({
        ruleId: result.ruleId,
        status: 'fail',
        httpStatus: 200,
        targetUrl: 'https://facilitator.example/v2/supported',
      });
      expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
        sarifFingerprint({ ruleId: result.ruleId, status: 'fail' }),
      );
    }
    expect(run.results[0].message.text).toContain('Kite 主网 eip155:2366 已声明为 x402 v2 exact');
    expect(run.results[0].message.text).toContain('未在 /supported 中声明 Kite 网络 eip155:2366');
    expect(run.results[1].message.text).toContain('Kite 测试网 eip155:2368');
    expect(run.artifacts).toEqual([{ location: { uri } }]);
    // Deterministic: repeated builds serialize identically; JSON round-trip keeps schema/version.
    expect(buildFacilitatorSarif(report)).toEqual(sarif);
    expect(parseJson(formatSarifLog(sarif)).version).toBe('2.1.0');
  });

  test('missing signers yields a single FAC-007 warning result (passes omitted, warning not error)', async () => {
    const doc = compliantSupportedDocument();
    delete doc.signers;
    const report = await facilitatorReport(doc);
    expect(report.findings.find((finding) => finding.id === 'FAC-007')?.status).toBe('warn');
    const sarif = buildFacilitatorSarif(report);
    const run = sarif.runs[0];
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'FAC-007:warning',
    ]);
    const result = run.results[0];
    expect(result.ruleIndex).toBe(6);
    expect(run.tool.driver.rules[6].id).toBe('FAC-007');
    expect(result.properties).toMatchObject({
      ruleId: 'FAC-007',
      status: 'warn',
      httpStatus: 200,
    });
    expect(result.message.text).toContain('signers 元数据覆盖 EVM 链');
    expect(result.message.text).toContain('仅提示，不阻断');
    expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'FAC-007', status: 'warn' }),
    );
  });

  test('HTTP 500 non-JSON response: FAC-001/002/003 errors, FAC-004..006 not evaluated, FAC-007 absent', async () => {
    const report = await facilitatorReport(null, { status: 500 });
    const sarif = buildFacilitatorSarif(report);
    const run = sarif.runs[0];
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'FAC-001:error',
      'FAC-002:error',
      'FAC-003:error',
    ]);
    expect(run.tool.driver.rules).toHaveLength(7);
    expect(run.results[0].properties.httpStatus).toBe(500);
    expect(run.results[0].message.text).toContain('HTTP 500');
    expect(run.results[0].partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'FAC-001', status: 'fail' }),
    );
  });

  test('fingerprints depend only on ruleId + status (stable across different facilitator hosts/ports)', async () => {
    const missingKite = compliantSupportedDocument({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
    });
    const first = buildFacilitatorSarif(
      await facilitatorReport(missingKite, { base: 'https://facilitator-a.example/v2' }),
    );
    const second = buildFacilitatorSarif(
      await facilitatorReport(missingKite, { base: 'http://127.0.0.1:45678' }),
    );
    expect(first.runs[0].results).toHaveLength(2);
    expect(second.runs[0].results).toHaveLength(2);
    for (let i = 0; i < 2; i += 1) {
      expect(second.runs[0].results[i].partialFingerprints).toEqual(
        first.runs[0].results[i].partialFingerprints,
      );
    }
    // Locations still point at each report's own probed /supported URL.
    expect(
      first.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe('https://facilitator-a.example/v2/supported');
    expect(
      second.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe('http://127.0.0.1:45678/supported');
    expect(first.runs[0].artifacts?.[0].location.uri).toBe(
      'https://facilitator-a.example/v2/supported',
    );
    expect(second.runs[0].artifacts?.[0].location.uri).toBe(
      'http://127.0.0.1:45678/supported',
    );
  });
});

// ---------------------------------------------------------------------------
// chain-check SARIF (pure builder)
// ---------------------------------------------------------------------------

describe('chain-check SARIF 2.1.0 generation', () => {
  test('CHAIN_SARIF_RULES always lists CHAIN-001..CHAIN-010 with CHAIN-007 as the only warning default', () => {
    expect(CHAIN_SARIF_RULES.map((rule) => rule.id)).toEqual([
      'CHAIN-001',
      'CHAIN-002',
      'CHAIN-003',
      'CHAIN-004',
      'CHAIN-005',
      'CHAIN-006',
      'CHAIN-007',
      'CHAIN-008',
      'CHAIN-009',
      'CHAIN-010',
    ]);
    for (const rule of CHAIN_SARIF_RULES) {
      expect(rule.name).toBe(rule.id);
      expect(rule.shortDescription.text.length).toBeGreaterThan(0);
      expect(rule.fullDescription.text.length).toBeGreaterThan(0);
      expect(rule.helpUri).toBe(`${SARIF_INFORMATION_URI}/blob/main/README.md`);
      expect(rule.defaultConfiguration.level).toBe(rule.id === 'CHAIN-007' ? 'warning' : 'error');
      expect(rule.properties).toMatchObject({
        group: 'chain',
        when: 'read-only-rpc',
        title: rule.shortDescription.text,
      });
      expect(rule.properties.warnOnly).toBe(rule.id === 'CHAIN-007' ? true : undefined);
    }
    // CHAIN-004 and CHAIN-009 can both warn and fail, so their advertised default stays error.
    expect(CHAIN_SARIF_RULES[3].fullDescription.text).toContain('warning');
    expect(CHAIN_SARIF_RULES[8].fullDescription.text).toContain('warning');
  });

  test('compliant mock RPC with version() revert: only CHAIN-004 warning, ten rules, rpcUrl location', async () => {
    const mock = createMockRpc({ version: { kind: 'error', code: -32000, message: 'execution reverted' } });
    const report = await checkChain({
      rpcUrl: 'https://rpc.example',
      fetchImpl: mock.fetchImpl,
    });
    expect(report.summary).toMatchObject({ pass: 8, warn: 1, fail: 0, verdict: 'pass' });
    const sarif = buildChainCheckSarif(report);
    expect(sarif.$schema).toBe(SARIF_SCHEMA_URL);
    expect(sarif.version).toBe('2.1.0');
    const run = sarif.runs[0];
    expect(run.tool.driver).toMatchObject({
      name: 'x402-doctor',
      version: '0.1.0',
      informationUri: SARIF_INFORMATION_URI,
    });
    expect(run.automationDetails).toEqual({ id: 'x402-doctor/chain-check' });
    expect(run.tool.driver.rules).toHaveLength(10);
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual(
      CHAIN_SARIF_RULES.map((rule) => rule.id),
    );
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'CHAIN-004:warning',
    ]);
    const result = run.results[0];
    const uri = toSarifUri('https://rpc.example');
    expect(result.ruleIndex).toBe(3);
    expect(run.tool.driver.rules[3].id).toBe('CHAIN-004');
    expect(result.locations).toEqual([
      {
        physicalLocation: {
          artifactLocation: { uri },
          region: { startLine: 1 },
        },
      },
    ]);
    expect(result.message.text).toContain('token version() 与配置的 EIP-712 version 一致');
    expect(result.message.text).toContain('execution reverted');
    expect(result.message.text).toContain('（证据：');
    expect(result.properties).toMatchObject({
      ruleId: 'CHAIN-004',
      status: 'warn',
      network: 'eip155:2368',
      label: 'testnet',
      chainId: 2368,
      asset: DEFAULT_CONFIG.chains['eip155:2368'].asset,
      rpcUrl: 'https://rpc.example',
    });
    expect(result.properties.crossCheck).toBeUndefined();
    expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'CHAIN-004', status: 'warn' }),
    );
    expect(run.artifacts).toEqual([{ location: { uri } }]);
    // CHAIN-010 not evaluated for a single RPC -> no result.
    expect(run.results.some((entry) => entry.ruleId === 'CHAIN-010')).toBe(false);
    expect(buildChainCheckSarif(report)).toEqual(sarif);
  });

  test('chainId and DOMAIN_SEPARATOR mismatches produce CHAIN-002 and CHAIN-006 error results', async () => {
    const wrongDomain = `0x${'ab'.repeat(32)}`;
    const mock = createMockRpc({
      chainId: { kind: 'result', value: '0x1' },
      domainSeparator: { kind: 'result', value: wrongDomain },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.example', fetchImpl: mock.fetchImpl });
    const sarif = buildChainCheckSarif(report);
    const run = sarif.runs[0];
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'CHAIN-002:error',
      'CHAIN-006:error',
    ]);
    expect(run.results[0].message.text).toContain('eth_chainId = 1');
    expect(run.results[0].message.text).toContain('2368');
    expect(run.results[0].properties).toMatchObject({ status: 'fail', ruleId: 'CHAIN-002' });
    expect(run.results[1].message.text).toContain('DOMAIN_SEPARATOR');
    expect(run.results[1].message.text).toContain(wrongDomain);
    for (const result of run.results) {
      expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
        sarifFingerprint({ ruleId: result.ruleId, status: 'fail' }),
      );
    }
  });

  test('CHAIN-008 (no asset code) and CHAIN-009 (malformed slot) failures map to error results', async () => {
    const mock = createMockRpc({
      assetCode: { kind: 'result', value: '0x' },
      implementationSlot: { kind: 'result', value: '0x1234' },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.example', fetchImpl: mock.fetchImpl });
    const sarif = buildChainCheckSarif(report);
    expect(sarif.runs[0].results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'CHAIN-008:error',
      'CHAIN-009:error',
    ]);
    expect(sarif.runs[0].results[0].message.text).toContain('eth_getCode 返回空数据（0x）');
    expect(sarif.runs[0].results[1].message.text).toContain('EIP-1967 实现槽返回值非法');
  });

  test('CHAIN-009 slot read RPC error maps to a warning result while default rule level stays error', async () => {
    const mock = createMockRpc({
      implementationSlot: { kind: 'error', code: -32601, message: 'method not found' },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.example', fetchImpl: mock.fetchImpl });
    const sarif = buildChainCheckSarif(report);
    const run = sarif.runs[0];
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'CHAIN-009:warning',
    ]);
    expect(run.tool.driver.rules[8].id).toBe('CHAIN-009');
    expect(run.tool.driver.rules[8].defaultConfiguration.level).toBe('error');
    expect(run.results[0].message.text).toContain('无法检测是否为 EIP-1967 代理');
    expect(run.results[0].properties).toMatchObject({ ruleId: 'CHAIN-009', status: 'warn' });
  });

  test('multi-RPC discrepancy: CHAIN-010 fail is emitted as an error result with crossCheck details in properties', async () => {
    const report = await withTwoRpcServers({}, { name: { kind: 'result', value: encodeAbiString('FakeUSD') } }, async (a, b) => {
      return checkChain({ rpcUrls: [a, b] });
    });
    expect(report.crossCheck?.verdict).toBe('fail');
    expect(report.findings.find((finding) => finding.id === 'CHAIN-010')?.status).toBe('fail');
    // Primary RPC passed CHAIN-001..009, so only CHAIN-010 appears.
    expect(report.summary).toMatchObject({ fail: 1, verdict: 'fail' });
    const sarif = buildChainCheckSarif(report);
    const run = sarif.runs[0];
    expect(run.results.map((result) => `${result.ruleId}:${result.level}`)).toEqual([
      'CHAIN-010:error',
    ]);
    const result = run.results[0];
    expect(run.tool.driver.rules).toHaveLength(10);
    expect(result.ruleIndex).toBe(9);
    expect(result.locations[0].physicalLocation.artifactLocation.uri).toBe(
      toSarifUri(report.target.rpcUrl),
    );
    expect(result.message.text).toContain('多 RPC 交叉验证失败');
    expect(result.message.text).toContain('name');
    const crossCheck = result.properties.crossCheck as Record<string, any>;
    expect(crossCheck.rpcCount).toBe(2);
    expect(crossCheck.verdict).toBe('fail');
    expect(crossCheck.comparedFields).toContain('name');
    expect(crossCheck.discrepancies).toHaveLength(1);
    expect(crossCheck.discrepancies[0].field).toBe('name');
    expect(crossCheck.discrepancies[0].values.map((entry: any) => entry.value).sort()).toEqual([
      'FakeUSD',
      'pieUSD',
    ]);
    // Discrepancy details carry the RPC URLs (documented report behaviour).
    expect(result.properties.crossCheck).toBeDefined();
    expect(result.partialFingerprints[SARIF_FINGERPRINT_KEY]).toBe(
      sarifFingerprint({ ruleId: 'CHAIN-010', status: 'fail' }),
    );
  });

  test('single-RPC report: CHAIN-010 notEvaluated produces no result; fingerprints stable across RPC hosts', async () => {
    const mock = createMockRpc({ version: { kind: 'error' } });
    const first = buildChainCheckSarif(
      await checkChain({ rpcUrl: 'https://rpc-a.example', fetchImpl: mock.fetchImpl }),
    );
    const second = buildChainCheckSarif(
      await checkChain({ rpcUrl: 'http://127.0.0.1:45679', fetchImpl: mock.fetchImpl }),
    );
    expect(first.runs[0].results.map((result) => result.ruleId)).toEqual(['CHAIN-004']);
    expect(second.runs[0].results.map((result) => result.ruleId)).toEqual(['CHAIN-004']);
    expect(first.runs[0].results[0].partialFingerprints).toEqual(
      second.runs[0].results[0].partialFingerprints,
    );
    expect(first.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
      'https://rpc-a.example',
    );
    expect(second.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
      'http://127.0.0.1:45679',
    );
    // Serialized deterministically; JSON round-trip is identical.
    expect(parseJson(formatSarifLog(second))).toEqual(second);
  });
});

// ---------------------------------------------------------------------------
// CLI: facilitator --format sarif / --out
// ---------------------------------------------------------------------------

const ROUTES = {
  '/v2/supported': () => jsonResponse(compliantSupportedDocument()),
  '/missing/supported': () =>
    jsonResponse({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
      extensions: [],
      signers: { 'eip155:*': ['0x12343e649e6b2b2b77649DFAb88f103c02F3C78b'] },
    }),
  '/error/supported': () => jsonResponse({ error: 'down' }, 500),
  '/warn/supported': () => {
    const doc = compliantSupportedDocument();
    delete doc.signers;
    return jsonResponse(doc);
  },
};

describe('CLI facilitator --format sarif / --out', () => {
  test('help and top-level help document --format sarif and --out for facilitator', async () => {
    const help = await runCli(['facilitator', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('--format human|json|sarif');
    expect(help.stdout).toContain('--out <file>');
    expect(help.stdout).toContain('SARIF 2.1.0');
    expect(help.stdout).toContain('x402-doctor/facilitator');
    expect(help.stdout).toContain('OUTPUT_WRITE_FAILED');
    expect(help.stdout).toContain('x402-facilitator.sarif');
    expect(help.stdout).toContain('FAC-007');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('FACILITATOR OPTIONS');
    expect(top.stdout).toContain('--format human|json|sarif');
    expect(top.stdout).toContain('--out <file>');
    expect(top.stdout).toContain('OUTPUT_WRITE_FAILED, including facilitator / chain-check --out');
  });

  test('compliant local /supported via CLI: empty results, seven rules, exit 0', async () => {
    await withFacilitatorServer(ROUTES, async (base) => {
      const result = await runCli(['facilitator', '--url', `${base}/v2`, '--format', 'sarif']);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      const sarif = parseJson(result.stdout);
      expect(sarif.version).toBe('2.1.0');
      const run = sarif.runs[0];
      expect(run.automationDetails.id).toBe('x402-doctor/facilitator');
      expect(run.tool.driver.rules.map((rule: any) => rule.id)).toEqual(
        FAC_SARIF_RULES.map((rule) => rule.id),
      );
      expect(run.tool.driver.rules.map((rule: any) => rule.defaultConfiguration.level)).toEqual([
        'error',
        'error',
        'error',
        'error',
        'error',
        'error',
        'warning',
      ]);
      expect(run.results).toEqual([]);
      expect(run.artifacts).toBeUndefined();

      // Missing signers is a non-blocking FAC-007 warning (exit 0).
      const warn = await runCli(['facilitator', '--url', `${base}/warn`, '--format', 'sarif']);
      expect(warn.exitCode).toBe(0);
      expect(warn.stderr).toBe('');
      const warnRun = parseJson(warn.stdout).runs[0];
      expect(warnRun.results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
        'FAC-007:warning',
      ]);
      expect(warnRun.results[0].ruleIndex).toBe(6);
      expect(warnRun.results[0].properties.status).toBe('warn');
    });
  });

  test('missing Kite networks via CLI: FAC-004/005 error results, exit 1', async () => {
    await withFacilitatorServer(ROUTES, async (base) => {
      const result = await runCli(['facilitator', '--url', `${base}/missing`, '--format', 'sarif']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe('');
      const sarif = parseJson(result.stdout);
      const run = sarif.runs[0];
      expect(run.results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
        'FAC-004:error',
        'FAC-005:error',
      ]);
      expect(run.results[0].ruleIndex).toBe(3);
      expect(run.results[1].ruleIndex).toBe(4);
      expect(run.results[0].locations[0].physicalLocation).toEqual({
        artifactLocation: { uri: `${base}/missing/supported` },
        region: { startLine: 1 },
      });
      expect(run.results[0].properties.status).toBe('fail');
      expect(run.results[0].message.text).toContain('Kite 主网 eip155:2366');
      expect(run.artifacts).toEqual([{ location: { uri: `${base}/missing/supported` } }]);
    });
  });

  test('--out writes sarif/json/human files with empty stdout and preserves exit codes', async () => {
    await withFacilitatorServer(ROUTES, async (base) => {
      const dir = mkdtempSync(join(tempRoot, 'fac-out-'));
      const stdoutRun = await runCli(['facilitator', '--url', `${base}/v2`, '--format', 'sarif']);
      expect(stdoutRun.exitCode).toBe(0);
      const sarifOut = join(dir, 'fac.sarif');
      const sarifRun = await runCli([
        'facilitator', '--url', `${base}/v2`, '--format', 'sarif', '--out', sarifOut,
      ]);
      expect(sarifRun.exitCode).toBe(0);
      expect(sarifRun.stdout).toBe('');
      expect(sarifRun.stderr).toBe('');
      expect(readFileSync(sarifOut, 'utf8')).toBe(stdoutRun.stdout);
      expect(parseJson(readFileSync(sarifOut, 'utf8')).runs[0].results).toEqual([]);

      const jsonOut = join(dir, 'fac.json');
      const jsonRun = await runCli([
        'facilitator', '--url', `${base}/v2`, '--format', 'json', '--out', jsonOut,
      ]);
      expect(jsonRun.exitCode).toBe(0);
      expect(jsonRun.stdout).toBe('');
      expect(parseJson(readFileSync(jsonOut, 'utf8')).reportVersion).toBe(1);

      const humanOut = join(dir, 'fac.txt');
      const humanRun = await runCli(['facilitator', '--url', `${base}/v2`, '--out', humanOut]);
      expect(humanRun.exitCode).toBe(0);
      expect(humanRun.stdout).toBe('');
      expect(readFileSync(humanOut, 'utf8')).toContain('结论      : PASS');

      // Failing report still writes the SARIF file and exits 1.
      const failOut = join(dir, 'fail.sarif');
      const failRun = await runCli([
        'facilitator', '--url', `${base}/missing`, '--format', 'sarif', '--out', failOut,
      ]);
      expect(failRun.exitCode).toBe(1);
      expect(failRun.stdout).toBe('');
      expect(parseJson(readFileSync(failOut, 'utf8')).runs[0].results).toHaveLength(2);

      // Inline --format=/--out= forms work too.
      const inlineOut = join(dir, 'inline.sarif');
      const inlineRun = await runCli([
        'facilitator', '--url', `${base}/v2`, '--format=sarif', `--out=${inlineOut}`,
      ]);
      expect(inlineRun.exitCode).toBe(0);
      expect(inlineRun.stdout).toBe('');
      expect(parseJson(readFileSync(inlineOut, 'utf8')).version).toBe('2.1.0');
    });
  });

  test('--out write failure exits 2 with OUTPUT_WRITE_FAILED; sarif/json to stdout, human to stderr', async () => {
    await withFacilitatorServer(ROUTES, async (base) => {
      const badOut = join(tempRoot, 'no-such-dir-fac', 'out.sarif');
      const sarifFailed = await runCli([
        'facilitator', '--url', `${base}/v2`, '--format', 'sarif', '--out', badOut,
      ]);
      expect(sarifFailed.exitCode).toBe(2);
      expect(sarifFailed.stderr).toBe('');
      expect(parseJson(sarifFailed.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');

      const jsonFailed = await runCli([
        'facilitator', '--url', `${base}/v2`, '--format', 'json', '--out', badOut,
      ]);
      expect(jsonFailed.exitCode).toBe(2);
      expect(parseJson(jsonFailed.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');

      const humanFailed = await runCli([
        'facilitator', '--url', `${base}/v2`, '--out', badOut,
      ]);
      expect(humanFailed.exitCode).toBe(2);
      expect(humanFailed.stdout).toBe('');
      expect(humanFailed.stderr).toContain('OUTPUT_WRITE_FAILED');
    });
  });

  test('facilitator --format sarif operational and usage errors follow the existing CLI conventions', async () => {
    const badUrl = await runCli(['facilitator', '--url', '::bad::', '--format', 'sarif']);
    expect(badUrl.exitCode).toBe(2);
    expect(badUrl.stderr).toBe('');
    const badBody = parseJson(badUrl.stdout);
    expect(badBody.error.code).toBe('INVALID_URL');
    expect(badBody.runs).toBeUndefined();

    const unreachable = await runCli([
      'facilitator', '--url', 'http://127.0.0.1:1', '--timeout', '500', '--format', 'sarif',
    ]);
    expect(unreachable.exitCode).toBe(2);
    expect(parseJson(unreachable.stdout).error.code).toBe('FETCH_FAILED');

    for (const args of [
      ['facilitator', '--format', 'yaml'],
      ['facilitator', '--format', ''],
      ['facilitator', '--out'],
      ['facilitator', 'extra'],
      ['facilitator', '--bogus'],
      ['facilitator', '--format', 'sarif', '--timeout', '0'],
    ]) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('error:');
    }
  });
});

// ---------------------------------------------------------------------------
// CLI: chain-check --format sarif / --out
// ---------------------------------------------------------------------------

describe('CLI chain-check --format sarif / --out', () => {
  test('help and top-level help document --format sarif and --out for chain-check', async () => {
    const help = await runCli(['chain-check', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('--format human|json|sarif');
    expect(help.stdout).toContain('--out <file>');
    expect(help.stdout).toContain('SARIF 2.1.0');
    expect(help.stdout).toContain('x402-doctor/chain-check');
    expect(help.stdout).toContain('OUTPUT_WRITE_FAILED');
    expect(help.stdout).toContain('x402-chain.sarif');
    expect(help.stdout).toContain('CHAIN-010');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('CHAIN-CHECK OPTIONS');
    expect(top.stdout).toContain('--format human|json|sarif');
    expect(top.stdout).toContain('--out <file>');
    expect(top.stdout).toContain('OUTPUT_WRITE_FAILED, including facilitator / chain-check --out');
  });

  test('compliant mock RPC with version revert via CLI: only CHAIN-004 warning, exit 0', async () => {
    await withRpcServer(
      { version: { kind: 'error', code: -32000, message: 'execution reverted' } },
      async (rpcUrl) => {
        const result = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'sarif']);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        const sarif = parseJson(result.stdout);
        const run = sarif.runs[0];
        expect(run.automationDetails.id).toBe('x402-doctor/chain-check');
        expect(run.tool.driver.rules.map((rule: any) => rule.id)).toEqual(
          CHAIN_SARIF_RULES.map((rule) => rule.id),
        );
        expect(run.tool.driver.rules.map((rule: any) => rule.defaultConfiguration.level)).toEqual([
          'error', 'error', 'error', 'error', 'error',
          'error', 'warning', 'error', 'error', 'error',
        ]);
        expect(run.results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
          'CHAIN-004:warning',
        ]);
        const entry = run.results[0];
        expect(entry.ruleIndex).toBe(3);
        expect(entry.locations[0].physicalLocation).toEqual({
          artifactLocation: { uri: rpcUrl },
          region: { startLine: 1 },
        });
        expect(entry.properties).toMatchObject({
          ruleId: 'CHAIN-004',
          status: 'warn',
          network: 'eip155:2368',
          rpcUrl,
        });
        expect(run.artifacts).toEqual([{ location: { uri: rpcUrl } }]);
      },
    );
  });

  test('failing mock RPC via CLI: chainId/domain separator/asset code/slot failures -> error results, exit 1', async () => {
    await withRpcServer(
      {
        chainId: { kind: 'result', value: '0x1' },
        domainSeparator: { kind: 'result', value: `0x${'ab'.repeat(32)}` },
        assetCode: { kind: 'result', value: '0x' },
        implementationSlot: { kind: 'result', value: '0x1234' },
      },
      async (rpcUrl) => {
        const result = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'sarif']);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toBe('');
        const sarif = parseJson(result.stdout);
        expect(
          sarif.runs[0].results.map((entry: any) => `${entry.ruleId}:${entry.level}`),
        ).toEqual([
          'CHAIN-002:error',
          'CHAIN-006:error',
          'CHAIN-008:error',
          'CHAIN-009:error',
        ]);
        for (const entry of sarif.runs[0].results) {
          expect(entry.locations[0].physicalLocation.artifactLocation.uri).toBe(rpcUrl);
        }
      },
    );
  });

  test('multi-RPC discrepancy via CLI: CHAIN-010 error result with crossCheck properties, exit 1', async () => {
    await withTwoRpcServers(
      {},
      { name: { kind: 'result', value: encodeAbiString('FakeUSD') } },
      async (a, b) => {
        const result = await runCli([
          'chain-check', '--rpc', a, '--rpc', b, '--format', 'sarif',
        ]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toBe('');
        const sarif = parseJson(result.stdout);
        const run = sarif.runs[0];
        expect(run.results.map((entry: any) => `${entry.ruleId}:${entry.level}`)).toEqual([
          'CHAIN-010:error',
        ]);
        const entry = run.results[0];
        expect(entry.ruleIndex).toBe(9);
        expect(entry.locations[0].physicalLocation.artifactLocation.uri).toBe(a);
        expect(entry.properties.crossCheck.rpcCount).toBe(2);
        expect(entry.properties.crossCheck.verdict).toBe('fail');
        expect(entry.properties.crossCheck.discrepancies[0].field).toBe('name');
        expect(run.tool.driver.rules).toHaveLength(10);
      },
    );
  });

  test('--out writes sarif/json/human files with empty stdout and preserves exit codes', async () => {
    await withRpcServer(
      { version: { kind: 'error', code: -32000, message: 'execution reverted' } },
      async (rpcUrl) => {
        const dir = mkdtempSync(join(tempRoot, 'chain-out-'));
        const stdoutRun = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'sarif']);
        expect(stdoutRun.exitCode).toBe(0);
        const sarifOut = join(dir, 'chain.sarif');
        const sarifRun = await runCli([
          'chain-check', '--rpc', rpcUrl, '--format', 'sarif', '--out', sarifOut,
        ]);
        expect(sarifRun.exitCode).toBe(0);
        expect(sarifRun.stdout).toBe('');
        expect(sarifRun.stderr).toBe('');
        expect(readFileSync(sarifOut, 'utf8')).toBe(stdoutRun.stdout);

        const jsonOut = join(dir, 'chain.json');
        const jsonRun = await runCli([
          'chain-check', '--rpc', rpcUrl, '--format', 'json', '--out', jsonOut,
        ]);
        expect(jsonRun.exitCode).toBe(0);
        expect(jsonRun.stdout).toBe('');
        expect(parseJson(readFileSync(jsonOut, 'utf8')).reportVersion).toBe(1);

        const humanOut = join(dir, 'chain.txt');
        const humanRun = await runCli(['chain-check', '--rpc', rpcUrl, '--out', humanOut]);
        expect(humanRun.exitCode).toBe(0);
        expect(humanRun.stdout).toBe('');
        expect(readFileSync(humanOut, 'utf8')).toContain('结论      : PASS');

        const inlineOut = join(dir, 'inline.sarif');
        const inlineRun = await runCli([
          'chain-check', `--rpc=${rpcUrl}`, '--format=sarif', `--out=${inlineOut}`,
        ]);
        expect(inlineRun.exitCode).toBe(0);
        expect(inlineRun.stdout).toBe('');
        expect(parseJson(readFileSync(inlineOut, 'utf8')).version).toBe('2.1.0');
      },
    );
  });

  test('chain-check failing --out still exits 1 after writing; write failure exits 2 with OUTPUT_WRITE_FAILED', async () => {
    await withRpcServer(
      { chainId: { kind: 'result', value: '0x1' } },
      async (rpcUrl) => {
        const dir = mkdtempSync(join(tempRoot, 'chain-out-fail-'));
        const failOut = join(dir, 'fail.sarif');
        const failRun = await runCli([
          'chain-check', '--rpc', rpcUrl, '--format', 'sarif', '--out', failOut,
        ]);
        expect(failRun.exitCode).toBe(1);
        expect(failRun.stdout).toBe('');
        expect(parseJson(readFileSync(failOut, 'utf8')).runs[0].results.map(
          (entry: any) => entry.ruleId,
        )).toEqual(['CHAIN-002']);

        const badOut = join(tempRoot, 'no-such-dir-chain', 'out.sarif');
        const sarifFailed = await runCli([
          'chain-check', '--rpc', rpcUrl, '--format', 'sarif', '--out', badOut,
        ]);
        expect(sarifFailed.exitCode).toBe(2);
        expect(sarifFailed.stderr).toBe('');
        expect(parseJson(sarifFailed.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');

        const jsonFailed = await runCli([
          'chain-check', '--rpc', rpcUrl, '--format', 'json', '--out', badOut,
        ]);
        expect(jsonFailed.exitCode).toBe(2);
        expect(parseJson(jsonFailed.stdout).error.code).toBe('OUTPUT_WRITE_FAILED');

        const humanFailed = await runCli([
          'chain-check', '--rpc', rpcUrl, '--out', badOut,
        ]);
        expect(humanFailed.exitCode).toBe(2);
        expect(humanFailed.stdout).toBe('');
        expect(humanFailed.stderr).toContain('OUTPUT_WRITE_FAILED');
      },
    );
  });

  test('chain-check --format sarif operational and usage errors follow the existing CLI conventions', async () => {
    const badRpc = await runCli(['chain-check', '--rpc', '::bad::', '--format', 'sarif']);
    expect(badRpc.exitCode).toBe(2);
    expect(badRpc.stderr).toBe('');
    const badRpcBody = parseJson(badRpc.stdout);
    expect(badRpcBody.error.code).toBe('INVALID_RPC_URL');
    expect(badRpcBody.runs).toBeUndefined();

    const badScheme = await runCli([
      'chain-check', '--rpc', 'file:///etc/passwd', '--format', 'sarif',
    ]);
    expect(badScheme.exitCode).toBe(2);
    expect(parseJson(badScheme.stdout).error.code).toBe('INVALID_RPC_URL');

    const unreachable = await runCli([
      'chain-check', '--rpc', 'http://127.0.0.1:1', '--timeout', '500', '--format', 'sarif',
    ]);
    expect(unreachable.exitCode).toBe(2);
    expect(parseJson(unreachable.stdout).error.code).toBe('FETCH_FAILED');

    for (const args of [
      ['chain-check', '--format', 'yaml'],
      ['chain-check', '--format', ''],
      ['chain-check', '--out'],
      ['chain-check', 'extra'],
      ['chain-check', '--bogus'],
      ['chain-check', '--format', 'sarif', '--timeout', '0'],
      ['chain-check', '--format', 'sarif', '--network', 'devnet'],
    ]) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('error:');
    }
  });
});
