/**
 * SARIF 2.1.0 output for GitHub code scanning / SARIF viewers.
 *
 * Rules map 1:1 from the stable `X402-001`..`X402-021` catalog for findings
 * that actually appear in a report (fail -> "error", warn -> "warning"; passes
 * are never emitted). Per-endpoint request failures in `scan-manifest` use the
 * synthetic rule id `X402-NET` (not part of the 21 protocol rules; documented
 * as an operational result).
 *
 * Locations point at the manifest file (for `scan-manifest`, line 1) or the
 * scanned URL (for single `scan`), with the endpoint details in `properties`.
 *
 * `verify-manifest --format sarif` uses the same log shape with the five
 * `LIVE-001`..`LIVE-005` rules always listed in `driver.rules` (the live
 * checks are a fixed catalog, not derived from the 21 X402 rules). Results are
 * the non-pass LIVE findings of non-skipped endpoints; endpoint request
 * failures already carry a `LIVE-001` fail finding, so they appear as a
 * `LIVE-001` error result. `artifactLocation.uri` points at the manifest
 * (`region.startLine: 1`), like `scan-manifest` and `check-catalog`.
 */
import { keccak256Hex } from './crypto/keccak.ts';
import {
  catalogIssueBaselineStates,
  type CatalogBaselineState,
  type CatalogReport,
} from './check-catalog.ts';
import { RULE_DEFINITIONS, type RuleDefinition, type RuleFinding } from './rules.ts';
import {
  manifestIssueBaselineStates,
  type ManifestBaselineState,
  type ManifestScanReport,
} from './scan-manifest.ts';
import type { ScanReport } from './scanner.ts';
import { stableStringify } from './util/stable-json.ts';
import { LIVE_RULE_DEFINITIONS, type VerifyManifestReport } from './verify-manifest.ts';
import { TOOL_NAME, VERSION } from './version.ts';

export const SARIF_SCHEMA_URL = 'https://json.schemastore.org/sarif-2.1.0.json';
export const SARIF_VERSION = '2.1.0';
export const SARIF_INFORMATION_URI = 'https://github.com/Zymonody7/x402-doctor';
export const SARIF_HELP_URI = `${SARIF_INFORMATION_URI}/blob/main/README.md`;
export const X402_NET_RULE_ID = 'X402-NET';
export const SARIF_FINGERPRINT_KEY = 'x402Doctor/v1';

export type SarifLevel = 'error' | 'warning' | 'note' | 'none';

export interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  helpUri: string;
  defaultConfiguration: { level: SarifLevel };
  properties: Record<string, unknown>;
}

export interface SarifResult {
  ruleId: string;
  ruleIndex?: number;
  /** Present only when a baseline report was compared (`new` or `unchanged`). */
  baselineState?: CatalogBaselineState | ManifestBaselineState;
  level: SarifLevel;
  message: { text: string };
  locations: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
      region: { startLine: number };
    };
  }>;
  properties: Record<string, unknown>;
  partialFingerprints: Record<string, string>;
}

export interface SarifRun {
  tool: {
    driver: {
      name: string;
      version: string;
      informationUri: string;
      rules: SarifRule[];
    };
  };
  automationDetails: { id: string };
  results: SarifResult[];
  artifacts?: Array<{ location: { uri: string } }>;
  /** Run-level property bag, e.g. baseline comparison summary for `check-catalog`. */
  properties?: Record<string, unknown>;
}

export interface SarifLog {
  $schema: string;
  version: '2.1.0';
  runs: SarifRun[];
}

/** Synthetic operational rule for endpoint request failures in `scan-manifest`. */
export const X402_NET_RULE: SarifRule = {
  id: X402_NET_RULE_ID,
  name: X402_NET_RULE_ID,
  shortDescription: { text: '端点请求失败（操作错误）' },
  fullDescription: {
    text: 'The unpaid HTTP probe for a manifest endpoint failed (network error, timeout, unreadable response body or invalid URL). The endpoint could not be evaluated.',
  },
  helpUri: SARIF_HELP_URI,
  defaultConfiguration: { level: 'error' },
  properties: {
    group: 'operational',
    when: 'always',
    synthetic: true,
    title: '端点请求失败（操作错误）',
  },
};

/**
 * X402-018..X402-021 are warn-only heuristics, so their advertised default
 * SARIF level is "warning" rather than "error". Every other rule can fail and
 * keeps the "error" default.
 */
const WARN_ONLY_RULE_IDS = new Set(['X402-018', 'X402-019', 'X402-020', 'X402-021']);

function sarifRuleFromDefinition(definition: RuleDefinition): SarifRule {
  return {
    id: definition.id,
    name: definition.id,
    shortDescription: { text: definition.title },
    fullDescription: { text: definition.summary },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: {
      level: WARN_ONLY_RULE_IDS.has(definition.id) ? 'warning' : 'error',
    },
    properties: { group: definition.group, when: definition.when, title: definition.title },
  };
}

/**
 * Convert a manifest path or URL into a SARIF artifactLocation.uri:
 *   - http(s) URLs are kept verbatim
 *   - relative filesystem paths use forward slashes, drop a leading "./" and
 *     are percent-encoded (RFC 3986 URI reference)
 *   - absolute POSIX paths become file:///... URIs
 */
export function toSarifUri(location: string): string {
  if (/^https?:\/\//i.test(location)) return location;
  let normalized = location.replace(/\\/g, '/');
  if (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (normalized.startsWith('/')) return `file://${encodeURI(normalized)}`;
  return encodeURI(normalized);
}

/** Stable short fingerprint (16 bytes of Keccak-256 over sorted-key JSON). */
export function sarifFingerprint(value: unknown): string {
  return keccak256Hex(stableStringify(value)).slice(0, 34);
}

function levelForStatus(status: RuleFinding['status']): SarifLevel {
  return status === 'fail' ? 'error' : 'warning';
}

function locationForUri(uri: string): SarifResult['locations'] {
  return [
    {
      physicalLocation: {
        artifactLocation: { uri },
        region: { startLine: 1 },
      },
    },
  ];
}

/**
 * Manifest validation rule metadata for `check-catalog --format sarif`.
 * These are the stable `MF-*` codes emitted by `src/manifest.ts`; they are
 * schema-validation codes, not X402 protocol rules.
 */
export const MANIFEST_SARIF_RULES: readonly SarifRule[] = [
  {
    id: 'MF-PARSE',
    name: 'MF-PARSE',
    shortDescription: { text: 'manifest 无法解析（YAML 语法错误或为空）' },
    fullDescription: {
      text: 'The manifest is empty or is not valid YAML, so no schema fields could be checked.',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'error' },
    properties: { group: 'manifest', title: 'manifest 无法解析（YAML 语法错误或为空）' },
  },
  {
    id: 'MF-TYPE',
    name: 'MF-TYPE',
    shortDescription: { text: 'manifest 字段类型错误' },
    fullDescription: {
      text: 'The manifest root or a field has the wrong YAML/JSON type (for example a list instead of an object).',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'error' },
    properties: { group: 'manifest', title: 'manifest 字段类型错误' },
  },
  {
    id: 'MF-REQUIRED',
    name: 'MF-REQUIRED',
    shortDescription: { text: 'manifest 缺少必填字段' },
    fullDescription: {
      text: 'A field required by the Kite service schema is missing (including conditional requirements such as base_url for testnet/live).',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'error' },
    properties: { group: 'manifest', title: 'manifest 缺少必填字段' },
  },
  {
    id: 'MF-VALUE',
    name: 'MF-VALUE',
    shortDescription: { text: 'manifest 字段取值非法' },
    fullDescription: {
      text: 'A manifest field violates the Kite service schema constraints (pattern, length, enum, count or format).',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'error' },
    properties: { group: 'manifest', title: 'manifest 字段取值非法' },
  },
  {
    id: 'MF-CONDITIONAL',
    name: 'MF-CONDITIONAL',
    shortDescription: { text: 'manifest status/network 条件约束不满足' },
    fullDescription: {
      text: 'A conditional schema rule failed: status live requires network eip155:2366 and status testnet requires network eip155:2368.',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'error' },
    properties: { group: 'manifest', title: 'manifest status/network 条件约束不满足' },
  },
  {
    id: 'MF-UNKNOWN-KEY',
    name: 'MF-UNKNOWN-KEY',
    shortDescription: { text: 'manifest 含未知键' },
    fullDescription: {
      text: 'The manifest contains a key that is not allowed by the Kite service schema.',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'error' },
    properties: { group: 'manifest', title: 'manifest 含未知键' },
  },
];

/** Catalog-level finding rule metadata (duplicate names, heuristic path/name mismatch). */
export const CATALOG_SARIF_RULES: readonly SarifRule[] = [
  {
    id: 'CATALOG-DUPLICATE-NAME',
    name: 'CATALOG-DUPLICATE-NAME',
    shortDescription: { text: '目录内多个 manifest 使用相同的服务名' },
    fullDescription: {
      text: 'More than one manifest in the catalog declares the same name. Service names must be unique within a catalog.',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'error' },
    properties: { group: 'catalog', title: '目录内多个 manifest 使用相同的服务名' },
  },
  {
    id: 'CATALOG-NAME-PATH-MISMATCH',
    name: 'CATALOG-NAME-PATH-MISMATCH',
    shortDescription: { text: 'manifest 所在目录名与服务名不一致（启发式警告）' },
    fullDescription: {
      text: 'A valid manifest lives in a directory whose name differs from its name field. The official convention is services/<name>/service.yaml; this is a heuristic warning, not an x402 or schema requirement.',
    },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: 'warning' },
    properties: { group: 'catalog', heuristic: true, title: 'manifest 所在目录名与服务名不一致（启发式警告）' },
  },
];

const CATALOG_RULE_POOL: readonly SarifRule[] = [...MANIFEST_SARIF_RULES, ...CATALOG_SARIF_RULES];

function finalizeLog(
  automationId: string,
  usedRuleIds: Set<string>,
  results: SarifResult[],
  artifacts?: Array<{ location: { uri: string } }>,
  extraRules: readonly SarifRule[] = [],
  runProperties?: Record<string, unknown>,
): SarifLog {
  const rules: SarifRule[] = RULE_DEFINITIONS.filter((definition) =>
    usedRuleIds.has(definition.id),
  ).map(sarifRuleFromDefinition);
  if (usedRuleIds.has(X402_NET_RULE_ID)) rules.push(X402_NET_RULE);
  const indexById = new Map(rules.map((rule, index) => [rule.id, index]));
  for (const rule of extraRules) {
    if (!usedRuleIds.has(rule.id) || indexById.has(rule.id)) continue;
    indexById.set(rule.id, rules.length);
    rules.push(rule);
  }
  for (const result of results) {
    const index = indexById.get(result.ruleId);
    if (index !== undefined) result.ruleIndex = index;
  }

  const run: SarifRun = {
    tool: {
      driver: {
        name: TOOL_NAME,
        version: VERSION,
        informationUri: SARIF_INFORMATION_URI,
        rules,
      },
    },
    automationDetails: { id: automationId },
    results,
  };
  if (artifacts && artifacts.length > 0) run.artifacts = artifacts;
  if (runProperties && Object.keys(runProperties).length > 0) run.properties = runProperties;
  return {
    $schema: SARIF_SCHEMA_URL,
    version: SARIF_VERSION,
    runs: [run],
  };
}

/**
 * LIVE-005 is the only warn-only check in the LIVE catalog (it never fails),
 * so its advertised default SARIF level is "warning". LIVE-001..LIVE-004 can
 * fail and keep the "error" default.
 */
const LIVE_WARN_ONLY_RULE_IDS = new Set(['LIVE-005']);

/**
 * Rule metadata for `verify-manifest --format sarif`, derived 1:1 from
 * `LIVE_RULE_DEFINITIONS` in `src/verify-manifest.ts`. All five rules are
 * always listed in `driver.rules` because the LIVE catalog is fixed.
 */
export const LIVE_SARIF_RULES: readonly SarifRule[] = LIVE_RULE_DEFINITIONS.map((definition) => ({
  id: definition.id,
  name: definition.id,
  shortDescription: { text: definition.title },
  fullDescription: { text: definition.summary },
  helpUri: SARIF_HELP_URI,
  defaultConfiguration: {
    level: LIVE_WARN_ONLY_RULE_IDS.has(definition.id) ? 'warning' : 'error',
  },
  properties: {
    group: 'live',
    when: 'unpaid-probe',
    title: definition.title,
    ...(LIVE_WARN_ONLY_RULE_IDS.has(definition.id) ? { warnOnly: true } : {}),
  },
}));

/**
 * Build a SARIF 2.1.0 log for a `verify-manifest` report.
 *
 * - `driver.rules` always contains LIVE-001..LIVE-005 (LIVE_RULE_DEFINITIONS
 *   order); LIVE-005 defaults to "warning", the rest to "error".
 * - `results` contains every warn/fail LIVE finding of non-skipped endpoints
 *   (pass findings and skipped endpoints produce no result). fail -> "error",
 *   warn -> "warning". Endpoint-level failures (network error, non-402,
 *   unparseable challenge) already carry a LIVE-001 fail finding and therefore
 *   appear as a LIVE-001 error result with `properties.error`.
 * - Every result points at the manifest file (`toSarifUri(manifestFile)`,
 *   `region.startLine: 1`), with the endpoint method/path/httpStatus/evidence
 *   in `properties`.
 * - `partialFingerprints["x402Doctor/v1"]` hashes ruleId + method + manifest
 *   path + status + evidence reason (not the message or resolved URL), so it
 *   is stable across `--base-url` hosts/ports.
 */
export function buildVerifyManifestSarif(report: VerifyManifestReport): SarifLog {
  const manifestUri = toSarifUri(report.target.manifestFile);
  const results: SarifResult[] = [];
  const usedRuleIds = new Set<string>(LIVE_RULE_DEFINITIONS.map((definition) => definition.id));

  for (const endpoint of report.endpoints) {
    if (endpoint.status === 'skipped') continue;
    for (const finding of endpoint.findings) {
      if (finding.status === 'pass') continue;
      const reason =
        typeof finding.evidence.reason === 'string' ? finding.evidence.reason : null;
      const result: SarifResult = {
        ruleId: finding.id,
        level: levelForStatus(finding.status),
        message: {
          text: `[${endpoint.method} ${endpoint.path}] ${finding.title}：${finding.message}`,
        },
        locations: locationForUri(manifestUri),
        properties: {
          endpointIndex: endpoint.index,
          endpointMethod: endpoint.method,
          endpointPath: endpoint.path,
          endpointUrl: endpoint.url,
          httpStatus: endpoint.httpStatus,
          title: finding.title,
          status: finding.status,
          reason,
          evidence: finding.evidence,
          ...(endpoint.error ? { error: endpoint.error } : {}),
        },
        partialFingerprints: {
          [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
            ruleId: finding.id,
            method: endpoint.method,
            path: endpoint.path,
            status: finding.status,
            reason,
          }),
        },
      };
      results.push(result);
    }
  }

  const artifacts = results.length > 0 ? [{ location: { uri: manifestUri } }] : undefined;
  return finalizeLog(
    'x402-doctor/verify-manifest',
    usedRuleIds,
    results,
    artifacts,
    LIVE_SARIF_RULES,
  );
}

/** Build a SARIF 2.1.0 log for a `scan-manifest` batch report. */
export function buildManifestScanSarif(report: ManifestScanReport): SarifLog {
  const manifestUri = toSarifUri(report.target.file);
  const results: SarifResult[] = [];
  const usedRuleIds = new Set<string>();

  // When a baseline was compared, annotate each result in canonical problem
  // order (endpoint order: non-pass findings, then endpoint error) with its
  // baselineState. Fixed problems are not emitted as SARIF results.
  const baselineStates = manifestIssueBaselineStates(report);
  let baselineStateIndex = 0;
  const nextBaselineState = (): ManifestBaselineState | undefined =>
    baselineStates ? baselineStates[baselineStateIndex++] : undefined;

  for (const endpoint of report.endpoints) {
    if (endpoint.status === 'scanned') {
      for (const finding of endpoint.findings) {
        if (finding.status === 'pass') continue;
        usedRuleIds.add(finding.id);
        const baselineState = nextBaselineState();
        const result: SarifResult = {
          ruleId: finding.id,
          level: levelForStatus(finding.status),
          message: {
            text: `[${endpoint.method} ${endpoint.path}] ${finding.title}：${finding.message}`,
          },
          locations: locationForUri(manifestUri),
          properties: {
            endpointIndex: endpoint.index,
            endpointMethod: endpoint.method,
            endpointPath: endpoint.path,
            endpointUrl: endpoint.url,
            httpStatus: endpoint.httpStatus,
            title: finding.title,
            status: finding.status,
            evidence: finding.evidence,
          },
          partialFingerprints: {
            [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
              ruleId: finding.id,
              endpoint: `${endpoint.method} ${endpoint.path}`,
              status: finding.status,
              message: finding.message,
            }),
          },
        };
        if (baselineState !== undefined) result.baselineState = baselineState;
        results.push(result);
      }
    } else if (endpoint.status === 'error' && endpoint.error) {
      usedRuleIds.add(X402_NET_RULE_ID);
      const baselineState = nextBaselineState();
      const result: SarifResult = {
        ruleId: X402_NET_RULE_ID,
        level: 'error',
        message: {
          text: `[${endpoint.method} ${endpoint.path}] 端点请求失败（${endpoint.error.code}）：${endpoint.error.message}`,
        },
        locations: locationForUri(manifestUri),
        properties: {
          endpointIndex: endpoint.index,
          endpointMethod: endpoint.method,
          endpointPath: endpoint.path,
          endpointUrl: endpoint.url,
          title: '端点请求失败（操作错误）',
          status: 'error',
          error: endpoint.error,
        },
        partialFingerprints: {
          [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
            ruleId: X402_NET_RULE_ID,
            endpoint: `${endpoint.method} ${endpoint.path}`,
            code: endpoint.error.code,
          }),
        },
      };
      if (baselineState !== undefined) result.baselineState = baselineState;
      results.push(result);
    }
  }

  const artifacts =
    results.length > 0 ? [{ location: { uri: manifestUri } }] : undefined;
  const runProperties =
    report.baseline && report.comparison
      ? {
          'x402Doctor/baseline': {
            file: report.baseline.file,
            newCount: report.comparison.new.length,
            fixedCount: report.comparison.fixed.length,
            unchangedCount: report.comparison.unchangedCount,
            newFails: report.comparison.newFails,
            newWarns: report.comparison.newWarns,
            resolvedFails: report.comparison.resolvedFails,
            resolvedWarns: report.comparison.resolvedWarns,
            newErrors: report.comparison.newErrors,
            resolvedErrors: report.comparison.resolvedErrors,
            fixed: report.comparison.fixed,
          },
        }
      : undefined;
  return finalizeLog(
    'x402-doctor/scan-manifest',
    usedRuleIds,
    results,
    artifacts,
    [],
    runProperties,
  );
}

/** Build a SARIF 2.1.0 log for a single-endpoint `scan` report. */
export function buildScanSarif(report: ScanReport): SarifLog {
  const uri = toSarifUri(report.target.url);
  const results: SarifResult[] = [];
  const usedRuleIds = new Set<string>();
  for (const finding of report.findings) {
    if (finding.status === 'pass') continue;
    usedRuleIds.add(finding.id);
    results.push({
      ruleId: finding.id,
      level: levelForStatus(finding.status),
      message: { text: `${finding.title}：${finding.message}` },
      locations: locationForUri(uri),
      properties: {
        endpointMethod: report.target.method,
        endpointUrl: report.target.url,
        httpStatus: report.response.status,
        title: finding.title,
        status: finding.status,
        evidence: finding.evidence,
      },
      partialFingerprints: {
        [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
          ruleId: finding.id,
          target: `${report.target.method} ${report.target.url}`,
          status: finding.status,
          message: finding.message,
        }),
      },
    });
  }
  const artifacts = results.length > 0 ? [{ location: { uri } }] : undefined;
  return finalizeLog('x402-doctor/scan', usedRuleIds, results, artifacts);
}

/**
 * Build a SARIF 2.1.0 log for a `check-catalog` report.
 *
 * Only manifest errors/warnings and catalog-level findings are emitted (passing
 * manifests produce no results). Every result points at the manifest's path
 * relative to the catalog directory with `region.startLine: 1` (manifest
 * issues carry a JSONPath, not a source line). Duplicate-name findings point
 * at the first involved manifest and list every involved file in properties.
 */
export function buildCatalogSarif(report: CatalogReport): SarifLog {
  const results: SarifResult[] = [];
  const usedRuleIds = new Set<string>();
  const artifactUris: string[] = [];

  // When a baseline was compared, annotate each result in canonical issue
  // order (files -> errors then warnings -> catalog findings) with its
  // baselineState. Fixed issues are not emitted as SARIF results.
  const baselineStates = catalogIssueBaselineStates(report);
  let baselineStateIndex = 0;
  const nextBaselineState = (): CatalogBaselineState | undefined =>
    baselineStates ? baselineStates[baselineStateIndex++] : undefined;

  const addArtifact = (uri: string): void => {
    if (!artifactUris.includes(uri)) artifactUris.push(uri);
  };

  for (const file of report.files) {
    const uri = toSarifUri(file.file);
    const issueGroups: Array<{ issue: (typeof file.errors)[number]; level: 'error' | 'warning' }> = [
      ...file.errors.map((issue) => ({ issue, level: 'error' as const })),
      ...file.warnings.map((issue) => ({ issue, level: 'warning' as const })),
    ];
    for (const { issue, level } of issueGroups) {
      usedRuleIds.add(issue.code);
      addArtifact(uri);
      const baselineState = nextBaselineState();
      const result: SarifResult = {
        ruleId: issue.code,
        level,
        message: {
          text: `[${file.file}] ${issue.path}: ${issue.message}`,
        },
        locations: locationForUri(uri),
        properties: {
          manifestFile: file.file,
          name: file.name,
          code: issue.code,
          path: issue.path,
          status: level,
        },
        partialFingerprints: {
          [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
            ruleId: issue.code,
            file: file.file,
            path: issue.path,
            message: issue.message,
          }),
        },
      };
      if (baselineState !== undefined) result.baselineState = baselineState;
      results.push(result);
    }
  }

  for (const finding of report.catalogFindings) {
    const primaryUri = toSarifUri(finding.files[0] ?? '');
    const level: SarifLevel = finding.severity === 'error' ? 'error' : 'warning';
    usedRuleIds.add(finding.code);
    addArtifact(primaryUri);
    const baselineState = nextBaselineState();
    const result: SarifResult = {
      ruleId: finding.code,
      level,
      message: { text: finding.message },
      locations: locationForUri(primaryUri),
      properties: {
        code: finding.code,
        severity: finding.severity,
        name: finding.name,
        files: [...finding.files],
        status: finding.severity,
      },
      partialFingerprints: {
        [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
          ruleId: finding.code,
          name: finding.name,
          files: finding.files,
        }),
      },
    };
    if (baselineState !== undefined) result.baselineState = baselineState;
    results.push(result);
  }

  const artifacts =
    artifactUris.length > 0 ? artifactUris.map((uri) => ({ location: { uri } })) : undefined;
  const runProperties =
    report.baseline && report.comparison
      ? {
          'x402Doctor/baseline': {
            file: report.baseline.file,
            newCount: report.comparison.new.length,
            fixedCount: report.comparison.fixed.length,
            unchangedCount: report.comparison.unchangedCount,
            newErrors: report.comparison.newErrors,
            newWarnings: report.comparison.newWarnings,
            resolvedErrors: report.comparison.resolvedErrors,
            resolvedWarnings: report.comparison.resolvedWarnings,
            fixed: report.comparison.fixed,
          },
        }
      : undefined;
  return finalizeLog(
    'x402-doctor/check-catalog',
    usedRuleIds,
    results,
    artifacts,
    CATALOG_RULE_POOL,
    runProperties,
  );
}

export function formatSarifLog(log: SarifLog): string {
  return JSON.stringify(log, null, 2);
}
