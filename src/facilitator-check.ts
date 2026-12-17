/**
 * Read-only live check of an x402 facilitator's `/supported` endpoint.
 *
 * This is the only module in the package that is meant to contact a real
 * external host (when the caller does not inject `fetchImpl`). It performs a
 * single HTTP GET and never calls `/verify` or `/settle`, never signs or
 * broadcasts a payment, and never mutates remote state.
 *
 * The checks ask whether the facilitator advertises x402 v2 `exact` support
 * for both Kite networks (eip155:2366 mainnet, eip155:2368 testnet), using the
 * same chain identifiers the offline rules already use.
 */
import { DEFAULT_CONFIG, KITE_NETWORKS, type DoctorConfig, type KiteNetwork } from './config.ts';
import { DoctorOperationalError } from './errors.ts';
import { TOOL_NAME, VERSION } from './version.ts';

/** Default facilitator base URL from gokite-ai/kite-x402-services README (the `/v2` suffix is required). */
export const DEFAULT_FACILITATOR_URL = 'https://facilitator.pieverse.io/v2';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export type FacilitatorFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FacilitatorFinding {
  id: string;
  status: 'pass' | 'warn' | 'fail';
  title: string;
  message: string;
  evidence: Record<string, unknown>;
}

export interface FacilitatorSummary {
  pass: number;
  warn: number;
  fail: number;
  total: number;
  verdict: 'pass' | 'fail';
}

export interface SupportedKindSummary {
  x402Version: unknown;
  scheme: unknown;
  network: unknown;
}

export interface FacilitatorSupportedSummary {
  kindCount: number;
  kinds: SupportedKindSummary[];
  extensionCount: number | null;
  signerKeys: string[] | null;
  kiteKinds: Array<{
    network: string;
    x402Version: unknown;
    scheme: unknown;
  }>;
}

export interface FacilitatorCheckReport {
  reportVersion: 1;
  tool: {
    name: string;
    version: string;
  };
  target: {
    requestedUrl: string;
    supportedUrl: string;
  };
  scope: {
    liveReadOnly: true;
    mutationsPerformed: false;
    onChainSettlementVerified: false;
  };
  http: {
    status: number | null;
    contentType: string | null;
    bodyBytesRead: number;
    bodyTruncated: boolean;
  };
  supported: FacilitatorSupportedSummary | null;
  findings: FacilitatorFinding[];
  notEvaluated: Array<{ id: string; reason: string }>;
  summary: FacilitatorSummary;
}

export interface FacilitatorCheckOptions {
  /** Facilitator base URL (default DEFAULT_FACILITATOR_URL). May also be the full `/supported` URL. */
  url?: string;
  timeoutMs?: number;
  config?: DoctorConfig;
  fetchImpl?: FacilitatorFetchLike;
  maxBodyBytes?: number;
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

function isKiteNetworkName(value: unknown): value is KiteNetwork {
  return typeof value === 'string' && (KITE_NETWORKS as readonly string[]).includes(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Turn a facilitator base URL into the `/supported` endpoint URL. A URL that
 * already ends in `/supported` is used as-is. Validates http(s) scheme so the
 * CLI gives a clear operational error instead of a fetch failure.
 */
export function resolveSupportedUrl(input: string): string {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new DoctorOperationalError('INVALID_URL', `invalid facilitator URL: ${input}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DoctorOperationalError(
      'INVALID_URL',
      `facilitator URL must use http or https: ${input}`,
    );
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = trimmedPath.endsWith('/supported') ? trimmedPath : `${trimmedPath}/supported`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

async function readBodyLimited(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytesRead: number; truncated: boolean }> {
  if (!response.body) {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text);
    return {
      text,
      bytesRead: Math.min(bytes.length, maxBytes),
      truncated: bytes.length > maxBytes,
    };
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

function summarizeFindings(findings: FacilitatorFinding[]): FacilitatorSummary {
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

function describeKind(kind: SupportedKindSummary): string {
  const version = typeof kind.x402Version === 'number' ? `v${kind.x402Version}` : String(kind.x402Version);
  return `${String(kind.scheme)}/${version}/${String(kind.network)}`;
}

/**
 * Evaluate the `/supported` document against the Kite-focused expectations.
 * Pure function: takes the parsed JSON (or `null` when the body was not a
 * JSON object) plus the config, and returns the findings.
 */
export function evaluateSupportedDocument(
  document: Record<string, unknown> | null,
  config: DoctorConfig = DEFAULT_CONFIG,
  options: { httpStatus?: number | null } = {},
): {
  findings: FacilitatorFinding[];
  notEvaluated: Array<{ id: string; reason: string }>;
  supported: FacilitatorSupportedSummary | null;
} {
  const findings: FacilitatorFinding[] = [];
  const notEvaluated: Array<{ id: string; reason: string }> = [];
  const schemes = config.supportedSchemes;

  // FAC-001 — reachable with HTTP 200
  const status = options.httpStatus ?? null;
  if (status === 200 && document !== null) {
    findings.push({
      id: 'FAC-001',
      status: 'pass',
      title: '/supported 端点可访问',
      message: `GET /supported 返回 HTTP 200 与 JSON 对象`,
      evidence: { httpStatus: status },
    });
  } else if (status !== null) {
    findings.push({
      id: 'FAC-001',
      status: 'fail',
      title: '/supported 端点可访问',
      message: `GET /supported 返回 HTTP ${status}${document === null ? '（或响应体不是 JSON 对象）' : ''}，预期 HTTP 200 JSON`,
      evidence: { httpStatus: status, jsonObject: document !== null },
    });
  }

  // FAC-002 — document is a JSON object
  if (document !== null) {
    findings.push({
      id: 'FAC-002',
      status: 'pass',
      title: '/supported 响应是 JSON 对象',
      message: '响应体可解析为 JSON 对象',
      evidence: { keys: Object.keys(document).slice(0, 12) },
    });
  } else {
    findings.push({
      id: 'FAC-002',
      status: 'fail',
      title: '/supported 响应是 JSON 对象',
      message: '响应体为空、不是合法 JSON 或不是 JSON 对象',
      evidence: { jsonObject: false },
    });
  }

  const rawKinds = document?.kinds;
  const kindsIsArray = Array.isArray(rawKinds);
  const kindEntries: unknown[] = kindsIsArray ? (rawKinds as unknown[]) : [];
  const invalidIndexes: number[] = [];
  const kinds: SupportedKindSummary[] = [];
  for (let index = 0; index < kindEntries.length; index += 1) {
    const entry = kindEntries[index];
    if (!isPlainObject(entry)) {
      invalidIndexes.push(index);
      kinds.push({ x402Version: undefined, scheme: undefined, network: undefined });
      continue;
    }
    kinds.push({
      x402Version: entry.x402Version,
      scheme: entry.scheme,
      network: entry.network,
    });
    if (
      typeof entry.x402Version !== 'number' ||
      !Number.isInteger(entry.x402Version) ||
      !isNonEmptyString(entry.scheme) ||
      !isNonEmptyString(entry.network)
    ) {
      invalidIndexes.push(index);
    }
  }
  const kindsWellFormed =
    kindsIsArray && kinds.length > 0 && invalidIndexes.length === 0;

  // FAC-003 — kinds array shape
  if (kindsWellFormed) {
    findings.push({
      id: 'FAC-003',
      status: 'pass',
      title: 'kinds 数组结构合法',
      message: `${kinds.length} 个条款均包含整数 x402Version、非空 scheme 与非空 network`,
      evidence: { kindCount: kinds.length },
    });
  } else {
    findings.push({
      id: 'FAC-003',
      status: 'fail',
      title: 'kinds 数组结构合法',
      message: !kindsIsArray
        ? '响应缺少 kinds 数组'
        : kinds.length === 0
          ? 'kinds 数组为空'
          : `kinds 中有 ${invalidIndexes.length} 个条目缺少合法 x402Version/scheme/network`,
      evidence: {
        kindsIsArray,
        kindCount: kinds.length,
        invalidIndexes: invalidIndexes.slice(0, 20),
      },
    });
  }

  const kiteKinds: SupportedKindSummary[] = kinds.filter((kind) => isKiteNetworkName(kind.network));
  const supported: FacilitatorSupportedSummary | null =
    document === null
      ? null
      : {
          kindCount: kinds.length,
          kinds,
          extensionCount: Array.isArray(document.extensions) ? document.extensions.length : null,
          signerKeys: isPlainObject(document.signers) ? Object.keys(document.signers) : null,
          kiteKinds: kiteKinds.map((kind) => ({
            network: kind.network as string,
            x402Version: kind.x402Version,
            scheme: kind.scheme,
          })),
        };

  if (!kindsWellFormed) {
    for (const id of ['FAC-004', 'FAC-005', 'FAC-006']) {
      notEvaluated.push({ id, reason: '未获得结构合法的 kinds 数组' });
    }
  } else {
    // FAC-004 / FAC-005 — each Kite network advertised with x402 v2 + configured scheme
    for (const [id, network, title] of [
      ['FAC-004', 'eip155:2366', 'Kite 主网 eip155:2366 已声明为 x402 v2 exact'],
      ['FAC-005', 'eip155:2368', 'Kite 测试网 eip155:2368 已声明为 x402 v2 exact'],
    ] as const) {
      const matchingNetwork = kinds.filter((kind) => kind.network === network);
      const compatible = matchingNetwork.filter(
        (kind) =>
          kind.x402Version === 2 &&
          typeof kind.scheme === 'string' &&
          schemes.includes(kind.scheme),
      );
      if (compatible.length > 0) {
        findings.push({
          id,
          status: 'pass',
          title,
          message: `${network} 声明了 ${compatible.length} 个 x402Version 2 + scheme ${schemes.join('/')} 的条款`,
          evidence: { network, kinds: matchingNetwork.map(describeKind), schemes },
        });
      } else if (matchingNetwork.length === 0) {
        findings.push({
          id,
          status: 'fail',
          title,
          message: `facilitator 未在 /supported 中声明 Kite 网络 ${network}`,
          evidence: { network, kinds: kinds.map(describeKind), schemes },
        });
      } else {
        findings.push({
          id,
          status: 'fail',
          title,
          message: `${network} 已声明，但没有 x402Version 2 + scheme ${schemes.join('/')} 的条款`,
          evidence: { network, kinds: matchingNetwork.map(describeKind), schemes },
        });
      }
    }

    // FAC-006 — no unsupported Kite kind entries
    const badKiteKinds = kiteKinds.filter(
      (kind) =>
        kind.x402Version !== 2 ||
        typeof kind.scheme !== 'string' ||
        !schemes.includes(kind.scheme),
    );
    if (badKiteKinds.length === 0) {
      findings.push({
        id: 'FAC-006',
        status: 'pass',
        title: '不存在版本或 scheme 不受支持的 Kite 条款',
        message:
          kiteKinds.length === 0
            ? '未发现任何 Kite 条款（该问题已由 FAC-004/FAC-005 报告）'
            : `全部 ${kiteKinds.length} 个 Kite 条款均为 x402Version 2 + scheme ${schemes.join('/')}`,
        evidence: { kiteKindCount: kiteKinds.length, schemes },
      });
    } else {
      findings.push({
        id: 'FAC-006',
        status: 'fail',
        title: '不存在版本或 scheme 不受支持的 Kite 条款',
        message: `发现 ${badKiteKinds.length} 个 Kite 条款使用了不受支持的 x402Version 或 scheme`,
        evidence: { unsupportedKinds: badKiteKinds.map(describeKind), schemes },
      });
    }
  }

  // FAC-007 — signers metadata covers EVM (warn only; not required by every facilitator)
  if (document !== null) {
    const signers = document.signers;
    const signerKeys = isPlainObject(signers) ? Object.keys(signers) : [];
    const coversEvm =
      isPlainObject(signers) &&
      (Array.isArray(signers['eip155:*'])
        ? (signers['eip155:*'] as unknown[]).length > 0
        : KITE_NETWORKS.some(
            (network) => Array.isArray(signers[network]) && (signers[network] as unknown[]).length > 0,
          ));
    findings.push({
      id: 'FAC-007',
      status: coversEvm ? 'pass' : 'warn',
      title: 'signers 元数据覆盖 EVM 链',
      message: coversEvm
        ? 'signers 声明了 eip155:* 或具体 Kite 网络的签名地址'
        : 'signers 字段缺失、为空或未覆盖 eip155 链（仅提示，不阻断）',
      evidence: { signerKeys },
    });
  } else {
    notEvaluated.push({ id: 'FAC-007', reason: '响应体不是 JSON 对象' });
  }

  return { findings, notEvaluated, supported };
}

export async function checkFacilitatorSupported(
  options: FacilitatorCheckOptions = {},
): Promise<FacilitatorCheckReport> {
  const config = options.config ?? DEFAULT_CONFIG;
  const fetchImpl: FacilitatorFetchLike = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw new DoctorOperationalError('INVALID_OPTIONS', 'timeoutMs must be a positive number');
  }

  const requestedUrl = (options.url ?? DEFAULT_FACILITATOR_URL).trim();
  const supportedUrl = resolveSupportedUrl(requestedUrl);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(supportedUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
      redirect: 'manual',
    });
  } catch (error) {
    throw new DoctorOperationalError(
      'FETCH_FAILED',
      `request to ${supportedUrl} failed: ${errorMessage(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }

  const body = await readBodyLimited(response, maxBodyBytes);
  let document: Record<string, unknown> | null = null;
  if (response.status === 200 && !body.truncated) {
    try {
      const parsed: unknown = JSON.parse(body.text);
      if (isPlainObject(parsed)) document = parsed;
    } catch {
      document = null;
    }
  }

  const evaluated = evaluateSupportedDocument(document, config, { httpStatus: response.status });

  return {
    reportVersion: 1,
    tool: { name: TOOL_NAME, version: VERSION },
    target: { requestedUrl, supportedUrl },
    scope: {
      liveReadOnly: true,
      mutationsPerformed: false,
      onChainSettlementVerified: false,
    },
    http: {
      status: response.status,
      contentType: response.headers.get('content-type'),
      bodyBytesRead: body.bytesRead,
      bodyTruncated: body.truncated,
    },
    supported: evaluated.supported,
    findings: evaluated.findings,
    notEvaluated: evaluated.notEvaluated,
    summary: summarizeFindings(evaluated.findings),
  };
}

export function formatFacilitatorJsonReport(report: FacilitatorCheckReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatFacilitatorHumanReport(report: FacilitatorCheckReport): string {
  const lines: string[] = [];
  lines.push(`${report.tool.name} v${report.tool.version} — Kite facilitator /supported 只读检查`);
  lines.push('');
  lines.push(`请求 URL  : ${report.target.requestedUrl}`);
  lines.push(`探测端点  : GET ${report.target.supportedUrl}`);
  lines.push(
    `HTTP      : ${report.http.status ?? '—'}${report.http.contentType ? ` · ${report.http.contentType}` : ''}${
      report.http.bodyTruncated ? ' · body 已截断' : ''
    }`,
  );
  const supported = report.supported;
  if (supported) {
    const kiteSummary =
      supported.kiteKinds.length === 0
        ? '无 Kite 条款'
        : supported.kiteKinds
            .map((kind) => `${kind.network}(v${String(kind.x402Version)}/${String(kind.scheme)})`)
            .join(', ');
    lines.push(`支持条款  : ${supported.kindCount} kinds · Kite: ${kiteSummary}`);
  } else {
    lines.push('支持条款  : 无法解析');
  }
  lines.push(
    `结论      : ${report.summary.verdict.toUpperCase()} — ${report.summary.pass} pass / ${report.summary.warn} warn / ${report.summary.fail} fail`,
  );
  lines.push('');
  lines.push('范围说明  : 只读 GET /supported；不调用 /verify 或 /settle，不签名/广播交易，也不证明链上结算。');
  lines.push('');
  lines.push('检查结果');
  lines.push('--------');
  for (const finding of report.findings) {
    lines.push(`[${finding.status.toUpperCase()}] ${finding.id}  ${finding.title}`);
    lines.push(`       ${finding.message}`);
    lines.push(`       证据: ${JSON.stringify(finding.evidence)}`);
  }
  if (report.notEvaluated.length > 0) {
    lines.push('');
    lines.push(
      `未评估    : ${report.notEvaluated.map((item) => `${item.id}（${item.reason}）`).join('；')}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
