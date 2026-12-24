import { test, expect, describe } from 'bun:test';
import { resolve } from 'node:path';
import { DEFAULT_CONFIG, type KiteNetwork } from '../src/config.ts';
import { domainSeparatorHex } from '../src/crypto/eip712.ts';
import { keccak256Hex } from '../src/crypto/keccak.ts';
import { hexToBytes } from '../src/util/hex.ts';
import { DoctorOperationalError } from '../src/errors.ts';
import {
  DEFAULT_CHAIN_CHECK_NETWORK,
  DEFAULT_RPC_URLS,
  EIP1967_IMPLEMENTATION_SLOT,
  ERC20_CALL_SELECTORS,
  checkChain,
  evaluateCrossCheck,
  formatChainHumanReport,
  formatChainJsonReport,
  type ChainCheckReport,
  type ChainFetchLike,
  type CrossCheckRpcSummary,
} from '../src/chain-check.ts';

const ROOT = resolve(import.meta.dir, '..');

// ---------------------------------------------------------------------------
// Offline fixtures (local ABI encoder + mock JSON-RPC responder)
// ---------------------------------------------------------------------------

function hexWord(value: bigint | number): string {
  return BigInt(value).toString(16).padStart(64, '0');
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function encodeAbiString(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const paddedLength = Math.ceil(bytes.length / 32) * 32;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  return `0x${hexWord(32)}${hexWord(bytes.length)}${bytesToHex(padded)}`;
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
  | { kind: 'error'; code?: number | string; message?: string }
  | { kind: 'raw'; body: string; httpStatus?: number }
  | { kind: 'http'; httpStatus: number; body?: string };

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
const MOCK_IMPLEMENTATION = '0x1234567890abcdef1234567890abcdef12345678';
const MOCK_IMPLEMENTATION_2 = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const MOCK_IMPLEMENTATION_CODE =
  '0x6080604052348015600f57600080fd5b506004361060325760003560e01c80632e1a7d4d146036575b600080fd5b';
const ZERO_WORD = `0x${'00'.repeat(32)}`;

function slotWordForAddress(address: string): string {
  return `0x${'00'.repeat(12)}${address.slice(2).toLowerCase()}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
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
    case 'raw':
      return new Response(override.body, {
        status: override.httpStatus ?? 200,
        headers: { 'content-type': 'application/json' },
      });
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
        return applyOverride(id, options.implementationSlot, ZERO_WORD);
      }
      return jsonResponse({ jsonrpc: '2.0', id, result: ZERO_WORD });
    }
    return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
  };

  const requests: Array<{ input: string; raw: any }> = [];
  const fetchImpl: ChainFetchLike = async (input, init) => {
    const raw = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ input, raw });
    return respond(raw);
  };
  return { fetchImpl, requests, respond };
}

/** Route injected fetch calls to per-URL mock RPCs; unknown URLs fail loudly. */
function routedFetch(entries: Array<{ url: string; fetchImpl: ChainFetchLike }>): ChainFetchLike {
  return async (input, init) => {
    const hit = entries.find((entry) => entry.url === input);
    if (!hit) throw new Error(`unexpected RPC URL in test: ${input}`);
    return hit.fetchImpl(input, init);
  };
}

function throwingFetch(message: string): ChainFetchLike {
  return async () => {
    throw new Error(message);
  };
}

function findingById(report: ChainCheckReport, id: string) {
  return report.findings.find((item) => item.id === id);
}

async function catchError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

// ---------------------------------------------------------------------------
// Library: multi-RPC cross-check through checkChain (injected offline fetch)
// ---------------------------------------------------------------------------

describe('checkChain multi-RPC cross-check (CHAIN-010)', () => {
  const URL_A = 'https://rpc-a.mock.invalid';
  const URL_B = 'https://rpc-b.mock.invalid';

  test('two consistent RPCs pass CHAIN-010 and report both RPCs in crossCheck', async () => {
    const a = createMockRpc();
    const b = createMockRpc();
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });

    expect(report.crossCheck).not.toBeNull();
    const cross = report.crossCheck!;
    expect(cross.rpcCount).toBe(2);
    expect(cross.verdict).toBe('pass');
    expect(cross.discrepancies).toEqual([]);
    expect(cross.rpcs.map((rpc) => rpc.rpcUrl)).toEqual([URL_A, URL_B]);
    expect(cross.comparedFields).toEqual([
      'chainId',
      'name',
      'version',
      'decimals',
      'symbol',
      'domainSeparator',
      'assetHasCode',
      'assetCodeHash',
      'proxy.isEip1967Proxy',
      'proxy.implementation',
    ]);
    for (const rpc of cross.rpcs) {
      expect(rpc.ok).toBe(true);
      expect(rpc.error).toBeUndefined();
      expect(rpc.chainId).toBe(2368);
      expect(rpc.name).toBe('pieUSD');
      expect(rpc.version).toBe('1');
      expect(rpc.decimals).toBe(18);
      expect(rpc.symbol).toBe('pieUSD');
      expect(rpc.domainSeparator).toBe(expectedDomainSeparator());
      expect(rpc.assetHasCode).toBe(true);
      expect(rpc.assetCodeBytes).toBe((MOCK_ASSET_CODE.length - 2) / 2);
      expect(rpc.assetCodeHash).toBe(keccak256Hex(hexToBytes(MOCK_ASSET_CODE)));
      expect(rpc.proxy).toEqual({
        isEip1967Proxy: false,
        implementation: null,
        implementationHasCode: null,
        implementationCodeBytes: null,
      });
      expect(rpc.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });
    }

    expect(findingById(report, 'CHAIN-010')?.status).toBe('pass');
    expect(findingById(report, 'CHAIN-010')?.message).toContain('2 个 RPC 交叉验证通过');
    expect(findingById(report, 'CHAIN-010')?.evidence).toMatchObject({
      rpcCount: 2,
      discrepancies: [],
      failedRpcs: [],
    });
    expect(report.notEvaluated).toEqual([]);
    expect(report.summary).toEqual({ pass: 10, warn: 0, fail: 0, total: 10, verdict: 'pass' });
    // Primary report fields stay anchored on the first --rpc URL.
    expect(report.target.rpcUrl).toBe(URL_A);
    expect(a.requests.length).toBe(8);
    expect(b.requests.length).toBe(8);
    // The main onChain summary carries the code hash as well as the byte count.
    expect(report.onChain.assetCodeHash).toBe(keccak256Hex(hexToBytes(MOCK_ASSET_CODE)));
  });

  test('chainId discrepancy fails CHAIN-010 and lists both values', async () => {
    const a = createMockRpc();
    const b = createMockRpc({ chainId: { kind: 'result', value: '0x1' } });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });

    const cross = report.crossCheck!;
    expect(cross.verdict).toBe('fail');
    expect(cross.discrepancies).toEqual([
      {
        field: 'chainId',
        values: [
          { rpcUrl: URL_A, value: 2368 },
          { rpcUrl: URL_B, value: 1 },
        ],
      },
    ]);
    expect(cross.rpcs[1].ok).toBe(false);
    expect(cross.rpcs[1].error).toContain('CHAIN-002');
    const finding = findingById(report, 'CHAIN-010');
    expect(finding?.status).toBe('fail');
    expect(finding?.message).toContain('chainId');
    expect(finding?.evidence.discrepancies).toEqual(cross.discrepancies);
    expect(report.summary.verdict).toBe('fail');
    expect(report.summary.total).toBe(10);
  });

  test('domainSeparator discrepancy fails CHAIN-010; case-only differences are treated as equal', async () => {
    const wrong = `0x${'22'.repeat(32)}`;
    const a = createMockRpc();
    const b = createMockRpc({ domainSeparator: { kind: 'result', value: wrong } });
    const mismatch = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    const cross = mismatch.crossCheck!;
    expect(cross.verdict).toBe('fail');
    expect(cross.discrepancies).toEqual([
      {
        field: 'domainSeparator',
        values: [
          { rpcUrl: URL_A, value: expectedDomainSeparator() },
          { rpcUrl: URL_B, value: wrong },
        ],
      },
    ]);
    expect(findingById(mismatch, 'CHAIN-010')?.status).toBe('fail');

    const expected = expectedDomainSeparator();
    const upper = `0x${expected.slice(2).toUpperCase()}`;
    const c = createMockRpc();
    const d = createMockRpc({ domainSeparator: { kind: 'result', value: upper } });
    const consistent = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: c.fetchImpl },
        { url: URL_B, fetchImpl: d.fetchImpl },
      ]),
    });
    expect(consistent.crossCheck!.verdict).toBe('pass');
    expect(consistent.crossCheck!.discrepancies).toEqual([]);
    expect(findingById(consistent, 'CHAIN-010')?.status).toBe('pass');
  });

  test('name discrepancy fails CHAIN-010 with both names as evidence', async () => {
    const a = createMockRpc();
    const b = createMockRpc({ name: { kind: 'result', value: encodeAbiString('WrongToken') } });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    expect(report.crossCheck!.discrepancies).toEqual([
      {
        field: 'name',
        values: [
          { rpcUrl: URL_A, value: 'pieUSD' },
          { rpcUrl: URL_B, value: 'WrongToken' },
        ],
      },
    ]);
    expect(findingById(report, 'CHAIN-010')?.status).toBe('fail');
    expect(findingById(report, 'CHAIN-010')?.message).toContain('name');
    // Secondary RPC's own CHAIN-003 also fails.
    expect(report.crossCheck!.rpcs[1].ok).toBe(false);
    expect(report.crossCheck!.rpcs[1].error).toContain('CHAIN-003');
  });

  test('asset bytecode difference (same presence, different code hash) fails CHAIN-010', async () => {
    // 40-byte fixtures so the 32-byte codePrefix is truncated and the full
    // bytecode never appears verbatim in the report.
    const codeA = `0x${'60'.repeat(40)}`;
    const codeB = `0x${'61'.repeat(40)}`;
    const a = createMockRpc({ assetCode: { kind: 'result', value: codeA } });
    const b = createMockRpc({ assetCode: { kind: 'result', value: codeB } });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    const hashA = keccak256Hex(hexToBytes(codeA));
    const hashB = keccak256Hex(hexToBytes(codeB));
    expect(hashA).not.toBe(hashB);
    expect(report.crossCheck!.discrepancies).toEqual([
      {
        field: 'assetCodeHash',
        values: [
          { rpcUrl: URL_A, value: hashA },
          { rpcUrl: URL_B, value: hashB },
        ],
      },
    ]);
    // Both RPCs individually pass CHAIN-008 (code exists); only the cross-check fails.
    expect(report.crossCheck!.rpcs.every((rpc) => rpc.summary.fail === 0)).toBe(true);
    expect(report.crossCheck!.rpcs.map((rpc) => rpc.assetCodeHash)).toEqual([hashA, hashB]);
    expect(report.crossCheck!.rpcs.map((rpc) => rpc.assetCodeBytes)).toEqual([40, 40]);
    expect(findingById(report, 'CHAIN-010')?.status).toBe('fail');
    expect(report.summary.fail).toBe(1);
    // Full bytecode is never embedded in the report; only lengths and hashes.
    const serialized = formatChainJsonReport(report);
    expect(serialized).not.toContain('60'.repeat(33));
    expect(serialized).not.toContain('61'.repeat(33));
    expect(serialized).toContain(hashA);
    expect(serialized).toContain(hashB);
  });

  test('proxy implementation discrepancy fails CHAIN-010 (non-proxy vs proxy)', async () => {
    const a = createMockRpc();
    const b = createMockRpc({
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
    });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    expect(report.crossCheck!.discrepancies).toEqual([
      {
        field: 'proxy.isEip1967Proxy',
        values: [
          { rpcUrl: URL_A, value: false },
          { rpcUrl: URL_B, value: true },
        ],
      },
      {
        field: 'proxy.implementation',
        values: [
          { rpcUrl: URL_A, value: null },
          { rpcUrl: URL_B, value: MOCK_IMPLEMENTATION },
        ],
      },
    ]);
    expect(report.crossCheck!.rpcs[1].proxy).toEqual({
      isEip1967Proxy: true,
      implementation: MOCK_IMPLEMENTATION,
      implementationHasCode: true,
      implementationCodeBytes: (MOCK_IMPLEMENTATION_CODE.length - 2) / 2,
    });
    expect(findingById(report, 'CHAIN-010')?.status).toBe('fail');
    expect(findingById(report, 'CHAIN-010')?.message).toContain('proxy.implementation');
  });

  test('two proxies pointing at different implementations fail CHAIN-010 on proxy.implementation', async () => {
    const a = createMockRpc({
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
    });
    const b = createMockRpc({
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION_2) },
    });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    expect(report.crossCheck!.discrepancies).toEqual([
      {
        field: 'proxy.implementation',
        values: [
          { rpcUrl: URL_A, value: MOCK_IMPLEMENTATION },
          { rpcUrl: URL_B, value: MOCK_IMPLEMENTATION_2 },
        ],
      },
    ]);
    expect(findingById(report, 'CHAIN-010')?.status).toBe('fail');
  });

  test('two consistent proxy RPCs pass CHAIN-010 with proxy fields compared', async () => {
    const slot = { kind: 'result' as const, value: slotWordForAddress(MOCK_IMPLEMENTATION) };
    const a = createMockRpc({ implementationSlot: slot });
    const b = createMockRpc({ implementationSlot: slot });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    expect(report.crossCheck!.verdict).toBe('pass');
    expect(report.crossCheck!.comparedFields).toContain('proxy.isEip1967Proxy');
    expect(report.crossCheck!.comparedFields).toContain('proxy.implementation');
    expect(report.crossCheck!.discrepancies).toEqual([]);
    expect(report.summary).toEqual({ pass: 10, warn: 0, fail: 0, total: 10, verdict: 'pass' });
  });

  test('version discrepancy is reported; version() reverts on all RPCs skip the version comparison', async () => {
    const a = createMockRpc();
    const b = createMockRpc({ version: { kind: 'result', value: encodeAbiString('2') } });
    const mismatch = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    expect(mismatch.crossCheck!.discrepancies).toEqual([
      {
        field: 'version',
        values: [
          { rpcUrl: URL_A, value: '1' },
          { rpcUrl: URL_B, value: '2' },
        ],
      },
    ]);
    expect(findingById(mismatch, 'CHAIN-010')?.status).toBe('fail');

    const revert = { kind: 'error' as const, message: 'execution reverted' };
    const c = createMockRpc({ version: revert });
    const d = createMockRpc({ version: revert });
    const consistent = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: c.fetchImpl },
        { url: URL_B, fetchImpl: d.fetchImpl },
      ]),
    });
    expect(consistent.crossCheck!.comparedFields).not.toContain('version');
    expect(consistent.crossCheck!.verdict).toBe('pass');
    expect(consistent.crossCheck!.discrepancies).toEqual([]);
    // CHAIN-004 warns on the primary only; CHAIN-010 still passes.
    expect(findingById(consistent, 'CHAIN-004')?.status).toBe('warn');
    expect(findingById(consistent, 'CHAIN-010')?.status).toBe('pass');
    expect(consistent.summary).toEqual({ pass: 9, warn: 1, fail: 0, total: 10, verdict: 'pass' });
  });

  test('decimals and symbol discrepancies fail CHAIN-010', async () => {
    const a = createMockRpc();
    const b = createMockRpc({
      decimals: { kind: 'result', value: encodeAbiUint(6) },
      symbol: { kind: 'result', value: encodeAbiString('PIE') },
    });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    expect(report.crossCheck!.discrepancies).toEqual([
      {
        field: 'decimals',
        values: [
          { rpcUrl: URL_A, value: 18 },
          { rpcUrl: URL_B, value: 6 },
        ],
      },
      {
        field: 'symbol',
        values: [
          { rpcUrl: URL_A, value: 'pieUSD' },
          { rpcUrl: URL_B, value: 'PIE' },
        ],
      },
    ]);
    expect(findingById(report, 'CHAIN-010')?.status).toBe('fail');
  });

  test('secondary RPC transport error is captured (not thrown) and fails CHAIN-010', async () => {
    const a = createMockRpc();
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: throwingFetch('connect ECONNREFUSED') },
      ]),
    });

    const cross = report.crossCheck!;
    expect(cross.verdict).toBe('fail');
    expect(cross.rpcs[1]).toMatchObject({
      rpcUrl: URL_B,
      ok: false,
      chainId: null,
      assetCodeHash: null,
      summary: { pass: 0, warn: 0, fail: 0, total: 0, verdict: 'fail' },
    });
    expect(cross.rpcs[1].error).toContain('FETCH_FAILED');
    expect(cross.rpcs[1].error).toContain('connect ECONNREFUSED');
    expect(cross.discrepancies).toEqual([]);
    expect(cross.comparedFields).toEqual([]);

    const finding = findingById(report, 'CHAIN-010');
    expect(finding?.status).toBe('fail');
    expect(finding?.message).toContain('无法确认一致性');
    expect(finding?.message).toContain(URL_B);
    expect(finding?.evidence).toMatchObject({
      rpcCount: 2,
      discrepancies: [],
      failedRpcs: [{ rpcUrl: URL_B, error: expect.stringContaining('FETCH_FAILED') }],
    });
    expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 1, total: 10, verdict: 'fail' });
  });

  test('secondary RPC JSON-RPC error or HTTP failure fails CHAIN-010 via failedRpcs', async () => {
    for (const override of [
      { kind: 'error' as const, code: -32005, message: 'limit exceeded' },
      { kind: 'http' as const, httpStatus: 503, body: 'unavailable' },
    ]) {
      const a = createMockRpc();
      const b = createMockRpc({ chainId: override });
      const report = await checkChain({
        rpcUrls: [URL_A, URL_B],
        fetchImpl: routedFetch([
          { url: URL_A, fetchImpl: a.fetchImpl },
          { url: URL_B, fetchImpl: b.fetchImpl },
        ]),
      });
      const cross = report.crossCheck!;
      expect(cross.verdict).toBe('fail');
      expect(cross.rpcs[1].ok).toBe(false);
      expect(cross.rpcs[1].chainId).toBeNull();
      expect(cross.rpcs[1].error).toContain('CHAIN-001');
      expect(cross.discrepancies).toEqual([]);
      expect(findingById(report, 'CHAIN-010')?.status).toBe('fail');
      expect(findingById(report, 'CHAIN-010')?.message).toContain('CHAIN-001');
      // Primary findings are unaffected.
      expect(findingById(report, 'CHAIN-001')?.status).toBe('pass');
      expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 1, total: 10, verdict: 'fail' });
    }
  });

  test('primary RPC transport error still throws FETCH_FAILED and does not query secondary RPCs', async () => {
    const b = createMockRpc();
    const error = await catchError(() =>
      checkChain({
        rpcUrls: [URL_A, URL_B],
        fetchImpl: routedFetch([
          { url: URL_A, fetchImpl: throwingFetch('primary unreachable') },
          { url: URL_B, fetchImpl: b.fetchImpl },
        ]),
      }),
    );
    expect(error).toBeInstanceOf(DoctorOperationalError);
    expect((error as DoctorOperationalError).code).toBe('FETCH_FAILED');
    expect((error as DoctorOperationalError).message).toContain('primary unreachable');
    expect(b.requests).toHaveLength(0);
  });

  test('three RPCs run sequentially in order and report the discrepant one', async () => {
    const URL_C = 'https://rpc-c.mock.invalid';
    const order: string[] = [];
    const make = (url: string, options: MockRpcOptions = {}) => {
      const mock = createMockRpc(options);
      return {
        url,
        fetchImpl: (async (input: string, init?: RequestInit) => {
          order.push(url);
          return mock.fetchImpl(input, init);
        }) as ChainFetchLike,
      };
    };
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B, URL_C],
      fetchImpl: routedFetch([
        make(URL_A),
        make(URL_B),
        make(URL_C, { name: { kind: 'result', value: encodeAbiString('ThirdToken') } }),
      ]),
    });
    expect(report.crossCheck!.rpcCount).toBe(3);
    expect(report.crossCheck!.rpcs.map((rpc) => rpc.rpcUrl)).toEqual([URL_A, URL_B, URL_C]);
    expect(report.crossCheck!.discrepancies).toEqual([
      {
        field: 'name',
        values: [
          { rpcUrl: URL_A, value: 'pieUSD' },
          { rpcUrl: URL_B, value: 'pieUSD' },
          { rpcUrl: URL_C, value: 'ThirdToken' },
        ],
      },
    ]);
    // All requests for URL_A happen before URL_B, which happen before URL_C.
    const firstIndexOf = (url: string) => order.indexOf(url);
    expect(firstIndexOf(URL_A)).toBe(0);
    expect(order.lastIndexOf(URL_A)).toBeLessThan(firstIndexOf(URL_B));
    expect(order.lastIndexOf(URL_B)).toBeLessThan(firstIndexOf(URL_C));
    expect(findingById(report, 'CHAIN-010')?.status).toBe('fail');
  });

  test('single rpcUrls entry and no RPC option do not trigger cross-validation', async () => {
    const mock = createMockRpc();
    const single = await checkChain({ rpcUrls: [URL_B], fetchImpl: mock.fetchImpl });
    expect(single.crossCheck).toBeNull();
    expect(findingById(single, 'CHAIN-010')).toBeUndefined();
    expect(single.notEvaluated).toEqual([
      { id: 'CHAIN-010', reason: '仅提供一个 RPC，未执行交叉验证' },
    ]);
    expect(single.target.rpcUrl).toBe(URL_B);
    expect(single.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });

    const defaultMock = createMockRpc();
    const dflt = await checkChain({ fetchImpl: defaultMock.fetchImpl });
    expect(dflt.crossCheck).toBeNull();
    expect(dflt.target.rpcUrl).toBe(DEFAULT_RPC_URLS[DEFAULT_CHAIN_CHECK_NETWORK]);
    expect(dflt.notEvaluated.map((entry) => entry.id)).toContain('CHAIN-010');
    expect(findingById(dflt, 'CHAIN-010')).toBeUndefined();
    expect(defaultMock.requests.every((req) => req.input === DEFAULT_RPC_URLS[DEFAULT_CHAIN_CHECK_NETWORK])).toBe(
      true,
    );
  });

  test('invalid secondary URL and empty rpcUrls fail before any network request', async () => {
    const mock = createMockRpc();
    const invalid = await catchError(() =>
      checkChain({ rpcUrls: [URL_A, 'ftp://rpc-b.mock.invalid'], fetchImpl: mock.fetchImpl }),
    );
    expect(invalid).toBeInstanceOf(DoctorOperationalError);
    expect((invalid as DoctorOperationalError).code).toBe('INVALID_RPC_URL');
    expect(mock.requests).toHaveLength(0);

    const empty = await catchError(() => checkChain({ rpcUrls: [], fetchImpl: mock.fetchImpl }));
    expect(empty).toBeInstanceOf(DoctorOperationalError);
    expect((empty as DoctorOperationalError).code).toBe('INVALID_OPTIONS');
    expect(mock.requests).toHaveLength(0);
  });

  test('human and JSON output include the cross-check section, discrepancies and verdict', async () => {
    const a = createMockRpc();
    const b = createMockRpc({
      name: { kind: 'result', value: encodeAbiString('WrongToken') },
      implementationSlot: { kind: 'result', value: slotWordForAddress(MOCK_IMPLEMENTATION) },
    });
    const report = await checkChain({
      rpcUrls: [URL_A, URL_B],
      fetchImpl: routedFetch([
        { url: URL_A, fetchImpl: a.fetchImpl },
        { url: URL_B, fetchImpl: b.fetchImpl },
      ]),
    });
    const human = formatChainHumanReport(report);
    expect(human).toContain('交叉验证  : FAIL — 2 个 RPC');
    expect(human).toContain(`RPC #1  : ${URL_A} · chainId=2368 · domain=${expectedDomainSeparator().slice(0, 10)}…`);
    expect(human).toContain('code=32B · proxy=非 EIP-1967 代理 · pass（pass 9 / warn 0 / fail 0）');
    expect(human).toContain(
      `RPC #2  : ${URL_B} · chainId=2368 · domain=${expectedDomainSeparator().slice(0, 10)}… · code=32B · proxy=代理 → impl=${MOCK_IMPLEMENTATION} · fail（pass 8 / warn 0 / fail 1） · 错误=`,
    );
    expect(human).toContain('不一致  : name → ');
    expect(human).toContain('"WrongToken"');
    expect(human).toContain('不一致  : proxy.isEip1967Proxy → ');
    expect(human).toContain('[FAIL] CHAIN-010');

    const parsed = JSON.parse(formatChainJsonReport(report));
    expect(parsed.crossCheck.rpcCount).toBe(2);
    expect(parsed.crossCheck.verdict).toBe('fail');
    expect(parsed.crossCheck.rpcs).toHaveLength(2);
    expect(parsed.crossCheck.discrepancies.map((item: any) => item.field)).toEqual([
      'name',
      'proxy.isEip1967Proxy',
      'proxy.implementation',
    ]);
    expect(parsed.findings.find((item: any) => item.id === 'CHAIN-010').status).toBe('fail');
    expect(parsed.notEvaluated).toEqual([]);
    expect(parsed.summary.total).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// Pure evaluator
// ---------------------------------------------------------------------------

function summaryFor(overrides: Partial<CrossCheckRpcSummary> = {}): CrossCheckRpcSummary {
  return {
    rpcUrl: 'https://rpc.mock.invalid',
    ok: true,
    chainId: 2368,
    name: 'pieUSD',
    version: '1',
    decimals: 18,
    symbol: 'pieUSD',
    domainSeparator: expectedDomainSeparator(),
    assetHasCode: true,
    assetCodeBytes: 32,
    assetCodeHash: `0x${'aa'.repeat(32)}`,
    proxy: {
      isEip1967Proxy: false,
      implementation: null,
      implementationHasCode: null,
      implementationCodeBytes: null,
    },
    summary: { pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' },
    ...overrides,
  };
}

describe('evaluateCrossCheck', () => {
  test('normalizes hex fields case-insensitively and reports cluster-level discrepancies', () => {
    const a = summaryFor({ rpcUrl: 'https://a', domainSeparator: `0x${'AB'.repeat(32)}` });
    const b = summaryFor({ rpcUrl: 'https://b', domainSeparator: `0x${'ab'.repeat(32)}` });
    const consistent = evaluateCrossCheck([a, b]);
    expect(consistent.verdict).toBe('pass');
    expect(consistent.discrepancies).toEqual([]);

    const c = summaryFor({
      rpcUrl: 'https://c',
      domainSeparator: `0x${'ab'.repeat(32)}`,
      decimals: 6,
    });
    const mismatched = evaluateCrossCheck([a, b, c]);
    expect(mismatched.verdict).toBe('fail');
    expect(mismatched.discrepancies).toEqual([
      {
        field: 'decimals',
        values: [
          { rpcUrl: 'https://a', value: 18 },
          { rpcUrl: 'https://b', value: 18 },
          { rpcUrl: 'https://c', value: 6 },
        ],
      },
    ]);
  });

  test('failed RPC or fewer than two usable RPCs yields fail without field comparisons', () => {
    const a = summaryFor({ rpcUrl: 'https://a' });
    const failed = summaryFor({
      rpcUrl: 'https://b',
      ok: false,
      chainId: null,
      summary: { pass: 0, warn: 0, fail: 0, total: 0, verdict: 'fail' },
      error: 'FETCH_FAILED: unreachable',
    });
    const result = evaluateCrossCheck([a, failed]);
    expect(result.verdict).toBe('fail');
    expect(result.comparedFields).toEqual([]);
    expect(result.discrepancies).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// CLI subprocess tests (local 127.0.0.1 Bun.serve mock JSON-RPC only)
// ---------------------------------------------------------------------------

async function runCli(
  args: string[],
  timeoutMs = 10_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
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

async function withRoutedMockRpcServers<T>(
  routes: Record<string, MockRpcOptions>,
  fn: (urls: Record<string, string>) => Promise<T>,
): Promise<T> {
  const mocks: Record<string, ReturnType<typeof createMockRpc>> = {};
  for (const [key, options] of Object.entries(routes)) {
    mocks[key] = createMockRpc(options);
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const key = new URL(request.url).pathname.replace(/^\/+/, '');
      const mock = mocks[key];
      if (!mock) return new Response('not found', { status: 404 });
      const raw = await request.json();
      return mock.respond(raw);
    },
  });
  const urls: Record<string, string> = {};
  for (const key of Object.keys(routes)) {
    urls[key] = `http://127.0.0.1:${server.port}/${key}`;
  }
  try {
    return await fn(urls);
  } finally {
    server.stop(true);
  }
}

describe('CLI chain-check with repeated --rpc', () => {
  test('two consistent local mock RPCs exit 0 and print the cross-check section (human + JSON)', async () => {
    await withRoutedMockRpcServers({ a: {}, b: {} }, async ({ a, b }) => {
      const human = await runCli(['chain-check', '--rpc', a, '--rpc', b]);
      expect(human.exitCode).toBe(0);
      expect(human.stderr).toBe('');
      expect(human.stdout).toContain('PASS — 10 pass / 0 warn / 0 fail');
      expect(human.stdout).toContain('交叉验证  : PASS — 2 个 RPC');
      expect(human.stdout).toContain(`RPC #1  : ${a} · chainId=2368`);
      expect(human.stdout).toContain(`RPC #2  : ${b} · chainId=2368`);
      expect(human.stdout).toContain('domain=0x');
      expect(human.stdout).toContain('code=32B');
      expect(human.stdout).toContain('proxy=非 EIP-1967 代理 · pass');
      expect(human.stdout).toContain('不一致  : 无');
      expect(human.stdout).toContain('[PASS] CHAIN-010');
      expect(human.stdout).not.toContain('未评估');

      const json = await runCli(['chain-check', '--rpc', a, '--rpc', b, '--format', 'json']);
      expect(json.exitCode).toBe(0);
      const report = JSON.parse(json.stdout);
      expect(report.target.rpcUrl).toBe(a);
      expect(report.crossCheck.rpcCount).toBe(2);
      expect(report.crossCheck.verdict).toBe('pass');
      expect(report.crossCheck.rpcs.map((rpc: any) => rpc.rpcUrl)).toEqual([a, b]);
      expect(report.crossCheck.discrepancies).toEqual([]);
      expect(report.crossCheck.comparedFields).toHaveLength(10);
      expect(report.crossCheck.rpcs[0].assetCodeHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(report.findings.map((item: any) => item.id)).toEqual([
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
      expect(report.summary).toEqual({ pass: 10, warn: 0, fail: 0, total: 10, verdict: 'pass' });
      expect(report.notEvaluated).toEqual([]);
    });
  });

  test('inline --rpc=<url> syntax is accepted for both occurrences', async () => {
    await withRoutedMockRpcServers({ a: {}, b: {} }, async ({ a, b }) => {
      const result = await runCli(['chain-check', `--rpc=${a}`, `--rpc=${b}`, '--format', 'json']);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.crossCheck.rpcCount).toBe(2);
      expect(report.crossCheck.rpcs.map((rpc: any) => rpc.rpcUrl)).toEqual([a, b]);
    });
  });

  test('discrepant secondary RPC exits 1 and lists field differences in human and JSON output', async () => {
    await withRoutedMockRpcServers(
      { a: {}, b: { name: { kind: 'result', value: encodeAbiString('WrongToken') } } },
      async ({ a, b }) => {
        const human = await runCli(['chain-check', '--rpc', a, '--rpc', b]);
        expect(human.exitCode).toBe(1);
        expect(human.stdout).toContain('FAIL — 9 pass / 0 warn / 1 fail');
        expect(human.stdout).toContain('交叉验证  : FAIL — 2 个 RPC');
        expect(human.stdout).toContain('不一致  : name → ');
        expect(human.stdout).toContain('"pieUSD"');
        expect(human.stdout).toContain('"WrongToken"');
        expect(human.stdout).toContain('[FAIL] CHAIN-010');

        const json = await runCli(['chain-check', '--rpc', a, '--rpc', b, '--format', 'json']);
        expect(json.exitCode).toBe(1);
        const report = JSON.parse(json.stdout);
        expect(report.crossCheck.verdict).toBe('fail');
        expect(report.crossCheck.discrepancies).toEqual([
          {
            field: 'name',
            values: [
              { rpcUrl: a, value: 'pieUSD' },
              { rpcUrl: b, value: 'WrongToken' },
            ],
          },
        ]);
        expect(report.findings.find((item: any) => item.id === 'CHAIN-010').status).toBe('fail');
        expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 1, total: 10, verdict: 'fail' });
      },
    );
  });

  test('unreachable secondary RPC exits 1 (not 2) and records the error in crossCheck', async () => {
    await withRoutedMockRpcServers({ a: {} }, async ({ a }) => {
      const deadUrl = 'http://127.0.0.1:1';
      const json = await runCli([
        'chain-check',
        '--rpc',
        a,
        '--rpc',
        deadUrl,
        '--timeout',
        '500',
        '--format',
        'json',
      ]);
      expect(json.exitCode).toBe(1);
      expect(json.stderr).toBe('');
      const report = JSON.parse(json.stdout);
      expect(report.crossCheck.verdict).toBe('fail');
      expect(report.crossCheck.rpcs[1].rpcUrl).toBe(deadUrl);
      expect(report.crossCheck.rpcs[1].ok).toBe(false);
      expect(report.crossCheck.rpcs[1].error).toContain('FETCH_FAILED');
      expect(report.findings.find((item: any) => item.id === 'CHAIN-010').status).toBe('fail');
      expect(report.summary.fail).toBe(1);

      const human = await runCli(['chain-check', '--rpc', a, '--rpc', deadUrl, '--timeout', '500']);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain(`RPC #2  : ${deadUrl} · chainId=—`);
      expect(human.stdout).toContain('错误=FETCH_FAILED');
    });
  });

  test('unreachable primary RPC still exits 2 with a FETCH_FAILED error object', async () => {
    await withRoutedMockRpcServers({ b: {} }, async ({ b }) => {
      const deadUrl = 'http://127.0.0.1:1';
      const json = await runCli([
        'chain-check',
        '--rpc',
        deadUrl,
        '--rpc',
        b,
        '--timeout',
        '500',
        '--format',
        'json',
      ]);
      expect(json.exitCode).toBe(2);
      const body = JSON.parse(json.stdout);
      expect(body.error.code).toBe('FETCH_FAILED');
      expect(body.crossCheck).toBeUndefined();
    });
  });

  test('single --rpc keeps the single-RPC report and marks CHAIN-010 notEvaluated', async () => {
    await withRoutedMockRpcServers({ a: {} }, async ({ a }) => {
      const json = await runCli(['chain-check', '--rpc', a, '--format', 'json']);
      expect(json.exitCode).toBe(0);
      const report = JSON.parse(json.stdout);
      expect(report.crossCheck).toBeNull();
      expect(report.notEvaluated).toEqual([
        { id: 'CHAIN-010', reason: '仅提供一个 RPC，未执行交叉验证' },
      ]);
      expect(report.findings).toHaveLength(9);
      expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, total: 9, verdict: 'pass' });

      const human = await runCli(['chain-check', '--rpc', a]);
      expect(human.exitCode).toBe(0);
      expect(human.stdout).not.toContain('交叉验证  :');
      expect(human.stdout).toContain('未评估    : CHAIN-010（仅提供一个 RPC，未执行交叉验证）');
    });
  });

  test('invalid secondary --rpc URL exits 2 with INVALID_RPC_URL', async () => {
    await withRoutedMockRpcServers({ a: {} }, async ({ a }) => {
      const json = await runCli(['chain-check', '--rpc', a, '--rpc', 'file:///etc/passwd', '--format', 'json']);
      expect(json.exitCode).toBe(2);
      expect(JSON.parse(json.stdout)).toMatchObject({ error: { code: 'INVALID_RPC_URL' } });
      const human = await runCli(['chain-check', '--rpc', a, '--rpc', 'not a url']);
      expect(human.exitCode).toBe(2);
      expect(human.stderr).toContain('INVALID_RPC_URL');
    });
  });

  test('chain-check help documents repeatable --rpc, CHAIN-010 and cross-check semantics', async () => {
    const help = await runCli(['chain-check', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('CHAIN-010');
    expect(help.stdout).toContain('Repeatable');
    expect(help.stdout).toContain('--rpc <url-a> --rpc <url-b>');
    expect(help.stdout).toContain('crossCheck');
    expect(help.stdout).toContain('discrepancies');
    expect(help.stdout).toContain('exits 2');
    expect(help.stdout).toContain('exit 1');
    expect(help.stdout).toContain('not an independent trust');

    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain('x402-doctor chain-check [--network <net>] [--rpc <url>]');
    expect(top.stdout).toContain('may be repeated');
    expect(top.stdout).toContain('CHAIN-010');
  });
});
