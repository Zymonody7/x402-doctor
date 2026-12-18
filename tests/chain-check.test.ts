import { test, expect, describe } from 'bun:test';
import { resolve } from 'node:path';
import { DEFAULT_CONFIG, type DoctorConfig, type KiteNetwork } from '../src/config.ts';
import { domainSeparatorHex } from '../src/crypto/eip712.ts';
import {
  DEFAULT_CHAIN_CHECK_NETWORK,
  DEFAULT_RPC_URLS,
  ERC20_CALL_SELECTORS,
  checkChain,
  decodeAbiBytes32,
  decodeAbiString,
  decodeAbiUint,
  formatChainHumanReport,
  formatChainJsonReport,
  parseHexQuantity,
  resolveChainCheckNetwork,
  resolveRpcUrl,
  type ChainCheckReport,
} from '../src/chain-check.ts';
import { PIEUSD, USDCE } from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');

// ---------------------------------------------------------------------------
// ABI / hex test helpers (local, zero-dependency; mirror the Solidity ABI)
// ---------------------------------------------------------------------------

function hexWord(value: bigint | number): string {
  return BigInt(value).toString(16).padStart(64, '0');
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function padRight32(bytes: Uint8Array): Uint8Array {
  const paddedLength = Math.ceil(bytes.length / 32) * 32;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  return padded;
}

function encodeAbiString(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const padded = padRight32(bytes);
  return `0x${hexWord(32)}${hexWord(bytes.length)}${bytesToHex(padded)}`;
}

function encodeAbiBytes32String(value: string): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > 32) throw new Error('bytes32 string too long');
  const padded = new Uint8Array(32);
  padded.set(bytes);
  return `0x${bytesToHex(padded)}`;
}

function encodeAbiUint(value: bigint | number): string {
  return `0x${hexWord(value)}`;
}

function expectedDomainSeparator(network: KiteNetwork): string {
  const chain = DEFAULT_CONFIG.chains[network];
  return domainSeparatorHex({
    name: chain.eip712.name,
    version: chain.eip712.version,
    chainId: chain.chainId,
    verifyingContract: chain.asset,
  });
}

// ---------------------------------------------------------------------------
// Offline mock JSON-RPC responder (explicitly a mock; no network involved)
// ---------------------------------------------------------------------------

type RpcOverride =
  | { kind: 'result'; value: unknown }
  | { kind: 'error'; code?: number | string; message?: string }
  | { kind: 'raw'; body: string | ((id: unknown) => string); httpStatus?: number; contentType?: string }
  | { kind: 'http'; httpStatus: number; body?: string };

interface MockRpcOptions {
  network?: KiteNetwork;
  chainId?: RpcOverride;
  name?: RpcOverride;
  version?: RpcOverride;
  decimals?: RpcOverride;
  domainSeparator?: RpcOverride;
  symbol?: RpcOverride;
}

interface RecordedRpcRequest {
  input: string;
  init?: RequestInit;
  raw: any;
}

function jsonResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

function applyOverride(id: unknown, override: RpcOverride, defaultValue: unknown): Response {
  switch (override.kind) {
    case 'result':
      return jsonResponse({ jsonrpc: '2.0', id, result: override.value });
    case 'error':
      return jsonResponse({
        jsonrpc: '2.0',
        id,
        error: { code: override.code ?? -32000, message: override.message ?? 'execution reverted' },
      });
    case 'raw': {
      const body = typeof override.body === 'function' ? override.body(id) : override.body;
      return new Response(body, {
        status: override.httpStatus ?? 200,
        headers: { 'content-type': override.contentType ?? 'application/json' },
      });
    }
    case 'http':
      return new Response(
        override.body ?? JSON.stringify({ jsonrpc: '2.0', id, result: defaultValue }),
        { status: override.httpStatus, headers: { 'content-type': 'application/json' } },
      );
  }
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
    return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
  };

  const requests: RecordedRpcRequest[] = [];
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const raw = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ input, init, raw });
    return respond(raw);
  };

  return { fetchImpl, requests, respond, network, chain };
}

function findingById(report: ChainCheckReport, id: string) {
  return report.findings.find((item) => item.id === id);
}

function statuses(report: ChainCheckReport): Map<string, string> {
  return new Map(report.findings.map((item) => [item.id, item.status]));
}

// ---------------------------------------------------------------------------
// ABI / hex helpers
// ---------------------------------------------------------------------------

describe('ABI decoding helpers', () => {
  test('decodeAbiString decodes standard dynamic strings including multi-word values', () => {
    const short = decodeAbiString(encodeAbiString('pieUSD'));
    expect(short).toMatchObject({ ok: true, value: 'pieUSD', encoding: 'dynamic-string' });

    const longName = 'Bridged USDC (Kite AI) with extra words';
    const long = decodeAbiString(encodeAbiString(longName));
    expect(long).toMatchObject({ ok: true, value: longName, encoding: 'dynamic-string' });

    const empty = decodeAbiString(encodeAbiString(''));
    expect(empty).toMatchObject({ ok: true, value: '', encoding: 'dynamic-string' });

    const utf8 = decodeAbiString(encodeAbiString('π代币'));
    expect(utf8).toMatchObject({ ok: true, value: 'π代币', encoding: 'dynamic-string' });
  });

  test('decodeAbiString accepts bytes32-encoded strings and strips trailing zero padding', () => {
    expect(decodeAbiString(encodeAbiBytes32String('pieUSD'))).toMatchObject({
      ok: true,
      value: 'pieUSD',
      encoding: 'bytes32-string',
    });
    expect(decodeAbiString(encodeAbiBytes32String('MKR'))).toMatchObject({
      ok: true,
      value: 'MKR',
      encoding: 'bytes32-string',
    });
    expect(decodeAbiString(`0x${'00'.repeat(32)}`)).toMatchObject({
      ok: false,
      error: expect.stringContaining('全零'),
    });
    // 0xff... is not valid UTF-8
    expect(decodeAbiString(`0x${'ff'.repeat(32)}`)).toMatchObject({ ok: false });
  });

  test('decodeAbiBytes32 and decodeAbiUint decode fixed-width words', () => {
    const word = `0x${'ab'.repeat(32)}`;
    expect(decodeAbiBytes32(word)).toEqual({ ok: true, value: word, encoding: 'bytes32' });
    expect(decodeAbiBytes32(word.toUpperCase().replace('0X', '0x'))).toEqual({
      ok: true,
      value: word,
      encoding: 'bytes32',
    });
    expect(decodeAbiBytes32(encodeAbiUint(1))).toMatchObject({
      ok: true,
      value: `0x${'0'.repeat(63)}1`,
    });

    expect(decodeAbiUint(encodeAbiUint(18))).toEqual({ ok: true, value: 18n, encoding: 'uint256' });
    expect(decodeAbiUint(encodeAbiUint(255))).toMatchObject({ ok: true, value: 255n });
    expect(decodeAbiUint(encodeAbiUint(0))).toMatchObject({ ok: true, value: 0n });
  });

  test('decoders return structured errors for empty, non-0x, odd-length and malformed data', () => {
    for (const bad of ['', '0x', '1234', '0x123', '0xzz', '0x00 11']) {
      const result = decodeAbiString(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
    expect(decodeAbiBytes32('0x')).toMatchObject({ ok: false, error: expect.stringContaining('为空') });
    expect(decodeAbiBytes32('0x1234')).toMatchObject({
      ok: false,
      error: expect.stringContaining('32 字节'),
    });
    expect(decodeAbiUint('0x1234')).toMatchObject({
      ok: false,
      error: expect.stringContaining('32 字节'),
    });
    expect(decodeAbiString('0x1234')).toMatchObject({ ok: false });
  });

  test('decodeAbiString rejects bad offsets, out-of-range lengths and invalid UTF-8', () => {
    // offset points beyond the data
    expect(decodeAbiString(`0x${hexWord(96)}${hexWord(1)}${'00'.repeat(32)}`)).toMatchObject({
      ok: false,
      error: expect.stringContaining('偏移非法'),
    });
    // unaligned offset
    expect(decodeAbiString(`0x${hexWord(33)}${hexWord(1)}${'00'.repeat(32)}`)).toMatchObject({
      ok: false,
      error: expect.stringContaining('偏移非法'),
    });
    // length longer than available bytes
    const headAndLength = `0x${hexWord(32)}${hexWord(64)}`;
    expect(decodeAbiString(`${headAndLength}${'00'.repeat(32)}`)).toMatchObject({
      ok: false,
      error: expect.stringContaining('长度非法'),
    });
    // declared length 1 but no padded data word (only 32-byte word missing padding)
    const offset = hexWord(32);
    const length = hexWord(1);
    const missingPadding = `0x${offset}${length}${'aa'.repeat(16)}`;
    expect(decodeAbiString(missingPadding)).toMatchObject({
      ok: false,
      error: expect.stringContaining('数据不足'),
    });
    // invalid UTF-8 inside a dynamic string
    const badUtf8 = `0x${offset}${length}${'ff'.repeat(32)}`;
    expect(decodeAbiString(badUtf8)).toMatchObject({
      ok: false,
      error: expect.stringContaining('UTF-8'),
    });
  });

  test('parseHexQuantity parses Kite chain ids and rejects malformed values', () => {
    expect(parseHexQuantity('0x940')).toEqual({ ok: true, value: 2368, hex: '0x940' });
    expect(parseHexQuantity('0x93e')).toEqual({ ok: true, value: 2366, hex: '0x93e' });
    expect(parseHexQuantity('0x0')).toEqual({ ok: true, value: 0, hex: '0x0' });
    expect(parseHexQuantity('0x')).toMatchObject({ ok: false });
    expect(parseHexQuantity('2368')).toMatchObject({ ok: false });
    expect(parseHexQuantity('0xzz')).toMatchObject({ ok: false });
    expect(parseHexQuantity(2368)).toMatchObject({ ok: false });
    expect(parseHexQuantity('0xffffffffffffffffffffffff')).toMatchObject({ ok: false });
  });

  test('resolveChainCheckNetwork defaults to testnet and accepts documented aliases', () => {
    expect(DEFAULT_CHAIN_CHECK_NETWORK).toBe('eip155:2368');
    expect(resolveChainCheckNetwork(undefined)).toBe('eip155:2368');
    for (const value of ['testnet', 'TESTNET', '2368', 'eip155:2368', ' eip155:2368 ']) {
      expect(resolveChainCheckNetwork(value)).toBe('eip155:2368');
    }
    for (const value of ['mainnet', 'Mainnet', '2366', 'eip155:2366']) {
      expect(resolveChainCheckNetwork(value)).toBe('eip155:2366');
    }
    expect(() => resolveChainCheckNetwork('base')).toThrow(/unsupported network/);
  });

  test('resolveRpcUrl accepts http(s), preserves path/query and rejects unsafe schemes', () => {
    expect(DEFAULT_RPC_URLS['eip155:2368']).toBe('https://rpc-testnet.gokite.ai');
    expect(DEFAULT_RPC_URLS['eip155:2366']).toBe('https://rpc.gokite.ai');
    expect(resolveRpcUrl('https://rpc.example/v1/key?x=1')).toBe('https://rpc.example/v1/key?x=1');
    expect(resolveRpcUrl('  http://127.0.0.1:8545  ')).toBe('http://127.0.0.1:8545');
    for (const bad of ['', 'not a url', 'file:///etc/passwd', 'ftp://rpc.example', 'ws://rpc.example']) {
      expect(() => resolveRpcUrl(bad)).toThrow(/RPC URL/);
    }
  });
});

// ---------------------------------------------------------------------------
// checkChain with injected fetch
// ---------------------------------------------------------------------------

describe('checkChain (injected fetch, offline mock RPC)', () => {
  test('compliant testnet mock yields 7 pass and matches locally computed domain separator', async () => {
    const mock = createMockRpc();
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });

    expect(report.reportVersion).toBe(1);
    expect(report.tool).toEqual({ name: 'x402-doctor', version: '0.1.0' });
    expect(report.target).toEqual({
      network: 'eip155:2368',
      label: 'testnet',
      chainId: 2368,
      rpcUrl: 'https://rpc.mock.invalid',
      asset: PIEUSD,
    });
    expect(report.scope).toEqual({
      liveReadOnly: true,
      mutationsPerformed: false,
      onChainSettlementVerified: false,
      transactionsBroadcast: false,
    });
    expect(report.findings.map((item) => item.id)).toEqual([
      'CHAIN-001',
      'CHAIN-002',
      'CHAIN-003',
      'CHAIN-004',
      'CHAIN-005',
      'CHAIN-006',
      'CHAIN-007',
    ]);
    expect(report.findings.every((item) => item.status === 'pass')).toBe(true);
    expect(report.notEvaluated).toEqual([]);
    expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0, total: 7, verdict: 'pass' });
    expect(report.onChain).toEqual({
      chainId: 2368,
      chainIdHex: '0x940',
      name: 'pieUSD',
      version: '1',
      decimals: 18,
      symbol: 'pieUSD',
      domainSeparator: expectedDomainSeparator('eip155:2368'),
      expectedDomainSeparator: expectedDomainSeparator('eip155:2368'),
    });
    expect(report.rpc.chainId).toMatchObject({
      method: 'eth_chainId',
      label: 'eth_chainId',
      selector: null,
      httpStatus: 200,
      bodyTruncated: false,
      ok: true,
      error: null,
    });
    expect(report.rpc.tokenCalls.map((call) => call.label)).toEqual([
      'name()',
      'version()',
      'decimals()',
      'DOMAIN_SEPARATOR()',
      'symbol()',
    ]);
    expect(report.rpc.tokenCalls.every((call) => call.httpStatus === 200 && call.ok)).toBe(true);
  });

  test('sends only read-only JSON-RPC POSTs with no credentials and redirect: manual', async () => {
    const mock = createMockRpc();
    await checkChain({ rpcUrl: 'https://rpc.mock.invalid/rpc?key=test', fetchImpl: mock.fetchImpl });

    expect(mock.requests).toHaveLength(6);
    expect(mock.requests.map((entry) => entry.raw.method)).toEqual([
      'eth_chainId',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_call',
    ]);
    expect(mock.requests.map((entry) => entry.raw.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(mock.requests[0].raw).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_chainId',
      params: [],
    });
    expect(mock.requests.slice(1).map((entry) => entry.raw.params)).toEqual([
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.name }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.version }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.decimals }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.domainSeparator }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.symbol }, 'latest'],
    ]);
    for (const entry of mock.requests) {
      expect(entry.input).toBe('https://rpc.mock.invalid/rpc?key=test');
      expect(entry.init?.method).toBe('POST');
      expect(entry.init?.redirect).toBe('manual');
      const headers = new Headers(entry.init?.headers);
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('accept')).toBe('application/json');
      expect(headers.get('authorization')).toBeNull();
      expect(headers.get('x-api-key')).toBeNull();
      expect(headers.get('cookie')).toBeNull();
    }
    // Selectors are the canonical ERC-20 / DOMAIN_SEPARATOR selectors.
    expect(ERC20_CALL_SELECTORS).toEqual({
      name: '0x06fdde03',
      version: '0x54fd4d50',
      domainSeparator: '0x3644e515',
      decimals: '0x313ce567',
      symbol: '0x95d89b41',
    });
  });

  test('compliant mainnet mock uses mainnet defaults and 0x93e chain id', async () => {
    const mock = createMockRpc({ network: 'eip155:2366' });
    const report = await checkChain({ network: 'mainnet', fetchImpl: mock.fetchImpl });
    expect(report.target).toEqual({
      network: 'eip155:2366',
      label: 'mainnet',
      chainId: 2366,
      rpcUrl: 'https://rpc.gokite.ai',
      asset: USDCE,
    });
    expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0, total: 7, verdict: 'pass' });
    expect(report.onChain.chainId).toBe(2366);
    expect(report.onChain.chainIdHex).toBe('0x93e');
    expect(report.onChain.name).toBe('Bridged USDC (Kite AI)');
    expect(report.onChain.version).toBe('2');
    expect(report.onChain.decimals).toBe(6);
    expect(report.onChain.symbol).toBe('USDC.e');
    expect(report.onChain.domainSeparator).toBe(expectedDomainSeparator('eip155:2366'));
    expect(mock.requests[0].raw.params).toEqual([]);
    expect(mock.requests[1].raw.params).toEqual([
      { to: USDCE, data: ERC20_CALL_SELECTORS.name },
      'latest',
    ]);
  });

  test('default network and default RPC URL are testnet', async () => {
    const mock = createMockRpc();
    const report = await checkChain({ fetchImpl: mock.fetchImpl });
    expect(report.target.network).toBe('eip155:2368');
    expect(report.target.rpcUrl).toBe('https://rpc-testnet.gokite.ai');
    expect(mock.requests[0].input).toBe('https://rpc-testnet.gokite.ai');
  });

  test('chainId mismatch fails CHAIN-002 but still checks the token contract', async () => {
    const mock = createMockRpc({ chainId: { kind: 'result', value: '0x1' } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const map = statuses(report);
    expect(map.get('CHAIN-001')).toBe('pass');
    expect(map.get('CHAIN-002')).toBe('fail');
    expect(map.get('CHAIN-003')).toBe('pass');
    expect(map.get('CHAIN-005')).toBe('pass');
    expect(map.get('CHAIN-006')).toBe('pass');
    expect(report.onChain.chainId).toBe(1);
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 1, total: 7, verdict: 'fail' });
    expect(findingById(report, 'CHAIN-002')?.evidence).toMatchObject({
      expectedChainId: 2368,
      actualChainId: 1,
      actualHex: '0x1',
    });
  });

  test('name() mismatch fails CHAIN-003 and reports the actual on-chain value', async () => {
    const mock = createMockRpc({ name: { kind: 'result', value: encodeAbiString('WrongToken') } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-003')).toBe('fail');
    expect(statuses(report).get('CHAIN-006')).toBe('pass');
    expect(report.onChain.name).toBe('WrongToken');
    expect(findingById(report, 'CHAIN-003')?.evidence).toMatchObject({
      expectedName: 'pieUSD',
      actualName: 'WrongToken',
    });
    expect(report.summary.fail).toBe(1);
  });

  test('bytes32-encoded name()/symbol() are accepted for legacy tokens', async () => {
    const mock = createMockRpc({
      name: { kind: 'result', value: encodeAbiBytes32String('pieUSD') },
      symbol: { kind: 'result', value: encodeAbiBytes32String('pieUSD') },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0, total: 7, verdict: 'pass' });
    expect(findingById(report, 'CHAIN-003')?.evidence.encoding).toBe('bytes32-string');
    expect(findingById(report, 'CHAIN-007')?.evidence.encoding).toBe('bytes32-string');
  });

  test('version() mismatch fails CHAIN-004', async () => {
    const mock = createMockRpc({ version: { kind: 'result', value: encodeAbiString('2') } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-004')).toBe('fail');
    expect(report.onChain.version).toBe('2');
    expect(findingById(report, 'CHAIN-004')?.evidence).toMatchObject({
      expectedVersion: '1',
      actualVersion: '2',
    });
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 1, total: 7, verdict: 'fail' });
  });

  test('version() execution revert is a warning (not a failure) because version() is optional', async () => {
    const mock = createMockRpc({
      version: { kind: 'error', code: -32000, message: 'execution reverted' },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-004');
    expect(finding?.status).toBe('warn');
    expect(finding?.message).toContain('execution reverted');
    expect(finding?.evidence).toMatchObject({
      expectedVersion: '1',
      callStatus: 'json-rpc-error',
      rpcError: { code: -32000, message: 'execution reverted' },
    });
    expect(report.onChain.version).toBeNull();
    expect(report.onChain.domainSeparator).toBe(expectedDomainSeparator('eip155:2368'));
    expect(report.summary).toEqual({ pass: 6, warn: 1, fail: 0, total: 7, verdict: 'pass' });
  });

  test('version() empty 0x return is a warning', async () => {
    const mock = createMockRpc({ version: { kind: 'result', value: '0x' } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-004');
    expect(finding?.status).toBe('warn');
    expect(finding?.message).toContain('空数据');
    expect(finding?.evidence).toMatchObject({ callStatus: 'empty', result: '0x' });
    expect(report.summary.verdict).toBe('pass');
  });

  test('version() malformed ABI data fails CHAIN-004', async () => {
    const mock = createMockRpc({ version: { kind: 'result', value: '0x1234' } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-004')).toBe('fail');
    expect(findingById(report, 'CHAIN-004')?.message).toContain('无法解码');
  });

  test('decimals() mismatch fails CHAIN-005', async () => {
    const mock = createMockRpc({ decimals: { kind: 'result', value: encodeAbiUint(6) } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-005')).toBe('fail');
    expect(report.onChain.decimals).toBe(6);
    expect(findingById(report, 'CHAIN-005')?.evidence).toMatchObject({
      expectedDecimals: 18,
      actualDecimals: 6,
    });
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 1, total: 7, verdict: 'fail' });
  });

  test('decimals() out of uint8 range or malformed data fails CHAIN-005', async () => {
    const tooBig = createMockRpc({ decimals: { kind: 'result', value: encodeAbiUint(256) } });
    const reportA = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: tooBig.fetchImpl,
    });
    expect(statuses(reportA).get('CHAIN-005')).toBe('fail');
    expect(findingById(reportA, 'CHAIN-005')?.message).toContain('uint8');

    const malformed = createMockRpc({ decimals: { kind: 'result', value: '0x12' } });
    const reportB = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: malformed.fetchImpl,
    });
    expect(statuses(reportB).get('CHAIN-005')).toBe('fail');
    expect(findingById(reportB, 'CHAIN-005')?.message).toContain('无法解码');
    expect(reportB.onChain.decimals).toBeNull();
  });

  test('DOMAIN_SEPARATOR mismatch fails CHAIN-006 and shows expected vs actual', async () => {
    const wrong = `0x${'11'.repeat(32)}`;
    const mock = createMockRpc({ domainSeparator: { kind: 'result', value: wrong } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-006')).toBe('fail');
    expect(report.onChain.domainSeparator).toBe(wrong);
    expect(findingById(report, 'CHAIN-006')?.evidence).toMatchObject({
      expectedDomainSeparator: expectedDomainSeparator('eip155:2368'),
      actualDomainSeparator: wrong,
      matched: false,
      domain: {
        name: 'pieUSD',
        version: '1',
        chainId: 2368,
        verifyingContract: PIEUSD,
      },
    });
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 1, total: 7, verdict: 'fail' });
  });

  test('DOMAIN_SEPARATOR malformed or empty return fails CHAIN-006', async () => {
    for (const value of ['0x', '0x1234']) {
      const mock = createMockRpc({ domainSeparator: { kind: 'result', value } });
      const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
      expect(statuses(report).get('CHAIN-006')).toBe('fail');
      expect(findingById(report, 'CHAIN-006')?.message).toContain('无法解码');
      expect(report.onChain.domainSeparator).toBeNull();
    }
  });

  test('symbol() mismatch is only a warning', async () => {
    const mock = createMockRpc({ symbol: { kind: 'result', value: encodeAbiString('PIE') } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-007');
    expect(finding?.status).toBe('warn');
    expect(finding?.evidence).toMatchObject({ expectedSymbol: 'pieUSD', actualSymbol: 'PIE' });
    expect(report.summary).toEqual({ pass: 6, warn: 1, fail: 0, total: 7, verdict: 'pass' });
  });

  test('symbol() RPC error or empty return is only a warning', async () => {
    for (const override of [
      { kind: 'error' as const, code: -32000, message: 'execution reverted' },
      { kind: 'result' as const, value: '0x' },
    ]) {
      const mock = createMockRpc({ symbol: override });
      const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
      expect(statuses(report).get('CHAIN-007')).toBe('warn');
      expect(report.summary.verdict).toBe('pass');
      expect(report.summary.warn).toBe(1);
    }
  });

  test('HTTP non-200 on eth_chainId fails CHAIN-001 and skips token calls', async () => {
    const mock = createMockRpc({ chainId: { kind: 'http', httpStatus: 503, body: 'unavailable' } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(mock.requests).toHaveLength(1);
    expect(report.findings.map((item) => item.id)).toEqual(['CHAIN-001']);
    expect(report.findings[0].status).toBe('fail');
    expect(report.findings[0].message).toContain('HTTP 503');
    expect(report.findings[0].evidence.errorKind).toBe('http-error');
    expect(report.rpc.chainId.httpStatus).toBe(503);
    expect(report.rpc.tokenCalls).toEqual([]);
    expect(report.notEvaluated.map((item) => item.id)).toEqual([
      'CHAIN-002',
      'CHAIN-003',
      'CHAIN-004',
      'CHAIN-005',
      'CHAIN-006',
      'CHAIN-007',
    ]);
    expect(report.summary).toEqual({ pass: 0, warn: 0, fail: 1, total: 1, verdict: 'fail' });
    expect(report.onChain.chainId).toBeNull();
    expect(report.onChain.expectedDomainSeparator).toBe(expectedDomainSeparator('eip155:2368'));
  });

  test('JSON-RPC error object on eth_chainId fails CHAIN-001 with error details', async () => {
    const mock = createMockRpc({
      chainId: { kind: 'error', code: -32005, message: 'limit exceeded' },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      id: 'CHAIN-001',
      status: 'fail',
      evidence: {
        errorKind: 'json-rpc-error',
        jsonRpcError: { code: -32005, message: 'limit exceeded' },
      },
    });
    expect(report.rpc.chainId.ok).toBe(false);
    expect(report.rpc.chainId.error).toContain('JSON-RPC error -32005');
    expect(report.summary.verdict).toBe('fail');
  });

  test('invalid JSON, non-object JSON and malformed JSON-RPC envelopes fail CHAIN-001', async () => {
    const cases: Array<{ override: RpcOverride; errorKind: string }> = [
      { override: { kind: 'raw', body: 'not json at all' }, errorKind: 'invalid-json' },
      { override: { kind: 'raw', body: '["0x940"]' }, errorKind: 'invalid-json-rpc' },
      {
        override: { kind: 'raw', body: '{"jsonrpc":"1.0","id":1,"result":"0x940"}' },
        errorKind: 'invalid-json-rpc',
      },
      {
        override: { kind: 'raw', body: '{"jsonrpc":"2.0","id":99,"result":"0x940"}' },
        errorKind: 'invalid-json-rpc',
      },
      {
        override: { kind: 'raw', body: '{"jsonrpc":"2.0","id":1}' },
        errorKind: 'invalid-json-rpc',
      },
    ];
    for (const item of cases) {
      const mock = createMockRpc({ chainId: item.override });
      const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0].id).toBe('CHAIN-001');
      expect(report.findings[0].status).toBe('fail');
      expect(report.findings[0].evidence.errorKind).toBe(item.errorKind);
      expect(report.notEvaluated).toHaveLength(6);
    }
  });

  test('eth_chainId result that is not a hex quantity fails CHAIN-001', async () => {
    for (const value of ['0x', '2368', '0xzz', 2368, null]) {
      const mock = createMockRpc({ chainId: { kind: 'result', value } });
      const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0].status).toBe('fail');
      expect(report.findings[0].message).toContain('quantity');
      expect(report.rpc.chainId.ok).toBe(false);
      expect(report.onChain.chainId).toBeNull();
    }
  });

  test('truncated eth_chainId body fails CHAIN-001 and marks bodyTruncated', async () => {
    const mock = createMockRpc();
    const report = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: mock.fetchImpl,
      maxBodyBytes: 10,
    });
    expect(report.rpc.chainId.bodyTruncated).toBe(true);
    expect(report.rpc.chainId.bodyBytesRead).toBe(10);
    expect(report.findings[0]).toMatchObject({
      id: 'CHAIN-001',
      status: 'fail',
      evidence: { errorKind: 'truncated', bodyTruncated: true },
    });
    expect(report.summary).toEqual({ pass: 0, warn: 0, fail: 1, total: 1, verdict: 'fail' });
  });

  test('HTTP non-200 on a token eth_call fails only that rule', async () => {
    const mock = createMockRpc({ name: { kind: 'http', httpStatus: 500, body: 'oops' } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const map = statuses(report);
    expect(map.get('CHAIN-001')).toBe('pass');
    expect(map.get('CHAIN-002')).toBe('pass');
    expect(map.get('CHAIN-003')).toBe('fail');
    expect(map.get('CHAIN-004')).toBe('pass');
    expect(map.get('CHAIN-005')).toBe('pass');
    expect(map.get('CHAIN-006')).toBe('pass');
    expect(map.get('CHAIN-007')).toBe('pass');
    expect(findingById(report, 'CHAIN-003')?.evidence).toMatchObject({
      errorKind: 'http-error',
      error: 'HTTP 500',
    });
    expect(report.rpc.tokenCalls[0]).toMatchObject({ label: 'name()', httpStatus: 500, ok: false });
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 1, total: 7, verdict: 'fail' });
  });

  test('JSON-RPC error on decimals() fails CHAIN-005 without affecting other rules', async () => {
    const mock = createMockRpc({
      decimals: { kind: 'error', code: -32000, message: 'execution reverted' },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-005')).toBe('fail');
    expect(findingById(report, 'CHAIN-005')?.message).toContain('execution reverted');
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 1, total: 7, verdict: 'fail' });
  });

  test('invalid JSON on a token eth_call fails the affected rule', async () => {
    const mock = createMockRpc({
      name: { kind: 'raw', body: (id) => `{"jsonrpc":"2.0","id":${String(id)},"result":` },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-003')).toBe('fail');
    expect(findingById(report, 'CHAIN-003')?.evidence).toMatchObject({ errorKind: 'invalid-json' });
  });

  test('truncated token call body fails the affected rule and is flagged in rpc status', async () => {
    const mock = createMockRpc();
    // 80 bytes lets the 42-byte eth_chainId response through but truncates eth_call results.
    const report = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: mock.fetchImpl,
      maxBodyBytes: 80,
    });
    expect(statuses(report).get('CHAIN-001')).toBe('pass');
    expect(statuses(report).get('CHAIN-003')).toBe('fail');
    expect(findingById(report, 'CHAIN-003')?.evidence).toMatchObject({ errorKind: 'truncated' });
    expect(report.rpc.tokenCalls[0]).toMatchObject({ label: 'name()', bodyTruncated: true });
    expect(statuses(report).get('CHAIN-007')).toBe('warn');
  });

  test('network errors surface as DoctorOperationalError FETCH_FAILED', async () => {
    await expect(
      checkChain({
        rpcUrl: 'https://rpc.mock.invalid',
        fetchImpl: async () => {
          throw new TypeError('connection refused');
        },
      }),
    ).rejects.toMatchObject({ name: 'DoctorOperationalError', code: 'FETCH_FAILED' });
  });

  test('timeout aborts the request and surfaces FETCH_FAILED', async () => {
    const pending = checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      timeoutMs: 25,
      fetchImpl: async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortError = new Error('aborted');
            abortError.name = 'AbortError';
            reject(abortError);
          });
        }),
    });
    await expect(pending).rejects.toMatchObject({
      name: 'DoctorOperationalError',
      code: 'FETCH_FAILED',
      message: expect.stringContaining('request timed out'),
    });
  });

  test('invalid options, networks and RPC URLs never hit fetch', async () => {
    let called = false;
    const fetchImpl = async (): Promise<Response> => {
      called = true;
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x940' });
    };
    await expect(checkChain({ timeoutMs: 0, fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
    });
    await expect(checkChain({ maxBodyBytes: 0, fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
    });
    await expect(checkChain({ network: 'base', fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_NETWORK',
    });
    await expect(checkChain({ rpcUrl: '::bad::', fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_RPC_URL',
    });
    await expect(checkChain({ rpcUrl: 'file:///etc/passwd', fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_RPC_URL',
    });
    expect(called).toBe(false);
  });

  test('config overrides drive expected decimals, symbol and target asset', async () => {
    const custom: DoctorConfig = {
      ...DEFAULT_CONFIG,
      chains: {
        ...DEFAULT_CONFIG.chains,
        'eip155:2368': {
          ...DEFAULT_CONFIG.chains['eip155:2368'],
          decimals: 6,
          symbol: 'XUSD',
          eip712: { ...DEFAULT_CONFIG.chains['eip155:2368'].eip712 },
        },
      },
    };
    const mock = createMockRpc();
    const report = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: mock.fetchImpl,
      config: custom,
    });
    expect(statuses(report).get('CHAIN-003')).toBe('pass');
    expect(statuses(report).get('CHAIN-005')).toBe('fail');
    expect(statuses(report).get('CHAIN-006')).toBe('pass');
    expect(statuses(report).get('CHAIN-007')).toBe('warn');
    expect(findingById(report, 'CHAIN-005')?.evidence).toMatchObject({ expectedDecimals: 6 });
    expect(findingById(report, 'CHAIN-007')?.evidence).toMatchObject({ expectedSymbol: 'XUSD' });
  });
});

// ---------------------------------------------------------------------------
// Report formatting
// ---------------------------------------------------------------------------

describe('chain report formatting', () => {
  test('human and JSON formatters include target, onChain summary, scope and findings', async () => {
    const mock = createMockRpc();
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const human = formatChainHumanReport(report);
    expect(human).toContain('x402-doctor v0.1.0 — Kite 链上只读核验');
    expect(human).toContain('eip155:2368 · testnet · 配置 chainId 2368');
    expect(human).toContain('RPC       : https://rpc.mock.invalid');
    expect(human).toContain(`资产合约  : ${PIEUSD}`);
    expect(human).toContain('eth_chainId HTTP 200 · 5 次 eth_call（HTTP 200）');
    expect(human).toContain('name="pieUSD"');
    expect(human).toContain('version="1"');
    expect(human).toContain('decimals=18');
    expect(human).toContain('symbol="pieUSD"');
    expect(human).toContain(`DOMAIN_SEPARATOR=${expectedDomainSeparator('eip155:2368')}`);
    expect(human).toContain('PASS — 7 pass / 0 warn / 0 fail');
    expect(human).toContain('只读 JSON-RPC（eth_chainId 与 eth_call）；不签名、不广播交易');
    expect(human).toContain('[PASS] CHAIN-006');
    expect(human).not.toContain('未评估');

    const parsed = JSON.parse(formatChainJsonReport(report));
    expect(parsed.reportVersion).toBe(1);
    expect(parsed.tool).toEqual({ name: 'x402-doctor', version: '0.1.0' });
    expect(parsed.target.network).toBe('eip155:2368');
    expect(parsed.target.chainId).toBe(2368);
    expect(parsed.target.rpcUrl).toBe('https://rpc.mock.invalid');
    expect(parsed.target.asset).toBe(PIEUSD);
    expect(parsed.scope).toEqual({
      liveReadOnly: true,
      mutationsPerformed: false,
      onChainSettlementVerified: false,
      transactionsBroadcast: false,
    });
    expect(parsed.rpc.chainId.httpStatus).toBe(200);
    expect(parsed.rpc.tokenCalls).toHaveLength(5);
    expect(parsed.onChain.expectedDomainSeparator).toBe(expectedDomainSeparator('eip155:2368'));
    expect(parsed.summary.verdict).toBe('pass');
    expect(parsed.findings).toHaveLength(7);
    expect(parsed.notEvaluated).toEqual([]);
  });

  test('human formatter handles version warn and failed eth_chainId reports', async () => {
    const warnMock = createMockRpc({ version: { kind: 'error', message: 'execution reverted' } });
    const warnReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: warnMock.fetchImpl,
    });
    const warnHuman = formatChainHumanReport(warnReport);
    expect(warnHuman).toContain('PASS — 6 pass / 1 warn / 0 fail');
    expect(warnHuman).toContain('version=—');
    expect(warnHuman).toContain('[WARN] CHAIN-004');
    expect(warnHuman).toContain('version() 调用返回 JSON-RPC 错误');

    const failMock = createMockRpc({ chainId: { kind: 'http', httpStatus: 502 } });
    const failReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: failMock.fetchImpl,
    });
    const failHuman = formatChainHumanReport(failReport);
    expect(failHuman).toContain('链上读取  : 不可用（eth_chainId 未返回合法结果）');
    expect(failHuman).toContain('eth_chainId HTTP 502（失败）');
    expect(failHuman).toContain('FAIL');
    expect(failHuman).toContain('未评估    : CHAIN-002');
  });
});

// ---------------------------------------------------------------------------
// CLI subprocess tests (local Bun.serve mock only)
// ---------------------------------------------------------------------------

async function runCli(args: string[], timeoutMs = 10_000): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn([process.execPath, 'src/cli.ts', ...args], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
    ([stdout, stderr, exitCode]) => {
      clearTimeout(timer);
      return { stdout, stderr, exitCode };
    },
  );
}

async function withMockRpcServer<T>(
  options: MockRpcOptions,
  fn: (rpcUrl: string) => Promise<T>,
): Promise<T> {
  const mock = createMockRpc(options);
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const raw = await request.json();
      return mock.respond(raw);
    },
  });
  try {
    return await fn(`http://127.0.0.1:${server.port}`);
  } finally {
    server.stop(true);
  }
}

describe('CLI chain-check command (local mock JSON-RPC server only)', () => {
  test('exits 0 on a compliant local mock RPC in human and JSON formats', async () => {
    await withMockRpcServer({}, async (rpcUrl) => {
      const human = await runCli(['chain-check', '--rpc', rpcUrl]);
      expect(human.exitCode).toBe(0);
      expect(human.stdout).toContain('x402-doctor v0.1.0 — Kite 链上只读核验');
      expect(human.stdout).toContain('PASS — 7 pass / 0 warn / 0 fail');
      expect(human.stdout).toContain(`RPC       : ${rpcUrl}`);
      expect(human.stdout).toContain('[PASS] CHAIN-006');

      const json = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'json']);
      expect(json.exitCode).toBe(0);
      const report = JSON.parse(json.stdout);
      expect(report.target.network).toBe('eip155:2368');
      expect(report.target.rpcUrl).toBe(rpcUrl);
      expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0, total: 7, verdict: 'pass' });
      expect(report.scope.transactionsBroadcast).toBe(false);
      expect(report.onChain.domainSeparator).toBe(expectedDomainSeparator('eip155:2368'));
    });
  });

  test('--network mainnet selects mainnet expectations against a local mock', async () => {
    await withMockRpcServer({ network: 'eip155:2366' }, async (rpcUrl) => {
      const result = await runCli(['chain-check', '--network', 'mainnet', '--rpc', rpcUrl, '--format', 'json']);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.target).toEqual({
        network: 'eip155:2366',
        label: 'mainnet',
        chainId: 2366,
        rpcUrl,
        asset: USDCE,
      });
      expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0, total: 7, verdict: 'pass' });

      const alias = await runCli(['chain-check', '--network', 'eip155:2366', '--rpc', rpcUrl]);
      expect(alias.exitCode).toBe(0);
      expect(alias.stdout).toContain('eip155:2366 · mainnet · 配置 chainId 2366');
    });
  });

  test('exits 1 on chain id mismatch and reports the failing CHAIN rule', async () => {
    await withMockRpcServer({ chainId: { kind: 'result', value: '0x1' } }, async (rpcUrl) => {
      const human = await runCli(['chain-check', '--rpc', rpcUrl]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain('FAIL — 6 pass / 0 warn / 1 fail');
      expect(human.stdout).toContain('[FAIL] CHAIN-002');

      const json = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'json']);
      expect(json.exitCode).toBe(1);
      const report = JSON.parse(json.stdout);
      expect(report.summary.verdict).toBe('fail');
      expect(report.findings.find((item: any) => item.id === 'CHAIN-002').status).toBe('fail');
    });
  });

  test('exits 0 with a warning when version() reverts', async () => {
    await withMockRpcServer({ version: { kind: 'error', message: 'execution reverted' } }, async (rpcUrl) => {
      const warn = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'json']);
      expect(warn.exitCode).toBe(0);
      const report = JSON.parse(warn.stdout);
      expect(report.summary).toEqual({ pass: 6, warn: 1, fail: 0, total: 7, verdict: 'pass' });
      expect(report.findings.find((item: any) => item.id === 'CHAIN-004').status).toBe('warn');
    });
  });

  test('exits 2 on usage errors, invalid RPC URLs, bad config files and transport failures', async () => {
    await withMockRpcServer({}, async (rpcUrl) => {
      const usageCases: string[][] = [
        ['chain-check', 'extra'],
        ['chain-check', '--bogus'],
        ['chain-check', '--format', 'xml', '--rpc', rpcUrl],
        ['chain-check', '--network', 'base', '--rpc', rpcUrl],
        ['chain-check', '--timeout', '0', '--rpc', rpcUrl],
        ['chain-check', '--timeout', 'abc', '--rpc', rpcUrl],
      ];
      for (const args of usageCases) {
        const result = await runCli(args);
        expect(result.exitCode).toBe(2);
        expect(result.stderr.length).toBeGreaterThan(0);
      }
    });

    const badRpc = await runCli(['chain-check', '--rpc', '::bad::', '--format', 'json']);
    expect(badRpc.exitCode).toBe(2);
    expect(JSON.parse(badRpc.stdout)).toMatchObject({
      error: { code: 'INVALID_RPC_URL' },
    });

    const badScheme = await runCli(['chain-check', '--rpc', 'file:///etc/passwd']);
    expect(badScheme.exitCode).toBe(2);
    expect(badScheme.stderr).toContain('INVALID_RPC_URL');

    const badConfig = await runCli([
      'chain-check',
      '--rpc',
      'http://127.0.0.1:1',
      '--config',
      '/definitely/not/here.json',
      '--format',
      'json',
    ]);
    expect(badConfig.exitCode).toBe(2);
    expect(JSON.parse(badConfig.stdout).error.code).toBe('CONFIG_READ_FAILED');

    const unreachable = await runCli([
      'chain-check',
      '--rpc',
      'http://127.0.0.1:1',
      '--timeout',
      '500',
      '--format',
      'json',
    ]);
    expect(unreachable.exitCode).toBe(2);
    expect(JSON.parse(unreachable.stdout).error.code).toBe('FETCH_FAILED');
  });

  test('help lists chain-check, its CHAIN rules and the read-only disclaimer', async () => {
    const help = await runCli(['chain-check', '--help']);
    expect(help.exitCode).toBe(0);
    for (const id of ['CHAIN-001', 'CHAIN-002', 'CHAIN-003', 'CHAIN-004', 'CHAIN-005', 'CHAIN-006', 'CHAIN-007']) {
      expect(help.stdout).toContain(id);
    }
    expect(help.stdout).toContain('READ-ONLY JSON-RPC');
    expect(help.stdout).toContain('never signs');
    expect(help.stdout).toContain('never broadcasts');
    expect(help.stdout).toContain('https://rpc-testnet.gokite.ai');
    expect(help.stdout).toContain('https://rpc.gokite.ai');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('x402-doctor chain-check [--network <net>] [--rpc <url>]');
    expect(top.stdout).toContain('CHAIN-CHECK OPTIONS');
  });
});
