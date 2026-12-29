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
 *
 * `facilitator --format sarif` always lists the fixed `FAC-001`..`FAC-007`
 * catalog (`FAC-007` warn-only -> "warning") and points at the probed
 * `/supported` URL. `chain-check --format sarif` always lists the fixed
 * `CHAIN-001`..`CHAIN-010` catalog (`CHAIN-007` warn-only -> "warning";
 * `CHAIN-004`/`CHAIN-009` can fail or warn, so their result level follows the
 * finding) and points at the primary RPC URL.
 */
import type { ChainCheckReport } from './chain-check.ts';
import { keccak256Hex } from './crypto/keccak.ts';
import {
  catalogIssueBaselineStates,
  type CatalogBaselineState,
  type CatalogReport,
} from './check-catalog.ts';
import type { FacilitatorCheckReport } from './facilitator-check.ts';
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
 * Rule metadata for `facilitator --format sarif`, derived from the fixed
 * `FAC-001`..`FAC-007` catalog in `src/facilitator-check.ts`.
 *
 * `FAC-007` (signers metadata covers EVM) is warn-only, so its advertised
 * default SARIF level is "warning"; `FAC-001`..`FAC-006` can fail and keep
 * the "error" default. All seven rules are always listed in `driver.rules`.
 */
const FAC_WARN_ONLY_RULE_IDS = new Set(['FAC-007']);

const FAC_RULE_META: ReadonlyArray<{ id: string; title: string; summary: string }> = [
  {
    id: 'FAC-001',
    title: '/supported 端点可访问',
    summary:
      'A single read-only GET <facilitator>/supported returns HTTP 200 with a JSON object.',
  },
  {
    id: 'FAC-002',
    title: '/supported 响应是 JSON 对象',
    summary: 'The /supported response body parses as a JSON object (not an array, string or empty body).',
  },
  {
    id: 'FAC-003',
    title: 'kinds 数组结构合法',
    summary:
      'The kinds array is present and every entry has an integer x402Version, a non-empty scheme and a non-empty network.',
  },
  {
    id: 'FAC-004',
    title: 'Kite 主网 eip155:2366 已声明为 x402 v2 exact',
    summary: 'The facilitator advertises eip155:2366 with x402Version 2 and a configured scheme (default exact).',
  },
  {
    id: 'FAC-005',
    title: 'Kite 测试网 eip155:2368 已声明为 x402 v2 exact',
    summary: 'The facilitator advertises eip155:2368 with x402Version 2 and a configured scheme (default exact).',
  },
  {
    id: 'FAC-006',
    title: '不存在版本或 scheme 不受支持的 Kite 条款',
    summary: 'No Kite kind entry uses an unsupported x402Version or a scheme outside the configured schemes.',
  },
  {
    id: 'FAC-007',
    title: 'signers 元数据覆盖 EVM 链',
    summary:
      'The signers metadata lists eip155:* or a concrete Kite network signer address. Informational warning only; never fails.',
  },
];

export const FAC_SARIF_RULES: readonly SarifRule[] = FAC_RULE_META.map((meta) => ({
  id: meta.id,
  name: meta.id,
  shortDescription: { text: meta.title },
  fullDescription: { text: meta.summary },
  helpUri: SARIF_HELP_URI,
  defaultConfiguration: {
    level: FAC_WARN_ONLY_RULE_IDS.has(meta.id) ? 'warning' : 'error',
  },
  properties: {
    group: 'facilitator',
    when: 'get-supported',
    title: meta.title,
    ...(FAC_WARN_ONLY_RULE_IDS.has(meta.id) ? { warnOnly: true } : {}),
  },
}));

/**
 * Rule metadata for `chain-check --format sarif`, derived from the fixed
 * `CHAIN-001`..`CHAIN-010` catalog in `src/chain-check.ts`.
 *
 * Only `CHAIN-007` (symbol) is warn-only, so its advertised default SARIF
 * level is "warning". `CHAIN-004` (version) and `CHAIN-009` (EIP-1967 slot)
 * can both fail and warn depending on the branch, so their default level is
 * "error" and each result's level follows the finding status (fail -> error,
 * warn -> warning). Every other rule can fail and keeps the "error" default.
 * All ten rules are always listed in `driver.rules`.
 */
const CHAIN_WARN_ONLY_RULE_IDS = new Set(['CHAIN-007']);

const CHAIN_RULE_META: ReadonlyArray<{ id: string; title: string; summary: string }> = [
  {
    id: 'CHAIN-001',
    title: 'RPC 可达且 eth_chainId 返回合法 JSON-RPC 结果',
    summary: 'The configured RPC is reachable and eth_chainId returns a valid JSON-RPC 2.0 result.',
  },
  {
    id: 'CHAIN-002',
    title: 'eth_chainId 与配置的 Kite 网络一致',
    summary: 'The eth_chainId value matches the configured Kite chain ID (2368 testnet / 2366 mainnet).',
  },
  {
    id: 'CHAIN-003',
    title: 'token name() 与配置的 EIP-712 name 一致',
    summary: 'The asset contract name() matches the configured EIP-712 domain name.',
  },
  {
    id: 'CHAIN-004',
    title: 'token version() 与配置的 EIP-712 version 一致',
    summary:
      'The asset contract version() matches the configured EIP-712 version. A reverting or empty version() is a warning (the authoritative check is CHAIN-006 DOMAIN_SEPARATOR); other call/decode/mismatch failures are errors.',
  },
  {
    id: 'CHAIN-005',
    title: 'token decimals() 与配置一致',
    summary: 'The asset contract decimals() matches the configured decimals.',
  },
  {
    id: 'CHAIN-006',
    title: '链上 DOMAIN_SEPARATOR() 与本地 EIP-712 计算一致',
    summary:
      'The on-chain DOMAIN_SEPARATOR() equals the locally computed EIP-712 domain separator for name/version/chainId/verifyingContract=asset.',
  },
  {
    id: 'CHAIN-007',
    title: 'token symbol() 与配置一致（仅提示）',
    summary:
      'The asset contract symbol() matches the configured symbol. Informational warning only; never fails.',
  },
  {
    id: 'CHAIN-008',
    title: '资产地址存在合约代码（eth_getCode）',
    summary: 'eth_getCode(asset) returns non-empty bytecode.',
  },
  {
    id: 'CHAIN-009',
    title: 'EIP-1967 代理实现槽检查（eth_getStorageAt）',
    summary:
      'The EIP-1967 implementation slot is read. A zero slot passes (not a proxy); a non-zero slot must point at an implementation address with bytecode; a failed slot read is a warning, invalid slot values are errors.',
  },
  {
    id: 'CHAIN-010',
    title: '多 RPC 交叉验证：各 RPC 返回的只读链上结果一致',
    summary:
      'With two or more --rpc URLs, compares chainId, name, version (when available), decimals, symbol, DOMAIN_SEPARATOR, asset code presence + Keccak-256 code hash and EIP-1967 proxy state across RPCs. Any discrepancy or failed RPC fails the check.',
  },
];

export const CHAIN_SARIF_RULES: readonly SarifRule[] = CHAIN_RULE_META.map((meta) => ({
  id: meta.id,
  name: meta.id,
  shortDescription: { text: meta.title },
  fullDescription: { text: meta.summary },
  helpUri: SARIF_HELP_URI,
  defaultConfiguration: {
    level: CHAIN_WARN_ONLY_RULE_IDS.has(meta.id) ? 'warning' : 'error',
  },
  properties: {
    group: 'chain',
    when: 'read-only-rpc',
    title: meta.title,
    ...(CHAIN_WARN_ONLY_RULE_IDS.has(meta.id) ? { warnOnly: true } : {}),
  },
}));

/**
 * Short, deterministic evidence digest for SARIF `message.text`. The full
 * evidence object stays in `properties.evidence`; both never contain request
 * credentials, raw response bodies or full bytecode.
 */
function evidenceDigest(evidence: Record<string, unknown>, maxLength = 220): string {
  const text = stableStringify(evidence);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function sarifFindingMessage(
  title: string,
  message: string,
  evidence: Record<string, unknown>,
): string {
  return `${title}：${message}（证据：${evidenceDigest(evidence)}）`;
}

/**
 * Build a SARIF 2.1.0 log for a `facilitator` report.
 *
 * - `driver.rules` always contains FAC-001..FAC-007 (FAC_SARIF_RULES order);
 *   FAC-007 defaults to "warning", the rest to "error".
 * - `results` contains every warn/fail finding (pass findings produce no
 *   result): fail -> "error", warn -> "warning".
 * - Every result points at the probed /supported URL
 *   (`toSarifUri(report.target.supportedUrl)`, `region.startLine: 1`) with
 *   ruleId/title/status/httpStatus/targetUrl/evidence in `properties`.
 * - `partialFingerprints["x402Doctor/v1"]` hashes ruleId + status (no
 *   timestamps, messages or ports), so it is stable across runs.
 */
export function buildFacilitatorSarif(report: FacilitatorCheckReport): SarifLog {
  const uri = toSarifUri(report.target.supportedUrl);
  const usedRuleIds = new Set<string>(FAC_SARIF_RULES.map((rule) => rule.id));
  const results: SarifResult[] = [];

  for (const finding of report.findings) {
    if (finding.status === 'pass') continue;
    results.push({
      ruleId: finding.id,
      level: levelForStatus(finding.status),
      message: {
        text: sarifFindingMessage(finding.title, finding.message, finding.evidence),
      },
      locations: locationForUri(uri),
      properties: {
        ruleId: finding.id,
        title: finding.title,
        status: finding.status,
        httpStatus: report.http.status,
        targetUrl: report.target.supportedUrl,
        evidence: finding.evidence,
      },
      partialFingerprints: {
        [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
          ruleId: finding.id,
          status: finding.status,
        }),
      },
    });
  }

  const artifacts = results.length > 0 ? [{ location: { uri } }] : undefined;
  return finalizeLog(
    'x402-doctor/facilitator',
    usedRuleIds,
    results,
    artifacts,
    FAC_SARIF_RULES,
  );
}

/**
 * Build a SARIF 2.1.0 log for a `chain-check` report.
 *
 * - `driver.rules` always contains CHAIN-001..CHAIN-010 (CHAIN_SARIF_RULES
 *   order); CHAIN-007 defaults to "warning", the rest to "error".
 * - `results` contains every warn/fail finding (pass findings produce no
 *   result): fail -> "error", warn -> "warning". In a multi-RPC run a
 *   non-pass CHAIN-010 finding is included too, with the crossCheck
 *   details (rpcCount/comparedFields/discrepancies/verdict) in `properties`.
 * - Every result points at the primary RPC URL (`toSarifUri(report.target.rpcUrl)`,
 *   `region.startLine: 1`), with ruleId/title/status/network/chainId/asset/
 *   rpcUrl/evidence in `properties`.
 * - `partialFingerprints["x402Doctor/v1"]` hashes ruleId + status (no
 *   timestamps, messages or RPC hosts), so it is stable across runs.
 */
export function buildChainCheckSarif(report: ChainCheckReport): SarifLog {
  const uri = toSarifUri(report.target.rpcUrl);
  const usedRuleIds = new Set<string>(CHAIN_SARIF_RULES.map((rule) => rule.id));
  const results: SarifResult[] = [];

  for (const finding of report.findings) {
    if (finding.status === 'pass') continue;
    const properties: Record<string, unknown> = {
      ruleId: finding.id,
      title: finding.title,
      status: finding.status,
      network: report.target.network,
      label: report.target.label,
      chainId: report.target.chainId,
      asset: report.target.asset,
      rpcUrl: report.target.rpcUrl,
      evidence: finding.evidence,
    };
    if (finding.id === 'CHAIN-010' && report.crossCheck !== null) {
      properties.crossCheck = {
        rpcCount: report.crossCheck.rpcCount,
        comparedFields: report.crossCheck.comparedFields,
        discrepancies: report.crossCheck.discrepancies,
        verdict: report.crossCheck.verdict,
      };
    }
    results.push({
      ruleId: finding.id,
      level: levelForStatus(finding.status),
      message: {
        text: sarifFindingMessage(finding.title, finding.message, finding.evidence),
      },
      locations: locationForUri(uri),
      properties,
      partialFingerprints: {
        [SARIF_FINGERPRINT_KEY]: sarifFingerprint({
          ruleId: finding.id,
          status: finding.status,
        }),
      },
    });
  }

  const artifacts = results.length > 0 ? [{ location: { uri } }] : undefined;
  return finalizeLog(
    'x402-doctor/chain-check',
    usedRuleIds,
    results,
    artifacts,
    CHAIN_SARIF_RULES,
  );
}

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
