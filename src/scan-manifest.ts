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
import { readFileSync } from 'node:fs';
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

/** Max new/fixed comparison lines printed per section in the human report. */
export const MAX_HUMAN_COMPARISON_ITEMS = 20;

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

export type ManifestComparisonItemKind = 'finding-fail' | 'finding-warn' | 'endpoint-error';

export type ManifestBaselineState = 'new' | 'unchanged';

/**
 * Normalized problem used for baseline comparison. `key` is the stable,
 * order- and URL-independent identity: manifest method + manifest path
 * (+ rule id / error code). Messages, findings order, base URL host/port,
 * query strings and endpoint indexes never participate in matching.
 *
 * Only `warn`/`fail` findings and endpoint-level `error` results are compared;
 * `pass` findings and `skipped` endpoints are intentionally excluded.
 */
export interface ManifestComparisonItem {
  kind: ManifestComparisonItemKind;
  severity: 'error' | 'warning';
  /** Uppercase HTTP method from the manifest endpoint. */
  method: string;
  /** Path template exactly as declared in the manifest (never the resolved URL). */
  path: string;
  /** Rule id (`X402-*`) for findings; null for endpoint errors. */
  ruleId: string | null;
  /** Finding status (`fail` / `warn`) or `error` for endpoint-level request errors. */
  status: 'fail' | 'warn' | 'error';
  /** Rule title for findings; null for endpoint errors. */
  title: string | null;
  message: string;
  key: string;
}

export interface ManifestComparison {
  /** Current problems with no matching occurrence left in the baseline (current report order). */
  new: ManifestComparisonItem[];
  /** Baseline problems not matched by any current occurrence (baseline report order). */
  fixed: ManifestComparisonItem[];
  /** Number of current occurrences matched 1:1 against baseline occurrences. */
  unchangedCount: number;
  /** New `fail` findings. */
  newFails: number;
  /** New `warn` findings. */
  newWarns: number;
  /** Fixed `fail` findings (present in the baseline, absent now). */
  resolvedFails: number;
  /** Fixed `warn` findings. */
  resolvedWarns: number;
  /** New endpoint-level request errors. */
  newErrors: number;
  /** Fixed endpoint-level request errors. */
  resolvedErrors: number;
}

export interface ManifestBaselineReference {
  /** Baseline file path exactly as passed on the CLI / options. */
  file: string;
  /** Verbatim summary copied from the baseline report. */
  summary: ManifestScanSummary;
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
    /** Present only when a baseline was supplied (kept absent otherwise for compatibility). */
    failOnNew?: boolean;
  };
  endpoints: ManifestEndpointResult[];
  summary: ManifestScanSummary;
  notEvaluated: Array<{ id: string; reason: string }>;
  /** Present only when `baseline` was supplied. */
  baseline?: ManifestBaselineReference;
  /** Present only when `baseline` was supplied. */
  comparison?: ManifestComparison;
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
  /** Path to a previous `scan-manifest --format json` report to compare against. */
  baseline?: string;
  /** With `baseline`: compute comparison only; exit-code policy is applied by the CLI. */
  failOnNew?: boolean;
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

/**
 * Stable comparison key for a warn/fail finding on a manifest endpoint:
 * status + manifest method + manifest path + rule id.
 *
 * The resolved URL (host, port, scheme, query string), endpoint index, order
 * and message are intentionally excluded, so changing --base-url / the port or
 * reordering endpoints never changes a key.
 */
export function manifestFindingKey(
  status: 'fail' | 'warn',
  method: string,
  path: string,
  ruleId: string,
): string {
  return `finding:${status}:${JSON.stringify([method.toUpperCase(), path, ruleId])}`;
}

/**
 * Stable comparison key for an endpoint-level request error:
 * manifest method + manifest path + error code (e.g. FETCH_FAILED).
 */
export function manifestEndpointErrorKey(method: string, path: string, errorCode: string): string {
  return `endpoint:error:${JSON.stringify([method.toUpperCase(), path, errorCode])}`;
}

/**
 * Flatten a scan-manifest report into comparable problems in canonical order
 * (manifest endpoint order: non-pass findings in report order, then the
 * endpoint error). Pass findings and skipped endpoints are not included.
 */
export function collectManifestIssues(report: ManifestScanReport): ManifestComparisonItem[] {
  const items: ManifestComparisonItem[] = [];
  for (const endpoint of report.endpoints) {
    const method = endpoint.method.toUpperCase();
    if (endpoint.status === 'scanned') {
      for (const finding of endpoint.findings) {
        if (finding.status !== 'warn' && finding.status !== 'fail') continue;
        const title =
          typeof finding.title === 'string' && finding.title !== '' ? finding.title : finding.id;
        items.push({
          kind: finding.status === 'fail' ? 'finding-fail' : 'finding-warn',
          severity: finding.status === 'fail' ? 'error' : 'warning',
          method,
          path: endpoint.path,
          ruleId: finding.id,
          status: finding.status,
          title,
          message: finding.message,
          key: manifestFindingKey(finding.status, method, endpoint.path, finding.id),
        });
      }
    } else if (endpoint.status === 'error' && endpoint.error) {
      items.push({
        kind: 'endpoint-error',
        severity: 'error',
        method,
        path: endpoint.path,
        ruleId: null,
        status: 'error',
        title: null,
        message: `端点请求失败（${endpoint.error.code}）：${endpoint.error.message}`,
        key: manifestEndpointErrorKey(method, endpoint.path, endpoint.error.code),
      });
    }
  }
  return items;
}

/**
 * Multiset comparison of current vs baseline problem occurrences.
 *
 * For each key, the first `min(currentCount, baselineCount)` current
 * occurrences (in canonical order) are matched as unchanged; any extra current
 * occurrences are `new`. Leftover baseline occurrences are `fixed`.
 */
export function compareManifestIssues(
  current: readonly ManifestComparisonItem[],
  baseline: readonly ManifestComparisonItem[],
): ManifestComparison {
  const remainingBaseline = new Map<string, number>();
  for (const item of baseline) {
    remainingBaseline.set(item.key, (remainingBaseline.get(item.key) ?? 0) + 1);
  }
  const newItems: ManifestComparisonItem[] = [];
  let unchangedCount = 0;
  for (const item of current) {
    const available = remainingBaseline.get(item.key) ?? 0;
    if (available > 0) {
      remainingBaseline.set(item.key, available - 1);
      unchangedCount += 1;
    } else {
      newItems.push(item);
    }
  }
  const fixedItems: ManifestComparisonItem[] = [];
  for (const item of baseline) {
    const available = remainingBaseline.get(item.key) ?? 0;
    if (available > 0) {
      remainingBaseline.set(item.key, available - 1);
      fixedItems.push(item);
    }
  }
  return {
    new: newItems,
    fixed: fixedItems,
    unchangedCount,
    newFails: newItems.filter((item) => item.kind === 'finding-fail').length,
    newWarns: newItems.filter((item) => item.kind === 'finding-warn').length,
    resolvedFails: fixedItems.filter((item) => item.kind === 'finding-fail').length,
    resolvedWarns: fixedItems.filter((item) => item.kind === 'finding-warn').length,
    newErrors: newItems.filter((item) => item.kind === 'endpoint-error').length,
    resolvedErrors: fixedItems.filter((item) => item.kind === 'endpoint-error').length,
  };
}

/** Pure comparison between two scan-manifest reports (current vs baseline). */
export function computeManifestComparison(
  current: ManifestScanReport,
  baseline: ManifestScanReport,
): ManifestComparison {
  return compareManifestIssues(collectManifestIssues(current), collectManifestIssues(baseline));
}

/**
 * Baseline classification for each current problem in canonical order (same
 * order as `collectManifestIssues` / SARIF results). Returns null when the
 * report has no `comparison` section. Mirrors `compareManifestIssues`: the
 * first `total - new` occurrences of each key are `unchanged`, the rest `new`.
 */
export function manifestIssueBaselineStates(
  report: ManifestScanReport,
): ManifestBaselineState[] | null {
  if (!report.comparison) return null;
  const newCounts = new Map<string, number>();
  for (const item of report.comparison.new) {
    newCounts.set(item.key, (newCounts.get(item.key) ?? 0) + 1);
  }
  const items = collectManifestIssues(report);
  const totalCounts = new Map<string, number>();
  for (const item of items) {
    totalCounts.set(item.key, (totalCounts.get(item.key) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return items.map((item) => {
    const total = totalCounts.get(item.key) ?? 0;
    const newCount = newCounts.get(item.key) ?? 0;
    const unchangedAllowance = total - newCount;
    const index = seen.get(item.key) ?? 0;
    seen.set(item.key, index + 1);
    return index < unchangedAllowance ? 'unchanged' : 'new';
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const BASELINE_SUMMARY_NUMBER_FIELDS = [
  'endpointsTotal',
  'scanned',
  'skipped',
  'error',
  'pass',
  'warn',
  'fail',
] as const;

/** Returns null when `value` is a structurally valid scan-manifest JSON report, else a reason. */
function baselineValidationError(value: unknown): string | null {
  if (!isRecord(value)) return 'top-level value must be a JSON object';
  if (value.reportVersion !== 1) return 'reportVersion must be 1';
  if (!Array.isArray(value.endpoints)) return 'endpoints must be an array';
  if (!isRecord(value.summary)) return 'summary must be an object';
  for (const field of BASELINE_SUMMARY_NUMBER_FIELDS) {
    const fieldValue = value.summary[field];
    if (typeof fieldValue !== 'number' || !Number.isInteger(fieldValue) || fieldValue < 0) {
      return `summary.${field} must be a non-negative integer`;
    }
  }
  const verdict = value.summary.verdict;
  if (verdict !== 'pass' && verdict !== 'warn' && verdict !== 'fail') {
    return 'summary.verdict must be "pass", "warn" or "fail"';
  }
  for (let i = 0; i < value.endpoints.length; i += 1) {
    const entry = value.endpoints[i];
    if (!isRecord(entry)) return `endpoints[${i}] must be an object`;
    if (typeof entry.method !== 'string' || entry.method === '') {
      return `endpoints[${i}].method must be a non-empty string`;
    }
    if (typeof entry.path !== 'string' || entry.path === '') {
      return `endpoints[${i}].path must be a non-empty string`;
    }
    if (entry.status !== 'scanned' && entry.status !== 'skipped' && entry.status !== 'error') {
      return `endpoints[${i}].status must be "scanned", "skipped" or "error"`;
    }
    if (!Array.isArray(entry.findings)) return `endpoints[${i}].findings must be an array`;
    for (let j = 0; j < entry.findings.length; j += 1) {
      const finding = entry.findings[j];
      if (!isRecord(finding)) return `endpoints[${i}].findings[${j}] must be an object`;
      if (typeof finding.id !== 'string' || finding.id === '') {
        return `endpoints[${i}].findings[${j}].id must be a non-empty string`;
      }
      if (finding.status !== 'pass' && finding.status !== 'warn' && finding.status !== 'fail') {
        return `endpoints[${i}].findings[${j}].status must be "pass", "warn" or "fail"`;
      }
      if (typeof finding.message !== 'string') {
        return `endpoints[${i}].findings[${j}].message must be a string`;
      }
      if (finding.title !== undefined && typeof finding.title !== 'string') {
        return `endpoints[${i}].findings[${j}].title must be a string`;
      }
    }
    if (entry.status === 'error') {
      if (!isRecord(entry.error)) {
        return `endpoints[${i}].error must be an object when status is "error"`;
      }
      if (typeof entry.error.code !== 'string' || entry.error.code === '') {
        return `endpoints[${i}].error.code must be a non-empty string`;
      }
      if (typeof entry.error.message !== 'string') {
        return `endpoints[${i}].error.message must be a string`;
      }
    }
  }
  return null;
}

/**
 * Read and validate a baseline JSON report produced by `scan-manifest --format json`.
 *
 * Errors (all `DoctorOperationalError`, CLI exit 2):
 *   - BASELINE_READ_FAILED: path empty or file missing/unreadable
 *   - BASELINE_INVALID: not valid JSON or not a scan-manifest JSON report
 */
export function loadScanManifestBaselineReport(file: string): ManifestScanReport {
  if (file.trim() === '') {
    throw new DoctorOperationalError('BASELINE_READ_FAILED', 'baseline file path is empty');
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw new DoctorOperationalError(
      'BASELINE_READ_FAILED',
      `could not read baseline file ${file}${code !== undefined ? ` (${code})` : ''}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new DoctorOperationalError(
      'BASELINE_INVALID',
      `baseline file ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const reason = baselineValidationError(parsed);
  if (reason !== null) {
    throw new DoctorOperationalError(
      'BASELINE_INVALID',
      `baseline file ${file} is not a valid scan-manifest JSON report: ${reason}`,
    );
  }
  return parsed as ManifestScanReport;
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
 *   - BASELINE_READ_FAILED / BASELINE_INVALID: baseline report unreadable or malformed (exit 2)
 *   - BASELINE_REQUIRED: `failOnNew` set without a baseline path (exit 2)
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
  const failOnNew = options.failOnNew ?? false;
  if (failOnNew && options.baseline === undefined) {
    throw new DoctorOperationalError('BASELINE_REQUIRED', 'failOnNew requires a baseline report path');
  }
  // Load and validate the baseline before validating the manifest or sending
  // any network request, so a bad baseline fails fast with exit 2.
  const baselineReport =
    options.baseline !== undefined ? loadScanManifestBaselineReport(options.baseline) : null;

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

  const report: ManifestScanReport = {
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
  if (baselineReport !== null) {
    report.options.failOnNew = failOnNew;
    report.baseline = {
      file: options.baseline as string,
      summary: { ...baselineReport.summary },
    };
    report.comparison = computeManifestComparison(report, baselineReport);
  }
  return report;
}

export function formatManifestScanJsonReport(report: ManifestScanReport): string {
  return JSON.stringify(report, null, 2);
}

function formatManifestComparisonItem(item: ManifestComparisonItem): string {
  if (item.kind === 'endpoint-error') {
    return `[ERROR] ${item.method} ${item.path} endpoint-error: ${item.message}`;
  }
  const label = item.kind === 'finding-fail' ? 'FAIL' : 'WARN';
  const title = item.title ?? item.ruleId ?? '';
  return `[${label}] ${item.method} ${item.path} ${item.ruleId} ${title}：${item.message}`;
}

function appendManifestComparisonDetails(
  lines: string[],
  label: string,
  items: readonly ManifestComparisonItem[],
): void {
  if (items.length === 0) {
    lines.push(`${label}: 无`);
    return;
  }
  lines.push(`${label}:`);
  for (const item of items.slice(0, MAX_HUMAN_COMPARISON_ITEMS)) {
    lines.push(`      ${formatManifestComparisonItem(item)}`);
  }
  if (items.length > MAX_HUMAN_COMPARISON_ITEMS) {
    lines.push(
      `      … 还有 ${items.length - MAX_HUMAN_COMPARISON_ITEMS} 条（完整列表见 --format json）`,
    );
  }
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
  if (report.baseline && report.comparison) {
    const { baseline, comparison } = report;
    const baselineSummary = baseline.summary;
    lines.push('');
    lines.push('基线对比');
    lines.push('--------');
    lines.push(`基线文件  : ${baseline.file}`);
    lines.push(
      `基线汇总  : endpointsTotal=${baselineSummary.endpointsTotal} scanned=${baselineSummary.scanned} skipped=${baselineSummary.skipped} error=${baselineSummary.error} pass=${baselineSummary.pass} warn=${baselineSummary.warn} fail=${baselineSummary.fail} verdict=${baselineSummary.verdict}`,
    );
    lines.push(
      `对比计数  : new=${comparison.new.length}（fail ${comparison.newFails} / warn ${comparison.newWarns} / error ${comparison.newErrors}）· fixed=${comparison.fixed.length}（fail ${comparison.resolvedFails} / warn ${comparison.resolvedWarns} / error ${comparison.resolvedErrors}）· unchanged=${comparison.unchangedCount}`,
    );
    appendManifestComparisonDetails(lines, '新增明细', comparison.new);
    appendManifestComparisonDetails(lines, '已修复明细', comparison.fixed);
  }
  return `${lines.join('\n')}\n`;
}
