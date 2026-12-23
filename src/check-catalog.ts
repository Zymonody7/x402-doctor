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
 * This command is purely local and offline: it reads files, performs no
 * network requests, never signs or broadcasts anything, and proves nothing
 * about deployment or on-chain settlement.
 */
import { readdirSync, statSync } from 'node:fs';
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
  };
  files: CatalogFileResult[];
  catalogFindings: CatalogFinding[];
  summary: CatalogSummary;
}

export interface CheckCatalogOptions {
  directory: string;
  failOnWarn?: boolean;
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
 * Validate every manifest under `directory` and build a deterministic report.
 *
 * Errors (all `DoctorOperationalError`, CLI exit 2):
 *   - DIRECTORY_NOT_FOUND / NOT_A_DIRECTORY / DIRECTORY_READ_FAILED
 *   - CATALOG_EMPTY: no `service.yaml` / `*.service.yaml` found
 *   - FILE_READ_FAILED: a discovered manifest could not be read
 */
export function checkCatalog(options: CheckCatalogOptions): CatalogReport {
  const directory = options.directory;
  const failOnWarn = options.failOnWarn ?? false;
  assertCatalogDirectory(directory);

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

  return {
    reportVersion: 1,
    tool: { name: TOOL_NAME, version: VERSION },
    target: { directory },
    scope: {
      staticManifestChecksOnly: true,
      networkRequestsSent: false,
      onChainSettlementVerified: false,
    },
    options: { failOnWarn },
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
}

export function formatCatalogJsonReport(report: CatalogReport): string {
  return JSON.stringify(report, null, 2);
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
  lines.push('校验依据: gokite-ai/kite-x402-services schema/service.schema.json (slice at commit 893a2750).');
  return `${lines.join('\n')}\n`;
}
