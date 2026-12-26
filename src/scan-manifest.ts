/**
 * Batch unpaid scanning of every endpoint declared in a Kite x402 service
 * manifest (`service.yaml`).
 *
 * The manifest is validated first with the same rules as `check-manifest`.
 * Each endpoint URL is built from `base_url` + `endpoint.path`, substituting
 * path placeholders (`{name}` / Express-style `:name`) only from primitive
 * values in `example_request.query` (remaining primitive query entries become
 * URL query parameters). Endpoints with unresolved placeholders are skipped
 * with a structured reason instead of sending a malformed request.
 *
 * Every request goes through the existing unpaid `scanUrl` path:
 *   - no payment credential is ever sent (no --payment / --generate-payment)
 *   - redirects are not followed, per-request timeout is enforced
 *   - `example_request.headers` and `example_request.body` are NOT sent
 *     (scanUrl sends only Accept/User-Agent and never a request body)
 *
 * This command explicitly performs live read-only HTTP requests against the
 * hosts in the manifest (when not given an injected fetch). It never calls
 * facilitator /verify or /settle, never signs or broadcasts transactions, and
 * proves nothing about on-chain settlement.
 */
import { DEFAULT_CONFIG, type DoctorConfig } from './config.ts';
import { DoctorOperationalError } from './errors.ts';
import { parseManifestFile, type ManifestEndpoint, type ParsedManifest } from './manifest.ts';
import { summarizeFindings, type RuleFinding, type RuleSummary } from './rules.ts';
import { scanUrl, type FetchLike, type ScanReport } from './scanner.ts';
import { TOOL_NAME, VERSION } from './version.ts';

export const DEFAULT_SCAN_MANIFEST_CONCURRENCY = 4;
export const MIN_SCAN_MANIFEST_CONCURRENCY = 1;
export const MAX_SCAN_MANIFEST_CONCURRENCY = 16;
export const DEFAULT_SCAN_MANIFEST_TIMEOUT_MS = 8000;

export type ManifestScanVerdict = 'pass' | 'warn' | 'fail';

export interface EndpointSkipReason {
  code: 'UNRESOLVED_PATH_PLACEHOLDER' | 'INVALID_ENDPOINT_URL';
  message: string;
  placeholders?: string[];
}

export interface EndpointScanError {
  code: string;
  message: string;
}

export interface ManifestEndpointResult {
  index: number;
  method: ManifestEndpoint['method'];
  path: string;
  /** Resolved target URL, or null when the endpoint was skipped before building a URL. */
  url: string | null;
  status: 'scanned' | 'skipped' | 'error';
  skipReason: EndpointSkipReason | null;
  httpStatus: number | null;
  scanSummary: RuleSummary | null;
  findings: RuleFinding[];
  error: EndpointScanError | null;
  /** Full per-endpoint ScanReport, present only when `--include-reports` is used. */
  scanReport: ScanReport | null;
}

export interface ManifestScanSummary {
  endpointsTotal: number;
  scanned: number;
  skipped: number;
  error: number;
  pass: number;
  warn: number;
  fail: number;
  verdict: ManifestScanVerdict;
}

export interface ManifestScanReport {
  reportVersion: 1;
  tool: {
    name: string;
    version: string;
  };
  target: {
    file: string;
    name: string;
    display_name: string;
    status: ParsedManifest['status'];
    network: ParsedManifest['network'];
    base_url: string;
    base_url_source: 'manifest' | 'override';
  };
  scope: {
    liveNetworkRequests: true;
    unpaidRequestsOnly: true;
    paymentsSent: false;
    onChainSettlementVerified: false;
    readOnly: true;
  };
  options: {
    concurrency: number;
    timeoutMs: number;
    includeReports: boolean;
  };
  endpoints: ManifestEndpointResult[];
  summary: ManifestScanSummary;
  notEvaluated: Array<{ id: string; reason: string }>;
}

export interface ScanManifestOptions {
  file: string;
  timeoutMs?: number;
  concurrency?: number;
  config?: DoctorConfig;
  fetchImpl?: FetchLike;
  includeReports?: boolean;
  /**
   * Optional base URL override (http:// or https://, no query/hash), e.g. to
   * point a manifest at a local mock seller or staging deployment. When set it
   * replaces `manifest.base_url` for URL construction and is recorded in
   * `target.base_url_source = "override"`.
   */
  baseUrlOverride?: string;
}

export type EndpointUrlResult =
  | { ok: true; url: string }
  | { ok: false; skipReason: EndpointSkipReason };

const PLACEHOLDER_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const BRACE_PLACEHOLDER_RE = /\{([^{}]*)\}/g;
const COLON_PLACEHOLDER_RE = /\/:([A-Za-z_][A-Za-z0-9_-]*)(?=\/|$)/g;
const LEFTOVER_BRACE_RE = /\{[^{}]*\}/;
const LEFTOVER_COLON_RE = /\/:[A-Za-z_][A-Za-z0-9_-]*(?=\/|$)/;

export const MANIFEST_SCAN_NOT_EVALUATED: ReadonlyArray<{ id: string; reason: string }> = [
  { id: 'X402-016', reason: '需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）' },
  { id: 'X402-017', reason: '需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）' },
  { id: 'X402-020', reason: '需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）' },
  { id: 'X402-021', reason: '需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）' },
];

function primitiveToParam(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'boolean') return String(value);
  return null;
}

function invalidUrlSkip(message: string): EndpointUrlResult {
  return { ok: false, skipReason: { code: 'INVALID_ENDPOINT_URL', message } };
}

/**
 * Build the target URL for one manifest endpoint.
 *
 * Path placeholders:
 *   - `{name}` (anywhere in the path) and `/:name` (whole path segment)
 *   - substituted with the value of `example_request.query[name]` when it is a
 *     string, finite number or boolean (non-empty string), percent-encoded;
 *     the consumed key is removed from the query string
 *   - if any placeholder has no usable value, the endpoint is skipped with
 *     `UNRESOLVED_PATH_PLACEHOLDER` (no request is sent)
 *
 * Remaining primitive `query` entries become URL query parameters in their
 * original order. Object/array/null query values are ignored. The final URL is
 * normalized through `new URL()`.
 */
export function buildEndpointUrl(
  baseUrl: string,
  path: string,
  query?: Record<string, unknown>,
): EndpointUrlResult {
  if (!path.startsWith('/')) {
    return invalidUrlSkip(`endpoint path must start with "/" (got ${JSON.stringify(path)})`);
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const remainingQuery: Record<string, unknown> = { ...(query ?? {}) };
  const unresolved: string[] = [];

  const lookup = (name: string): string | null => {
    if (!PLACEHOLDER_NAME_RE.test(name)) return null;
    if (!Object.prototype.hasOwnProperty.call(remainingQuery, name)) return null;
    const value = primitiveToParam(remainingQuery[name]);
    if (value === null) return null;
    delete remainingQuery[name];
    return value;
  };

  const addUnresolved = (token: string): void => {
    if (!unresolved.includes(token)) unresolved.push(token);
  };

  let substituted = path.replace(BRACE_PLACEHOLDER_RE, (match, inner: string) => {
    if (!PLACEHOLDER_NAME_RE.test(inner)) {
      addUnresolved(match);
      return match;
    }
    const value = lookup(inner);
    if (value === null) {
      addUnresolved(match);
      return match;
    }
    return encodeURIComponent(value);
  });

  substituted = substituted.replace(COLON_PLACEHOLDER_RE, (match, name: string) => {
    const value = lookup(name);
    if (value === null) {
      addUnresolved(match.slice(1));
      return match;
    }
    return `/${encodeURIComponent(value)}`;
  });

  const leftoverBrace = substituted.match(LEFTOVER_BRACE_RE);
  if (leftoverBrace) addUnresolved(leftoverBrace[0]);
  const leftoverColon = substituted.match(LEFTOVER_COLON_RE);
  if (leftoverColon) addUnresolved(leftoverColon[0].slice(1));
  if (/[{}]/.test(substituted) && unresolved.length === 0) {
    addUnresolved('{…}');
  }

  if (unresolved.length > 0) {
    return {
      ok: false,
      skipReason: {
        code: 'UNRESOLVED_PATH_PLACEHOLDER',
        message: `path 含未解析的占位符：${unresolved.join(
          ', ',
        )}（example_request.query 未提供可替换的字符串/数字/布尔值）`,
        placeholders: unresolved,
      },
    };
  }

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(remainingQuery)) {
    if (typeof value === 'string') {
      params.append(key, value);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      params.append(key, String(value));
    } else if (typeof value === 'boolean') {
      params.append(key, String(value));
    }
  }
  const queryString = params.toString();
  const rawUrl = `${normalizedBase}${substituted}${queryString ? `?${queryString}` : ''}`;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return invalidUrlSkip(`could not build a valid URL from ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return invalidUrlSkip(`only http:// and https:// endpoints are supported (got ${parsed.protocol})`);
  }
  return { ok: true, url: parsed.toString() };
}

export interface PlannedEndpoint {
  index: number;
  method: ManifestEndpoint['method'];
  path: string;
  summary: string;
  target: EndpointUrlResult;
}

/** Validate and normalize a `--base-url` override (http/https, no query/hash, no trailing slash). */
export function normalizeBaseUrlOverride(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DoctorOperationalError('INVALID_BASE_URL', `invalid --base-url override: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DoctorOperationalError(
      'INVALID_BASE_URL',
      `--base-url must use http:// or https:// (got ${parsed.protocol})`,
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new DoctorOperationalError(
      'INVALID_BASE_URL',
      '--base-url must not contain a query string or fragment',
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

/** Resolve every endpoint target in manifest order without performing any I/O. */
export function planEndpointTargets(
  manifest: ParsedManifest,
  baseUrlOverride?: string,
): PlannedEndpoint[] {
  const baseUrl = baseUrlOverride ?? manifest.base_url;
  if (!baseUrl) {
    throw new DoctorOperationalError(
      'MANIFEST_NO_BASE_URL',
      `manifest ${manifest.file} has no base_url (status: ${manifest.status}); cannot build endpoint URLs`,
    );
  }
  return manifest.endpoints.map((endpoint, index) => ({
    index,
    method: endpoint.method,
    path: endpoint.path,
    summary: endpoint.summary,
    target: buildEndpointUrl(baseUrl, endpoint.path, endpoint.example_request?.query),
  }));
}

/** Run an async worker with bounded concurrency, preserving input order in the output array. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const runners: Array<Promise<void>> = [];
  for (let slot = 0; slot < workerCount; slot += 1) {
    runners.push(
      (async () => {
        for (;;) {
          const current = nextIndex;
          nextIndex += 1;
          if (current >= items.length) return;
          results[current] = await worker(items[current], current);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

function validatePositiveInt(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new DoctorOperationalError(
      'INVALID_OPTIONS',
      `${name} must be an integer from ${min} to ${max}`,
    );
  }
}

/**
 * Validate a manifest file, resolve endpoint URLs, scan every scannable
 * endpoint with `scanUrl` (unpaid only), and assemble a deterministic report.
 *
 * Errors:
 *   - FILE_READ_FAILED: manifest file missing/unreadable (exit 2)
 *   - MANIFEST_INVALID: schema validation failed (exit 2)
 *   - MANIFEST_NO_BASE_URL: draft manifest without base_url (exit 2)
 *   - INVALID_OPTIONS: bad timeout/concurrency (exit 2)
 * Per-endpoint request failures are captured in `endpoints[i].error` and make
 * the batch verdict `fail` (exit 1), never aborting the batch.
 */
export async function scanManifest(options: ScanManifestOptions): Promise<ManifestScanReport> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SCAN_MANIFEST_TIMEOUT_MS;
  const concurrency = options.concurrency ?? DEFAULT_SCAN_MANIFEST_CONCURRENCY;
  validatePositiveInt('timeoutMs', timeoutMs, 1, 600_000);
  validatePositiveInt('concurrency', concurrency, MIN_SCAN_MANIFEST_CONCURRENCY, MAX_SCAN_MANIFEST_CONCURRENCY);
  const config = options.config ?? DEFAULT_CONFIG;
  const includeReports = options.includeReports ?? false;

  const { check, manifest } = parseManifestFile(options.file);
  if (!check.ok || !manifest) {
    const details = check.errors
      .slice(0, 3)
      .map((entry) => `${entry.code}@${entry.path}`)
      .join(', ');
    throw new DoctorOperationalError(
      'MANIFEST_INVALID',
      `manifest ${options.file} is invalid: ${check.summary.errors} error(s)${
        details ? ` (${details}${check.errors.length > 3 ? ', …' : ''})` : ''
      }`,
    );
  }
  const baseUrlOverride =
    options.baseUrlOverride !== undefined
      ? normalizeBaseUrlOverride(options.baseUrlOverride)
      : undefined;
  if (!manifest.base_url && baseUrlOverride === undefined) {
    throw new DoctorOperationalError(
      'MANIFEST_NO_BASE_URL',
      `manifest ${options.file} has no base_url (status: ${manifest.status}); cannot build endpoint URLs`,
    );
  }
  const effectiveBaseUrl = baseUrlOverride ?? (manifest.base_url as string);

  const plans = planEndpointTargets(manifest, baseUrlOverride);
  const endpoints = await mapWithConcurrency(plans, concurrency, async (plan): Promise<ManifestEndpointResult> => {
    const base = {
      index: plan.index,
      method: plan.method,
      path: plan.path,
    };
    if (!plan.target.ok) {
      return {
        ...base,
        url: null,
        status: 'skipped',
        skipReason: plan.target.skipReason,
        httpStatus: null,
        scanSummary: null,
        findings: [],
        error: null,
        scanReport: null,
      };
    }
    const url = plan.target.url;
    try {
      const report = await scanUrl({
        url,
        method: plan.method,
        timeoutMs,
        config,
        fetchImpl: options.fetchImpl,
      });
      return {
        ...base,
        url,
        status: 'scanned',
        skipReason: null,
        httpStatus: report.response.status,
        scanSummary: report.summary,
        findings: report.findings,
        error: null,
        scanReport: includeReports ? report : null,
      };
    } catch (error) {
      const code = error instanceof DoctorOperationalError ? error.code : 'SCAN_FAILED';
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...base,
        url,
        status: 'error',
        skipReason: null,
        httpStatus: null,
        scanSummary: null,
        findings: [],
        error: { code, message },
        scanReport: null,
      };
    }
  });

  let scanned = 0;
  let skipped = 0;
  let errorCount = 0;
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const endpoint of endpoints) {
    if (endpoint.status === 'scanned') {
      scanned += 1;
      const summary = endpoint.scanSummary ?? summarizeFindings(endpoint.findings);
      pass += summary.pass;
      warn += summary.warn;
      fail += summary.fail;
    } else if (endpoint.status === 'skipped') {
      skipped += 1;
    } else {
      errorCount += 1;
    }
  }
  const verdict: ManifestScanVerdict = fail > 0 || errorCount > 0 ? 'fail' : warn > 0 ? 'warn' : 'pass';

  return {
    reportVersion: 1,
    tool: { name: TOOL_NAME, version: VERSION },
    target: {
      file: manifest.file,
      name: manifest.name,
      display_name: manifest.display_name,
      status: manifest.status,
      network: manifest.network,
      base_url: effectiveBaseUrl,
      base_url_source: baseUrlOverride !== undefined ? 'override' : 'manifest',
    },
    scope: {
      liveNetworkRequests: true,
      unpaidRequestsOnly: true,
      paymentsSent: false,
      onChainSettlementVerified: false,
      readOnly: true,
    },
    options: { concurrency, timeoutMs, includeReports },
    endpoints,
    summary: {
      endpointsTotal: endpoints.length,
      scanned,
      skipped,
      error: errorCount,
      pass,
      warn,
      fail,
      verdict,
    },
    notEvaluated: MANIFEST_SCAN_NOT_EVALUATED.map((entry) => ({ ...entry })),
  };
}

export function formatManifestScanJsonReport(report: ManifestScanReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatManifestScanHumanReport(report: ManifestScanReport): string {
  const lines: string[] = [];
  lines.push(`${report.tool.name} v${report.tool.version} — service.yaml 批量端点扫描`);
  lines.push('');
  lines.push(
    `Manifest  : ${report.target.file} · ${report.target.name} · ${report.target.status} · ${report.target.network}`,
  );
  lines.push(`Base URL  : ${report.target.base_url}`);
  if (report.target.base_url_source === 'override') {
    lines.push('            （由 --base-url 覆盖 manifest.base_url）');
  }
  lines.push(
    `请求范围  : 未支付 HTTP 请求（不带支付凭证）· concurrency=${report.options.concurrency} · timeout=${report.options.timeoutMs}ms`,
  );
  lines.push(
    `结论      : ${report.summary.verdict.toUpperCase()} — ${report.summary.scanned} scanned / ${report.summary.skipped} skipped / ${report.summary.error} error · ${report.summary.pass} pass / ${report.summary.warn} warn / ${report.summary.fail} fail`,
  );
  lines.push('');
  lines.push('范围说明  : 对 manifest 中的端点发送显式 live 只读未支付请求；不发送支付凭证、不调用 /verify /settle、不签名、不广播交易，也不证明链上结算。');
  lines.push('');
  lines.push('端点结果');
  lines.push('--------');
  for (const endpoint of report.endpoints) {
    const label = `[${endpoint.index + 1}] ${endpoint.method} ${
      endpoint.url ?? endpoint.path
    }`;
    if (endpoint.status === 'scanned') {
      const summary = endpoint.scanSummary ?? summarizeFindings(endpoint.findings);
      lines.push(
        `${label} → HTTP ${endpoint.httpStatus ?? '—'} · ${summary.verdict.toUpperCase()} (${summary.pass} pass / ${summary.warn} warn / ${summary.fail} fail)`,
      );
      for (const finding of endpoint.findings) {
        if (finding.status === 'pass') continue;
        lines.push(
          `      [${finding.status.toUpperCase()}] ${finding.id}  ${finding.title}：${finding.message}`,
        );
      }
    } else if (endpoint.status === 'skipped') {
      lines.push(
        `${label} → SKIPPED (${endpoint.skipReason?.code ?? 'SKIPPED'}: ${
          endpoint.skipReason?.message ?? 'skipped'
        })`,
      );
    } else {
      lines.push(
        `${label} → ERROR (${endpoint.error?.code ?? 'ERROR'}: ${
          endpoint.error?.message ?? 'request failed'
        })`,
      );
    }
  }
  if (report.notEvaluated.length > 0) {
    lines.push('');
    lines.push(
      `未评估    : ${report.notEvaluated
        .map((item) => `${item.id}（${item.reason}）`)
        .join('；')}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
