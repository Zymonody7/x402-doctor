/**
 * Read-only on-chain verification for a configured Kite settlement asset.
 *
 * This module talks to a JSON-RPC endpoint using only the read-only methods
 * `eth_chainId`, `eth_call` (ERC-20 `name()`, `version()`, `decimals()`,
 * `symbol()` and EIP-3009/EIP-2612 `DOMAIN_SEPARATOR()`), `eth_getCode`
 * (asset / EIP-1967 implementation bytecode presence) and `eth_getStorageAt`
 * (EIP-1967 implementation slot). It never signs, never sends a transaction,
 * sends no credentials, and does not prove payment settlement or token
 * balances. Automated tests use local mocks or injected fetch only.
 *
 * Default RPC URLs come from the public `gokite-ai/kite-x402-services`
 * Express template (`templates/typescript-express/src/kite.ts`):
 *   mainnet eip155:2366 -> https://rpc.gokite.ai
 *   testnet eip155:2368 -> https://rpc-testnet.gokite.ai
 */
import { DEFAULT_CONFIG, type DoctorConfig, type KiteNetwork } from './config.ts';
import { domainSeparatorHex } from './crypto/eip712.ts';
import { keccak256Hex } from './crypto/keccak.ts';
import { DoctorOperationalError } from './errors.ts';
import { bytesToBigInt, bytesToHex, hexToBytes } from './util/hex.ts';
import { TOOL_NAME, VERSION } from './version.ts';

/** Default public Kite RPC endpoints (source: gokite-ai/kite-x402-services Express template). */
export const DEFAULT_RPC_URLS: Record<KiteNetwork, string> = {
  'eip155:2366': 'https://rpc.gokite.ai',
  'eip155:2368': 'https://rpc-testnet.gokite.ai',
};

/** `chain-check` defaults to Kite testnet (pieUSD, eip155:2368). */
export const DEFAULT_CHAIN_CHECK_NETWORK: KiteNetwork = 'eip155:2368';

/**
 * EIP-1967 implementation slot:
 *   keccak256("eip1967.proxy.implementation") - 1 (mod 2^256)
 *   = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc
 * Pinned by a keccak256 consistency test in tests/chain-check.test.ts.
 */
export const EIP1967_IMPLEMENTATION_SLOT =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

/** Function selectors (first 4 bytes of keccak256 of the canonical signature). */
export const ERC20_CALL_SELECTORS = {
  name: '0x06fdde03',
  version: '0x54fd4d50',
  domainSeparator: '0x3644e515',
  decimals: '0x313ce567',
  symbol: '0x95d89b41',
} as const;

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const MAX_DECODED_STRING_BYTES = 1_000_000;

export type ChainFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type AbiDecodeResult<T> =
  | {
      ok: true;
      value: T;
      encoding?: 'dynamic-string' | 'bytes32-string' | 'bytes32' | 'uint256';
    }
  | { ok: false; error: string };

export type ChainRpcMethod = 'eth_chainId' | 'eth_call' | 'eth_getCode' | 'eth_getStorageAt';

export interface RpcCallStatus {
  method: ChainRpcMethod;
  label: string;
  selector: string | null;
  httpStatus: number | null;
  contentType: string | null;
  bodyBytesRead: number;
  bodyTruncated: boolean;
  ok: boolean;
  error: string | null;
}

export interface ChainFinding {
  id: string;
  status: 'pass' | 'warn' | 'fail';
  title: string;
  message: string;
  evidence: Record<string, unknown>;
}

export interface ChainSummary {
  pass: number;
  warn: number;
  fail: number;
  total: number;
  verdict: 'pass' | 'fail';
}

export interface ChainProxySummary {
  /** true: non-zero EIP-1967 implementation slot; false: zero slot; null: not determined. */
  isEip1967Proxy: boolean | null;
  /** Lowercase 0x-prefixed 20-byte implementation address when the slot is non-zero. */
  implementation: string | null;
  /** Whether eth_getCode(implementation) returned non-empty bytecode. */
  implementationHasCode: boolean | null;
  implementationCodeBytes: number | null;
}

export interface ChainOnChainSummary {
  chainId: number | null;
  chainIdHex: string | null;
  name: string | null;
  version: string | null;
  decimals: number | null;
  symbol: string | null;
  domainSeparator: string | null;
  expectedDomainSeparator: string;
  assetHasCode: boolean | null;
  assetCodeBytes: number | null;
  /**
   * Keccak-256 of the full `eth_getCode(asset)` bytecode (lowercase 0x hex),
   * computed locally; null when no bytecode was returned / the call failed.
   * Only the hash is surfaced — the full bytecode never enters the report.
   */
  assetCodeHash: string | null;
  proxy: ChainProxySummary;
}

export interface CrossCheckRpcSummary {
  rpcUrl: string;
  /** true when the single-RPC check completed without an operational error and had 0 failed findings. */
  ok: boolean;
  chainId: number | null;
  name: string | null;
  version: string | null;
  decimals: number | null;
  symbol: string | null;
  domainSeparator: string | null;
  assetHasCode: boolean | null;
  assetCodeBytes: number | null;
  assetCodeHash: string | null;
  proxy: ChainProxySummary;
  summary: ChainSummary;
  /**
   * Present whenever ok is false: the transport/operational error message, or
   * a short description of the failed single-RPC findings. Absent when ok.
   */
  error?: string;
}

export interface CrossCheckDiscrepancy {
  field: string;
  values: Array<{ rpcUrl: string; value: unknown }>;
}

export interface ChainCrossCheck {
  rpcCount: number;
  rpcs: CrossCheckRpcSummary[];
  comparedFields: string[];
  discrepancies: CrossCheckDiscrepancy[];
  verdict: 'pass' | 'fail';
}

export interface ChainCheckReport {
  reportVersion: 1;
  tool: {
    name: string;
    version: string;
  };
  target: {
    network: KiteNetwork;
    label: 'mainnet' | 'testnet';
    chainId: number;
    rpcUrl: string;
    asset: string;
  };
  scope: {
    liveReadOnly: true;
    mutationsPerformed: false;
    onChainSettlementVerified: false;
    transactionsBroadcast: false;
  };
  rpc: {
    chainId: RpcCallStatus;
    tokenCalls: RpcCallStatus[];
    contractCalls: RpcCallStatus[];
  };
  onChain: ChainOnChainSummary;
  /** Present only when two or more RPC URLs were given; null for a single-RPC check. */
  crossCheck: ChainCrossCheck | null;
  findings: ChainFinding[];
  notEvaluated: Array<{ id: string; reason: string }>;
  summary: ChainSummary;
}

export interface ChainCheckOptions {
  /** Network alias (`testnet`/`mainnet`) or CAIP-2 id; defaults to testnet (`eip155:2368`). */
  network?: string;
  /** JSON-RPC URL override; defaults to DEFAULT_RPC_URLS[network]. */
  rpcUrl?: string;
  /**
   * One or more JSON-RPC URLs. When two or more are supplied the first is the
   * primary RPC (drives target/rpc/onChain/findings CHAIN-001..009) and every
   * URL runs the same read-only checks; CHAIN-010 cross-checks their results.
   * Takes precedence over `rpcUrl`.
   */
  rpcUrls?: string[];
  timeoutMs?: number;
  maxBodyBytes?: number;
  config?: DoctorConfig;
  fetchImpl?: ChainFetchLike;
}

type RpcOutcome =
  | { kind: 'ok'; result: unknown }
  | { kind: 'http-error'; httpStatus: number }
  | { kind: 'truncated' }
  | { kind: 'invalid-json' }
  | { kind: 'invalid-json-rpc'; message: string }
  | { kind: 'json-rpc-error'; code: number | string | null; message: string };

interface EthCallOutcome {
  status: RpcCallStatus;
  outcome: RpcOutcome;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'request timed out';
    return error.message;
  }
  return String(error);
}

function truncateText(value: string, max = 140): string {
  return value.length > max ? `${value.slice(0, max)}...(truncated)` : value;
}

/** Resolve a CLI/library network argument to a supported Kite CAIP-2 network. */
export function resolveChainCheckNetwork(value: string | undefined): KiteNetwork {
  if (value === undefined) return DEFAULT_CHAIN_CHECK_NETWORK;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'testnet' || normalized === '2368' || normalized === 'eip155:2368') {
    return 'eip155:2368';
  }
  if (normalized === 'mainnet' || normalized === '2366' || normalized === 'eip155:2366') {
    return 'eip155:2366';
  }
  throw new DoctorOperationalError(
    'INVALID_NETWORK',
    `unsupported network "${value}" (expected testnet/eip155:2368 or mainnet/eip155:2366)`,
  );
}

/** Validate an RPC URL (http/https only). Keeps path/query intact for provider keys. */
export function resolveRpcUrl(input: string): string {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DoctorOperationalError('INVALID_RPC_URL', `invalid RPC URL: ${String(input)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DoctorOperationalError(
      'INVALID_RPC_URL',
      `RPC URL must use http or https: ${String(input)}`,
    );
  }
  if (parsed.hostname === '') {
    throw new DoctorOperationalError('INVALID_RPC_URL', `RPC URL is missing a host: ${String(input)}`);
  }
  return trimmed;
}

function validateAbiHex(
  data: string,
): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
  if (typeof data !== 'string') {
    return { ok: false, error: 'ABI 返回数据不是字符串' };
  }
  if (!data.startsWith('0x')) {
    return { ok: false, error: 'ABI 返回数据缺少 0x 前缀' };
  }
  if (!/^0x[0-9a-fA-F]*$/.test(data)) {
    return { ok: false, error: 'ABI 返回数据包含非十六进制字符' };
  }
  if (data.length % 2 !== 0) {
    return { ok: false, error: 'ABI 返回数据十六进制长度为奇数' };
  }
  if (data.length === 2) {
    return { ok: false, error: 'ABI 返回数据为空（0x）' };
  }
  return { ok: true, bytes: hexToBytes(data) };
}

function readWord(bytes: Uint8Array, offset: number): bigint {
  return bytesToBigInt(bytes.subarray(offset, offset + 32));
}

function decodeBytes32Utf8(bytes: Uint8Array): AbiDecodeResult<string> {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  if (end === 0) {
    return { ok: false, error: 'ABI bytes32 字符串为空（全零）' };
  }
  try {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
    return { ok: true, value, encoding: 'bytes32-string' };
  } catch {
    return { ok: false, error: 'ABI bytes32 字符串不是合法 UTF-8' };
  }
}

/**
 * Decode an ABI-encoded `string` return value. Supports the standard dynamic
 * encoding (offset + length + padded UTF-8 bytes) and the bytes32 encoding used
 * by some older tokens (32 bytes, right-padded with zeros).
 */
export function decodeAbiString(data: string): AbiDecodeResult<string> {
  const checked = validateAbiHex(data);
  if (!checked.ok) return checked;
  const bytes = checked.bytes;

  if (bytes.length === 32) {
    return decodeBytes32Utf8(bytes);
  }
  if (bytes.length < 64) {
    return {
      ok: false,
      error: `ABI 字符串返回数据过短（${bytes.length} 字节，至少需要 64 字节）`,
    };
  }

  const offsetBig = readWord(bytes, 0);
  if (offsetBig < 32n || offsetBig % 32n !== 0n || offsetBig + 32n > BigInt(bytes.length)) {
    return {
      ok: false,
      error: `ABI 字符串偏移非法（offset=${offsetBig.toString()}，数据 ${bytes.length} 字节）`,
    };
  }
  const offset = Number(offsetBig);
  const lengthBig = readWord(bytes, offset);
  const available = bytes.length - offset - 32;
  if (lengthBig > BigInt(available) || lengthBig > BigInt(MAX_DECODED_STRING_BYTES)) {
    return {
      ok: false,
      error: `ABI 字符串长度非法（声明 ${lengthBig.toString()} 字节，可用 ${available} 字节）`,
    };
  }
  const length = Number(lengthBig);
  const paddedLength = Math.ceil(length / 32) * 32;
  if (offset + 32 + paddedLength > bytes.length) {
    return {
      ok: false,
      error: `ABI 字符串数据不足（声明 ${length} 字节，填充后超出返回数据）`,
    };
  }
  const textBytes = bytes.subarray(offset + 32, offset + 32 + length);
  try {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(textBytes);
    return { ok: true, value, encoding: 'dynamic-string' };
  } catch {
    return { ok: false, error: 'ABI 字符串不是合法 UTF-8' };
  }
}

/** Decode an ABI `bytes32` return value (exactly 32 bytes, lowercase hex). */
export function decodeAbiBytes32(data: string): AbiDecodeResult<string> {
  const checked = validateAbiHex(data);
  if (!checked.ok) return checked;
  if (checked.bytes.length !== 32) {
    return {
      ok: false,
      error: `ABI bytes32 返回值必须为 32 字节，实际 ${checked.bytes.length} 字节`,
    };
  }
  return { ok: true, value: bytesToHex(checked.bytes), encoding: 'bytes32' };
}

/** Decode an ABI `uint256` return value (exactly 32 bytes, big-endian). */
export function decodeAbiUint(data: string): AbiDecodeResult<bigint> {
  const checked = validateAbiHex(data);
  if (!checked.ok) return checked;
  if (checked.bytes.length !== 32) {
    return {
      ok: false,
      error: `ABI uint256 返回值必须为 32 字节，实际 ${checked.bytes.length} 字节`,
    };
  }
  return { ok: true, value: bytesToBigInt(checked.bytes), encoding: 'uint256' };
}

/** Parse a JSON-RPC hex quantity such as `0x940` (2368) or `0x93e` (2366). */
export function parseHexQuantity(
  value: unknown,
): { ok: true; value: number; hex: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: '返回值不是字符串' };
  }
  if (!/^0x[0-9a-fA-F]+$/.test(value)) {
    return { ok: false, error: '返回值不是合法的 0x 十六进制 quantity' };
  }
  const parsed = BigInt(value);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, error: '返回值超出安全整数范围' };
  }
  return { ok: true, value: Number(parsed), hex: value };
}

export type CodeResult =
  | { ok: true; hasCode: boolean; codeBytes: number; codePrefix: string; codePrefixTruncated: boolean }
  | { ok: false; error: string };

/**
 * Parse an `eth_getCode` result. Only the byte count and the first 32 bytes
 * (64 hex chars) are surfaced so huge contracts never bloat the report.
 */
export function parseCodeResult(value: unknown): CodeResult {
  if (typeof value !== 'string') {
    return { ok: false, error: '返回值不是字符串' };
  }
  if (!value.startsWith('0x')) {
    return { ok: false, error: '返回值缺少 0x 前缀' };
  }
  if (!/^0x[0-9a-fA-F]*$/.test(value)) {
    return { ok: false, error: '返回值包含非十六进制字符' };
  }
  if (value.length % 2 !== 0) {
    return { ok: false, error: '返回值十六进制长度为奇数' };
  }
  const codeBytes = (value.length - 2) / 2;
  if (codeBytes === 0) {
    return { ok: true, hasCode: false, codeBytes: 0, codePrefix: '0x', codePrefixTruncated: false };
  }
  const prefixHex = value.slice(0, 2 + 64);
  return {
    ok: true,
    hasCode: true,
    codeBytes,
    codePrefix: prefixHex.toLowerCase(),
    codePrefixTruncated: value.length > 2 + 64,
  };
}

export type StorageSlotResult =
  | { ok: true; isZero: boolean; address: string | null }
  | { ok: false; error: string };

/**
 * Parse an `eth_getStorageAt` result for the EIP-1967 implementation slot.
 * Expects a 32-byte word; zero means "not an EIP-1967 proxy / unset", any
 * non-zero word must be a left-padded 20-byte address (upper 12 bytes zero).
 */
export function parseEip1967ImplementationSlot(value: unknown): StorageSlotResult {
  if (typeof value !== 'string') {
    return { ok: false, error: '返回值不是字符串' };
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    return {
      ok: false,
      error: `槽值不是 32 字节 0x 十六进制（实际长度 ${value.length} 字符）`,
    };
  }
  const body = value.slice(2);
  if (/^0+$/.test(body)) {
    return { ok: true, isZero: true, address: null };
  }
  if (/[^0]/.test(body.slice(0, 24))) {
    return { ok: false, error: '槽值高 12 字节非零，不是合法的左填充地址' };
  }
  return { ok: true, isZero: false, address: `0x${body.slice(24).toLowerCase()}` };
}

async function readBodyLimited(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytesRead: number; truncated: boolean }> {
  if (!response.body) {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > maxBytes) {
      return {
        text: new TextDecoder('utf-8').decode(bytes.slice(0, maxBytes)),
        bytesRead: maxBytes,
        truncated: true,
      };
    }
    return { text, bytesRead: bytes.length, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.slice(0, remaining));
          total += remaining;
        }
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // Stream may already be closed.
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel.
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder('utf-8').decode(combined),
    bytesRead: total,
    truncated,
  };
}

function interpretJsonRpcResponse(text: string, requestId: number): RpcOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'invalid-json' };
  }
  if (!isPlainObject(parsed)) {
    return { kind: 'invalid-json-rpc', message: '响应不是 JSON 对象' };
  }
  if (parsed.jsonrpc !== '2.0') {
    return { kind: 'invalid-json-rpc', message: 'jsonrpc 字段不是 "2.0"' };
  }
  if (parsed.id !== requestId) {
    return {
      kind: 'invalid-json-rpc',
      message: `响应 id（${String(parsed.id)}）与请求 id（${requestId}）不一致`,
    };
  }
  if (parsed.error !== undefined && parsed.error !== null) {
    const error = parsed.error;
    if (isPlainObject(error)) {
      const code =
        typeof error.code === 'number' || typeof error.code === 'string' ? error.code : null;
      const message =
        typeof error.message === 'string'
          ? error.message
          : truncateText(JSON.stringify(error), 200);
      return { kind: 'json-rpc-error', code, message };
    }
    return { kind: 'json-rpc-error', code: null, message: String(error) };
  }
  if (!('result' in parsed)) {
    return { kind: 'invalid-json-rpc', message: '响应缺少 result 字段' };
  }
  return { kind: 'ok', result: parsed.result };
}

function describeOutcome(outcome: RpcOutcome): string {
  switch (outcome.kind) {
    case 'ok':
      return 'ok';
    case 'http-error':
      return `HTTP ${outcome.httpStatus}`;
    case 'truncated':
      return '响应 body 被截断';
    case 'invalid-json':
      return '响应体不是合法 JSON';
    case 'invalid-json-rpc':
      return `响应不是合法 JSON-RPC 2.0（${outcome.message}）`;
    case 'json-rpc-error':
      return `JSON-RPC error ${outcome.code ?? '—'}：${outcome.message}`;
  }
}

async function performRpcCall(args: {
  url: string;
  id: number;
  method: ChainRpcMethod;
  label: string;
  selector: string | null;
  params: unknown[];
  timeoutMs: number;
  maxBodyBytes: number;
  fetchImpl: ChainFetchLike;
}): Promise<EthCallOutcome> {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: args.id,
    method: args.method,
    params: args.params,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), args.timeoutMs);
  let response: Response;
  let body: { text: string; bytesRead: number; truncated: boolean };
  try {
    try {
      response = await args.fetchImpl(args.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: payload,
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (error) {
      throw new DoctorOperationalError(
        'FETCH_FAILED',
        `RPC ${args.label} request to ${args.url} failed: ${errorMessage(error)}`,
      );
    }
    try {
      body = await readBodyLimited(response, args.maxBodyBytes);
    } catch (error) {
      throw new DoctorOperationalError(
        'FETCH_FAILED',
        `reading RPC ${args.label} response from ${args.url} failed: ${errorMessage(error)}`,
      );
    }
  } finally {
    clearTimeout(timer);
  }

  let outcome: RpcOutcome;
  if (response.status !== 200) {
    outcome = { kind: 'http-error', httpStatus: response.status };
  } else if (body.truncated) {
    outcome = { kind: 'truncated' };
  } else {
    outcome = interpretJsonRpcResponse(body.text, args.id);
  }

  const status: RpcCallStatus = {
    method: args.method,
    label: args.label,
    selector: args.selector,
    httpStatus: response.status,
    contentType: response.headers.get('content-type'),
    bodyBytesRead: body.bytesRead,
    bodyTruncated: body.truncated,
    ok: outcome.kind === 'ok',
    error: outcome.kind === 'ok' ? null : describeOutcome(outcome),
  };
  return { status, outcome };
}

function callDataOrError(outcome: RpcOutcome): { ok: true; data: string } | { ok: false; error: string } {
  if (outcome.kind !== 'ok') {
    return { ok: false, error: describeOutcome(outcome) };
  }
  if (typeof outcome.result !== 'string') {
    return { ok: false, error: 'eth_call 的 result 不是 0x 十六进制字符串' };
  }
  return { ok: true, data: outcome.result };
}

function summarizeFindings(findings: ChainFinding[]): ChainSummary {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const finding of findings) {
    if (finding.status === 'pass') pass += 1;
    else if (finding.status === 'warn') warn += 1;
    else fail += 1;
  }
  return {
    pass,
    warn,
    fail,
    total: findings.length,
    verdict: fail > 0 ? 'fail' : 'pass',
  };
}

function finding(
  id: string,
  status: ChainFinding['status'],
  title: string,
  message: string,
  evidence: Record<string, unknown>,
): ChainFinding {
  return { id, status, title, message, evidence };
}

const COMPARE_FIELD_ORDER = [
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
] as const;

function compareFieldValue(rpc: CrossCheckRpcSummary, field: string): unknown {
  switch (field) {
    case 'chainId':
      return rpc.chainId;
    case 'name':
      return rpc.name;
    case 'version':
      return rpc.version;
    case 'decimals':
      return rpc.decimals;
    case 'symbol':
      return rpc.symbol;
    case 'domainSeparator':
      return rpc.domainSeparator;
    case 'assetHasCode':
      return rpc.assetHasCode;
    case 'assetCodeHash':
      return rpc.assetCodeHash;
    case 'proxy.isEip1967Proxy':
      return rpc.proxy.isEip1967Proxy;
    case 'proxy.implementation':
      return rpc.proxy.implementation;
    default:
      return null;
  }
}

function normalizeCompareValue(field: string, value: unknown): string {
  if (
    typeof value === 'string' &&
    (field === 'domainSeparator' || field === 'assetCodeHash' || field === 'proxy.implementation')
  ) {
    return value.toLowerCase();
  }
  return JSON.stringify(value ?? null);
}

/**
 * Compare the per-RPC summaries collected from two or more RPC endpoints.
 *
 * - Only RPCs that returned a valid `eth_chainId` (chainId !== null) take part
 *   in field comparison; RPCs that failed earlier (transport error, HTTP
 *   non-200, malformed eth_chainId) make the verdict `fail` on their own.
 * - `version` is optional on ERC-20 contracts, so it is compared only when at
 *   least two RPCs returned a non-null version (null versions are ignored).
 * - Hex values (domainSeparator, assetCodeHash, proxy.implementation) are
 *   compared case-insensitively.
 * - Any RPC with ok=false (operational error or any failed single-RPC check)
 *   makes the verdict `fail` (consistency cannot be confirmed).
 */
export function evaluateCrossCheck(rpcs: CrossCheckRpcSummary[]): {
  comparedFields: string[];
  discrepancies: CrossCheckDiscrepancy[];
  verdict: 'pass' | 'fail';
} {
  const participants = rpcs.filter((rpc) => rpc.chainId !== null);
  const comparedFields: string[] = [];
  const discrepancies: CrossCheckDiscrepancy[] = [];

  if (participants.length >= 2) {
    for (const field of COMPARE_FIELD_ORDER) {
      let entries: Array<{ rpcUrl: string; value: unknown }>;
      if (field === 'version') {
        entries = participants
          .filter((rpc) => rpc.version !== null)
          .map((rpc) => ({ rpcUrl: rpc.rpcUrl, value: rpc.version }));
        if (entries.length < 2) continue;
      } else {
        entries = participants.map((rpc) => ({
          rpcUrl: rpc.rpcUrl,
          value: compareFieldValue(rpc, field),
        }));
      }
      comparedFields.push(field);
      const distinct = new Set(entries.map((entry) => normalizeCompareValue(field, entry.value)));
      if (distinct.size > 1) {
        discrepancies.push({ field, values: entries });
      }
    }
  }

  const anyFailed = rpcs.some((rpc) => !rpc.ok);
  return {
    comparedFields,
    discrepancies,
    verdict: discrepancies.length === 0 && !anyFailed ? 'pass' : 'fail',
  };
}

function summarizeRpcForCrossCheck(
  rpcUrl: string,
  result: { report: ChainCheckReport } | { error: string },
): CrossCheckRpcSummary {
  if ('error' in result) {
    return {
      rpcUrl,
      ok: false,
      chainId: null,
      name: null,
      version: null,
      decimals: null,
      symbol: null,
      domainSeparator: null,
      assetHasCode: null,
      assetCodeBytes: null,
      assetCodeHash: null,
      proxy: {
        isEip1967Proxy: null,
        implementation: null,
        implementationHasCode: null,
        implementationCodeBytes: null,
      },
      summary: { pass: 0, warn: 0, fail: 0, total: 0, verdict: 'fail' },
      error: result.error,
    };
  }
  const { report } = result;
  const chain = report.onChain;
  const failedIds = report.findings.filter((item) => item.status === 'fail').map((item) => item.id);
  const ok = report.summary.fail === 0;
  const summary: CrossCheckRpcSummary = {
    rpcUrl,
    ok,
    chainId: chain.chainId,
    name: chain.name,
    version: chain.version,
    decimals: chain.decimals,
    symbol: chain.symbol,
    domainSeparator: chain.domainSeparator,
    assetHasCode: chain.assetHasCode,
    assetCodeBytes: chain.assetCodeBytes,
    assetCodeHash: chain.assetCodeHash,
    proxy: { ...chain.proxy },
    summary: { ...report.summary },
  };
  if (!ok) {
    summary.error = `单 RPC 核验未通过：${failedIds.join(', ')}（${report.summary.fail} fail）`;
  }
  return summary;
}

const CHAIN_010_TITLE = '多 RPC 交叉验证：各 RPC 返回的只读链上结果一致';
const CHAIN_010_NOT_EVALUATED_REASON = '仅提供一个 RPC，未执行交叉验证';

/**
 * Perform read-only JSON-RPC verification of a configured Kite chain/asset.
 *
 * With one RPC URL (the default) this behaves exactly as before: a single
 * report (`crossCheck: null`) with CHAIN-001..CHAIN-009 and CHAIN-010 listed
 * in `notEvaluated`. With two or more URLs (`rpcUrls`, or repeated `--rpc` on
 * the CLI), each URL runs the full CHAIN-001..CHAIN-009 check sequentially;
 * the first URL is the primary RPC for `target`/`rpc`/`onChain` and
 * CHAIN-001..009, and CHAIN-010 compares the per-RPC summaries.
 *
 * Transport failures on the primary RPC still throw
 * `DoctorOperationalError(FETCH_FAILED)`. Transport failures on secondary
 * RPCs are captured in `crossCheck.rpcs[].error` and fail CHAIN-010 instead of
 * aborting. A reachable RPC that returns HTTP non-200, malformed JSON/JSON-RPC,
 * or chain IDs/token values that disagree with the configuration produces a
 * report whose summary verdict is `fail`.
 */
export async function checkChain(options: ChainCheckOptions = {}): Promise<ChainCheckReport> {
  const config = options.config ?? DEFAULT_CONFIG;
  const fetchImpl: ChainFetchLike = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw new DoctorOperationalError('INVALID_OPTIONS', 'timeoutMs must be a positive number');
  }
  if (!Number.isFinite(maxBodyBytes) || maxBodyBytes < 1 || !Number.isInteger(maxBodyBytes)) {
    throw new DoctorOperationalError('INVALID_OPTIONS', 'maxBodyBytes must be a positive integer');
  }

  const network = resolveChainCheckNetwork(options.network);
  const chainConfig = config.chains[network];
  if (!chainConfig) {
    throw new DoctorOperationalError('INVALID_OPTIONS', `config has no entry for network ${network}`);
  }

  if (options.rpcUrls !== undefined && options.rpcUrls.length === 0) {
    throw new DoctorOperationalError('INVALID_OPTIONS', 'rpcUrls must contain at least one RPC URL');
  }
  const rawRpcUrls =
    options.rpcUrls !== undefined
      ? options.rpcUrls
      : [options.rpcUrl ?? DEFAULT_RPC_URLS[network]];
  // Validate every URL up front so a bad secondary URL is a usage error (exit 2)
  // before any network request is made.
  const rpcUrlList = rawRpcUrls.map((url) => resolveRpcUrl(url));

  let expectedDomainSeparator: string;
  try {
    expectedDomainSeparator = domainSeparatorHex({
      name: chainConfig.eip712.name,
      version: chainConfig.eip712.version,
      chainId: chainConfig.chainId,
      verifyingContract: chainConfig.asset,
    });
  } catch (error) {
    throw new DoctorOperationalError(
      'INVALID_OPTIONS',
      `could not compute expected EIP-712 domain separator from config: ${errorMessage(error)}`,
    );
  }

  const singleArgs = {
    network,
    chainConfig,
    expectedDomainSeparator,
    timeoutMs,
    maxBodyBytes,
    fetchImpl,
  };

  // Primary RPC: transport failures propagate as DoctorOperationalError (exit 2).
  const primaryReport = await runSingleRpcCheck({ ...singleArgs, rpcUrl: rpcUrlList[0] });

  if (rpcUrlList.length === 1) {
    return {
      ...primaryReport,
      crossCheck: null,
      notEvaluated: [
        ...primaryReport.notEvaluated,
        { id: 'CHAIN-010', reason: CHAIN_010_NOT_EVALUATED_REASON },
      ],
    };
  }

  // Secondary RPCs run sequentially in argument order; their transport errors
  // are captured in the report instead of aborting the whole check.
  const summaries: CrossCheckRpcSummary[] = [
    summarizeRpcForCrossCheck(rpcUrlList[0], { report: primaryReport }),
  ];
  for (let index = 1; index < rpcUrlList.length; index += 1) {
    const rpcUrl = rpcUrlList[index];
    try {
      const report = await runSingleRpcCheck({ ...singleArgs, rpcUrl });
      summaries.push(summarizeRpcForCrossCheck(rpcUrl, { report }));
    } catch (error) {
      if (error instanceof DoctorOperationalError) {
        summaries.push(
          summarizeRpcForCrossCheck(rpcUrl, { error: `${error.code}: ${error.message}` }),
        );
        continue;
      }
      throw error;
    }
  }

  const evaluated = evaluateCrossCheck(summaries);
  const crossCheck: ChainCrossCheck = {
    rpcCount: rpcUrlList.length,
    rpcs: summaries,
    comparedFields: evaluated.comparedFields,
    discrepancies: evaluated.discrepancies,
    verdict: evaluated.verdict,
  };

  const failedRpcs = summaries
    .filter((rpc) => !rpc.ok)
    .map((rpc) => ({ rpcUrl: rpc.rpcUrl, error: rpc.error ?? '未知错误' }));

  const crossFindingEvidence: Record<string, unknown> = {
    rpcCount: rpcUrlList.length,
    comparedFields: evaluated.comparedFields,
    discrepancies: evaluated.discrepancies,
    failedRpcs,
  };

  let crossFinding: ChainFinding;
  if (crossCheck.verdict === 'pass') {
    crossFinding = finding(
      'CHAIN-010',
      'pass',
      CHAIN_010_TITLE,
      `跨 ${rpcUrlList.length} 个 RPC 交叉验证通过：${evaluated.comparedFields.length} 个字段（${evaluated.comparedFields.join('、')}）在所有 RPC 间一致`,
      crossFindingEvidence,
    );
  } else {
    const reasons: string[] = [];
    if (evaluated.discrepancies.length > 0) {
      reasons.push(
        `${evaluated.discrepancies.length} 个字段不一致（${evaluated.discrepancies
          .map((item) => item.field)
          .join('、')}）`,
      );
    }
    if (failedRpcs.length > 0) {
      reasons.push(
        `${failedRpcs.length} 个 RPC 未通过单 RPC 核验（${failedRpcs
          .map((item) => `${item.rpcUrl}：${item.error}`)
          .join('；')}），无法确认一致性`,
      );
    }
    crossFinding = finding(
      'CHAIN-010',
      'fail',
      CHAIN_010_TITLE,
      `多 RPC 交叉验证失败：${reasons.join('；')}`,
      crossFindingEvidence,
    );
  }

  const findings = [...primaryReport.findings, crossFinding];
  return {
    ...primaryReport,
    crossCheck,
    findings,
    summary: summarizeFindings(findings),
  };
}

interface SingleRpcCheckArgs {
  network: KiteNetwork;
  chainConfig: DoctorConfig['chains'][KiteNetwork];
  rpcUrl: string;
  expectedDomainSeparator: string;
  timeoutMs: number;
  maxBodyBytes: number;
  fetchImpl: ChainFetchLike;
}

/**
 * Run the complete read-only CHAIN-001..CHAIN-009 check against ONE RPC URL.
 * Shared by the single-RPC path and by every RPC of a multi-RPC cross-check.
 */
async function runSingleRpcCheck(args: SingleRpcCheckArgs): Promise<ChainCheckReport> {
  const {
    network,
    chainConfig,
    rpcUrl,
    expectedDomainSeparator,
    timeoutMs,
    maxBodyBytes,
    fetchImpl,
  } = args;

  const onChain: ChainOnChainSummary = {
    chainId: null,
    chainIdHex: null,
    name: null,
    version: null,
    decimals: null,
    symbol: null,
    domainSeparator: null,
    expectedDomainSeparator,
    assetHasCode: null,
    assetCodeBytes: null,
    assetCodeHash: null,
    proxy: {
      isEip1967Proxy: null,
      implementation: null,
      implementationHasCode: null,
      implementationCodeBytes: null,
    },
  };
  const findings: ChainFinding[] = [];
  const notEvaluated: Array<{ id: string; reason: string }> = [];
  const tokenCalls: RpcCallStatus[] = [];
  const contractCalls: RpcCallStatus[] = [];
  let requestId = 1;

  // Shared read-only JSON-RPC helper: same fetch/timeout/body-limit/JSON-RPC
  // envelope handling for eth_chainId, eth_call, eth_getCode and eth_getStorageAt.
  const callRpc = (
    method: ChainRpcMethod,
    label: string,
    selector: string | null,
    params: unknown[],
  ): Promise<EthCallOutcome> => {
    const pending = performRpcCall({
      url: rpcUrl,
      id: requestId,
      method,
      label,
      selector,
      params,
      timeoutMs,
      maxBodyBytes,
      fetchImpl,
    });
    requestId += 1;
    return pending;
  };

  // --- eth_chainId -------------------------------------------------------
  const chainCall = await callRpc('eth_chainId', 'eth_chainId', null, []);
  const chainOutcome = chainCall.outcome;
  let chainParseError: string | null = null;
  if (chainOutcome.kind === 'ok') {
    const parsedChain = parseHexQuantity(chainOutcome.result);
    if (parsedChain.ok) {
      onChain.chainId = parsedChain.value;
      onChain.chainIdHex = parsedChain.hex;
    } else {
      chainParseError = parsedChain.error;
      chainCall.status.ok = false;
      chainCall.status.error = `eth_chainId ${parsedChain.error}`;
    }
  }

  const chainEvidenceBase = {
    method: 'eth_chainId',
    httpStatus: chainCall.status.httpStatus,
    contentType: chainCall.status.contentType,
    bodyBytesRead: chainCall.status.bodyBytesRead,
    bodyTruncated: chainCall.status.bodyTruncated,
    errorKind: chainOutcome.kind,
  };

  if (onChain.chainId !== null && onChain.chainIdHex !== null) {
    findings.push(
      finding(
        'CHAIN-001',
        'pass',
        'RPC 可达且 eth_chainId 返回合法 JSON-RPC 结果',
        `JSON-RPC eth_chainId 返回合法结果（chainId ${onChain.chainId}，${onChain.chainIdHex}）`,
        { ...chainEvidenceBase, result: onChain.chainIdHex, chainId: onChain.chainId },
      ),
    );
  } else {
    let message: string;
    let evidence: Record<string, unknown>;
    if (chainOutcome.kind === 'json-rpc-error') {
      message = `RPC eth_chainId 调用返回 JSON-RPC 错误（${describeOutcome(chainOutcome)}）`;
      evidence = {
        ...chainEvidenceBase,
        jsonRpcError: { code: chainOutcome.code, message: chainOutcome.message },
      };
    } else if (chainParseError !== null) {
      message = `eth_chainId 返回值不是合法的十六进制 quantity（${chainParseError}）`;
      evidence = {
        ...chainEvidenceBase,
        resultPrefix: truncateText(
          typeof chainOutcome.result === 'string' ? chainOutcome.result : String(chainOutcome.result),
          100,
        ),
      };
    } else {
      message = `RPC 不可达或响应非法：${describeOutcome(chainOutcome)}`;
      evidence = { ...chainEvidenceBase };
    }
    findings.push(
      finding(
        'CHAIN-001',
        'fail',
        'RPC 可达且 eth_chainId 返回合法 JSON-RPC 结果',
        message,
        evidence,
      ),
    );
    for (const id of [
      'CHAIN-002',
      'CHAIN-003',
      'CHAIN-004',
      'CHAIN-005',
      'CHAIN-006',
      'CHAIN-007',
      'CHAIN-008',
      'CHAIN-009',
    ]) {
      notEvaluated.push({ id, reason: 'eth_chainId 未返回合法结果，无法继续链上核验' });
    }
    return {
      reportVersion: 1,
      tool: { name: TOOL_NAME, version: VERSION },
      target: {
        network,
        label: chainConfig.label,
        chainId: chainConfig.chainId,
        rpcUrl,
        asset: chainConfig.asset,
      },
      scope: {
        liveReadOnly: true,
        mutationsPerformed: false,
        onChainSettlementVerified: false,
        transactionsBroadcast: false,
      },
      rpc: { chainId: chainCall.status, tokenCalls, contractCalls },
      onChain,
      crossCheck: null,
      findings,
      notEvaluated,
      summary: summarizeFindings(findings),
    };
  }

  // --- CHAIN-002: chainId matches configured value -----------------------
  if (onChain.chainId === chainConfig.chainId) {
    findings.push(
      finding(
        'CHAIN-002',
        'pass',
        'eth_chainId 与配置的 Kite 网络一致',
        `eth_chainId = ${onChain.chainId}，与配置的 ${chainConfig.chainId}（${network}）一致`,
        {
          expectedChainId: chainConfig.chainId,
          expectedHex: `0x${chainConfig.chainId.toString(16)}`,
          actualChainId: onChain.chainId,
          actualHex: onChain.chainIdHex,
        },
      ),
    );
  } else {
    findings.push(
      finding(
        'CHAIN-002',
        'fail',
        'eth_chainId 与配置的 Kite 网络一致',
        `eth_chainId = ${onChain.chainId}，与配置的 ${chainConfig.chainId}（${network}）不一致`,
        {
          expectedChainId: chainConfig.chainId,
          expectedHex: `0x${chainConfig.chainId.toString(16)}`,
          actualChainId: onChain.chainId,
          actualHex: onChain.chainIdHex,
        },
      ),
    );
  }

  // --- eth_call token metadata calls -------------------------------------
  const callSpecs = [
    { key: 'name', label: 'name()', selector: ERC20_CALL_SELECTORS.name },
    { key: 'version', label: 'version()', selector: ERC20_CALL_SELECTORS.version },
    { key: 'decimals', label: 'decimals()', selector: ERC20_CALL_SELECTORS.decimals },
    { key: 'domainSeparator', label: 'DOMAIN_SEPARATOR()', selector: ERC20_CALL_SELECTORS.domainSeparator },
    { key: 'symbol', label: 'symbol()', selector: ERC20_CALL_SELECTORS.symbol },
  ] as const;

  const calls = {} as Record<(typeof callSpecs)[number]['key'], EthCallOutcome>;
  for (const spec of callSpecs) {
    const call = await callRpc('eth_call', spec.label, spec.selector, [
      { to: chainConfig.asset, data: spec.selector },
      'latest',
    ]);
    calls[spec.key] = call;
    tokenCalls.push(call.status);
  }

  // --- CHAIN-003: name() -------------------------------------------------
  {
    const expected = chainConfig.eip712.name;
    const data = callDataOrError(calls.name.outcome);
    if (!data.ok) {
      findings.push(
        finding(
          'CHAIN-003',
          'fail',
          'token name() 与配置的 EIP-712 name 一致',
          `name() 调用失败：${data.error}`,
          {
            selector: ERC20_CALL_SELECTORS.name,
            expectedName: expected,
            errorKind: calls.name.outcome.kind,
            error: data.error,
          },
        ),
      );
    } else {
      const decoded = decodeAbiString(data.data);
      if (!decoded.ok) {
        findings.push(
          finding(
            'CHAIN-003',
            'fail',
            'token name() 与配置的 EIP-712 name 一致',
            `name() 返回数据无法解码：${decoded.error}`,
            {
              selector: ERC20_CALL_SELECTORS.name,
              expectedName: expected,
              dataPrefix: truncateText(data.data, 140),
              decodeError: decoded.error,
            },
          ),
        );
      } else {
        onChain.name = decoded.value;
        const matched = decoded.value === expected;
        findings.push(
          finding(
            'CHAIN-003',
            matched ? 'pass' : 'fail',
            'token name() 与配置的 EIP-712 name 一致',
            matched
              ? `链上 name() = "${decoded.value}"，与配置一致`
              : `链上 name() = "${decoded.value}"，与配置 "${expected}" 不一致`,
            {
              selector: ERC20_CALL_SELECTORS.name,
              expectedName: expected,
              actualName: decoded.value,
              encoding: decoded.encoding ?? null,
            },
          ),
        );
      }
    }
  }

  // --- CHAIN-004: version() ---------------------------------------------
  {
    const expected = chainConfig.eip712.version;
    const outcome = calls.version.outcome;
    const data = callDataOrError(outcome);
    if (outcome.kind === 'json-rpc-error') {
      findings.push(
        finding(
          'CHAIN-004',
          'warn',
          'token version() 与配置的 EIP-712 version 一致',
          `version() 调用返回 JSON-RPC 错误（${describeOutcome(outcome)}）；该函数并非所有 ERC-20 都实现，EIP-712 version 以 CHAIN-006 的 DOMAIN_SEPARATOR 一致性为准`,
          {
            selector: ERC20_CALL_SELECTORS.version,
            expectedVersion: expected,
            callStatus: 'json-rpc-error',
            rpcError: { code: outcome.code, message: outcome.message },
          },
        ),
      );
    } else if (!data.ok) {
      findings.push(
        finding(
          'CHAIN-004',
          'fail',
          'token version() 与配置的 EIP-712 version 一致',
          `version() 调用失败：${data.error}`,
          {
            selector: ERC20_CALL_SELECTORS.version,
            expectedVersion: expected,
            errorKind: outcome.kind,
            error: data.error,
          },
        ),
      );
    } else if (data.data.length === 2) {
      findings.push(
        finding(
          'CHAIN-004',
          'warn',
          'token version() 与配置的 EIP-712 version 一致',
          'version() 返回空数据（合约可能未实现或未暴露 version()）；EIP-712 version 以 CHAIN-006 的 DOMAIN_SEPARATOR 一致性为准',
          {
            selector: ERC20_CALL_SELECTORS.version,
            expectedVersion: expected,
            callStatus: 'empty',
            result: '0x',
          },
        ),
      );
    } else {
      const decoded = decodeAbiString(data.data);
      if (!decoded.ok) {
        findings.push(
          finding(
            'CHAIN-004',
            'fail',
            'token version() 与配置的 EIP-712 version 一致',
            `version() 返回数据无法解码：${decoded.error}`,
            {
              selector: ERC20_CALL_SELECTORS.version,
              expectedVersion: expected,
              dataPrefix: truncateText(data.data, 140),
              decodeError: decoded.error,
            },
          ),
        );
      } else {
        onChain.version = decoded.value;
        const matched = decoded.value === expected;
        findings.push(
          finding(
            'CHAIN-004',
            matched ? 'pass' : 'fail',
            'token version() 与配置的 EIP-712 version 一致',
            matched
              ? `链上 version() = "${decoded.value}"，与配置一致`
              : `链上 version() = "${decoded.value}"，与配置 "${expected}" 不一致`,
            {
              selector: ERC20_CALL_SELECTORS.version,
              expectedVersion: expected,
              actualVersion: decoded.value,
              encoding: decoded.encoding ?? null,
            },
          ),
        );
      }
    }
  }

  // --- CHAIN-005: decimals() --------------------------------------------
  {
    const expected = chainConfig.decimals;
    const data = callDataOrError(calls.decimals.outcome);
    if (!data.ok) {
      findings.push(
        finding(
          'CHAIN-005',
          'fail',
          'token decimals() 与配置一致',
          `decimals() 调用失败：${data.error}`,
          {
            selector: ERC20_CALL_SELECTORS.decimals,
            expectedDecimals: expected,
            errorKind: calls.decimals.outcome.kind,
            error: data.error,
          },
        ),
      );
    } else {
      const decoded = decodeAbiUint(data.data);
      if (!decoded.ok) {
        findings.push(
          finding(
            'CHAIN-005',
            'fail',
            'token decimals() 与配置一致',
            `decimals() 返回数据无法解码：${decoded.error}`,
            {
              selector: ERC20_CALL_SELECTORS.decimals,
              expectedDecimals: expected,
              dataPrefix: truncateText(data.data, 140),
              decodeError: decoded.error,
            },
          ),
        );
      } else if (decoded.value > 255n) {
        findings.push(
          finding(
            'CHAIN-005',
            'fail',
            'token decimals() 与配置一致',
            `decimals() 返回值超出 uint8 范围：${decoded.value.toString()}`,
            {
              selector: ERC20_CALL_SELECTORS.decimals,
              expectedDecimals: expected,
              actualRaw: decoded.value.toString(),
            },
          ),
        );
      } else {
        const actual = Number(decoded.value);
        onChain.decimals = actual;
        const matched = actual === expected;
        findings.push(
          finding(
            'CHAIN-005',
            matched ? 'pass' : 'fail',
            'token decimals() 与配置一致',
            matched
              ? `链上 decimals() = ${actual}，与配置一致`
              : `链上 decimals() = ${actual}，与配置 ${expected} 不一致`,
            {
              selector: ERC20_CALL_SELECTORS.decimals,
              expectedDecimals: expected,
              actualDecimals: actual,
            },
          ),
        );
      }
    }
  }

  // --- CHAIN-006: DOMAIN_SEPARATOR() ------------------------------------
  {
    const data = callDataOrError(calls.domainSeparator.outcome);
    const domain = {
      name: chainConfig.eip712.name,
      version: chainConfig.eip712.version,
      chainId: chainConfig.chainId,
      verifyingContract: chainConfig.asset,
    };
    if (!data.ok) {
      findings.push(
        finding(
          'CHAIN-006',
          'fail',
          '链上 DOMAIN_SEPARATOR() 与本地 EIP-712 计算一致',
          `DOMAIN_SEPARATOR() 调用失败：${data.error}`,
          {
            selector: ERC20_CALL_SELECTORS.domainSeparator,
            expectedDomainSeparator,
            domain,
            errorKind: calls.domainSeparator.outcome.kind,
            error: data.error,
          },
        ),
      );
    } else {
      const decoded = decodeAbiBytes32(data.data);
      if (!decoded.ok) {
        findings.push(
          finding(
            'CHAIN-006',
            'fail',
            '链上 DOMAIN_SEPARATOR() 与本地 EIP-712 计算一致',
            `DOMAIN_SEPARATOR() 返回数据无法解码：${decoded.error}`,
            {
              selector: ERC20_CALL_SELECTORS.domainSeparator,
              expectedDomainSeparator,
              domain,
              dataPrefix: truncateText(data.data, 140),
              decodeError: decoded.error,
            },
          ),
        );
      } else {
        onChain.domainSeparator = decoded.value;
        const matched = decoded.value.toLowerCase() === expectedDomainSeparator.toLowerCase();
        findings.push(
          finding(
            'CHAIN-006',
            matched ? 'pass' : 'fail',
            '链上 DOMAIN_SEPARATOR() 与本地 EIP-712 计算一致',
            matched
              ? '链上 DOMAIN_SEPARATOR() 与本地按 name/version/chainId/verifyingContract=asset 计算的值逐字节一致'
              : `链上 DOMAIN_SEPARATOR() = ${decoded.value}，与本地计算值 ${expectedDomainSeparator} 不一致`,
            {
              selector: ERC20_CALL_SELECTORS.domainSeparator,
              expectedDomainSeparator,
              actualDomainSeparator: decoded.value,
              matched,
              domain,
            },
          ),
        );
      }
    }
  }

  // --- CHAIN-007: symbol() (warning only) --------------------------------
  {
    const expected = chainConfig.symbol;
    const outcome = calls.symbol.outcome;
    const data = callDataOrError(outcome);
    if (!data.ok) {
      findings.push(
        finding(
          'CHAIN-007',
          'warn',
          'token symbol() 与配置一致（仅提示）',
          `symbol() 无法读取：${data.error}（可选核对项，仅提示）`,
          {
            selector: ERC20_CALL_SELECTORS.symbol,
            expectedSymbol: expected,
            errorKind: outcome.kind,
            error: data.error,
          },
        ),
      );
    } else if (data.data.length === 2) {
      findings.push(
        finding(
          'CHAIN-007',
          'warn',
          'token symbol() 与配置一致（仅提示）',
          'symbol() 返回空数据（可选核对项，仅提示）',
          {
            selector: ERC20_CALL_SELECTORS.symbol,
            expectedSymbol: expected,
            result: '0x',
          },
        ),
      );
    } else {
      const decoded = decodeAbiString(data.data);
      if (!decoded.ok) {
        findings.push(
          finding(
            'CHAIN-007',
            'warn',
            'token symbol() 与配置一致（仅提示）',
            `symbol() 返回数据无法解码：${decoded.error}（可选核对项，仅提示）`,
            {
              selector: ERC20_CALL_SELECTORS.symbol,
              expectedSymbol: expected,
              dataPrefix: truncateText(data.data, 140),
              decodeError: decoded.error,
            },
          ),
        );
      } else {
        onChain.symbol = decoded.value;
        const matched = decoded.value === expected;
        findings.push(
          finding(
            'CHAIN-007',
            matched ? 'pass' : 'warn',
            'token symbol() 与配置一致（仅提示）',
            matched
              ? `链上 symbol() = "${decoded.value}"，与配置一致`
              : `链上 symbol() = "${decoded.value}"，与配置 "${expected}" 不一致（仅提示）`,
            {
              selector: ERC20_CALL_SELECTORS.symbol,
              expectedSymbol: expected,
              actualSymbol: decoded.value,
              encoding: decoded.encoding ?? null,
            },
          ),
        );
      }
    }
  }


  // --- CHAIN-008: asset contract has code (eth_getCode) ------------------
  {
    const assetCodeCall = await callRpc('eth_getCode', 'eth_getCode(asset)', null, [
      chainConfig.asset,
      'latest',
    ]);
    contractCalls.push(assetCodeCall.status);
    const callOutcome = assetCodeCall.outcome;
    const baseEvidence = {
      method: 'eth_getCode',
      address: chainConfig.asset,
      blockTag: 'latest',
      httpStatus: assetCodeCall.status.httpStatus,
      bodyTruncated: assetCodeCall.status.bodyTruncated,
      errorKind: callOutcome.kind,
    };
    const title = '资产地址存在合约代码（eth_getCode）';
    if (callOutcome.kind !== 'ok') {
      findings.push(
        finding('CHAIN-008', 'fail', title, `eth_getCode 调用失败：${describeOutcome(callOutcome)}`, {
          ...baseEvidence,
          ...(callOutcome.kind === 'json-rpc-error'
            ? { rpcError: { code: callOutcome.code, message: callOutcome.message } }
            : {}),
        }),
      );
    } else {
      const parsed = parseCodeResult(callOutcome.result);
      if (!parsed.ok) {
        findings.push(
          finding('CHAIN-008', 'fail', title, `eth_getCode 返回数据格式非法：${parsed.error}`, {
            ...baseEvidence,
            resultPrefix: truncateText(
              typeof callOutcome.result === 'string'
                ? callOutcome.result
                : String(callOutcome.result),
              100,
            ),
            parseError: parsed.error,
          }),
        );
      } else if (!parsed.hasCode) {
        onChain.assetHasCode = false;
        onChain.assetCodeBytes = 0;
        findings.push(
          finding(
            'CHAIN-008',
            'fail',
            title,
            `eth_getCode 返回空数据（0x）：资产地址 ${chainConfig.asset} 上没有合约代码`,
            { ...baseEvidence, result: '0x', codeBytes: 0 },
          ),
        );
      } else {
        onChain.assetHasCode = true;
        onChain.assetCodeBytes = parsed.codeBytes;
        // Hash the complete bytecode locally with Keccak-256 so cross-RPC
        // comparison can detect bytecode differences without embedding it.
        onChain.assetCodeHash = keccak256Hex(hexToBytes(callOutcome.result as string));
        findings.push(
          finding('CHAIN-008', 'pass', title, `资产地址存在合约代码（${parsed.codeBytes} 字节）`, {
            ...baseEvidence,
            codeBytes: parsed.codeBytes,
            codePrefix: parsed.codePrefix,
            codePrefixTruncated: parsed.codePrefixTruncated,
          }),
        );
      }
    }
  }

  // --- CHAIN-009: EIP-1967 implementation slot (eth_getStorageAt) --------
  {
    const slotCall = await callRpc(
      'eth_getStorageAt',
      'eth_getStorageAt(EIP-1967 implementation)',
      null,
      [chainConfig.asset, EIP1967_IMPLEMENTATION_SLOT, 'latest'],
    );
    contractCalls.push(slotCall.status);
    const slotOutcome = slotCall.outcome;
    const baseEvidence = {
      method: 'eth_getStorageAt',
      address: chainConfig.asset,
      slot: EIP1967_IMPLEMENTATION_SLOT,
      slotLabel: 'eip1967.proxy.implementation',
      blockTag: 'latest',
      httpStatus: slotCall.status.httpStatus,
      bodyTruncated: slotCall.status.bodyTruncated,
      errorKind: slotOutcome.kind,
    };
    const title = 'EIP-1967 代理实现槽检查（eth_getStorageAt）';
    if (slotOutcome.kind !== 'ok') {
      findings.push(
        finding(
          'CHAIN-009',
          'warn',
          title,
          `eth_getStorageAt 调用失败（${describeOutcome(slotOutcome)}），无法检测是否为 EIP-1967 代理；该检查为附加项，记为警告`,
          {
            ...baseEvidence,
            error: describeOutcome(slotOutcome),
            ...(slotOutcome.kind === 'json-rpc-error'
              ? { rpcError: { code: slotOutcome.code, message: slotOutcome.message } }
              : {}),
          },
        ),
      );
    } else {
      const parsed = parseEip1967ImplementationSlot(slotOutcome.result);
      if (!parsed.ok) {
        findings.push(
          finding('CHAIN-009', 'fail', title, `EIP-1967 实现槽返回值非法：${parsed.error}`, {
            ...baseEvidence,
            resultPrefix: truncateText(
              typeof slotOutcome.result === 'string'
                ? slotOutcome.result
                : String(slotOutcome.result),
              100,
            ),
            parseError: parsed.error,
          }),
        );
      } else if (parsed.isZero) {
        onChain.proxy.isEip1967Proxy = false;
        findings.push(
          finding(
            'CHAIN-009',
            'pass',
            title,
            'EIP-1967 实现槽为零：资产合约不是 EIP-1967 代理或未设置实现槽',
            {
              ...baseEvidence,
              isEip1967Proxy: false,
              implementation: null,
              slotValue: String(slotOutcome.result).toLowerCase(),
            },
          ),
        );
      } else {
        const implementation = parsed.address as string;
        onChain.proxy.isEip1967Proxy = true;
        onChain.proxy.implementation = implementation;
        const implCodeCall = await callRpc('eth_getCode', 'eth_getCode(implementation)', null, [
          implementation,
          'latest',
        ]);
        contractCalls.push(implCodeCall.status);
        const implOutcome = implCodeCall.outcome;
        const implEvidence = {
          ...baseEvidence,
          isEip1967Proxy: true,
          implementation,
          implementationCall: {
            method: 'eth_getCode',
            label: 'eth_getCode(implementation)',
            httpStatus: implCodeCall.status.httpStatus,
            bodyTruncated: implCodeCall.status.bodyTruncated,
            errorKind: implOutcome.kind,
          },
        };
        if (implOutcome.kind !== 'ok') {
          findings.push(
            finding(
              'CHAIN-009',
              'fail',
              title,
              `EIP-1967 实现槽指向 ${implementation}，但读取其代码失败：${describeOutcome(implOutcome)}`,
              {
                ...implEvidence,
                ...(implOutcome.kind === 'json-rpc-error'
                  ? { rpcError: { code: implOutcome.code, message: implOutcome.message } }
                  : {}),
              },
            ),
          );
        } else {
          const implParsed = parseCodeResult(implOutcome.result);
          if (!implParsed.ok) {
            findings.push(
              finding(
                'CHAIN-009',
                'fail',
                title,
                `EIP-1967 实现地址 ${implementation} 的 eth_getCode 返回数据格式非法：${implParsed.error}`,
                {
                  ...implEvidence,
                  resultPrefix: truncateText(
                    typeof implOutcome.result === 'string'
                      ? implOutcome.result
                      : String(implOutcome.result),
                    100,
                  ),
                  parseError: implParsed.error,
                },
              ),
            );
          } else if (!implParsed.hasCode) {
            onChain.proxy.implementationHasCode = false;
            onChain.proxy.implementationCodeBytes = 0;
            findings.push(
              finding(
                'CHAIN-009',
                'fail',
                title,
                `EIP-1967 实现槽指向 ${implementation}，但该实现地址没有合约代码（eth_getCode 返回 0x）`,
                { ...implEvidence, implementationHasCode: false, implementationCodeBytes: 0 },
              ),
            );
          } else {
            onChain.proxy.implementationHasCode = true;
            onChain.proxy.implementationCodeBytes = implParsed.codeBytes;
            findings.push(
              finding(
                'CHAIN-009',
                'pass',
                title,
                `资产合约为 EIP-1967 代理：实现地址 ${implementation} 存在合约代码（${implParsed.codeBytes} 字节）`,
                {
                  ...implEvidence,
                  implementationHasCode: true,
                  implementationCodeBytes: implParsed.codeBytes,
                  implementationCodePrefix: implParsed.codePrefix,
                  implementationCodePrefixTruncated: implParsed.codePrefixTruncated,
                },
              ),
            );
          }
        }
      }
    }
  }

  return {
    reportVersion: 1,
    tool: { name: TOOL_NAME, version: VERSION },
    target: {
      network,
      label: chainConfig.label,
      chainId: chainConfig.chainId,
      rpcUrl,
      asset: chainConfig.asset,
    },
    scope: {
      liveReadOnly: true,
      mutationsPerformed: false,
      onChainSettlementVerified: false,
      transactionsBroadcast: false,
    },
    rpc: { chainId: chainCall.status, tokenCalls, contractCalls },
    onChain,
    crossCheck: null,
    findings,
    notEvaluated,
    summary: summarizeFindings(findings),
  };
}

export function formatChainJsonReport(report: ChainCheckReport): string {
  return JSON.stringify(report, null, 2);
}

function formatOptionalString(value: string | null): string {
  return value === null ? '—' : `"${value}"`;
}

function formatOptionalNumber(value: number | null): string {
  return value === null ? '—' : String(value);
}

function summarizeRpcCalls(report: ChainCheckReport): string {
  const chain = report.rpc.chainId;
  const parts: string[] = [
    `eth_chainId HTTP ${chain.httpStatus ?? '—'}${chain.bodyTruncated ? '（body 已截断）' : ''}${
      chain.ok ? '' : '（失败）'
    }`,
  ];
  if (report.rpc.tokenCalls.length > 0) {
    const statuses = Array.from(
      new Set(report.rpc.tokenCalls.map((call) => call.httpStatus ?? '—')),
    ).join('/');
    const truncated = report.rpc.tokenCalls.filter((call) => call.bodyTruncated).length;
    parts.push(
      `${report.rpc.tokenCalls.length} 次 eth_call（HTTP ${statuses}${truncated > 0 ? `，${truncated} 次 body 已截断` : ''}）`,
    );
  }
  if (report.rpc.contractCalls.length > 0) {
    const methodCounts = new Map<string, number>();
    for (const call of report.rpc.contractCalls) {
      methodCounts.set(call.method, (methodCounts.get(call.method) ?? 0) + 1);
    }
    const breakdown = Array.from(methodCounts.entries())
      .map(([method, count]) => `${method} ×${count}`)
      .join(' + ');
    const statuses = Array.from(
      new Set(report.rpc.contractCalls.map((call) => call.httpStatus ?? '—')),
    ).join('/');
    const truncated = report.rpc.contractCalls.filter((call) => call.bodyTruncated).length;
    parts.push(
      `${breakdown}（HTTP ${statuses}${truncated > 0 ? `，${truncated} 次 body 已截断` : ''}）`,
    );
  }
  return parts.join(' · ');
}

function formatSeparatorPrefix(value: string | null): string {
  if (value === null) return '—';
  return value.length > 12 ? `${value.slice(0, 10)}…` : value;
}

function formatCrossProxy(proxy: ChainProxySummary): string {
  if (proxy.isEip1967Proxy === true) {
    const codeNote = proxy.implementationHasCode === false ? '（无代码）' : '';
    return `代理 → impl=${proxy.implementation ?? '—'}${codeNote}`;
  }
  if (proxy.isEip1967Proxy === false) return '非 EIP-1967 代理';
  return '未检测';
}

function formatDiscrepancyValue(value: unknown): string {
  const text = JSON.stringify(value ?? null);
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}

function formatCrossCheckLines(crossCheck: ChainCrossCheck): string[] {
  const lines: string[] = [];
  const fieldsNote =
    crossCheck.comparedFields.length > 0
      ? `（${crossCheck.comparedFields.join('、')}）`
      : '（无可用字段可比较）';
  lines.push(
    `交叉验证  : ${crossCheck.verdict.toUpperCase()} — ${crossCheck.rpcCount} 个 RPC · 比对 ${crossCheck.comparedFields.length} 个字段${fieldsNote}`,
  );
  crossCheck.rpcs.forEach((rpc, index) => {
    const code = rpc.assetCodeBytes === null ? '—' : `${rpc.assetCodeBytes}B`;
    const counts = `pass ${rpc.summary.pass} / warn ${rpc.summary.warn} / fail ${rpc.summary.fail}`;
    const suffix = rpc.error ? ` · 错误=${rpc.error}` : '';
    lines.push(
      `  RPC #${index + 1}  : ${rpc.rpcUrl} · chainId=${formatOptionalNumber(
        rpc.chainId,
      )} · domain=${formatSeparatorPrefix(rpc.domainSeparator)} · code=${code} · proxy=${formatCrossProxy(
        rpc.proxy,
      )} · ${rpc.ok ? 'pass' : 'fail'}（${counts}）${suffix}`,
    );
  });
  if (crossCheck.discrepancies.length === 0) {
    lines.push('  不一致  : 无');
  } else {
    for (const item of crossCheck.discrepancies) {
      const values = item.values
        .map((entry) => `${entry.rpcUrl}=${formatDiscrepancyValue(entry.value)}`)
        .join('；');
      lines.push(`  不一致  : ${item.field} → ${values}`);
    }
  }
  return lines;
}

export function formatChainHumanReport(report: ChainCheckReport): string {
  const lines: string[] = [];
  lines.push(`${report.tool.name} v${report.tool.version} — Kite 链上只读核验`);
  lines.push('');
  lines.push(
    `网络      : ${report.target.network} · ${report.target.label} · 配置 chainId ${report.target.chainId}`,
  );
  lines.push(`RPC       : ${report.target.rpcUrl}`);
  lines.push(`资产合约  : ${report.target.asset}`);
  lines.push(`RPC 状态  : ${summarizeRpcCalls(report)}`);
  const chain = report.onChain;
  if (chain.chainId !== null) {
    lines.push(
      `链上读取  : chainId=${chain.chainId} (${chain.chainIdHex}) · name=${formatOptionalString(
        chain.name,
      )} · version=${formatOptionalString(chain.version)} · decimals=${formatOptionalNumber(
        chain.decimals,
      )} · symbol=${formatOptionalString(chain.symbol)}`,
    );
    lines.push(`            DOMAIN_SEPARATOR=${chain.domainSeparator ?? '—'}`);
    if (chain.assetHasCode === true) {
      lines.push(`资产代码  : 有合约代码（${chain.assetCodeBytes} 字节，eth_getCode）`);
    } else if (chain.assetHasCode === false) {
      lines.push('资产代码  : 无合约代码（eth_getCode 返回 0x）');
    } else {
      lines.push('资产代码  : 未检测（eth_getCode 未返回可解析结果）');
    }
    if (chain.proxy.isEip1967Proxy === true) {
      const implCode =
        chain.proxy.implementationHasCode === true
          ? `有代码（${chain.proxy.implementationCodeBytes} 字节）`
          : chain.proxy.implementationHasCode === false
            ? '无代码'
            : '代码未检测';
      lines.push(
        `EIP-1967  : 代理 → implementation=${chain.proxy.implementation ?? '—'}（${implCode}）`,
      );
    } else if (chain.proxy.isEip1967Proxy === false) {
      lines.push('EIP-1967  : 非 EIP-1967 代理（实现槽为零）');
    } else {
      lines.push('EIP-1967  : 未检测（eth_getStorageAt 调用失败或槽值无法解析）');
    }
  } else {
    lines.push('链上读取  : 不可用（eth_chainId 未返回合法结果）');
  }
  lines.push(`本地期望  : DOMAIN_SEPARATOR=${chain.expectedDomainSeparator}`);
  lines.push(
    `结论      : ${report.summary.verdict.toUpperCase()} — ${report.summary.pass} pass / ${report.summary.warn} warn / ${report.summary.fail} fail`,
  );
  if (report.crossCheck !== null) {
    lines.push(...formatCrossCheckLines(report.crossCheck));
  }
  lines.push('');
  lines.push(
    '范围说明  : 只读 JSON-RPC（eth_chainId、eth_call、eth_getCode 与 eth_getStorageAt）；不签名、不广播交易、不写入链上状态，也不证明结算。',
  );
  lines.push('');
  lines.push('检查结果');
  lines.push('--------');
  for (const item of report.findings) {
    lines.push(`[${item.status.toUpperCase()}] ${item.id}  ${item.title}`);
    lines.push(`       ${item.message}`);
    lines.push(`       证据: ${JSON.stringify(item.evidence)}`);
  }
  if (report.notEvaluated.length > 0) {
    lines.push('');
    lines.push(
      `未评估    : ${report.notEvaluated.map((entry) => `${entry.id}（${entry.reason}）`).join('；')}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
