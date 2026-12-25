/**
 * Directory-level manifest validation (`check-catalog <dir>`).
 *
 * Recursively discovers Kite service manifests named `service.yaml` or
 * `*.service.yaml` under a directory (skipping `.git` / `node_modules`),
 * validates each file with the exact same rules as `check-manifest`
 * (`parseManifestFile` from `src/manifest.ts`), and adds a small set of
 * catalog-level findings that are NOT X402 protocol rules:
 *
 *   - CATALOG-DUPLICATE-NAME (error): the same manifest `name` is used by
 *     more than one file.
 *   - CATALOG-NAME-PATH-MISMATCH (warning, heuristic): the immediate parent
 *     directory of a valid manifest differs from its `name` (the official
 *     convention is `services/<name>/service.yaml`).
 *
 * Optional baseline comparison (`baseline` option / CLI `--baseline <file>`)
 * loads a previous `check-catalog --format json` report and classifies every
 * current and baseline issue by a stable key (relative file + code + JSONPath
 * for manifest issues; code + name + sorted files for catalog findings; no
 * source line numbers or messages). Comparison is multiset-based so duplicate
 * keys are counted, not collapsed.
 *
 * This command is purely local and offline: it reads files, performs no
 * network requests, never signs or broadcasts anything, and proves nothing
 * about deployment or on-chain settlement.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { DoctorOperationalError } from './errors.ts';
import {
  parseManifestFile,
  type ManifestIssue,
  type ParsedManifest,
} from './manifest.ts';
import { TOOL_NAME, VERSION } from './version.ts';

/** Directory names that are never traversed when discovering manifests. */
export const CATALOG_SKIPPED_DIRECTORIES: readonly string[] = ['.git', 'node_modules'];

/** Max issue lines printed per file in the human report (full data stays in JSON/SARIF). */
export const MAX_HUMAN_ISSUES_PER_FILE = 20;

/** Max new/fixed comparison lines printed per section in the human report. */
export const MAX_HUMAN_COMPARISON_ITEMS = 20;

export type CatalogFindingCode = 'CATALOG-DUPLICATE-NAME' | 'CATALOG-NAME-PATH-MISMATCH';

export type CatalogFindingSeverity = 'error' | 'warning';

export interface CatalogFinding {
  code: CatalogFindingCode;
  severity: CatalogFindingSeverity;
  message: string;
  /** Manifest `name` involved, when known. */
  name: string | null;
  /** Relative paths (forward slashes, sorted) of the involved manifests. */
  files: string[];
}

export interface CatalogFileResult {
  /** Path relative to the target directory, using forward slashes. */
  file: string;
  ok: boolean;
  name: string | null;
  status: string | null;
  network: string | null;
  /** Only populated for valid manifests (from the parsed manifest). */
  base_url: string | null;
  errors: ManifestIssue[];
  warnings: ManifestIssue[];
  summary: {
    errors: number;
    warnings: number;
  };
}

export interface CatalogSummary {
  filesTotal: number;
  filesPass: number;
  filesFail: number;
  /** Total manifest-level errors across all files. */
  errors: number;
  /** Total manifest-level warnings across all files. */
  warnings: number;
  /** Total catalog-level findings (errors + warnings). */
  catalogFindings: number;
  catalogErrors: number;
  catalogWarnings: number;
  verdict: 'pass' | 'fail';
}

export type CatalogIssueKind =
  | 'manifest-error'
  | 'manifest-warning'
  | 'catalog-error'
  | 'catalog-warning';

/**
 * Normalized issue used for baseline comparison. `key` is the stable,
 * line-number-independent identity; `message` is informational only and does
 * not participate in matching.
 */
export interface CatalogComparisonItem {
  kind: CatalogIssueKind;
  severity: 'error' | 'warning';
  code: string;
  /** Manifest relative path (manifest issues) or first involved file (catalog findings). */
  file: string;
  /** All involved relative paths (single element for manifest issues, sorted for catalog findings). */
  files: string[];
  /** JSONPath for manifest issues; null for catalog findings. */
  path: string | null;
  /** Manifest/finding name when known. */
  name: string | null;
  message: string;
  key: string;
}

export interface CatalogComparison {
  /** Current issues with no matching occurrence left in the baseline (current report order). */
  new: CatalogComparisonItem[];
  /** Baseline issues not matched by any current occurrence (baseline report order). */
  fixed: CatalogComparisonItem[];
  /** Number of current occurrences matched 1:1 against baseline occurrences. */
  unchangedCount: number;
  newErrors: number;
  newWarnings: number;
  resolvedErrors: number;
  resolvedWarnings: number;
}

export interface CatalogBaselineReference {
  /** Baselines file path exactly as passed on the CLI / options. */
  file: string;
  /** Verbatim summary copied from the baseline report. */
  summary: CatalogSummary;
}

export type CatalogBaselineState = 'new' | 'unchanged';

export interface CatalogReport {
  reportVersion: 1;
  tool: {
    name: string;
    version: string;
  };
  target: {
    directory: string;
  };
  scope: {
    staticManifestChecksOnly: true;
    networkRequestsSent: false;
    onChainSettlementVerified: false;
  };
  options: {
    failOnWarn: boolean;
    /** Present only when a baseline was supplied (kept absent otherwise for compatibility). */
    failOnNew?: boolean;
  };
  files: CatalogFileResult[];
  catalogFindings: CatalogFinding[];
  summary: CatalogSummary;
  /** Present only when `baseline` was supplied. */
  baseline?: CatalogBaselineReference;
  /** Present only when `baseline` was supplied. */
  comparison?: CatalogComparison;
}

export interface CheckCatalogOptions {
  directory: string;
  failOnWarn?: boolean;
  /** Path to a previous `check-catalog --format json` report to compare against. */
  baseline?: string;
  /** With `baseline`: compute comparison only; exit-code policy is applied by the CLI. */
  failOnNew?: boolean;
}

/** True for files that are treated as service manifests: `service.yaml` or `*.service.yaml`. */
export function isCatalogManifestName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower === 'service.yaml' || lower.endsWith('.service.yaml');
}

function toPosixPath(path: string): string {
  return path.split(sep).join('/');
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertCatalogDirectory(directory: string): void {
  if (directory.trim() === '') {
    throw new DoctorOperationalError('DIRECTORY_NOT_FOUND', 'catalog directory path is empty');
  }
  let stats;
  try {
    stats = statSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new DoctorOperationalError(
        'DIRECTORY_NOT_FOUND',
        `catalog directory does not exist: ${directory}`,
      );
    }
    throw new DoctorOperationalError(
      'DIRECTORY_READ_FAILED',
      `could not access catalog directory ${directory}: ${errorMessage(error)}`,
    );
  }
  if (!stats.isDirectory()) {
    throw new DoctorOperationalError(
      'NOT_A_DIRECTORY',
      `catalog target is not a directory: ${directory}`,
    );
  }
}

function discoverManifestFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      throw new DoctorOperationalError(
        'DIRECTORY_READ_FAILED',
        `could not read catalog directory ${current}: ${errorMessage(error)}`,
      );
    }
    for (const entry of entries) {
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!CATALOG_SKIPPED_DIRECTORIES.includes(entry.name)) walk(absolute);
      } else if (entry.isFile() && isCatalogManifestName(entry.name)) {
        found.push(absolute);
      }
    }
  };
  walk(root);
  return found.map((absolute) => relative(root, absolute)).map(toPosixPath).sort(codeUnitCompare);
}

function parentDirectoryOf(relativePath: string): string | null {
  const index = relativePath.lastIndexOf('/');
  return index === -1 ? null : relativePath.slice(0, index);
}

function buildCatalogFindings(files: CatalogFileResult[]): CatalogFinding[] {
  const findings: CatalogFinding[] = [];

  const filesByName = new Map<string, string[]>();
  for (const file of files) {
    if (file.name === null) continue;
    const list = filesByName.get(file.name) ?? [];
    list.push(file.file);
    filesByName.set(file.name, list);
  }
  const duplicateNames = [...filesByName.keys()]
    .filter((name) => (filesByName.get(name) ?? []).length > 1)
    .sort(codeUnitCompare);
  for (const name of duplicateNames) {
    const involved = [...(filesByName.get(name) ?? [])].sort(codeUnitCompare);
    findings.push({
      code: 'CATALOG-DUPLICATE-NAME',
      severity: 'error',
      name,
      files: involved,
      message: `服务名 "${name}" 在 ${involved.length} 个 manifest 中重复：${involved.join(', ')}`,
    });
  }

  for (const file of files) {
    if (!file.ok || file.name === null) continue;
    const parent = parentDirectoryOf(file.file);
    if (parent === null) continue;
    const directoryName = parent.slice(parent.lastIndexOf('/') + 1);
    if (directoryName === file.name) continue;
    findings.push({
      code: 'CATALOG-NAME-PATH-MISMATCH',
      severity: 'warning',
      name: file.name,
      files: [file.file],
      message: `manifest 所在目录 "${parent}" 与服务名 "${file.name}" 不一致（约定为 <name>/service.yaml；启发式警告）`,
    });
  }

  return findings;
}

/**
 * Stable comparison key for a manifest-level issue:
 * severity + manifest relative path + rule code + JSONPath.
 * Source line numbers and messages are intentionally excluded.
 */
export function manifestIssueKey(
  severity: 'error' | 'warning',
  file: string,
  code: string,
  path: string,
): string {
  return `manifest:${severity}:${JSON.stringify([file, code, path])}`;
}

/**
 * Stable comparison key for a catalog-level finding:
 * severity + code + involved manifest name + sorted involved relative paths.
 */
export function catalogFindingKey(
  severity: 'error' | 'warning',
  code: string,
  name: string | null,
  files: readonly string[],
): string {
  const normalizedFiles = [...files].sort(codeUnitCompare);
  return `catalog:${severity}:${JSON.stringify([code, name, normalizedFiles])}`;
}

/** Flatten a report into its issues in canonical order (files -> errors/warnings -> catalog findings). */
export function collectCatalogIssues(report: CatalogReport): CatalogComparisonItem[] {
  const items: CatalogComparisonItem[] = [];
  for (const file of report.files) {
    for (const issue of file.errors) {
      items.push({
        kind: 'manifest-error',
        severity: 'error',
        code: issue.code,
        file: file.file,
        files: [file.file],
        path: issue.path,
        name: file.name,
        message: issue.message,
        key: manifestIssueKey('error', file.file, issue.code, issue.path),
      });
    }
    for (const issue of file.warnings) {
      items.push({
        kind: 'manifest-warning',
        severity: 'warning',
        code: issue.code,
        file: file.file,
        files: [file.file],
        path: issue.path,
        name: file.name,
        message: issue.message,
        key: manifestIssueKey('warning', file.file, issue.code, issue.path),
      });
    }
  }
  for (const finding of report.catalogFindings) {
    const severity = finding.severity;
    const files = [...finding.files].sort(codeUnitCompare);
    items.push({
      kind: severity === 'error' ? 'catalog-error' : 'catalog-warning',
      severity,
      code: finding.code,
      file: files[0] ?? '',
      files,
      path: null,
      name: finding.name,
      message: finding.message,
      key: catalogFindingKey(severity, finding.code, finding.name, files),
    });
  }
  return items;
}

/**
 * Multiset comparison of current vs baseline issue occurrences.
 *
 * For each key, the first `min(currentCount, baselineCount)` current
 * occurrences (in canonical order) are matched as unchanged; any extra current
 * occurrences are `new`. Leftover baseline occurrences are `fixed`.
 */
export function compareCatalogIssues(
  current: readonly CatalogComparisonItem[],
  baseline: readonly CatalogComparisonItem[],
): CatalogComparison {
  const remainingBaseline = new Map<string, number>();
  for (const item of baseline) {
    remainingBaseline.set(item.key, (remainingBaseline.get(item.key) ?? 0) + 1);
  }
  const newItems: CatalogComparisonItem[] = [];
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
  const fixedItems: CatalogComparisonItem[] = [];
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
    newErrors: newItems.filter((item) => item.severity === 'error').length,
    newWarnings: newItems.filter((item) => item.severity === 'warning').length,
    resolvedErrors: fixedItems.filter((item) => item.severity === 'error').length,
    resolvedWarnings: fixedItems.filter((item) => item.severity === 'warning').length,
  };
}

/** Pure comparison between two catalog reports (current vs baseline). */
export function computeCatalogComparison(current: CatalogReport, baseline: CatalogReport): CatalogComparison {
  return compareCatalogIssues(collectCatalogIssues(current), collectCatalogIssues(baseline));
}

/**
 * Baseline classification for each current issue in canonical order
 * (same order as `collectCatalogIssues`). Returns null when the report has no
 * `comparison` section. Mirrors `compareCatalogIssues`: the first
 * `total - new` occurrences of each key are `unchanged`, the rest are `new`.
 */
export function catalogIssueBaselineStates(report: CatalogReport): CatalogBaselineState[] | null {
  if (!report.comparison) return null;
  const newCounts = new Map<string, number>();
  for (const item of report.comparison.new) {
    newCounts.set(item.key, (newCounts.get(item.key) ?? 0) + 1);
  }
  const items = collectCatalogIssues(report);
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

const SUMMARY_NUMBER_FIELDS = [
  'filesTotal',
  'filesPass',
  'filesFail',
  'errors',
  'warnings',
  'catalogFindings',
  'catalogErrors',
  'catalogWarnings',
] as const;

/** Returns null when `value` is a structurally valid check-catalog JSON report, else a reason. */
function baselineValidationError(value: unknown): string | null {
  if (!isRecord(value)) return 'top-level value must be a JSON object';
  if (value.reportVersion !== 1) return 'reportVersion must be 1';
  if (!Array.isArray(value.files)) return 'files must be an array';
  if (!Array.isArray(value.catalogFindings)) return 'catalogFindings must be an array';
  if (!isRecord(value.summary)) return 'summary must be an object';
  for (const field of SUMMARY_NUMBER_FIELDS) {
    const fieldValue = value.summary[field];
    if (typeof fieldValue !== 'number' || !Number.isInteger(fieldValue) || fieldValue < 0) {
      return `summary.${field} must be a non-negative integer`;
    }
  }
  if (value.summary.verdict !== 'pass' && value.summary.verdict !== 'fail') {
    return 'summary.verdict must be "pass" or "fail"';
  }
  for (let i = 0; i < value.files.length; i += 1) {
    const entry = value.files[i];
    if (!isRecord(entry)) return `files[${i}] must be an object`;
    if (typeof entry.file !== 'string' || entry.file === '') {
      return `files[${i}].file must be a non-empty string`;
    }
    if (entry.name !== null && typeof entry.name !== 'string') {
      return `files[${i}].name must be a string or null`;
    }
    for (const listName of ['errors', 'warnings'] as const) {
      const list = entry[listName];
      if (!Array.isArray(list)) return `files[${i}].${listName} must be an array`;
      for (let j = 0; j < list.length; j += 1) {
        const issue = list[j];
        if (
          !isRecord(issue) ||
          typeof issue.code !== 'string' ||
          typeof issue.path !== 'string' ||
          typeof issue.message !== 'string'
        ) {
          return `files[${i}].${listName}[${j}] must have string code, path and message`;
        }
      }
    }
  }
  for (let i = 0; i < value.catalogFindings.length; i += 1) {
    const finding = value.catalogFindings[i];
    if (!isRecord(finding)) return `catalogFindings[${i}] must be an object`;
    if (typeof finding.code !== 'string' || finding.code === '') {
      return `catalogFindings[${i}].code must be a non-empty string`;
    }
    if (finding.severity !== 'error' && finding.severity !== 'warning') {
      return `catalogFindings[${i}].severity must be "error" or "warning"`;
    }
    if (
      !Array.isArray(finding.files) ||
      finding.files.some((entry) => typeof entry !== 'string' || entry === '')
    ) {
      return `catalogFindings[${i}].files must be an array of non-empty strings`;
    }
    if (finding.name !== null && typeof finding.name !== 'string') {
      return `catalogFindings[${i}].name must be a string or null`;
    }
    if (typeof finding.message !== 'string') {
      return `catalogFindings[${i}].message must be a string`;
    }
  }
  return null;
}

/**
 * Read and validate a baseline JSON report produced by `check-catalog --format json`.
 *
 * Errors (all `DoctorOperationalError`, CLI exit 2):
 *   - BASELINE_READ_FAILED: path empty or file missing/unreadable
 *   - BASELINE_INVALID: not valid JSON or not a check-catalog JSON report
 */
export function loadBaselineReport(file: string): CatalogReport {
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
      `could not read baseline file ${file}${code !== undefined ? ` (${code})` : ''}: ${errorMessage(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new DoctorOperationalError(
      'BASELINE_INVALID',
      `baseline file ${file} is not valid JSON: ${errorMessage(error)}`,
    );
  }
  const reason = baselineValidationError(parsed);
  if (reason !== null) {
    throw new DoctorOperationalError(
      'BASELINE_INVALID',
      `baseline file ${file} is not a valid check-catalog JSON report: ${reason}`,
    );
  }
  return parsed as CatalogReport;
}

/**
 * Validate every manifest under `directory` and build a deterministic report.
 *
 * Errors (all `DoctorOperationalError`, CLI exit 2):
 *   - DIRECTORY_NOT_FOUND / NOT_A_DIRECTORY / DIRECTORY_READ_FAILED
 *   - CATALOG_EMPTY: no `service.yaml` / `*.service.yaml` found
 *   - FILE_READ_FAILED: a discovered manifest could not be read
 *   - BASELINE_READ_FAILED / BASELINE_INVALID: baseline report unreadable or malformed
 *   - BASELINE_REQUIRED: `failOnNew` set without a baseline path
 */
export function checkCatalog(options: CheckCatalogOptions): CatalogReport {
  const directory = options.directory;
  const failOnWarn = options.failOnWarn ?? false;
  const failOnNew = options.failOnNew ?? false;
  if (failOnNew && options.baseline === undefined) {
    throw new DoctorOperationalError('BASELINE_REQUIRED', 'failOnNew requires a baseline report path');
  }
  assertCatalogDirectory(directory);
  const baselineReport = options.baseline !== undefined ? loadBaselineReport(options.baseline) : null;

  const relativeFiles = discoverManifestFiles(directory);
  if (relativeFiles.length === 0) {
    throw new DoctorOperationalError(
      'CATALOG_EMPTY',
      `no service.yaml or *.service.yaml manifests found under ${directory}`,
    );
  }

  const files: CatalogFileResult[] = [];
  for (const relativeFile of relativeFiles) {
    const outcome = parseManifestFile(join(directory, ...relativeFile.split('/')));
    const { check } = outcome;
    const manifest: ParsedManifest | null = outcome.manifest;
    files.push({
      file: relativeFile,
      ok: check.ok,
      name: check.name,
      status: check.status,
      network: check.network,
      base_url: manifest?.base_url ?? null,
      errors: check.errors,
      warnings: check.warnings,
      summary: { ...check.summary },
    });
  }

  const catalogFindings = buildCatalogFindings(files);
  const filesFail = files.filter((file) => !file.ok).length;
  const errors = files.reduce((total, file) => total + file.errors.length, 0);
  const warnings = files.reduce((total, file) => total + file.warnings.length, 0);
  const catalogErrors = catalogFindings.filter((finding) => finding.severity === 'error').length;
  const catalogWarnings = catalogFindings.filter((finding) => finding.severity === 'warning').length;
  const verdict: CatalogSummary['verdict'] = filesFail > 0 || catalogErrors > 0 ? 'fail' : 'pass';

  const report: CatalogReport = {
    reportVersion: 1,
    tool: { name: TOOL_NAME, version: VERSION },
    target: { directory },
    scope: {
      staticManifestChecksOnly: true,
      networkRequestsSent: false,
      onChainSettlementVerified: false,
    },
    options: baselineReport === null ? { failOnWarn } : { failOnWarn, failOnNew },
    files,
    catalogFindings,
    summary: {
      filesTotal: files.length,
      filesPass: files.length - filesFail,
      filesFail,
      errors,
      warnings,
      catalogFindings: catalogFindings.length,
      catalogErrors,
      catalogWarnings,
      verdict,
    },
  };
  if (baselineReport !== null) {
    report.baseline = {
      file: options.baseline as string,
      summary: { ...baselineReport.summary },
    };
    report.comparison = computeCatalogComparison(report, baselineReport);
  }
  return report;
}

export function formatCatalogJsonReport(report: CatalogReport): string {
  return JSON.stringify(report, null, 2);
}

function formatComparisonItem(item: CatalogComparisonItem): string {
  const severity = item.severity === 'error' ? 'ERROR' : 'WARN';
  if (item.path !== null) {
    return `[${severity}] manifest ${item.file} ${item.code} ${item.path}: ${item.message}`;
  }
  return `[${severity}] catalog ${item.code} (${item.files.join(', ')}): ${item.message}`;
}

function appendComparisonDetails(
  lines: string[],
  label: string,
  items: readonly CatalogComparisonItem[],
): void {
  if (items.length === 0) {
    lines.push(`${label}: 无`);
    return;
  }
  lines.push(`${label}:`);
  for (const item of items.slice(0, MAX_HUMAN_COMPARISON_ITEMS)) {
    lines.push(`      ${formatComparisonItem(item)}`);
  }
  if (items.length > MAX_HUMAN_COMPARISON_ITEMS) {
    lines.push(
      `      … 还有 ${items.length - MAX_HUMAN_COMPARISON_ITEMS} 条（完整列表见 --format json）`,
    );
  }
}

export function formatCatalogHumanReport(report: CatalogReport): string {
  const { summary } = report;
  const lines: string[] = [];
  lines.push(`${report.tool.name} v${report.tool.version} — service.yaml 目录批量校验`);
  lines.push('');
  lines.push(`目录      : ${report.target.directory}`);
  lines.push(
    `结论      : ${summary.verdict.toUpperCase()} — ${summary.filesTotal} 个 manifest（${summary.filesPass} pass / ${summary.filesFail} fail）· ${summary.errors} error(s) / ${summary.warnings} warning(s) · ${summary.catalogFindings} catalog finding(s)（${summary.catalogErrors} error / ${summary.catalogWarnings} warning）`,
  );
  lines.push(
    `校验范围  : 仅静态 manifest 校验${summary.warnings + summary.catalogWarnings > 0 ? '（存在 warning；--fail-on-warn 时可阻断）' : ''}`,
  );
  lines.push('');
  lines.push('范围说明  : 仅读取本地 service.yaml / *.service.yaml 并复用 check-manifest 规则；不发任何网络请求、不检查服务是否部署或可支付、不验证链上结算。');
  lines.push('');
  lines.push('文件结果');
  lines.push('--------');
  for (const file of report.files) {
    lines.push(
      `[${file.ok ? 'PASS' : 'FAIL'}] ${file.file}  name=${file.name ?? '—'} · status=${file.status ?? '—'} · network=${file.network ?? '—'} · base_url=${file.base_url ?? '—'} · ${file.summary.errors} error(s) / ${file.summary.warnings} warning(s)`,
    );
    for (const entry of file.errors.slice(0, MAX_HUMAN_ISSUES_PER_FILE)) {
      lines.push(`      [ERROR] ${entry.code} ${entry.path}: ${entry.message}`);
    }
    if (file.errors.length > MAX_HUMAN_ISSUES_PER_FILE) {
      lines.push(`      … 还有 ${file.errors.length - MAX_HUMAN_ISSUES_PER_FILE} 条 error（完整列表见 --format json）`);
    }
    for (const entry of file.warnings.slice(0, MAX_HUMAN_ISSUES_PER_FILE)) {
      lines.push(`      [WARN] ${entry.code} ${entry.path}: ${entry.message}`);
    }
    if (file.warnings.length > MAX_HUMAN_ISSUES_PER_FILE) {
      lines.push(`      … 还有 ${file.warnings.length - MAX_HUMAN_ISSUES_PER_FILE} 条 warning（完整列表见 --format json）`);
    }
  }
  if (report.catalogFindings.length > 0) {
    lines.push('');
    lines.push('目录级问题');
    lines.push('----------');
    for (const finding of report.catalogFindings) {
      lines.push(
        `[${finding.severity === 'error' ? 'ERROR' : 'WARN'}] ${finding.code} ${finding.message}`,
      );
    }
  }
  lines.push('');
  lines.push(
    `汇总      : filesTotal=${summary.filesTotal} filesPass=${summary.filesPass} filesFail=${summary.filesFail} errors=${summary.errors} warnings=${summary.warnings} catalogFindings=${summary.catalogFindings} catalogErrors=${summary.catalogErrors} catalogWarnings=${summary.catalogWarnings} verdict=${summary.verdict}`,
  );
  if (report.baseline && report.comparison) {
    const { baseline, comparison } = report;
    const baselineSummary = baseline.summary;
    lines.push('');
    lines.push('基线对比');
    lines.push('--------');
    lines.push(`基线文件  : ${baseline.file}`);
    lines.push(
      `基线汇总  : filesTotal=${baselineSummary.filesTotal} filesPass=${baselineSummary.filesPass} filesFail=${baselineSummary.filesFail} errors=${baselineSummary.errors} warnings=${baselineSummary.warnings} catalogFindings=${baselineSummary.catalogFindings} catalogErrors=${baselineSummary.catalogErrors} catalogWarnings=${baselineSummary.catalogWarnings} verdict=${baselineSummary.verdict}`,
    );
    lines.push(
      `对比计数  : new=${comparison.new.length}（error ${comparison.newErrors} / warning ${comparison.newWarnings}）· fixed=${comparison.fixed.length}（error ${comparison.resolvedErrors} / warning ${comparison.resolvedWarnings}）· unchanged=${comparison.unchangedCount}`,
    );
    appendComparisonDetails(lines, '新增明细', comparison.new);
    appendComparisonDetails(lines, '已修复明细', comparison.fixed);
  }
  lines.push('校验依据: gokite-ai/kite-x402-services schema/service.schema.json (slice at commit 893a2750).');
  return `${lines.join('\n')}\n`;
}
