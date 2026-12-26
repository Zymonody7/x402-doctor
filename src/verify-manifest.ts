/**
 * `verify-manifest` — check that a Kite x402 service manifest (`service.yaml`)
 * matches what the deployed endpoints actually advertise in their unpaid 402
 * challenges.
 *
 * The manifest is validated first with the same rules as `check-manifest`.
 * Endpoint URLs are planned with `scan-manifest`'s logic (`planEndpointTargets`
 * / `buildEndpointUrl`: base_url + path, `{name}` / `:name` placeholders filled
 * only from primitive `example_request.query` values, unresolved placeholders
 * skipped with a structured reason). Every scannable endpoint is then probed
 * with ONE unpaid HTTP request through `scanUrl`, which reuses the scanner's
 * timeout, `redirect: "manual"`, 128 KiB body cap and challenge parser
 * (`PAYMENT-REQUIRED` v2 header or v1/v2 JSON body). No payment credential is
 * generated or sent; `example_request.headers` and `example_request.body` are
 * NOT sent.
 *
 * Each verified endpoint gets five stable findings in a namespace separate from
 * the 21 `X402-*` protocol rules:
 *
 *   LIVE-001  HTTP 402 + parseable x402 challenge           pass | fail
 *   LIVE-002  manifest pay_to == payTo of matching accepts  pass | warn | fail
 *   LIVE-003  manifest network == resolved accepts network  pass | fail
 *   LIVE-004  manifest price_usd == amount / 10^decimals    pass | warn | fail
 *   LIVE-005  request target vs manifest base_url (hint)    pass | warn
 *
 * LIVE-002 / LIVE-004 are `warn` ("cannot confirm") when no accepts option
 * resolves to the manifest network; the real failure is reported by LIVE-003.
 * LIVE-005 is a `warn` when `--base-url` points somewhere other than
 * `manifest.base_url`, because the declared base_url itself is then never
 * requested or verified.
 *
 * This command explicitly performs live read-only HTTP requests against the
 * assembled endpoint URLs (or an injected fetch in tests). It never calls
 * facilitator /verify or /settle, never signs or broadcasts transactions, and
 * proves nothing about on-chain settlement.
 */
import {
  DEFAULT_CONFIG,
  formatUnits,
  resolveChain,
  type DoctorConfig,
  type KiteNetwork,
} from './config.ts';
import { DoctorOperationalError } from './errors.ts';
import { parseManifestFile, type ManifestEndpoint, type ParsedManifest } from './manifest.ts';
import type { ChallengeSource, ParseIssue } from './parser.ts';
import type { RuleFinding, RuleStatus } from './rules.ts';
import { scanUrl, type FetchLike, type ScanReport } from './scanner.ts';
import {
  DEFAULT_SCAN_MANIFEST_CONCURRENCY,
  mapWithConcurrency,
  normalizeBaseUrlOverride,
  planEndpointTargets,
  type EndpointSkipReason,
} from './scan-manifest.ts';
import { ADDRESS_RE, sameAddress } from './util/address.ts';
import { TOOL_NAME, VERSION } from './version.ts';

export const DEFAULT_VERIFY_MANIFEST_TIMEOUT_MS = 8000;
/** Fixed internal worker-pool size (same default as `scan-manifest`); results keep manifest order. */
export const VERIFY_MANIFEST_CONCURRENCY = DEFAULT_SCAN_MANIFEST_CONCURRENCY;

const INTEGER_AMOUNT_RE = /^(0|[1-9][0-9]*)$/;

export interface LiveRuleDefinition {
  id: string;
  title: string;
  summary: string;
}

export const LIVE_RULE_DEFINITIONS: readonly LiveRuleDefinition[] = [
  {
    id: 'LIVE-001',
    title: '端点返回可解析的 402 challenge',
    summary:
      'The unpaid request to the manifest endpoint returns HTTP 402 and a parseable x402 challenge (v2 PAYMENT-REQUIRED header or v1/v2 JSON body). Network errors/timeouts, non-402 statuses and unparseable challenges fail.',
  },
  {
    id: 'LIVE-002',
    title: 'manifest pay_to 与 challenge payTo 一致',
    summary:
      'Manifest pay_to equals the payTo of every accepts option whose network resolves to the manifest network (case-insensitive, valid 0x address). Warns when no accepts option matches the manifest network (cannot confirm; LIVE-003 reports the mismatch).',
  },
  {
    id: 'LIVE-003',
    title: 'manifest network 与 challenge network 一致',
    summary:
      'At least one accepts option resolves to the manifest network. v2 networks must be exact CAIP-2 IDs; v1 short network names are mapped through config.v1Aliases.',
  },
  {
    id: 'LIVE-004',
    title: 'endpoint price_usd 与 challenge amount 一致',
    summary:
      'For every accepts option matching the manifest network, amount (v2 amount / v1 maxAmountRequired) divided by 10^decimals from config.chains[network].decimals equals the manifest endpoint price_usd exactly as a decimal (trailing zeros ignored, no floating point). Warns when no accepts option matches the manifest network.',
  },
  {
    id: 'LIVE-005',
    title: '请求目标与 manifest base_url 一致（仅提示）',
    summary:
      'Warn-only hint: when --base-url overrides manifest.base_url with a different target, the declared base_url itself was not requested or verified. Passes when no override is used or the override equals manifest.base_url.',
  },
];

const LIVE_RULE_BY_ID = new Map(LIVE_RULE_DEFINITIONS.map((definition) => [definition.id, definition]));

export type LiveRuleId = 'LIVE-001' | 'LIVE-002' | 'LIVE-003' | 'LIVE-004' | 'LIVE-005';

export type VerifyEndpointStatus = 'verified' | 'skipped' | 'error';

export interface VerifyEndpointSummary {
  pass: number;
  warn: number;
  fail: number;
  total: number;
  verdict: RuleStatus | 'skipped';
}

export interface VerifyManifestEndpointError {
  code: string;
  message: string;
}

export interface VerifyManifestEndpointResult {
  index: number;
  method: ManifestEndpoint['method'];
  path: string;
  /** Resolved target URL, or null when the endpoint was skipped before building a URL. */
  url: string | null;
  status: VerifyEndpointStatus;
  skipReason: EndpointSkipReason | null;
  httpStatus: number | null;
  /** Parsed x402 challenge version (1 or 2), or null when no challenge could be parsed. */
  challengeVersion: 1 | 2 | null;
  findings: RuleFinding[];
  summary: VerifyEndpointSummary;
  error: VerifyManifestEndpointError | null;
}

export interface SkippedEndpoint {
  index: number;
  method: ManifestEndpoint['method'];
  path: string;
  skipReason: EndpointSkipReason;
}

export interface VerifyManifestSummary {
  endpointsTotal: number;
  verified: number;
  skipped: number;
  errors: number;
  pass: number;
  warn: number;
  fail: number;
  verdict: 'pass' | 'fail';
}

export interface NotEvaluatedLiveCheck {
  id: LiveRuleId;
  endpointIndex: number;
  endpoint: string;
  reason: string;
}

export interface VerifyManifestReport {
  reportVersion: 1;
  tool: {
    name: string;
    version: string;
  };
  target: {
    manifestFile: string;
    name: string;
    /** `base_url` as declared in the manifest (null for draft manifests without one). */
    baseUrl: string | null;
    network: ParsedManifest['network'];
    payTo: string;
    /** Normalized `--base-url` override, present only when the override was given. */
    overrideBaseUrl?: string;
  };
  scope: {
    liveNetworkRequests: true;
    unpaidRequestsOnly: true;
    paymentsSent: false;
    onChainSettlementVerified: false;
  };
  options: {
    timeoutMs: number;
    concurrency: number;
  };
  endpoints: VerifyManifestEndpointResult[];
  skipped: SkippedEndpoint[];
  summary: VerifyManifestSummary;
  notEvaluated: NotEvaluatedLiveCheck[];
}

export interface VerifyManifestOptions {
  file: string;
  timeoutMs?: number;
  config?: DoctorConfig;
  fetchImpl?: FetchLike;
  /**
   * Optional base URL override (http:// or https://, no query/hash), e.g. to
   * point a manifest at a local mock seller or staging deployment. When it
   * differs from `manifest.base_url`, LIVE-005 reports a warning.
   */
  baseUrlOverride?: string;
}

export interface LiveCheckOption {
  index: number;
  network: string | null;
  payTo: string | null;
  /** Canonical amount field value (v2 `amount` / v1 `maxAmountRequired`), unmodified. */
  amount: unknown;
}

/** Challenge facts extracted from a `ScanReport` (or constructed directly in tests). */
export interface LiveRequestObservation {
  httpStatus: number;
  challengeParseable: boolean;
  challengeSource: ChallengeSource | null;
  x402Version: 1 | 2 | null;
  optionCount: number;
  options: LiveCheckOption[];
  decodeErrors: ParseIssue[];
  headerPresent: boolean;
  bodyBytesRead: number;
  bodyTruncated: boolean;
}

export interface LiveEvaluationContext {
  manifestNetwork: KiteNetwork;
  manifestPayTo: string;
  priceUsd: string;
  /** Declared `manifest.base_url` (null for draft manifests without one). */
  manifestBaseUrl: string | null;
  /** Base URL actually used for requests (`--base-url` override or `manifest.base_url`). */
  effectiveBaseUrl: string;
  baseUrlSource: 'manifest' | 'override';
  config: DoctorConfig;
  method: string;
  url: string;
}

/** Extract the challenge facts `LIVE-*` checks need from a scanner report. */
export function toLiveObservation(report: ScanReport): LiveRequestObservation {
  // `scanUrl` fills `challenge.decodeErrors` from the parser's primary result:
  // an empty error list together with a version and at least one accepts option
  // is exactly `primary.ok === true` (the parser returns `ok: errors.length === 0`).
  const challengeParseable =
    report.challenge.decodeErrors.length === 0 &&
    report.challenge.x402Version !== null &&
    report.challenge.optionCount > 0;
  return {
    httpStatus: report.response.status,
    challengeParseable,
    challengeSource: report.challenge.source,
    x402Version: report.challenge.x402Version,
    optionCount: report.challenge.optionCount,
    options: report.challenge.options.map((option, index) => ({
      index,
      network: option.network,
      payTo: option.payTo,
      amount: option.amount,
    })),
    decodeErrors: report.challenge.decodeErrors,
    headerPresent: report.response.paymentRequiredHeaderPresent,
    bodyBytesRead: report.response.bodyBytesRead,
    bodyTruncated: report.response.bodyTruncated,
  };
}

function makeLiveFinding(
  id: LiveRuleId,
  status: RuleStatus,
  message: string,
  evidence: Record<string, unknown>,
): RuleFinding {
  const definition = LIVE_RULE_BY_ID.get(id);
  if (!definition) throw new Error(`unknown LIVE rule id ${id}`);
  return { id, title: definition.title, status, message, evidence };
}

/** LIVE-001 fail finding for an endpoint whose unpaid request never produced an HTTP response. */
export function liveRequestErrorFinding(
  method: string,
  url: string,
  error: VerifyManifestEndpointError,
): RuleFinding {
  return makeLiveFinding(
    'LIVE-001',
    'fail',
    `未支付请求失败，未获得 402 challenge（${error.code}: ${error.message}）`,
    {
      reason: 'REQUEST_FAILED',
      request: { method, url },
      error: { code: error.code, message: error.message },
    },
  );
}

const PARSE_ERROR_LABELS: Record<string, string> = {
  HEADER_EMPTY: 'PAYMENT-REQUIRED 头为空',
  BASE64_INVALID: 'PAYMENT-REQUIRED 头不是合法 base64',
  UTF8_INVALID: 'PAYMENT-REQUIRED 头解码后不是合法 UTF-8',
  JSON_INVALID: 'PAYMENT-REQUIRED 头解码后 JSON 非法',
  BODY_EMPTY: '响应 body 为空',
  BODY_JSON_INVALID: '响应 body 不是合法 JSON',
  CHALLENGE_MISSING: '响应既无 PAYMENT-REQUIRED 头，也不是 x402 challenge body',
  ROOT_NOT_OBJECT: 'challenge JSON 根不是对象',
  MISSING_X402_VERSION: 'challenge 缺少 x402Version',
  UNSUPPORTED_X402_VERSION: 'challenge 的 x402Version 不受支持（仅支持 1 或 2）',
  ACCEPTS_NOT_ARRAY: 'challenge.accepts 不是数组',
  ACCEPTS_EMPTY: 'challenge.accepts 为空',
  ACCEPT_NOT_OBJECT: 'accepts 中存在非对象条目',
};

function describeParseIssues(issues: readonly ParseIssue[]): string {
  if (issues.length === 0) return '未知解析错误';
  return issues
    .map((issue) => {
      const label = PARSE_ERROR_LABELS[issue.code] ?? issue.message;
      return `${label}（${issue.code}@${issue.path}）`;
    })
    .join('；');
}

/**
 * Strip insignificant trailing zeros from a non-negative decimal string:
 * `"0.001000"` -> `"0.001"`, `"1.000"` -> `"1"`, `"0.000"` -> `"0"`.
 */
export function normalizeDecimalString(value: string): string {
  if (!value.includes('.')) return value;
  const trimmed = value.replace(/0+$/, '').replace(/\.$/, '');
  return trimmed === '' ? '0' : trimmed;
}

function resolveOptionNetwork(
  option: LiveCheckOption,
  version: 1 | 2,
  config: DoctorConfig,
): KiteNetwork | null {
  if (option.network === null) return null;
  const chain = resolveChain(option.network, version, config);
  return chain ? chain.network : null;
}

function describeOptionNetwork(
  option: LiveCheckOption,
  resolved: KiteNetwork | null,
): string {
  const raw = option.network ?? '缺失';
  if (resolved) return resolved !== option.network ? `${raw}→${resolved}` : raw;
  return option.network === null ? raw : `${raw}（未解析到 Kite 网络）`;
}

function evaluateBaseUrlFinding(context: LiveEvaluationContext): RuleFinding {
  const normalizedManifest =
    context.manifestBaseUrl === null
      ? null
      : context.manifestBaseUrl.replace(/\/+$/, '').toLowerCase();
  const normalizedEffective = context.effectiveBaseUrl.replace(/\/+$/, '').toLowerCase();
  const sameTarget = normalizedManifest !== null && normalizedManifest === normalizedEffective;

  if (context.baseUrlSource === 'override' && !sameTarget) {
    const message =
      context.manifestBaseUrl === null
        ? `manifest 未声明 base_url；本次请求使用 --base-url 覆盖地址 ${context.effectiveBaseUrl}，未校验任何 manifest base_url`
        : `本次请求被 --base-url 覆盖到 ${context.effectiveBaseUrl}（manifest.base_url 为 ${context.manifestBaseUrl}）；未校验 manifest.base_url 本身是否可达或指向同一服务`;
    return makeLiveFinding('LIVE-005', 'warn', message, {
      reason: context.manifestBaseUrl === null ? 'MANIFEST_BASE_URL_MISSING' : 'BASE_URL_OVERRIDDEN',
      baseUrlSource: 'override',
      manifestBaseUrl: context.manifestBaseUrl,
      effectiveBaseUrl: context.effectiveBaseUrl,
      overrideApplied: true,
      manifestBaseUrlRequested: false,
    });
  }

  if (context.baseUrlSource === 'override') {
    return makeLiveFinding(
      'LIVE-005',
      'pass',
      `--base-url 覆盖值与 manifest.base_url 相同（${context.effectiveBaseUrl}），请求目标与 manifest 声明一致`,
      {
        reason: 'BASE_URL_OVERRIDE_SAME_AS_MANIFEST',
        baseUrlSource: 'override',
        manifestBaseUrl: context.manifestBaseUrl,
        effectiveBaseUrl: context.effectiveBaseUrl,
        overrideApplied: true,
        manifestBaseUrlRequested: true,
      },
    );
  }

  return makeLiveFinding(
    'LIVE-005',
    'pass',
    `按 manifest.base_url 发起请求（${context.effectiveBaseUrl}）`,
    {
      reason: 'MANIFEST_BASE_URL_USED',
      baseUrlSource: 'manifest',
      manifestBaseUrl: context.manifestBaseUrl,
      effectiveBaseUrl: context.effectiveBaseUrl,
      overrideApplied: false,
      manifestBaseUrlRequested: true,
    },
  );
}

/**
 * Pure evaluation of LIVE-001..LIVE-005 for one endpoint response observation.
 *
 * LIVE-002..LIVE-005 are only evaluated when LIVE-001 passes (HTTP 402 and a
 * parseable challenge); otherwise only the failing LIVE-001 finding is returned.
 */
export function evaluateLiveChecks(
  context: LiveEvaluationContext,
  observation: LiveRequestObservation,
): RuleFinding[] {
  const request = { method: context.method, url: context.url };
  const challengeInfo = {
    challengeSource: observation.challengeSource,
    x402Version: observation.x402Version,
    optionCount: observation.optionCount,
  };

  // ---- LIVE-001: HTTP 402 + parseable challenge -------------------------
  let live001: RuleFinding;
  if (observation.httpStatus !== 402) {
    const parseNote = observation.challengeParseable
      ? `；响应中虽有可解析的 x402 v${observation.x402Version} challenge，但状态码不是 402`
      : '';
    live001 = makeLiveFinding(
      'LIVE-001',
      'fail',
      `未支付请求返回 HTTP ${observation.httpStatus}（期望 402），未获得 402 challenge${parseNote}`,
      {
        reason: 'NON_402_STATUS',
        expectedStatus: 402,
        httpStatus: observation.httpStatus,
        challengeParseable: observation.challengeParseable,
        headerPresent: observation.headerPresent,
        ...challengeInfo,
        decodeErrors: observation.decodeErrors,
        bodyBytesRead: observation.bodyBytesRead,
        bodyTruncated: observation.bodyTruncated,
        request,
      },
    );
  } else if (!observation.challengeParseable) {
    live001 = makeLiveFinding(
      'LIVE-001',
      'fail',
      `HTTP 402 但未返回可解析的 x402 challenge：${describeParseIssues(observation.decodeErrors)}`,
      {
        reason: 'CHALLENGE_UNPARSEABLE',
        expectedStatus: 402,
        httpStatus: 402,
        challengeParseable: false,
        headerPresent: observation.headerPresent,
        ...challengeInfo,
        decodeErrors: observation.decodeErrors,
        bodyBytesRead: observation.bodyBytesRead,
        bodyTruncated: observation.bodyTruncated,
        request,
      },
    );
  } else {
    live001 = makeLiveFinding(
      'LIVE-001',
      'pass',
      `未支付请求返回 HTTP 402，challenge 解析成功（x402 v${observation.x402Version} · 来源 ${
        observation.challengeSource ?? '未知'
      } · ${observation.optionCount} 个 accepts 选项）`,
      {
        reason: 'OK',
        expectedStatus: 402,
        httpStatus: 402,
        challengeParseable: true,
        headerPresent: observation.headerPresent,
        ...challengeInfo,
        decodeErrors: [],
        bodyBytesRead: observation.bodyBytesRead,
        bodyTruncated: observation.bodyTruncated,
        request,
      },
    );
  }

  if (live001.status !== 'pass') {
    return [live001];
  }

  const version = observation.x402Version as 1 | 2;
  const options = observation.options;
  const resolvedNetworks = options.map((option) =>
    resolveOptionNetwork(option, version, context.config),
  );
  const matched = options.filter(
    (option, index) => resolvedNetworks[index] === context.manifestNetwork,
  );
  const matchedOptionIndexes = matched.map((option) => option.index);
  const optionNetworkEvidence = options.map((option, index) => ({
    index: option.index,
    network: option.network,
    resolvedNetwork: resolvedNetworks[index],
  }));

  // ---- LIVE-002: manifest pay_to vs matched payTo -----------------------
  let live002: RuleFinding;
  if (matched.length === 0) {
    live002 = makeLiveFinding(
      'LIVE-002',
      'warn',
      `无法确认 pay_to：challenge 中没有与 manifest network ${context.manifestNetwork} 匹配的 accepts 选项（见 LIVE-003）`,
      {
        reason: 'NO_NETWORK_MATCH',
        manifestPayTo: context.manifestPayTo,
        manifestNetwork: context.manifestNetwork,
        matchedOptionIndexes: [],
        matchedCount: 0,
        challengeOptions: options.map((option) => ({
          index: option.index,
          network: option.network,
          payTo: option.payTo,
        })),
      },
    );
  } else {
    const checks = matched.map((option) => {
      const validAddress = typeof option.payTo === 'string' && ADDRESS_RE.test(option.payTo);
      const matches = validAddress && sameAddress(option.payTo as string, context.manifestPayTo);
      return { index: option.index, payTo: option.payTo, validAddress, matches };
    });
    const mismatched = checks.filter((check) => !check.matches);
    const evidenceBase = {
      manifestPayTo: context.manifestPayTo,
      manifestNetwork: context.manifestNetwork,
      matchedOptionIndexes,
      matchedCount: matched.length,
      mismatchedCount: mismatched.length,
      options: checks,
    };
    if (mismatched.length === 0) {
      live002 = makeLiveFinding(
        'LIVE-002',
        'pass',
        `manifest pay_to ${context.manifestPayTo} 与 challenge 匹配网络选项（${matchedOptionIndexes.join(
          ', ',
        )}）的 payTo 一致（大小写不敏感）`,
        { reason: 'PAY_TO_MATCH', ...evidenceBase },
      );
    } else {
      const details = mismatched
        .map((check) =>
          check.validAddress
            ? `选项 ${check.index} 为 ${check.payTo}`
            : `选项 ${check.index} 的 payTo 不是合法地址（${JSON.stringify(check.payTo)}）`,
        )
        .join('；');
      const hasInvalid = mismatched.some((check) => !check.validAddress);
      live002 = makeLiveFinding(
        'LIVE-002',
        'fail',
        `manifest pay_to ${context.manifestPayTo} 与 challenge 匹配网络选项的 payTo 不一致：${details}`,
        { reason: hasInvalid ? 'INVALID_PAY_TO' : 'PAY_TO_MISMATCH', ...evidenceBase },
      );
    }
  }

  // ---- LIVE-003: manifest network vs challenge networks -----------------
  let live003: RuleFinding;
  if (matched.length > 0) {
    live003 = makeLiveFinding(
      'LIVE-003',
      'pass',
      `challenge 中 ${matched.length} 个 accepts 选项的网络解析为 ${context.manifestNetwork}，与 manifest network 一致（选项：${matchedOptionIndexes.join(
        ', ',
      )}）`,
      {
        reason: 'NETWORK_MATCH',
        manifestNetwork: context.manifestNetwork,
        x402Version: version,
        optionCount: options.length,
        matchedOptionIndexes,
        matchedCount: matched.length,
        options: optionNetworkEvidence,
      },
    );
  } else {
    const actual = options
      .map((option, index) => describeOptionNetwork(option, resolvedNetworks[index]))
      .join('；');
    live003 = makeLiveFinding(
      'LIVE-003',
      'fail',
      `challenge 中没有与 manifest network ${context.manifestNetwork} 匹配的 accepts 选项（challenge 网络：${
        actual || '无'
      }）`,
      {
        reason: 'NETWORK_MISMATCH',
        manifestNetwork: context.manifestNetwork,
        x402Version: version,
        optionCount: options.length,
        matchedOptionIndexes: [],
        matchedCount: 0,
        options: optionNetworkEvidence,
      },
    );
  }

  // ---- LIVE-004: manifest price_usd vs matched amount -------------------
  const decimals = context.config.chains[context.manifestNetwork].decimals;
  const amountField = version === 1 ? 'maxAmountRequired' : 'amount';
  const expectedPrice = normalizeDecimalString(context.priceUsd);
  let live004: RuleFinding;
  if (matched.length === 0) {
    live004 = makeLiveFinding(
      'LIVE-004',
      'warn',
      `无法确认价格：challenge 中没有与 manifest network ${context.manifestNetwork} 匹配的 accepts 选项（见 LIVE-003）`,
      {
        reason: 'NO_NETWORK_MATCH',
        manifestPriceUsd: context.priceUsd,
        manifestNetwork: context.manifestNetwork,
        decimals,
        matchedOptionIndexes: [],
        matchedCount: 0,
        challengeOptions: options.map((option) => ({
          index: option.index,
          network: option.network,
          amount: option.amount,
        })),
      },
    );
  } else {
    const checks = matched.map((option) => {
      const rawAmount = option.amount;
      if (typeof rawAmount !== 'string' || !INTEGER_AMOUNT_RE.test(rawAmount)) {
        return {
          index: option.index,
          amountField,
          amount: rawAmount ?? null,
          validAmount: false,
          chainAmount: null,
          normalizedChainAmount: null,
          matches: false,
          reason: 'INVALID_AMOUNT' as const,
        };
      }
      const chainAmount = formatUnits(BigInt(rawAmount), decimals);
      const normalizedChainAmount = normalizeDecimalString(chainAmount);
      const matches = normalizedChainAmount === expectedPrice;
      return {
        index: option.index,
        amountField,
        amount: rawAmount,
        validAmount: true,
        chainAmount,
        normalizedChainAmount,
        matches,
        reason: matches ? ('AMOUNT_MATCH' as const) : ('AMOUNT_MISMATCH' as const),
      };
    });
    const mismatched = checks.filter((check) => !check.matches);
    const evidenceBase = {
      manifestPriceUsd: context.priceUsd,
      normalizedManifestPriceUsd: expectedPrice,
      manifestNetwork: context.manifestNetwork,
      decimals,
      amountField,
      matchedOptionIndexes,
      matchedCount: matched.length,
      mismatchedCount: mismatched.length,
      options: checks,
    };
    if (mismatched.length === 0) {
      const detail = checks
        .map((check) => `${check.amount} / 10^${decimals} = ${check.chainAmount}`)
        .join('；');
      live004 = makeLiveFinding(
        'LIVE-004',
        'pass',
        `manifest price_usd ${context.priceUsd} 与 challenge 匹配网络选项的金额一致（${detail}）`,
        { reason: 'PRICE_MATCH', ...evidenceBase },
      );
    } else {
      const detail = mismatched
        .map((check) =>
          check.validAmount
            ? `选项 ${check.index} 为 ${check.chainAmount}（${check.amountField} ${check.amount} / 10^${decimals}）`
            : `选项 ${check.index} 的 ${check.amountField} 不是合法非负整数字符串（${JSON.stringify(
                check.amount,
              )}）`,
        )
        .join('；');
      const actualSummary = mismatched
        .map((check) => (check.validAmount ? check.chainAmount : '无效'))
        .join(', ');
      const hasInvalid = mismatched.some((check) => !check.validAmount);
      live004 = makeLiveFinding(
        'LIVE-004',
        'fail',
        `manifest price_usd ${context.priceUsd} 与 challenge 匹配网络选项的金额不一致（实际 ${actualSummary}）：${detail}`,
        { reason: hasInvalid ? 'INVALID_AMOUNT' : 'PRICE_MISMATCH', ...evidenceBase },
      );
    }
  }

  // ---- LIVE-005: base URL override hint ---------------------------------
  const live005 = evaluateBaseUrlFinding(context);

  return [live001, live002, live003, live004, live005];
}

function summarizeEndpointFindings(
  findings: readonly RuleFinding[],
  status: VerifyEndpointStatus,
): VerifyEndpointSummary {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const finding of findings) {
    if (finding.status === 'pass') pass += 1;
    else if (finding.status === 'warn') warn += 1;
    else fail += 1;
  }
  const verdict: VerifyEndpointSummary['verdict'] =
    status === 'skipped' ? 'skipped' : fail > 0 ? 'fail' : warn > 0 ? 'warn' : 'pass';
  return { pass, warn, fail, total: findings.length, verdict };
}

function endpointErrorFromLive001(
  live001: RuleFinding,
  observation: LiveRequestObservation,
): VerifyManifestEndpointError | null {
  if (live001.status === 'pass') return null;
  const reason = typeof live001.evidence.reason === 'string' ? live001.evidence.reason : 'LIVE_001_FAILED';
  if (reason === 'NON_402_STATUS') {
    return {
      code: 'NON_402_STATUS',
      message: `unpaid request returned HTTP ${observation.httpStatus} (expected 402)`,
    };
  }
  const codes = observation.decodeErrors.map((issue) => issue.code).join(', ') || 'UNKNOWN';
  return {
    code: 'CHALLENGE_UNPARSEABLE',
    message: `HTTP 402 response did not contain a parseable x402 challenge (${codes})`,
  };
}

function validateTimeoutMs(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 600_000) {
    throw new DoctorOperationalError(
      'INVALID_OPTIONS',
      'timeoutMs must be an integer from 1 to 600000',
    );
  }
  return value;
}

/**
 * Validate a manifest file, probe every scannable endpoint once without
 * payment credentials, compare the resulting 402 challenge with the manifest
 * and assemble a deterministic report.
 *
 * Errors (CLI exit code 2):
 *   - FILE_READ_FAILED: manifest file missing/unreadable
 *   - MANIFEST_INVALID: schema validation failed
 *   - MANIFEST_NO_BASE_URL: draft manifest without base_url and no --base-url
 *   - INVALID_BASE_URL: --base-url is not http/https or has query/hash
 *   - INVALID_OPTIONS: bad timeoutMs
 * Per-endpoint failures (network error/timeout, non-402, unparseable
 * challenge) are captured as endpoint errors with a LIVE-001 fail and make the
 * verdict FAIL (exit 1); they never abort other endpoints.
 */
export async function verifyManifest(options: VerifyManifestOptions): Promise<VerifyManifestReport> {
  const timeoutMs = validateTimeoutMs(options.timeoutMs ?? DEFAULT_VERIFY_MANIFEST_TIMEOUT_MS);
  const config = options.config ?? DEFAULT_CONFIG;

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
  const overrideBaseUrl =
    options.baseUrlOverride !== undefined
      ? normalizeBaseUrlOverride(options.baseUrlOverride)
      : undefined;
  if (!manifest.base_url && overrideBaseUrl === undefined) {
    throw new DoctorOperationalError(
      'MANIFEST_NO_BASE_URL',
      `manifest ${options.file} has no base_url (status: ${manifest.status}); cannot build endpoint URLs`,
    );
  }
  const baseUrlSource: 'manifest' | 'override' = overrideBaseUrl !== undefined ? 'override' : 'manifest';
  const effectiveBaseUrl = overrideBaseUrl ?? (manifest.base_url as string);
  const plans = planEndpointTargets(manifest, overrideBaseUrl);

  const endpoints = await mapWithConcurrency(
    plans,
    VERIFY_MANIFEST_CONCURRENCY,
    async (plan): Promise<VerifyManifestEndpointResult> => {
      const endpointSpec = manifest.endpoints[plan.index];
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
          challengeVersion: null,
          findings: [],
          summary: { pass: 0, warn: 0, fail: 0, total: 0, verdict: 'skipped' },
          error: null,
        };
      }
      const url = plan.target.url;
      const context: LiveEvaluationContext = {
        manifestNetwork: manifest.network,
        manifestPayTo: manifest.pay_to,
        priceUsd: endpointSpec.price_usd,
        manifestBaseUrl: manifest.base_url,
        effectiveBaseUrl,
        baseUrlSource,
        config,
        method: plan.method,
        url,
      };

      let report: ScanReport;
      try {
        report = await scanUrl({
          url,
          method: plan.method,
          timeoutMs,
          config,
          fetchImpl: options.fetchImpl,
        });
      } catch (error) {
        const code = error instanceof DoctorOperationalError ? error.code : 'SCAN_FAILED';
        const message = error instanceof Error ? error.message : String(error);
        const finding = liveRequestErrorFinding(plan.method, url, { code, message });
        return {
          ...base,
          url,
          status: 'error',
          skipReason: null,
          httpStatus: null,
          challengeVersion: null,
          findings: [finding],
          summary: summarizeEndpointFindings([finding], 'error'),
          error: { code, message },
        };
      }

      const observation = toLiveObservation(report);
      const findings = evaluateLiveChecks(context, observation);
      const live001 = findings[0];
      const live001Passed = live001.id === 'LIVE-001' && live001.status === 'pass';
      const status: VerifyEndpointStatus = live001Passed ? 'verified' : 'error';
      return {
        ...base,
        url,
        status,
        skipReason: null,
        httpStatus: observation.httpStatus,
        challengeVersion: observation.challengeParseable ? observation.x402Version : null,
        findings,
        summary: summarizeEndpointFindings(findings, status),
        error: endpointErrorFromLive001(live001, observation),
      };
    },
  );

  let verified = 0;
  let skipped = 0;
  let errors = 0;
  let pass = 0;
  let warn = 0;
  let fail = 0;
  const skippedEndpoints: SkippedEndpoint[] = [];
  for (const endpoint of endpoints) {
    if (endpoint.status === 'verified') verified += 1;
    else if (endpoint.status === 'skipped') {
      skipped += 1;
      if (endpoint.skipReason) {
        skippedEndpoints.push({
          index: endpoint.index,
          method: endpoint.method,
          path: endpoint.path,
          skipReason: endpoint.skipReason,
        });
      }
    } else errors += 1;
    pass += endpoint.summary.pass;
    warn += endpoint.summary.warn;
    fail += endpoint.summary.fail;
  }

  const notEvaluated: NotEvaluatedLiveCheck[] = [];
  for (const endpoint of endpoints) {
    const label = `${endpoint.method} ${endpoint.path}`;
    if (endpoint.status === 'skipped') {
      for (const definition of LIVE_RULE_DEFINITIONS) {
        notEvaluated.push({
          id: definition.id as LiveRuleId,
          endpointIndex: endpoint.index,
          endpoint: label,
          reason: `端点已跳过（${endpoint.skipReason?.code ?? 'SKIPPED'}），未发出请求`,
        });
      }
    } else if (endpoint.status === 'error') {
      for (const definition of LIVE_RULE_DEFINITIONS) {
        if (definition.id === 'LIVE-001') continue;
        notEvaluated.push({
          id: definition.id as LiveRuleId,
          endpointIndex: endpoint.index,
          endpoint: label,
          reason: `LIVE-001 未通过（${endpoint.error?.code ?? 'ERROR'}），未比对 challenge 字段`,
        });
      }
    }
  }

  // Live endpoints are only meaningful if `manifest.pay_to` survives schema
  // validation; it always does for valid manifests (40 hex chars).
  return {
    reportVersion: 1,
    tool: { name: TOOL_NAME, version: VERSION },
    target: {
      manifestFile: manifest.file,
      name: manifest.name,
      baseUrl: manifest.base_url,
      network: manifest.network,
      payTo: manifest.pay_to,
      ...(overrideBaseUrl !== undefined ? { overrideBaseUrl } : {}),
    },
    scope: {
      liveNetworkRequests: true,
      unpaidRequestsOnly: true,
      paymentsSent: false,
      onChainSettlementVerified: false,
    },
    options: { timeoutMs, concurrency: VERIFY_MANIFEST_CONCURRENCY },
    endpoints,
    skipped: skippedEndpoints,
    summary: {
      endpointsTotal: endpoints.length,
      verified,
      skipped,
      errors,
      pass,
      warn,
      fail,
      verdict: fail > 0 || errors > 0 ? 'fail' : 'pass',
    },
    notEvaluated,
  };
}

export function formatVerifyManifestJsonReport(report: VerifyManifestReport): string {
  return JSON.stringify(report, null, 2);
}

function compactEvidence(evidence: Record<string, unknown>, maxLength = 360): string {
  const json = JSON.stringify(evidence);
  return json.length > maxLength ? `${json.slice(0, maxLength - 1)}…` : json;
}

function joinSkipReason(reason: EndpointSkipReason): string {
  return `${reason.code}: ${reason.message}`;
}

export function formatVerifyManifestHumanReport(report: VerifyManifestReport): string {
  const lines: string[] = [];
  const { target, summary } = report;
  lines.push(`${report.tool.name} v${report.tool.version} — service.yaml 声明 vs 实际 402 challenge 核验`);
  lines.push('');
  lines.push(
    `Manifest  : ${target.manifestFile} · ${target.name} · ${target.network}`,
  );
  lines.push(`pay_to    : ${target.payTo}`);
  lines.push(`Base URL  : ${target.baseUrl ?? '—'}`);
  if (target.overrideBaseUrl !== undefined) {
    lines.push(`覆盖地址  : ${target.overrideBaseUrl}（--base-url 覆盖，用于本次请求）`);
    if (target.baseUrl === null) {
      lines.push('            （manifest 未声明 base_url；仅校验覆盖地址）');
    } else if (target.baseUrl.replace(/\/+$/, '').toLowerCase() !== target.overrideBaseUrl.toLowerCase()) {
      lines.push('            （未校验 manifest 声明的 base_url 是否可达或指向同一服务；见 LIVE-005）');
    }
  }
  lines.push(
    `请求范围  : 未支付 HTTP 请求（不带支付凭证）· timeout=${report.options.timeoutMs}ms · concurrency=${report.options.concurrency}`,
  );
  lines.push(
    `结论      : ${summary.verdict.toUpperCase()} — ${summary.verified} verified / ${summary.skipped} skipped / ${summary.errors} error · ${summary.pass} pass / ${summary.warn} warn / ${summary.fail} fail`,
  );
  lines.push('');
  lines.push(
    '范围说明  : 仅对 manifest 端点发送显式 live 只读未支付请求并比对 402 challenge；不发送支付凭证、不调用 /verify /settle、不签名、不广播交易，也不代表链上结算。',
  );
  lines.push('');
  lines.push('端点结果');
  lines.push('--------');
  for (const endpoint of report.endpoints) {
    const label = `[${endpoint.index + 1}] ${endpoint.method} ${endpoint.url ?? endpoint.path}`;
    if (endpoint.status === 'skipped') {
      lines.push(
        `${label} → SKIPPED (${
          endpoint.skipReason ? joinSkipReason(endpoint.skipReason) : 'SKIPPED'
        })`,
      );
      continue;
    }
    const statusLabel = endpoint.status === 'error' ? 'ERROR' : endpoint.summary.verdict.toUpperCase();
    if (endpoint.status === 'error') {
      lines.push(
        `${label} → HTTP ${endpoint.httpStatus ?? '—'} · ERROR (${
          endpoint.error?.code ?? 'ERROR'
        }: ${endpoint.error?.message ?? 'request failed'})`,
      );
    } else {
      lines.push(
        `${label} → HTTP ${endpoint.httpStatus ?? '—'} · ${
          endpoint.challengeVersion !== null ? `x402 v${endpoint.challengeVersion} · ` : ''
        }${statusLabel} (${endpoint.summary.pass} pass / ${endpoint.summary.warn} warn / ${endpoint.summary.fail} fail)`,
      );
    }
    for (const finding of endpoint.findings) {
      lines.push(`      [${finding.status.toUpperCase()}] ${finding.id}  ${finding.title}`);
      lines.push(`             ${finding.message}`);
      lines.push(`             证据: ${compactEvidence(finding.evidence)}`);
    }
  }
  if (report.skipped.length > 0) {
    lines.push('');
    lines.push(`跳过      : ${report.skipped
      .map((entry) => `[${entry.index + 1}] ${entry.method} ${entry.path} — ${joinSkipReason(entry.skipReason)}`)
      .join('；')}`);
  }
  if (report.notEvaluated.length > 0) {
    lines.push('');
    lines.push(
      `未评估    : ${report.notEvaluated
        .map((item) => `${item.id}（[${item.endpointIndex + 1}] ${item.endpoint}：${item.reason}）`)
        .join('；')}`,
    );
  }
  lines.push('');
  lines.push(
    `汇总      : endpointsTotal=${summary.endpointsTotal} verified=${summary.verified} skipped=${summary.skipped} errors=${summary.errors} pass=${summary.pass} warn=${summary.warn} fail=${summary.fail} verdict=${summary.verdict}`,
  );
  return `${lines.join('\n')}\n`;
}
