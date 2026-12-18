/**
 * Read-only on-chain verification for a configured Kite settlement asset.
 *
 * This module talks to a JSON-RPC endpoint using only `eth_chainId` and
 * `eth_call` (ERC-20 `name()`, `version()`, `decimals()`, `symbol()` and
 * EIP-3009/EIP-2612 `DOMAIN_SEPARATOR()`). It never signs, never sends a
 * transaction, sends no credentials, and does not prove payment settlement or
 * token balances. Automated tests use local mocks or injected fetch only.
 *
 * Default RPC URLs come from the public `gokite-ai/kite-x402-services`
 * Express template (`templates/typescript-express/src/kite.ts`):
 *   mainnet eip155:2366 -> https://rpc.gokite.ai
 *   testnet eip155:2368 -> https://rpc-testnet.gokite.ai
 */
import { DEFAULT_CONFIG, type DoctorConfig, type KiteNetwork } from './config.ts';
import { domainSeparatorHex } from './crypto/eip712.ts';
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

export interface RpcCallStatus {
  method: 'eth_chainId' | 'eth_call';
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

export interface ChainOnChainSummary {
  chainId: number | null;
  chainIdHex: string | null;
  name: string | null;
  version: string | null;
  decimals: number | null;
  symbol: string | null;
  domainSeparator: string | null;
  expectedDomainSeparator: string;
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
  };
  onChain: ChainOnChainSummary;
  findings: ChainFinding[];
  notEvaluated: Array<{ id: string; reason: string }>;
  summary: ChainSummary;
}

export interface ChainCheckOptions {
  /** Network alias (`testnet`/`mainnet`) or CAIP-2 id; defaults to testnet (`eip155:2368`). */
  network?: string;
  /** JSON-RPC URL override; defaults to DEFAULT_RPC_URLS[network]. */
  rpcUrl?: string;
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
  method: 'eth_chainId' | 'eth_call';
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

/**
 * Perform read-only JSON-RPC verification of a configured Kite chain/asset.
 *
 * Transport failures (fetch rejection, timeout) throw
 * `DoctorOperationalError(FETCH_FAILED)`. A reachable RPC that returns HTTP
 * non-200, malformed JSON/JSON-RPC, or chain IDs/token values that disagree
 * with the configuration produces a report whose summary verdict is `fail`.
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
  const rpcUrl = resolveRpcUrl(options.rpcUrl ?? DEFAULT_RPC_URLS[network]);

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

  const onChain: ChainOnChainSummary = {
    chainId: null,
    chainIdHex: null,
    name: null,
    version: null,
    decimals: null,
    symbol: null,
    domainSeparator: null,
    expectedDomainSeparator,
  };
  const findings: ChainFinding[] = [];
  const notEvaluated: Array<{ id: string; reason: string }> = [];
  const tokenCalls: RpcCallStatus[] = [];
  let requestId = 1;

  // --- eth_chainId -------------------------------------------------------
  const chainCall = await performRpcCall({
    url: rpcUrl,
    id: requestId,
    method: 'eth_chainId',
    label: 'eth_chainId',
    selector: null,
    params: [],
    timeoutMs,
    maxBodyBytes,
    fetchImpl,
  });
  requestId += 1;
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
    for (const id of ['CHAIN-002', 'CHAIN-003', 'CHAIN-004', 'CHAIN-005', 'CHAIN-006', 'CHAIN-007']) {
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
      rpc: { chainId: chainCall.status, tokenCalls },
      onChain,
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
    const call = await performRpcCall({
      url: rpcUrl,
      id: requestId,
      method: 'eth_call',
      label: spec.label,
      selector: spec.selector,
      params: [{ to: chainConfig.asset, data: spec.selector }, 'latest'],
      timeoutMs,
      maxBodyBytes,
      fetchImpl,
    });
    requestId += 1;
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
    rpc: { chainId: chainCall.status, tokenCalls },
    onChain,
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
  return parts.join(' · ');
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
  } else {
    lines.push('链上读取  : 不可用（eth_chainId 未返回合法结果）');
  }
  lines.push(`本地期望  : DOMAIN_SEPARATOR=${chain.expectedDomainSeparator}`);
  lines.push(
    `结论      : ${report.summary.verdict.toUpperCase()} — ${report.summary.pass} pass / ${report.summary.warn} warn / ${report.summary.fail} fail`,
  );
  lines.push('');
  lines.push(
    '范围说明  : 只读 JSON-RPC（eth_chainId 与 eth_call）；不签名、不广播交易、不写入链上状态，也不证明结算。',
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
