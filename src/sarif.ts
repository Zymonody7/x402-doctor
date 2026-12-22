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
 */
import { keccak256Hex } from './crypto/keccak.ts';
import { RULE_DEFINITIONS, type RuleDefinition, type RuleFinding } from './rules.ts';
import type { ManifestScanReport } from './scan-manifest.ts';
import type { ScanReport } from './scanner.ts';
import { stableStringify } from './util/stable-json.ts';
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

function finalizeLog(
  automationId: string,
  usedRuleIds: Set<string>,
  results: SarifResult[],
  artifacts?: Array<{ location: { uri: string } }>,
): SarifLog {
  const rules: SarifRule[] = RULE_DEFINITIONS.filter((definition) =>
    usedRuleIds.has(definition.id),
  ).map(sarifRuleFromDefinition);
  if (usedRuleIds.has(X402_NET_RULE_ID)) rules.push(X402_NET_RULE);

  const indexById = new Map(rules.map((rule, index) => [rule.id, index]));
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
  return {
    $schema: SARIF_SCHEMA_URL,
    version: SARIF_VERSION,
    runs: [run],
  };
}

/** Build a SARIF 2.1.0 log for a `scan-manifest` batch report. */
export function buildManifestScanSarif(report: ManifestScanReport): SarifLog {
  const manifestUri = toSarifUri(report.target.file);
  const results: SarifResult[] = [];
  const usedRuleIds = new Set<string>();

  for (const endpoint of report.endpoints) {
    if (endpoint.status === 'scanned') {
      for (const finding of endpoint.findings) {
        if (finding.status === 'pass') continue;
        usedRuleIds.add(finding.id);
        results.push({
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
        });
      }
    } else if (endpoint.status === 'error' && endpoint.error) {
      usedRuleIds.add(X402_NET_RULE_ID);
      results.push({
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
      });
    }
  }

  const artifacts =
    results.length > 0 ? [{ location: { uri: manifestUri } }] : undefined;
  return finalizeLog('x402-doctor/scan-manifest', usedRuleIds, results, artifacts);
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

export function formatSarifLog(log: SarifLog): string {
  return JSON.stringify(log, null, 2);
}
