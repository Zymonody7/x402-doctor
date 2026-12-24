import { test, expect, describe } from 'bun:test';
import { resolve } from 'node:path';
import { DEFAULT_CONFIG, type DoctorConfig, type KiteNetwork } from '../src/config.ts';
import { domainSeparatorHex } from '../src/crypto/eip712.ts';
import { keccak256, keccak256Hex } from '../src/crypto/keccak.ts';
import { hexToBytes, utf8ToBytes } from '../src/util/hex.ts';
import {
  DEFAULT_CHAIN_CHECK_NETWORK,
  DEFAULT_RPC_URLS,
  EIP1967_IMPLEMENTATION_SLOT,
  ERC20_CALL_SELECTORS,
  checkChain,
  decodeAbiBytes32,
  decodeAbiString,
  decodeAbiUint,
  formatChainHumanReport,
  formatChainJsonReport,
  parseCodeResult,
  parseEip1967ImplementationSlot,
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
  /** eth_getCode(asset) override. */
  assetCode?: RpcOverride;
  /** eth_getStorageAt(asset, EIP1967_IMPLEMENTATION_SLOT) override. */
  implementationSlot?: RpcOverride;
  /** eth_getCode(implementation) override. */
  implementationCode?: RpcOverride;
}

// Offline fixture values (not real chain data).
const MOCK_ASSET_CODE =
  '0x6080604052348015600f57600080fd5b506004361060285760003560e01c8063';
const MOCK_IMPLEMENTATION = '0x1234567890abcdef1234567890abcdef12345678';
const MOCK_IMPLEMENTATION_CODE =
  '0x6080604052348015600f57600080fd5b506004361060325760003560e01c80632e1a7d4d146036575b600080fd5b';
const ZERO_WORD = `0x${'00'.repeat(32)}`;

function slotWordForAddress(address: string): string {
  return `0x${'00'.repeat(12)}${address.slice(2).toLowerCase()}`;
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

  const zeroWord = ZERO_WORD;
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
      const address = String(raw?.params?.[0] ?? '').toLowerCase();
      if (address === chain.asset.toLowerCase()) {
        if (options.assetCode) return applyOverride(id, options.assetCode, MOCK_ASSET_CODE);
        return jsonResponse({ jsonrpc: '2.0', id, result: MOCK_ASSET_CODE });
      }
      if (address === MOCK_IMPLEMENTATION.toLowerCase()) {
        if (options.implementationCode) {
          return applyOverride(id, options.implementationCode, MOCK_IMPLEMENTATION_CODE);
        }
        return jsonResponse({ jsonrpc: '2.0', id, result: MOCK_IMPLEMENTATION_CODE });
      }
      return jsonResponse({ jsonrpc: '2.0', id, result: '0x' });
    }
    if (raw?.method === 'eth_getStorageAt') {
      const slot = String(raw?.params?.[1] ?? '').toLowerCase();
      if (slot !== EIP1967_IMPLEMENTATION_SLOT) {
        return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unexpected slot' } });
      }
      if (options.implementationSlot) {
        return applyOverride(id, options.implementationSlot, zeroWord);
      }
      return jsonResponse({ jsonrpc: '2.0', id, result: zeroWord });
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
  test('compliant testnet mock yields 9 pass and matches locally computed domain separator', async () => {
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
      'CHAIN-008',
      'CHAIN-009',
    ]);
    expect(report.findings.every((item) => item.status === 'pass')).toBe(true);
    expect(report.notEvaluated).toEqual([
      { id: 'CHAIN-010', reason: '仅提供一个 RPC，未执行交叉验证' },
    ]);
    expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });
    expect(report.onChain).toEqual({
      chainId: 2368,
      chainIdHex: '0x940',
      name: 'pieUSD',
      version: '1',
      decimals: 18,
      symbol: 'pieUSD',
      domainSeparator: expectedDomainSeparator('eip155:2368'),
      expectedDomainSeparator: expectedDomainSeparator('eip155:2368'),
      assetHasCode: true,
      assetCodeBytes: (MOCK_ASSET_CODE.length - 2) / 2,
      assetCodeHash: keccak256Hex(hexToBytes(MOCK_ASSET_CODE)),
      proxy: {
        isEip1967Proxy: false,
        implementation: null,
        implementationHasCode: null,
        implementationCodeBytes: null,
      },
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
    expect(report.rpc.contractCalls.map((call) => call.method)).toEqual([
      'eth_getCode',
      'eth_getStorageAt',
    ]);
    expect(report.rpc.contractCalls.map((call) => call.label)).toEqual([
      'eth_getCode(asset)',
      'eth_getStorageAt(EIP-1967 implementation)',
    ]);
    expect(report.rpc.contractCalls.every((call) => call.httpStatus === 200 && call.ok)).toBe(true);
  });

  test('sends only read-only JSON-RPC POSTs with no credentials and redirect: manual', async () => {
    const mock = createMockRpc();
    await checkChain({ rpcUrl: 'https://rpc.mock.invalid/rpc?key=test', fetchImpl: mock.fetchImpl });

    expect(mock.requests).toHaveLength(8);
    expect(mock.requests.map((entry) => entry.raw.method)).toEqual([
      'eth_chainId',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_getCode',
      'eth_getStorageAt',
    ]);
    expect(mock.requests.map((entry) => entry.raw.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(mock.requests[0].raw).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_chainId',
      params: [],
    });
    expect(mock.requests.slice(1, 6).map((entry) => entry.raw.params)).toEqual([
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.name }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.version }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.decimals }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.domainSeparator }, 'latest'],
      [{ to: PIEUSD, data: ERC20_CALL_SELECTORS.symbol }, 'latest'],
    ]);
    expect(mock.requests[6].raw).toEqual({
      jsonrpc: '2.0',
      id: 7,
      method: 'eth_getCode',
      params: [PIEUSD, 'latest'],
    });
    expect(mock.requests[7].raw).toEqual({
      jsonrpc: '2.0',
      id: 8,
      method: 'eth_getStorageAt',
      params: [PIEUSD, EIP1967_IMPLEMENTATION_SLOT, 'latest'],
    });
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
    expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });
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
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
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
    expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });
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
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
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
    expect(report.summary).toEqual({ pass: 8, warn: 1, fail: 0, total: 9, verdict: 'pass' });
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
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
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
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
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
    expect(report.summary).toEqual({ pass: 8, warn: 1, fail: 0, total: 9, verdict: 'pass' });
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
      'CHAIN-008',
      'CHAIN-009',
      'CHAIN-010',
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
      expect(report.notEvaluated).toHaveLength(9);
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
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
  });

  test('JSON-RPC error on decimals() fails CHAIN-005 without affecting other rules', async () => {
    const mock = createMockRpc({
      decimals: { kind: 'error', code: -32000, message: 'execution reverted' },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(statuses(report).get('CHAIN-005')).toBe('fail');
    expect(findingById(report, 'CHAIN-005')?.message).toContain('execution reverted');
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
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
// EIP-1967 slot constant, code/storage parsers, CHAIN-008 and CHAIN-009
// ---------------------------------------------------------------------------

describe('EIP-1967 slot constant and code/storage parsers', () => {
  test('EIP-1967 implementation slot equals keccak256("eip1967.proxy.implementation") - 1', () => {
    const hash = keccak256(utf8ToBytes('eip1967.proxy.implementation'));
    const hashBig = BigInt(`0x${bytesToHex(hash)}`);
    const slot = `0x${(hashBig - 1n).toString(16).padStart(64, '0')}`;
    expect(EIP1967_IMPLEMENTATION_SLOT).toBe(slot);
    expect(EIP1967_IMPLEMENTATION_SLOT).toBe(
      '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
    );
    expect(EIP1967_IMPLEMENTATION_SLOT).toMatch(/^0x[0-9a-f]{64}$/);
  });

  test('parseCodeResult reports byte count, 32-byte prefix and truncation without full code', () => {
    const short = parseCodeResult('0x6080604052');
    expect(short).toEqual({
      ok: true,
      hasCode: true,
      codeBytes: 5,
      codePrefix: '0x6080604052',
      codePrefixTruncated: false,
    });
    const longHex = `0x${'AB'.repeat(100)}`;
    const long = parseCodeResult(longHex);
    expect(long).toMatchObject({
      ok: true,
      hasCode: true,
      codeBytes: 100,
      codePrefix: `0x${'ab'.repeat(32)}`,
      codePrefixTruncated: true,
    });
    expect(parseCodeResult('0x')).toEqual({
      ok: true,
      hasCode: false,
      codeBytes: 0,
      codePrefix: '0x',
      codePrefixTruncated: false,
    });
    for (const bad of ['', '0x123', '0xzz', '6080', 123, null, undefined]) {
      const result = parseCodeResult(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
  });

  test('parseEip1967ImplementationSlot parses zero, left-padded addresses and rejects malformed words', () => {
    expect(parseEip1967ImplementationSlot(ZERO_WORD)).toEqual({
      ok: true,
      isZero: true,
      address: null,
    });
    expect(
      parseEip1967ImplementationSlot(slotWordForAddress('0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD')),
    ).toEqual({ ok: true, isZero: false, address: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' });

    const badValues: unknown[] = [
      '0x',
      '0x1234',
      `0x${'00'.repeat(31)}`,
      `0x${'00'.repeat(33)}`,
      `0x${'zz'.repeat(32)}`,
      `0x01${'00'.repeat(31)}`,
      `0x${'ff'.repeat(32)}`,
      42,
      null,
    ];
    for (const bad of badValues) {
      const result = parseEip1967ImplementationSlot(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
  });
});

describe('CHAIN-008 asset contract code (eth_getCode)', () => {
  test('non-empty bytecode passes and records byte count and prefix', async () => {
    const mock = createMockRpc();
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-008');
    expect(finding?.status).toBe('pass');
    expect(finding?.message).toContain('存在合约代码');
    expect(finding?.evidence).toMatchObject({
      method: 'eth_getCode',
      address: PIEUSD,
      blockTag: 'latest',
      errorKind: 'ok',
      codeBytes: (MOCK_ASSET_CODE.length - 2) / 2,
      codePrefix: MOCK_ASSET_CODE,
      codePrefixTruncated: false,
    });
    expect(report.onChain.assetHasCode).toBe(true);
    expect(report.onChain.assetCodeBytes).toBe((MOCK_ASSET_CODE.length - 2) / 2);
  });

  test('large bytecode is summarized (byte count + 32-byte prefix) and not embedded in full', async () => {
    const hugeCode = `0x${'60'.repeat(500)}`;
    const mock = createMockRpc({ assetCode: { kind: 'result', value: hugeCode } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-008');
    expect(finding?.status).toBe('pass');
    expect(finding?.evidence).toMatchObject({
      codeBytes: 500,
      codePrefix: `0x${'60'.repeat(32)}`,
      codePrefixTruncated: true,
    });
    expect(report.onChain.assetCodeBytes).toBe(500);
    const serialized = formatChainJsonReport(report);
    expect(serialized).not.toContain('60'.repeat(100));
  });

  test('empty eth_getCode result 0x fails CHAIN-008', async () => {
    const mock = createMockRpc({ assetCode: { kind: 'result', value: '0x' } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-008');
    expect(finding?.status).toBe('fail');
    expect(finding?.message).toContain('没有合约代码');
    expect(finding?.evidence).toMatchObject({ result: '0x', codeBytes: 0 });
    expect(report.onChain.assetHasCode).toBe(false);
    expect(report.onChain.assetCodeBytes).toBe(0);
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
  });

  test('JSON-RPC error, HTTP error or malformed eth_getCode results fail CHAIN-008', async () => {
    const errorMock = createMockRpc({
      assetCode: { kind: 'error', code: -32000, message: 'execution error' },
    });
    const errorReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: errorMock.fetchImpl,
    });
    expect(findingById(errorReport, 'CHAIN-008')).toMatchObject({
      status: 'fail',
      evidence: { errorKind: 'json-rpc-error', rpcError: { code: -32000, message: 'execution error' } },
    });
    expect(findingById(errorReport, 'CHAIN-008')?.message).toContain('execution error');
    expect(errorReport.onChain.assetHasCode).toBeNull();

    const httpMock = createMockRpc({ assetCode: { kind: 'http', httpStatus: 503, body: 'down' } });
    const httpReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: httpMock.fetchImpl,
    });
    expect(findingById(httpReport, 'CHAIN-008')?.status).toBe('fail');
    expect(findingById(httpReport, 'CHAIN-008')?.evidence).toMatchObject({
      errorKind: 'http-error',
      httpStatus: 503,
    });

    for (const value of ['0x123', '0xzz', '6080', 123, null]) {
      const mock = createMockRpc({ assetCode: { kind: 'result', value } });
      const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
      const finding = findingById(report, 'CHAIN-008');
      expect(finding?.status).toBe('fail');
      expect(finding?.message).toContain('格式非法');
      expect(report.onChain.assetHasCode).toBeNull();
    }
  });
});

describe('CHAIN-009 EIP-1967 implementation slot (eth_getStorageAt)', () => {
  test('zero slot passes as non-proxy and skips implementation eth_getCode', async () => {
    const mock = createMockRpc();
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-009');
    expect(finding?.status).toBe('pass');
    expect(finding?.message).toContain('实现槽为零');
    expect(finding?.evidence).toMatchObject({
      method: 'eth_getStorageAt',
      address: PIEUSD,
      slot: EIP1967_IMPLEMENTATION_SLOT,
      slotLabel: 'eip1967.proxy.implementation',
      isEip1967Proxy: false,
      implementation: null,
    });
    expect(report.onChain.proxy).toEqual({
      isEip1967Proxy: false,
      implementation: null,
      implementationHasCode: null,
      implementationCodeBytes: null,
    });
    expect(mock.requests.map((entry) => entry.raw.method)).toEqual([
      'eth_chainId',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_call',
      'eth_getCode',
      'eth_getStorageAt',
    ]);
    expect(report.rpc.contractCalls).toHaveLength(2);
  });

  test('non-zero slot with implementation bytecode passes and reports the implementation', async () => {
    const mock = createMockRpc({
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-009');
    expect(finding?.status).toBe('pass');
    expect(finding?.message).toContain(MOCK_IMPLEMENTATION);
    expect(finding?.evidence).toMatchObject({
      method: 'eth_getStorageAt',
      slot: EIP1967_IMPLEMENTATION_SLOT,
      isEip1967Proxy: true,
      implementation: MOCK_IMPLEMENTATION,
      implementationHasCode: true,
      implementationCodeBytes: (MOCK_IMPLEMENTATION_CODE.length - 2) / 2,
      implementationCodePrefix: MOCK_IMPLEMENTATION_CODE.slice(0, 66),
      implementationCodePrefixTruncated: true,
      implementationCall: {
        method: 'eth_getCode',
        label: 'eth_getCode(implementation)',
        httpStatus: 200,
        bodyTruncated: false,
        errorKind: 'ok',
      },
    });
    expect(report.onChain.proxy).toEqual({
      isEip1967Proxy: true,
      implementation: MOCK_IMPLEMENTATION,
      implementationHasCode: true,
      implementationCodeBytes: (MOCK_IMPLEMENTATION_CODE.length - 2) / 2,
    });
    expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });
    expect(mock.requests).toHaveLength(9);
    expect(mock.requests[8].raw).toEqual({
      jsonrpc: '2.0',
      id: 9,
      method: 'eth_getCode',
      params: [MOCK_IMPLEMENTATION, 'latest'],
    });
    expect(report.rpc.contractCalls.map((call) => call.label)).toEqual([
      'eth_getCode(asset)',
      'eth_getStorageAt(EIP-1967 implementation)',
      'eth_getCode(implementation)',
    ]);
  });

  test('upper-case hex in the slot is normalized to a lowercase implementation address', async () => {
    const upper = `0x${'00'.repeat(12)}${MOCK_IMPLEMENTATION.slice(2).toUpperCase()}`;
    const mock = createMockRpc({ implementationSlot: { kind: 'result', value: upper } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(findingById(report, 'CHAIN-009')?.status).toBe('pass');
    expect(report.onChain.proxy.implementation).toBe(MOCK_IMPLEMENTATION);
  });

  test('non-zero slot whose implementation has no code fails CHAIN-009', async () => {
    const mock = createMockRpc({
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
      implementationCode: { kind: 'result', value: '0x' },
    });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    const finding = findingById(report, 'CHAIN-009');
    expect(finding?.status).toBe('fail');
    expect(finding?.message).toContain('没有合约代码');
    expect(finding?.evidence).toMatchObject({
      isEip1967Proxy: true,
      implementation: MOCK_IMPLEMENTATION,
      implementationHasCode: false,
      implementationCodeBytes: 0,
    });
    expect(report.onChain.proxy).toEqual({
      isEip1967Proxy: true,
      implementation: MOCK_IMPLEMENTATION,
      implementationHasCode: false,
      implementationCodeBytes: 0,
    });
    expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
  });

  test('implementation eth_getCode JSON-RPC error or malformed result fails CHAIN-009', async () => {
    const errorMock = createMockRpc({
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
      implementationCode: { kind: 'error', code: -32000, message: 'node failure' },
    });
    const errorReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: errorMock.fetchImpl,
    });
    expect(findingById(errorReport, 'CHAIN-009')?.status).toBe('fail');
    expect(findingById(errorReport, 'CHAIN-009')?.message).toContain('读取其代码失败');
    expect(errorReport.onChain.proxy.implementationHasCode).toBeNull();

    const malformedMock = createMockRpc({
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
      implementationCode: { kind: 'result', value: '0x123' },
    });
    const malformedReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: malformedMock.fetchImpl,
    });
    expect(findingById(malformedReport, 'CHAIN-009')?.status).toBe('fail');
    expect(findingById(malformedReport, 'CHAIN-009')?.message).toContain('格式非法');
    expect(malformedReport.onChain.proxy.implementationHasCode).toBeNull();
  });

  test('eth_getStorageAt JSON-RPC error or HTTP failure is a warning (proxy detection unavailable)', async () => {
    const rpcErrorMock = createMockRpc({
      implementationSlot: { kind: 'error', code: -32601, message: 'method not found' },
    });
    const rpcErrorReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: rpcErrorMock.fetchImpl,
    });
    const finding = findingById(rpcErrorReport, 'CHAIN-009');
    expect(finding?.status).toBe('warn');
    expect(finding?.message).toContain('无法检测');
    expect(finding?.evidence).toMatchObject({
      errorKind: 'json-rpc-error',
      rpcError: { code: -32601, message: 'method not found' },
    });
    expect(rpcErrorReport.onChain.proxy).toEqual({
      isEip1967Proxy: null,
      implementation: null,
      implementationHasCode: null,
      implementationCodeBytes: null,
    });
    expect(rpcErrorReport.summary).toEqual({ pass: 8, warn: 1, fail: 0, total: 9, verdict: 'pass' });

    const httpMock = createMockRpc({
      implementationSlot: { kind: 'http', httpStatus: 503, body: 'unavailable' },
    });
    const httpReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: httpMock.fetchImpl,
    });
    expect(findingById(httpReport, 'CHAIN-009')?.status).toBe('warn');
    expect(findingById(httpReport, 'CHAIN-009')?.evidence).toMatchObject({ errorKind: 'http-error' });
    expect(httpReport.summary).toEqual({ pass: 8, warn: 1, fail: 0, total: 9, verdict: 'pass' });
  });

  test('malformed slot values fail CHAIN-009 without issuing implementation eth_getCode', async () => {
    const malformedValues: unknown[] = [
      '0x',
      '0x1234',
      '0xzz',
      `0x01${'00'.repeat(11)}${'11'.repeat(20)}`,
      `0x${'ff'.repeat(32)}`,
      123,
      null,
    ];
    for (const value of malformedValues) {
      const mock = createMockRpc({
        implementationSlot: { kind: 'result', value },
      });
      const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
      const finding = findingById(report, 'CHAIN-009');
      expect(finding?.status).toBe('fail');
      expect(finding?.message).toContain('非法');
      expect(report.onChain.proxy.isEip1967Proxy).toBeNull();
      expect(report.onChain.proxy.implementation).toBeNull();
      expect(mock.requests).toHaveLength(8);
      expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
    }
  });

  test('CHAIN-001 failure marks CHAIN-008/009 notEvaluated and issues no extra RPC calls', async () => {
    const mock = createMockRpc({ chainId: { kind: 'error', code: -32005, message: 'limit exceeded' } });
    const report = await checkChain({ rpcUrl: 'https://rpc.mock.invalid', fetchImpl: mock.fetchImpl });
    expect(mock.requests).toHaveLength(1);
    expect(report.notEvaluated.map((item) => item.id)).toEqual([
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
    expect(report.onChain.assetHasCode).toBeNull();
    expect(report.onChain.proxy.isEip1967Proxy).toBeNull();
    expect(report.rpc.contractCalls).toEqual([]);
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
    expect(human).toContain(
      'eth_chainId HTTP 200 · 5 次 eth_call（HTTP 200） · eth_getCode ×1 + eth_getStorageAt ×1（HTTP 200）',
    );
    expect(human).toContain('name="pieUSD"');
    expect(human).toContain('version="1"');
    expect(human).toContain('decimals=18');
    expect(human).toContain('symbol="pieUSD"');
    expect(human).toContain(`DOMAIN_SEPARATOR=${expectedDomainSeparator('eip155:2368')}`);
    expect(human).toContain('PASS — 9 pass / 0 warn / 0 fail');
    expect(human).toContain(
      '只读 JSON-RPC（eth_chainId、eth_call、eth_getCode 与 eth_getStorageAt）；不签名、不广播交易',
    );
    expect(human).toContain(`资产代码  : 有合约代码（${(MOCK_ASSET_CODE.length - 2) / 2} 字节`);
    expect(human).toContain('EIP-1967  : 非 EIP-1967 代理（实现槽为零）');
    expect(human).toContain('[PASS] CHAIN-006');
    expect(human).toContain('[PASS] CHAIN-008');
    expect(human).toContain('[PASS] CHAIN-009');
    expect(human).toContain('未评估    : CHAIN-010（仅提供一个 RPC，未执行交叉验证）');
    expect(human).not.toContain('交叉验证  :');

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
    expect(parsed.rpc.contractCalls).toHaveLength(2);
    expect(parsed.onChain.expectedDomainSeparator).toBe(expectedDomainSeparator('eip155:2368'));
    expect(parsed.onChain.assetHasCode).toBe(true);
    expect(parsed.onChain.proxy).toEqual({
      isEip1967Proxy: false,
      implementation: null,
      implementationHasCode: null,
      implementationCodeBytes: null,
    });
    expect(parsed.summary.verdict).toBe('pass');
    expect(parsed.findings).toHaveLength(9);
    expect(parsed.notEvaluated).toEqual([
      { id: 'CHAIN-010', reason: '仅提供一个 RPC，未执行交叉验证' },
    ]);
    expect(parsed.crossCheck).toBeNull();
  });

  test('human formatter handles version warn and failed eth_chainId reports', async () => {
    const warnMock = createMockRpc({ version: { kind: 'error', message: 'execution reverted' } });
    const warnReport = await checkChain({
      rpcUrl: 'https://rpc.mock.invalid',
      fetchImpl: warnMock.fetchImpl,
    });
    const warnHuman = formatChainHumanReport(warnReport);
    expect(warnHuman).toContain('PASS — 8 pass / 1 warn / 0 fail');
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
      expect(human.stdout).toContain('PASS — 9 pass / 0 warn / 0 fail');
      expect(human.stdout).toContain('资产代码  : 有合约代码');
      expect(human.stdout).toContain('EIP-1967  : 非 EIP-1967 代理（实现槽为零）');
      expect(human.stdout).toContain(`RPC       : ${rpcUrl}`);
      expect(human.stdout).toContain('[PASS] CHAIN-006');

      const json = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'json']);
      expect(json.exitCode).toBe(0);
      const report = JSON.parse(json.stdout);
      expect(report.target.network).toBe('eip155:2368');
      expect(report.target.rpcUrl).toBe(rpcUrl);
      expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });
      expect(report.scope.transactionsBroadcast).toBe(false);
      expect(report.onChain.domainSeparator).toBe(expectedDomainSeparator('eip155:2368'));
      expect(report.onChain.assetHasCode).toBe(true);
      expect(report.onChain.assetCodeBytes).toBe((MOCK_ASSET_CODE.length - 2) / 2);
      expect(report.onChain.proxy.isEip1967Proxy).toBe(false);
      expect(report.findings.find((item: any) => item.id === 'CHAIN-008').status).toBe('pass');
      expect(report.findings.find((item: any) => item.id === 'CHAIN-009').status).toBe('pass');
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
      expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });

      const alias = await runCli(['chain-check', '--network', 'eip155:2366', '--rpc', rpcUrl]);
      expect(alias.exitCode).toBe(0);
      expect(alias.stdout).toContain('eip155:2366 · mainnet · 配置 chainId 2366');
    });
  });

  test('exits 1 on chain id mismatch and reports the failing CHAIN rule', async () => {
    await withMockRpcServer({ chainId: { kind: 'result', value: '0x1' } }, async (rpcUrl) => {
      const human = await runCli(['chain-check', '--rpc', rpcUrl]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain('FAIL — 8 pass / 0 warn / 1 fail');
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
      expect(report.summary).toEqual({ pass: 8, warn: 1, fail: 0, total: 9, verdict: 'pass' });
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

  test('CLI human/JSON output includes asset code and EIP-1967 proxy fields', async () => {
    await withMockRpcServer(
      { implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) } },
      async (rpcUrl) => {
        const human = await runCli(['chain-check', '--rpc', rpcUrl]);
        expect(human.exitCode).toBe(0);
        expect(human.stdout).toContain('PASS — 9 pass / 0 warn / 0 fail');
        expect(human.stdout).toContain('资产代码  : 有合约代码');
        expect(human.stdout).toContain(
          `EIP-1967  : 代理 → implementation=${MOCK_IMPLEMENTATION}（有代码（${
            (MOCK_IMPLEMENTATION_CODE.length - 2) / 2
          } 字节））`,
        );
        expect(human.stdout).toContain('eth_getCode ×2 + eth_getStorageAt ×1（HTTP 200）');
        expect(human.stdout).toContain('[PASS] CHAIN-009');

        const json = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'json']);
        expect(json.exitCode).toBe(0);
        const report = JSON.parse(json.stdout);
        expect(report.onChain.assetHasCode).toBe(true);
        expect(report.onChain.proxy).toEqual({
          isEip1967Proxy: true,
          implementation: MOCK_IMPLEMENTATION,
          implementationHasCode: true,
          implementationCodeBytes: (MOCK_IMPLEMENTATION_CODE.length - 2) / 2,
        });
        expect(report.rpc.contractCalls).toHaveLength(3);
        expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });
      },
    );
  });

  test('CLI exits 0 when CHAIN-009 is only a warning (eth_getStorageAt JSON-RPC error)', async () => {
    await withMockRpcServer(
      { implementationSlot: { kind: 'error', code: -32601, message: 'method not found' } },
      async (rpcUrl) => {
        const human = await runCli(['chain-check', '--rpc', rpcUrl]);
        expect(human.exitCode).toBe(0);
        expect(human.stdout).toContain('PASS — 8 pass / 1 warn / 0 fail');
        expect(human.stdout).toContain('[WARN] CHAIN-009');
        expect(human.stdout).toContain('EIP-1967  : 未检测');

        const json = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'json']);
        expect(json.exitCode).toBe(0);
        const report = JSON.parse(json.stdout);
        expect(report.summary).toEqual({ pass: 8, warn: 1, fail: 0, total: 9, verdict: 'pass' });
        expect(report.onChain.proxy.isEip1967Proxy).toBeNull();
      },
    );
  });

  test('CLI exits 1 when CHAIN-008 finds no asset code or CHAIN-009 finds no implementation code', async () => {
    await withMockRpcServer({ assetCode: { kind: 'result', value: '0x' } }, async (rpcUrl) => {
      const human = await runCli(['chain-check', '--rpc', rpcUrl]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain('FAIL — 8 pass / 0 warn / 1 fail');
      expect(human.stdout).toContain('[FAIL] CHAIN-008');
      expect(human.stdout).toContain('资产代码  : 无合约代码');
    });

    await withMockRpcServer(
      {
        implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
        implementationCode: { kind: 'result', value: '0x' },
      },
      async (rpcUrl) => {
        const json = await runCli(['chain-check', '--rpc', rpcUrl, '--format', 'json']);
        expect(json.exitCode).toBe(1);
        const report = JSON.parse(json.stdout);
        expect(report.summary).toEqual({ pass: 8, warn: 0, fail: 1, total: 9, verdict: 'fail' });
        expect(report.findings.find((item: any) => item.id === 'CHAIN-009').status).toBe('fail');
        expect(report.onChain.proxy.implementationHasCode).toBe(false);
      },
    );
  });

  test('help lists chain-check, its CHAIN rules and the read-only disclaimer', async () => {
    const help = await runCli(['chain-check', '--help']);
    expect(help.exitCode).toBe(0);
    for (const id of [
      'CHAIN-001',
      'CHAIN-002',
      'CHAIN-003',
      'CHAIN-004',
      'CHAIN-005',
      'CHAIN-006',
      'CHAIN-007',
      'CHAIN-008',
      'CHAIN-009',
    ]) {
      expect(help.stdout).toContain(id);
    }
    expect(help.stdout).toContain('READ-ONLY JSON-RPC');
    expect(help.stdout).toContain('eth_getCode');
    expect(help.stdout).toContain('eth_getStorageAt');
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
