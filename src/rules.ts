import {
  DEFAULT_CONFIG,
  type DoctorConfig,
  type KiteChainConfig,
  formatUnits,
  resolveChain,
} from './config.ts';
import { domainSeparatorHex, hashDomain, Eip712Error } from './crypto/eip712.ts';
import type { ChallengeAccept, HttpChallengeParseResult, ParsedChallenge } from './parser.ts';
import { classifyAddressChecksum, isValidAddress, isZeroAddress, sameAddress } from './util/address.ts';
import { stableStringify } from './util/stable-json.ts';

export type RuleStatus = 'pass' | 'warn' | 'fail';
export type RuleGroup = 'structure' | 'protocol' | 'kite' | 'consistency' | 'security' | 'paid-probe' | 'headers';
export type RuleWhen = 'always' | 'challenge' | 'paid-probe';

export interface RuleDefinition {
  id: string;
  title: string;
  group: RuleGroup;
  when: RuleWhen;
  summary: string;
}

export interface RuleFinding {
  id: string;
  title: string;
  status: RuleStatus;
  message: string;
  evidence: Record<string, unknown>;
}

export interface RuleSummary {
  pass: number;
  warn: number;
  fail: number;
  total: number;
  verdict: RuleStatus;
}

export interface PaidProbeObservation {
  attempted: boolean;
  mode: 'supplied-header' | 'offline-generated-test-payment';
  headerName: string;
  status: number | null;
  fetchError: string | null;
  echoDetected: boolean;
  echoLocations: string[];
  paymentResponseHeaderPresent: boolean;
  /** `PAYMENT-RESPONSE` for x402 v2, `X-PAYMENT-RESPONSE` for x402 v1. */
  paymentResponseHeaderName?: string;
  paymentResponseRaw: string | null;
  paymentResponse: unknown | null;
  paymentResponseDecodeError: string | null;
  simulationFlag: boolean | null;
  paidNetwork: string | null;
  /**
   * Non-sensitive subset of the paid probe response headers (same three
   * allow-listed names as the unpaid challenge response). Absent in legacy
   * callers; null when the paid response could not be read.
   */
  responseHeaders?: ResponseHeaderHygiene | null;
}

/**
 * Non-sensitive subset of the initial unpaid response headers that the header
 * hygiene rules (X402-018 / X402-019) are allowed to inspect. Never add
 * Set-Cookie, Authorization or other credential-bearing headers here.
 */
export interface ResponseHeaderHygiene {
  cacheControl: string | null;
  accessControlAllowOrigin: string | null;
  accessControlExposeHeaders: string | null;
}

export interface RuleContext {
  /** HTTP status of the initial unpaid request. */
  status: number;
  challengeParse: HttpChallengeParseResult;
  config?: DoctorConfig;
  paidProbe?: PaidProbeObservation | null;
  /** Sanitized header subset from the initial unpaid response; absent in legacy callers. */
  responseHeaders?: ResponseHeaderHygiene | null;
}

export const RULE_DEFINITIONS: readonly RuleDefinition[] = [
  {
    id: 'X402-001',
    title: '402 响应包含可解析的 x402 challenge',
    group: 'structure',
    when: 'always',
    summary:
      'Challenge must decode (v2 PAYMENT-REQUIRED base64 or v1 JSON body), have a valid envelope, and header/body challenges must agree when both are present.',
  },
  {
    id: 'X402-002',
    title: '未支付请求返回 HTTP 402',
    group: 'protocol',
    when: 'always',
    summary: 'The initial request without a payment credential must receive HTTP 402 Payment Required.',
  },
  {
    id: 'X402-003',
    title: 'x402Version 为受支持的 1 或 2',
    group: 'protocol',
    when: 'always',
    summary: 'The challenge version must be explicitly 1 or 2; missing, string or unknown versions fail.',
  },
  {
    id: 'X402-004',
    title: '版本与字段名、网络格式一致',
    group: 'consistency',
    when: 'challenge',
    summary:
      'v2 uses amount + CAIP-2 network and must not include maxAmountRequired; v1 uses maxAmountRequired + a short network name and must not include amount.',
  },
  {
    id: 'X402-005',
    title: 'network 解析到 Kite 链',
    group: 'kite',
    when: 'challenge',
    summary:
      'v2 must be eip155:2366 or eip155:2368. v1 short names are resolved through the configurable v1Aliases map.',
  },
  {
    id: 'X402-006',
    title: 'asset 合法且匹配 Kite 资产表',
    group: 'kite',
    when: 'challenge',
    summary:
      'asset must be a non-zero 20-byte EVM address and match the configured token for the resolved chain (mainnet USDC.e or testnet pieUSD by default).',
  },
  {
    id: 'X402-007',
    title: 'amount 为正整数且在合理范围',
    group: 'protocol',
    when: 'challenge',
    summary:
      'The version-canonical amount must be a positive decimal integer string within uint256. Amounts above the configured whole-token sanity threshold warn.',
  },
  {
    id: 'X402-008',
    title: 'payTo 合法非零且不是 asset 合约',
    group: 'protocol',
    when: 'challenge',
    summary:
      'payTo must be a non-zero 20-byte EVM address and must not equal the token contract (asset).',
  },
  {
    id: 'X402-009',
    title: 'maxTimeoutSeconds 为 1–300 的整数',
    group: 'protocol',
    when: 'challenge',
    summary: 'maxTimeoutSeconds must be a JSON integer within the configured inclusive bounds (1..300).',
  },
  {
    id: 'X402-010',
    title: 'extra.name/version 存在且非空',
    group: 'protocol',
    when: 'challenge',
    summary: 'extra must be an object with non-empty string name and version for the EIP-712 domain.',
  },
  {
    id: 'X402-011',
    title: 'EIP-712 域匹配 Kite 资产',
    group: 'kite',
    when: 'challenge',
    summary:
      'extra.name/version must match the known Kite token domain, and the domain separator is computed with verifyingContract = asset (never payTo).',
  },
  {
    id: 'X402-012',
    title: '多个 accepts 选项不冲突',
    group: 'consistency',
    when: 'challenge',
    summary:
      'Options for different scheme/network/asset are allowed. Same-key duplicates warn if identical and fail if amount, payTo, timeout or extra differ.',
  },
  {
    id: 'X402-013',
    title: 'scheme 兼容 Kite Passport（exact）',
    group: 'protocol',
    when: 'challenge',
    summary: 'Each accepts option must use a scheme in supportedSchemes (default: exact).',
  },
  {
    id: 'X402-014',
    title: '地址使用合法 EIP-55 校验和格式',
    group: 'consistency',
    when: 'challenge',
    summary:
      'All-lowercase and all-uppercase addresses are accepted without a checksum. Mixed-case addresses must match EIP-55 or produce a warning.',
  },
  {
    id: 'X402-015',
    title: 'challenge 不含凭证或秘密材料',
    group: 'security',
    when: 'challenge',
    summary:
      'The 402 challenge must not contain credential-like keys such as authorization, signature, privateKey, secret or API keys.',
  },
  {
    id: 'X402-016',
    title: '支付凭证未在响应中回显',
    group: 'security',
    when: 'paid-probe',
    summary:
      'When a paid replay is performed, response headers and body must not echo the credential, signature or nonce. Upstream log leaks are audited by the local mock fixture.',
  },
  {
    id: 'X402-017',
    title: '支付回放返回 200 且 PAYMENT-RESPONSE 结构有效',
    group: 'paid-probe',
    when: 'paid-probe',
    summary:
      'A paid replay must return HTTP 200 with a decodable PAYMENT-RESPONSE (v1: X-PAYMENT-RESPONSE) containing a success flag, a 32-byte transaction hash and the paid network. This checks shape only, not chain finality.',
  },
  {
    id: 'X402-018',
    title: '402 响应 Cache-Control 禁止共享缓存 challenge',
    group: 'headers',
    when: 'always',
    summary:
      'Heuristic hygiene advice (not an x402 spec requirement): the 402 response should set Cache-Control with no-store (best), no-cache or private and without public. Missing or public/max-age-only Cache-Control warns; this rule never fails.',
  },
  {
    id: 'X402-019',
    title: '带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED',
    group: 'headers',
    when: 'always',
    summary:
      'Heuristic hygiene advice (not an x402 spec requirement): only when the 402 response sets Access-Control-Allow-Origin, Access-Control-Expose-Headers should explicitly list PAYMENT-REQUIRED (case-insensitive; * alone is not accepted). Warns when missing; never fails; not evaluated without ACAO.',
  },
  {
    id: 'X402-020',
    title: '付费成功响应 Cache-Control 禁止共享缓存付费内容',
    group: 'headers',
    when: 'paid-probe',
    summary:
      'Heuristic hygiene advice (not an x402 spec requirement): after a successful paid replay (2xx without credential echo), the paid response should set Cache-Control with no-store (best), no-cache or private and without public. Missing or public/max-age-only Cache-Control warns; this rule never fails.',
  },
  {
    id: 'X402-021',
    title: '带 ACAO 的付费成功响应通过 Expose-Headers 暴露支付响应头',
    group: 'headers',
    when: 'paid-probe',
    summary:
      'Heuristic hygiene advice (not an x402 spec requirement): after a successful paid replay (2xx without credential echo), only when the paid response sets Access-Control-Allow-Origin, Access-Control-Expose-Headers should explicitly list PAYMENT-RESPONSE for v2 (X-PAYMENT-RESPONSE for v1), case-insensitive; * alone is not accepted. Warns when missing; never fails; not evaluated without ACAO.',
  },
];

const DEFINITION_BY_ID = new Map(RULE_DEFINITIONS.map((definition) => [definition.id, definition]));

function makeFinding(
  id: string,
  status: RuleStatus,
  message: string,
  evidence: Record<string, unknown>,
): RuleFinding {
  const definition = DEFINITION_BY_ID.get(id);
  if (!definition) throw new Error(`Unknown rule id ${id}`);
  return { id, title: definition.title, status, message, evidence };
}

function combineStatuses(statuses: RuleStatus[]): RuleStatus {
  if (statuses.includes('fail')) return 'fail';
  if (statuses.includes('warn')) return 'warn';
  return 'pass';
}

function preview(value: unknown, maxLength = 80): string | null {
  if (typeof value !== 'string') return null;
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function summarizeFindings(findings: readonly RuleFinding[]): RuleSummary {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const finding of findings) {
    if (finding.status === 'pass') pass += 1;
    else if (finding.status === 'warn') warn += 1;
    else fail += 1;
  }
  const verdict: RuleStatus = fail > 0 ? 'fail' : warn > 0 ? 'warn' : 'pass';
  return { pass, warn, fail, total: findings.length, verdict };
}

interface ChallengeView {
  primary: NonNullable<HttpChallengeParseResult['primary']>;
  challenge: ParsedChallenge;
  chainFor: (accept: ChallengeAccept) => KiteChainConfig | undefined;
}

function viewChallenge(ctx: RuleContext, config: DoctorConfig): ChallengeView | null {
  const primary = ctx.challengeParse.primary;
  const challenge = primary?.challenge;
  if (!primary || !challenge) return null;
  return {
    primary,
    challenge,
    chainFor: (accept) =>
      accept.network ? resolveChain(accept.network, challenge.x402Version, config) : undefined,
  };
}

function evaluate001(ctx: RuleContext): RuleFinding {
  const parsed = ctx.challengeParse;
  const primary = parsed.primary;
  if (!primary) {
    return makeFinding('X402-001', 'fail', '响应中没有可解析的 x402 challenge', {
      source: null,
      headerPresent: parsed.headerPresent,
      bodyPresent: parsed.bodyPresent,
      errors: parsed.errors,
      headerBodyConflict: false,
    });
  }

  let headerBodyConflict = false;
  let headerBodyDetail: Record<string, unknown> | null = null;
  if (
    parsed.header?.ok &&
    parsed.body?.ok &&
    parsed.header.challenge &&
    parsed.body.challenge
  ) {
    const headerSignature = stableStringify({
      x402Version: parsed.header.challenge.x402Version,
      accepts: parsed.header.challenge.accepts.map((accept) => accept.raw),
    });
    const bodySignature = stableStringify({
      x402Version: parsed.body.challenge.x402Version,
      accepts: parsed.body.challenge.accepts.map((accept) => accept.raw),
    });
    if (headerSignature !== bodySignature) {
      headerBodyConflict = true;
      headerBodyDetail = {
        headerVersion: parsed.header.challenge.x402Version,
        bodyVersion: parsed.body.challenge.x402Version,
        headerOptions: parsed.header.challenge.accepts.length,
        bodyOptions: parsed.body.challenge.accepts.length,
      };
    }
  }

  const ok = primary.ok && !headerBodyConflict;
  const source = parsed.source;
  const version = primary.challenge?.x402Version ?? null;
  const optionCount = primary.challenge?.accepts.length ?? 0;

  let message: string;
  if (ok) {
    message = `已解析 x402 v${version} challenge（来源 ${source}，${optionCount} 个 accepts 选项${
      parsed.header?.ok && parsed.body?.ok ? '，header/body 一致' : ''
    }）`;
  } else if (headerBodyConflict) {
    message = 'PAYMENT-REQUIRED header 与 body 中的 challenge 不一致';
  } else {
    const codes = primary.errors.map((issue) => `${issue.code}@${issue.path}`).join(', ');
    message = `challenge 解析失败：${codes || 'unknown error'}`;
  }

  return makeFinding('X402-001', ok ? 'pass' : 'fail', message, {
    source,
    headerPresent: parsed.headerPresent,
    bodyPresent: parsed.bodyPresent,
    version,
    optionCount,
    decodeErrors: primary.errors,
    headerBodyConflict,
    ...(headerBodyDetail ?? {}),
  });
}

function evaluate002(ctx: RuleContext): RuleFinding {
  const ok = ctx.status === 402;
  return makeFinding(
    'X402-002',
    ok ? 'pass' : 'fail',
    ok ? '未支付请求返回 HTTP 402' : `未支付请求返回 HTTP ${ctx.status}，期望 402`,
    { status: ctx.status, expected: 402 },
  );
}

function evaluate003(ctx: RuleContext): RuleFinding | null {
  const primary = ctx.challengeParse.primary;
  if (!primary) return null;
  const version = primary.version;
  if (version === 1 || version === 2) {
    return makeFinding('X402-003', 'pass', `x402Version 为 ${version}`, {
      version,
      supportedVersions: [1, 2],
      errors: [],
    });
  }
  const errors = primary.errors.filter(
    (issue) => issue.code === 'MISSING_X402_VERSION' || issue.code === 'UNSUPPORTED_X402_VERSION',
  );
  if (errors.length === 0) return null;
  return makeFinding(
    'X402-003',
    'fail',
    errors[0].message,
    { version: null, supportedVersions: [1, 2], errors },
  );
}

function evaluate004(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;
  const version = view.challenge.x402Version;
  const isV2 = version === 2;
  const expectedAmountField = isV2 ? 'amount' : 'maxAmountRequired';
  const forbiddenField = isV2 ? 'maxAmountRequired' : 'amount';
  const expectedNetworkFormat = isV2 ? 'CAIP-2 eip155:<chainId>' : 'short network name (lowercase)';

  const options = view.challenge.accepts.map((accept) => {
    const hasExpectedAmountField = Object.prototype.hasOwnProperty.call(
      accept.raw,
      expectedAmountField,
    );
    const hasForbiddenField = Object.prototype.hasOwnProperty.call(accept.raw, forbiddenField);
    const network = accept.network;
    const networkFormatOk = isV2
      ? typeof network === 'string' && /^eip155:[1-9][0-9]*$/.test(network)
      : typeof network === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(network);
    const ok = hasExpectedAmountField && !hasForbiddenField && networkFormatOk;
    return {
      index: accept.index,
      ok,
      amountField: expectedAmountField,
      hasExpectedAmountField,
      forbiddenAmountField: forbiddenField,
      hasForbiddenAmountField: hasForbiddenField,
      network,
      networkFormatOk,
    };
  });

  const status = combineStatuses(options.map((option) => (option.ok ? 'pass' : 'fail')));
  const failed = options.filter((option) => !option.ok).map((option) => option.index);
  const message =
    status === 'pass'
      ? `x402 v${version} 的全部选项均使用 ${expectedAmountField} 与 ${expectedNetworkFormat}`
      : `x402 v${version} 字段名或网络格式不一致（选项 ${failed.join(', ')}）`;

  return makeFinding('X402-004', status, message, {
    version,
    expectedAmountField,
    forbiddenAmountField: forbiddenField,
    expectedNetworkFormat,
    options,
  });
}

function evaluate005(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;
  const version = view.challenge.x402Version;

  const options = view.challenge.accepts.map((accept) => {
    const chain = view.chainFor(accept);
    return {
      index: accept.index,
      network: accept.network,
      via: version === 1 ? 'v1-alias' : 'caip2',
      resolvedNetwork: chain?.network ?? null,
      chainLabel: chain?.label ?? null,
      symbol: chain?.symbol ?? null,
      ok: Boolean(chain),
    };
  });

  const status = combineStatuses(options.map((option) => (option.ok ? 'pass' : 'fail')));
  const failed = options.filter((option) => !option.ok).map((option) => option.index);
  const message =
    status === 'pass'
      ? '所有 accepts 选项的 network 均解析到 Kite 链'
      : `选项 ${failed.join(', ')} 的 network 未解析到 Kite 链（eip155:2366 / eip155:2368${
          version === 1 ? ' 或已配置的 v1 别名' : ''
        }）`;

  return makeFinding('X402-005', status, message, {
    version,
    configuredNetworks: Object.keys(config.chains),
    v1Aliases: version === 1 ? config.v1Aliases : undefined,
    options,
  });
}

function evaluate006(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const options = view.challenge.accepts.map((accept) => {
    const chain = view.chainFor(accept);
    const validAddress = isValidAddress(accept.asset);
    const nonZero = validAddress ? !isZeroAddress(accept.asset) : false;
    let matched: boolean | null = null;
    let issue: string | null = null;
    let status: RuleStatus;

    if (!validAddress) {
      status = 'fail';
      issue = 'INVALID_ADDRESS';
    } else if (!nonZero) {
      status = 'fail';
      issue = 'ZERO_ADDRESS';
    } else if (!chain) {
      status = 'warn';
      issue = 'UNVERIFIABLE_NETWORK';
    } else if (!sameAddress(accept.asset, chain.asset)) {
      status = 'fail';
      issue = 'ASSET_MISMATCH';
      matched = false;
    } else {
      status = 'pass';
      matched = true;
    }

    return {
      index: accept.index,
      status,
      issue,
      asset: validAddress ? accept.asset : preview(accept.asset, 80),
      expectedAsset: chain?.asset ?? null,
      symbol: chain?.symbol ?? null,
      validAddress,
      nonZero,
      matched,
    };
  });

  const status = combineStatuses(options.map((option) => option.status));
  let message: string;
  if (status === 'pass') {
    message = '所有选项的 asset 均为合法非零地址并匹配内置 Kite 资产表';
  } else if (status === 'warn') {
    message = '部分选项的 network 无法解析，asset 虽格式合法但无法核对资产表';
  } else {
    const failed = options.filter((option) => option.status === 'fail');
    message = `asset 校验失败：${failed
      .map((option) => `[${option.index}] ${option.issue}`)
      .join('，')}`;
  }

  return makeFinding('X402-006', status, message, {
    options,
    tableNote: 'Kite mainnet USDC.e / testnet pieUSD defaults can be overridden with --config.',
  });
}

function evaluate007(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const options = view.challenge.accepts.map((accept) => {
    const rawValue = accept.raw[accept.amountField];
    const chain = view.chainFor(accept);
    const base = {
      index: accept.index,
      field: accept.amountField,
      rawType: typeof rawValue,
      rawPreview: preview(rawValue, 80),
      wholeTokens: null as string | null,
      warnThresholdWholeTokens: chain?.warnAboveWholeTokens ?? null,
      symbol: chain?.symbol ?? null,
    };

    if (typeof rawValue !== 'string') {
      return {
        ...base,
        status: 'fail' as RuleStatus,
        issue: rawValue === undefined ? 'MISSING' : 'NOT_STRING',
        value: null as string | null,
      };
    }
    if (!/^[1-9][0-9]*$/.test(rawValue)) {
      return {
        ...base,
        status: 'fail' as RuleStatus,
        issue: rawValue === '0' ? 'ZERO' : 'NOT_POSITIVE_INTEGER_STRING',
        value: null as string | null,
      };
    }
    const amount = BigInt(rawValue);
    if (amount >= 1n << 256n) {
      return {
        ...base,
        status: 'fail' as RuleStatus,
        issue: 'EXCEEDS_UINT256',
        value: null as string | null,
      };
    }

    let status: RuleStatus = 'pass';
    let issue: string | null = null;
    let wholeTokens: string | null = null;
    if (chain) {
      wholeTokens = formatUnits(amount, chain.decimals);
      const threshold =
        BigInt(Math.trunc(chain.warnAboveWholeTokens)) * 10n ** BigInt(chain.decimals);
      if (amount > threshold) {
        status = 'warn';
        issue = 'UNUSUALLY_LARGE';
      }
    }
    return {
      ...base,
      status,
      issue,
      value: rawValue,
      wholeTokens,
    };
  });

  const status = combineStatuses(options.map((option) => option.status));
  let message: string;
  if (status === 'pass') {
    message = '所有选项的 amount 均为正整数且在合理范围';
  } else if (status === 'warn') {
    message = `amount 为正整数，但超过提示阈值（${options
      .filter((option) => option.status === 'warn')
      .map((option) => `[${option.index}] ${option.wholeTokens} ${option.symbol ?? ''}`.trim())
      .join('，')}）`;
  } else {
    message = `amount 无效：${options
      .filter((option) => option.status === 'fail')
      .map((option) => `[${option.index}] ${option.issue}`)
      .join('，')}`;
  }

  return makeFinding('X402-007', status, message, { options });
}

function evaluate008(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const options = view.challenge.accepts.map((accept) => {
    const validAddress = isValidAddress(accept.payTo);
    const nonZero = validAddress ? !isZeroAddress(accept.payTo) : false;
    const equalsAsset =
      validAddress && isValidAddress(accept.asset) ? sameAddress(accept.payTo, accept.asset) : false;
    const ok = validAddress && nonZero && !equalsAsset;
    let issue: string | null = null;
    if (!validAddress) issue = 'INVALID_ADDRESS';
    else if (!nonZero) issue = 'ZERO_ADDRESS';
    else if (equalsAsset) issue = 'PAY_TO_EQUALS_ASSET';
    return {
      index: accept.index,
      ok,
      issue,
      payTo: validAddress ? accept.payTo : preview(accept.payTo, 80),
      asset: accept.asset,
      validAddress,
      nonZero: validAddress ? nonZero : null,
      equalsAsset: validAddress ? equalsAsset : null,
    };
  });

  const status = combineStatuses(options.map((option) => (option.ok ? 'pass' : 'fail')));
  const failed = options.filter((option) => !option.ok);
  const message =
    status === 'pass'
      ? '所有选项的 payTo 均为合法非零地址，且不等于 asset 合约'
      : `payTo 校验失败：${failed.map((option) => `[${option.index}] ${option.issue}`).join('，')}`;

  return makeFinding('X402-008', status, message, { options });
}

function evaluate009(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;
  const { min, max } = config.timeoutSeconds;

  const options = view.challenge.accepts.map((accept) => {
    const raw = accept.maxTimeoutSeconds;
    const isInteger = typeof raw === 'number' && Number.isInteger(raw);
    const ok = isInteger && raw >= min && raw <= max;
    let issue: string | null = null;
    if (raw === undefined) issue = 'MISSING';
    else if (!isInteger) issue = 'NOT_INTEGER';
    else if (raw < min) issue = 'TOO_SMALL';
    else if (raw > max) issue = 'TOO_LARGE';
    return {
      index: accept.index,
      ok,
      issue,
      value: typeof raw === 'number' || typeof raw === 'string' || typeof raw === 'boolean' ? raw : null,
      type: typeof raw,
    };
  });

  const status = combineStatuses(options.map((option) => (option.ok ? 'pass' : 'fail')));
  const failed = options.filter((option) => !option.ok);
  const message =
    status === 'pass'
      ? `所有选项的 maxTimeoutSeconds 均为 ${min}–${max} 范围内的整数`
      : `maxTimeoutSeconds 无效：${failed
          .map((option) => `[${option.index}] ${option.issue}`)
          .join('，')}`;

  return makeFinding('X402-009', status, message, {
    boundsSeconds: { min, max },
    options,
  });
}

function evaluate010(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const options = view.challenge.accepts.map((accept) => {
    const rawExtra = accept.raw.extra;
    const extraPresent = isPlainObject(rawExtra);
    const name = extraPresent ? rawExtra.name : undefined;
    const version = extraPresent ? rawExtra.version : undefined;
    const nameOk = typeof name === 'string' && name.trim().length > 0;
    const versionOk = typeof version === 'string' && version.trim().length > 0;
    return {
      index: accept.index,
      ok: extraPresent && nameOk && versionOk,
      extraPresent,
      namePresent: nameOk,
      versionPresent: versionOk,
      name: typeof name === 'string' ? preview(name, 120) : null,
      version: typeof version === 'string' ? preview(version, 80) : null,
    };
  });

  const status = combineStatuses(options.map((option) => (option.ok ? 'pass' : 'fail')));
  const failed = options.filter((option) => !option.ok);
  const message =
    status === 'pass'
      ? '所有选项的 extra.name 与 extra.version 均为非空字符串'
      : `extra.name/version 缺失或为空：选项 ${failed.map((option) => option.index).join(', ')}`;

  return makeFinding('X402-010', status, message, { options });
}

function evaluate011(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const options = view.challenge.accepts.map((accept) => {
    const chain = view.chainFor(accept);
    const rawExtra = isPlainObject(accept.raw.extra) ? accept.raw.extra : {};
    const challengeName = typeof rawExtra.name === 'string' ? rawExtra.name : null;
    const challengeVersion = typeof rawExtra.version === 'string' ? rawExtra.version : null;

    if (!chain) {
      return {
        index: accept.index,
        status: 'warn' as RuleStatus,
        issue: 'UNVERIFIABLE_NETWORK',
        verifyingContractSource: 'asset (token contract), not payTo',
        expectedDomain: null,
        challengeDomain: {
          name: challengeName,
          version: challengeVersion,
          chainId: null,
          verifyingContract: accept.asset,
        },
        domainSeparatorExpected: null,
        domainSeparatorFromChallenge: null,
        payTo: accept.payTo,
      };
    }

    const expectedDomain = {
      name: chain.eip712.name,
      version: chain.eip712.version,
      chainId: chain.chainId,
      verifyingContract: chain.asset,
    };
    const expectedSeparator = domainSeparatorHex(expectedDomain);

    const assetValid = isValidAddress(accept.asset);
    const fieldsPresent = challengeName !== null && challengeVersion !== null;
    let challengeSeparator: string | null = null;
    let encodeError: string | null = null;
    if (fieldsPresent && assetValid) {
      try {
        challengeSeparator = domainSeparatorHex({
          name: challengeName,
          version: challengeVersion,
          chainId: chain.chainId,
          verifyingContract: accept.asset,
        });
      } catch (error) {
        encodeError = error instanceof Eip712Error ? error.message : String(error);
      }
    }

    let issue: string | null = null;
    let status: RuleStatus = 'pass';
    if (!fieldsPresent) {
      status = 'fail';
      issue = 'EXTRA_MISSING';
    } else if (!assetValid) {
      status = 'fail';
      issue = 'INVALID_ASSET';
    } else if (!sameAddress(accept.asset, chain.asset)) {
      status = 'fail';
      issue = 'ASSET_MISMATCH';
    } else if (challengeName !== chain.eip712.name || challengeVersion !== chain.eip712.version) {
      status = 'fail';
      issue = 'DOMAIN_METADATA_MISMATCH';
    } else if (challengeSeparator !== expectedSeparator) {
      status = 'fail';
      issue = 'DOMAIN_SEPARATOR_MISMATCH';
    }

    return {
      index: accept.index,
      status,
      issue,
      encodeError,
      verifyingContractSource: 'asset (token contract), not payTo',
      expectedDomain,
      challengeDomain: {
        name: challengeName,
        version: challengeVersion,
        chainId: chain.chainId,
        verifyingContract: accept.asset,
      },
      domainSeparatorExpected: expectedSeparator,
      domainSeparatorFromChallenge: challengeSeparator,
      payTo: accept.payTo,
      verifyingContractIsAsset: assetValid && accept.payTo !== null ? !sameAddress(accept.asset, accept.payTo) : null,
    };
  });

  const status = combineStatuses(options.map((option) => option.status));
  let message: string;
  if (status === 'pass') {
    message = 'EIP-712 域 name/version 与 Kite 资产匹配，domain separator 使用 verifyingContract = asset 计算';
  } else if (status === 'warn') {
    message = '部分选项网络无法解析，无法核对 EIP-712 域';
  } else {
    const failed = options.filter((option) => option.status === 'fail');
    message = `EIP-712 域校验失败：${failed
      .map((option) => `[${option.index}] ${option.issue}`)
      .join('，')}（verifyingContract 应为 asset，而不是 payTo）`;
  }

  return makeFinding('X402-011', status, message, {
    note: 'verifyingContract is the token contract (asset), not payTo.',
    options,
  });
}

function evaluate012(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;
  const accepts = view.challenge.accepts;
  if (accepts.length <= 1) {
    return makeFinding('X402-012', 'pass', '仅有一个 accepts 选项，无多选项冲突', {
      optionCount: accepts.length,
      duplicates: [],
      conflicts: [],
    });
  }

  const groups = new Map<string, ChallengeAccept[]>();
  for (const accept of accepts) {
    const chain = view.chainFor(accept);
    const networkKey = chain?.network ?? accept.network ?? '∅';
    const schemeKey = accept.scheme ?? '∅';
    const assetKey = typeof accept.asset === 'string' ? accept.asset.toLowerCase() : '∅';
    const key = `${schemeKey}|${networkKey}|${assetKey}`;
    const list = groups.get(key) ?? [];
    list.push(accept);
    groups.set(key, list);
  }

  const duplicates: Array<{ key: string; indexes: number[] }> = [];
  const conflicts: Array<{ key: string; indexes: number[]; differingFields: string[] }> = [];

  for (const [key, members] of groups.entries()) {
    if (members.length < 2) continue;
    const indexes = members.map((member) => member.index);
    const snapshot = (accept: ChallengeAccept): Record<string, string> => ({
      amount: stableStringify(accept.raw[accept.amountField] ?? null),
      payTo:
        typeof accept.payTo === 'string' ? accept.payTo.toLowerCase() : stableStringify(accept.payTo),
      maxTimeoutSeconds: stableStringify(accept.maxTimeoutSeconds ?? null),
      extra: stableStringify(accept.raw.extra ?? null),
    });
    const first = snapshot(members[0]);
    const differingFields = new Set<string>();
    for (const member of members.slice(1)) {
      const current = snapshot(member);
      for (const field of Object.keys(first)) {
        if (current[field] !== first[field]) differingFields.add(field);
      }
    }
    if (differingFields.size === 0) {
      duplicates.push({ key, indexes });
    } else {
      conflicts.push({ key, indexes, differingFields: [...differingFields] });
    }
  }

  let status: RuleStatus = 'pass';
  if (conflicts.length > 0) status = 'fail';
  else if (duplicates.length > 0) status = 'warn';

  let message: string;
  if (status === 'fail') {
    message = `相同 scheme/network/asset 的 accepts 选项存在冲突：${conflicts
      .map((conflict) => `[${conflict.indexes.join(', ')}] ${conflict.differingFields.join('/')}`)
      .join('；')}`;
  } else if (status === 'warn') {
    message = `accepts 中存在完全重复的选项：${duplicates
      .map((duplicate) => `[${duplicate.indexes.join(', ')}]`)
      .join('；')}`;
  } else {
    message = `${accepts.length} 个 accepts 选项的 scheme/network/asset 组合互不冲突`;
  }

  return makeFinding('X402-012', status, message, {
    optionCount: accepts.length,
    duplicateGroups: duplicates.length,
    conflictGroups: conflicts.length,
    duplicates,
    conflicts,
  });
}

function evaluate013(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const options = view.challenge.accepts.map((accept) => ({
    index: accept.index,
    scheme: accept.scheme,
    ok: typeof accept.scheme === 'string' && config.supportedSchemes.includes(accept.scheme),
  }));
  const status = combineStatuses(options.map((option) => (option.ok ? 'pass' : 'fail')));
  const failed = options.filter((option) => !option.ok);
  const message =
    status === 'pass'
      ? `所有选项的 scheme 均为受支持值（${config.supportedSchemes.join(', ')}）`
      : `不支持的 scheme：${failed
          .map((option) => `[${option.index}] ${JSON.stringify(option.scheme)}`)
          .join('，')}（Kite Passport x402 exact 需要 exact）`;

  return makeFinding('X402-013', status, message, {
    supportedSchemes: config.supportedSchemes,
    options,
  });
}

function evaluate014(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const addresses: Array<{
    acceptIndex: number;
    field: 'asset' | 'payTo';
    address: string;
    format: string;
    ok: boolean;
  }> = [];

  for (const accept of view.challenge.accepts) {
    for (const field of ['asset', 'payTo'] as const) {
      const value = accept[field];
      if (!isValidAddress(value)) continue;
      const format = classifyAddressChecksum(value);
      addresses.push({
        acceptIndex: accept.index,
        field,
        address: value,
        format,
        ok: format !== 'invalid-checksum',
      });
    }
  }

  const invalidChecksums = addresses.filter((entry) => !entry.ok);
  const status: RuleStatus = invalidChecksums.length > 0 ? 'warn' : 'pass';
  const message =
    status === 'warn'
      ? `混合大小写地址不符合 EIP-55 校验和：${invalidChecksums
          .map((entry) => `[${entry.acceptIndex}].${entry.field}`)
          .join('，')}`
      : addresses.length === 0
        ? '没有格式合法的地址可检查 EIP-55 格式（地址有效性由 X402-006/008 判定）'
        : '已检查地址均为全小写/全大写或合法 EIP-55 校验和';

  return makeFinding('X402-014', status, message, {
    checked: addresses.length,
    addresses,
  });
}

const SENSITIVE_KEY_RE =
  /^(authorization|signature|private[_-]?key|secret|api[_-]?key|seed|mnemonic|password|passwd|bearer|access[_-]?token|refresh[_-]?token|x-payment|payment-signature|payment[_-]?credential)$/i;

function evaluate015(ctx: RuleContext, config: DoctorConfig): RuleFinding | null {
  const view = viewChallenge(ctx, config);
  if (!view) return null;

  const sensitiveKeys: Array<{ path: string; key: string }> = [];
  let scannedKeys = 0;
  const seen = new WeakSet<object>();

  const walk = (value: unknown, path: string): void => {
    if (typeof value !== 'object' || value === null) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      scannedKeys += 1;
      const childPath = `${path}.${key}`;
      if (SENSITIVE_KEY_RE.test(key)) {
        sensitiveKeys.push({ path: childPath, key });
      }
      walk(child, childPath);
    }
  };
  walk(view.challenge.raw, '$');

  const ok = sensitiveKeys.length === 0;
  return makeFinding(
    'X402-015',
    ok ? 'pass' : 'fail',
    ok
      ? 'challenge 中未发现凭证或秘密字段名'
      : `challenge 中出现疑似凭证字段：${sensitiveKeys.map((item) => item.path).join(', ')}`,
    { scannedKeys, sensitiveKeys },
  );
}

function evaluate016(ctx: RuleContext): RuleFinding | null {
  const probe = ctx.paidProbe;
  if (!probe || !probe.attempted) return null;

  const base = {
    mode: probe.mode,
    headerName: probe.headerName,
    status: probe.status,
    echoDetected: probe.echoDetected,
    echoLocations: probe.echoLocations,
    credentialFingerprintsLogged: false,
  };

  if (probe.fetchError) {
    return makeFinding('X402-016', 'fail', `支付回放请求失败，无法检查回显：${probe.fetchError}`, {
      ...base,
      fetchError: probe.fetchError,
    });
  }
  if (probe.echoDetected) {
    return makeFinding(
      'X402-016',
      'fail',
      `支付凭证或签名被回显到响应：${probe.echoLocations.join(', ')}`,
      base,
    );
  }
  return makeFinding(
    'X402-016',
    'pass',
    '支付回放响应头与 body 均未回显凭证、签名或 nonce',
    base,
  );
}

function evaluate017(ctx: RuleContext): RuleFinding | null {
  const probe = ctx.paidProbe;
  if (!probe || !probe.attempted) return null;

  const headerLabel =
    probe.paymentResponseHeaderName ??
    (probe.headerName === 'X-Payment' ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE');
  const base = {
    mode: probe.mode,
    headerName: probe.headerName,
    status: probe.status,
    fetchError: probe.fetchError,
    paymentResponseHeaderPresent: probe.paymentResponseHeaderPresent,
    paymentResponseHeaderName: headerLabel,
    paymentResponseDecodeError: probe.paymentResponseDecodeError,
    expectedNetwork: probe.paidNetwork,
    settlementVerifiedOnChain: false,
  };

  if (probe.fetchError) {
    return makeFinding('X402-017', 'fail', `支付回放请求失败，无法验证 200/${headerLabel}：${probe.fetchError}`, base);
  }
  if (probe.status !== 200) {
    return makeFinding('X402-017', 'fail', `支付回放返回 HTTP ${probe.status}，期望 200`, base);
  }
  if (!probe.paymentResponseHeaderPresent) {
    return makeFinding('X402-017', 'fail', `支付回放响应缺少 ${headerLabel} 响应头`, base);
  }
  if (probe.paymentResponseDecodeError) {
    return makeFinding(
      'X402-017',
      'fail',
      `${headerLabel} 无法解码：${probe.paymentResponseDecodeError}`,
      base,
    );
  }
  if (!isPlainObject(probe.paymentResponse)) {
    return makeFinding('X402-017', 'fail', `${headerLabel} 解码结果不是 JSON 对象`, base);
  }

  const response = probe.paymentResponse;
  const successFlag = response.success === true || response.settled === true;
  const rawTransaction =
    typeof response.transaction === 'string'
      ? response.transaction
      : typeof response.txHash === 'string'
        ? response.txHash
        : null;
  const transactionValid =
    typeof rawTransaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(rawTransaction);
  const responseNetwork = typeof response.network === 'string' ? response.network : null;
  const networkMatches =
    responseNetwork !== null &&
    (probe.paidNetwork === null || responseNetwork === probe.paidNetwork);
  const simulated = response.mock === true || response.simulated === true;

  const problems: string[] = [];
  if (!successFlag) problems.push('success/settled 不为 true');
  if (!transactionValid) problems.push('transaction/txHash 缺失或不是 32 字节 hex');
  if (!networkMatches) {
    problems.push(
      responseNetwork === null
        ? 'network 缺失'
        : `network ${responseNetwork} 与支付选项 ${probe.paidNetwork ?? '未知'} 不一致`,
    );
  }

  const evidence = {
    ...base,
    success: successFlag,
    transaction: transactionValid ? rawTransaction : null,
    transactionPresent: rawTransaction !== null,
    network: responseNetwork,
    simulated,
  };

  if (problems.length > 0) {
    return makeFinding('X402-017', 'fail', `${headerLabel} 结构无效：${problems.join('；')}`, {
      ...evidence,
      problems,
    });
  }

  const message = simulated
    ? `${headerLabel} 结构有效（标有 mock/simulated：仅本地模拟结算，未上链）`
    : `${headerLabel} 结构有效（仅校验格式，未独立验证链上结算）`;
  return makeFinding('X402-017', 'pass', message, evidence);
}

function parseCacheControlDirectives(value: string): Array<{ name: string; value: string | null }> {
  const directives: Array<{ name: string; value: string | null }> = [];
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const equalsIndex = trimmed.indexOf('=');
    const rawName = equalsIndex === -1 ? trimmed : trimmed.slice(0, equalsIndex);
    const name = rawName.trim().toLowerCase();
    if (name === '') continue;
    let directiveValue: string | null = null;
    if (equalsIndex !== -1) {
      let rawValue = trimmed.slice(equalsIndex + 1).trim();
      if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
        rawValue = rawValue.slice(1, -1);
      }
      directiveValue = rawValue;
    }
    directives.push({ name, value: directiveValue });
  }
  return directives;
}

function parseHeaderTokenList(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '');
}

type CacheControlReason =
  | 'MISSING_CACHE_CONTROL'
  | 'PROTECTED'
  | 'PUBLIC_CONFLICT'
  | 'PUBLIC_CACHEABLE'
  | 'MAX_AGE_WITHOUT_PROTECTION'
  | 'NO_PROTECTIVE_DIRECTIVE';

interface CacheControlAssessment {
  cacheControl: string | null;
  directives: string[];
  hasNoStore: boolean;
  hasNoCache: boolean;
  hasPrivate: boolean;
  hasPublic: boolean;
  hasMaxAge: boolean;
  protectiveDirectivePresent: boolean;
  protective: string | null;
  reason: CacheControlReason;
}

/**
 * Shared Cache-Control assessment for X402-018 (402 challenge) and X402-020
 * (paid success response).
 *
 * Pass: includes no-store, no-cache or private AND does not include public.
 * Warn: missing/blank, includes public (including public combined with a
 * protective directive, which is contradictory), only max-age/s-maxage
 * without a protective directive, or no protective directive at all.
 */
function assessCacheControl(rawValue: string | null): CacheControlAssessment {
  const trimmed = rawValue === null ? '' : rawValue.trim();
  if (trimmed === '') {
    return {
      cacheControl: rawValue,
      directives: [],
      hasNoStore: false,
      hasNoCache: false,
      hasPrivate: false,
      hasPublic: false,
      hasMaxAge: false,
      protectiveDirectivePresent: false,
      protective: null,
      reason: 'MISSING_CACHE_CONTROL',
    };
  }

  const parsed = parseCacheControlDirectives(trimmed);
  const names = new Set(parsed.map((directive) => directive.name));
  const hasNoStore = names.has('no-store');
  const hasNoCache = names.has('no-cache');
  const hasPrivate = names.has('private');
  const hasPublic = names.has('public');
  const hasMaxAge = names.has('max-age') || names.has('s-maxage');
  const protectiveDirectivePresent = hasNoStore || hasNoCache || hasPrivate;
  const protective = protectiveDirectivePresent
    ? [hasNoStore ? 'no-store' : null, hasNoCache ? 'no-cache' : null, hasPrivate ? 'private' : null]
        .filter((name): name is string => name !== null)
        .join('/')
    : null;

  let reason: CacheControlReason;
  if (protectiveDirectivePresent && !hasPublic) reason = 'PROTECTED';
  else if (hasPublic && protectiveDirectivePresent) reason = 'PUBLIC_CONFLICT';
  else if (hasPublic) reason = 'PUBLIC_CACHEABLE';
  else if (hasMaxAge) reason = 'MAX_AGE_WITHOUT_PROTECTION';
  else reason = 'NO_PROTECTIVE_DIRECTIVE';

  return {
    cacheControl: rawValue,
    directives: parsed.map((directive) => directive.name),
    hasNoStore,
    hasNoCache,
    hasPrivate,
    hasPublic,
    hasMaxAge,
    protectiveDirectivePresent,
    protective,
    reason,
  };
}

function cacheControlEvidence(
  assessment: CacheControlAssessment,
  guidance: string,
): Record<string, unknown> {
  return {
    cacheControl: assessment.cacheControl,
    directives: assessment.directives,
    hasNoStore: assessment.hasNoStore,
    hasNoCache: assessment.hasNoCache,
    hasPrivate: assessment.hasPrivate,
    hasPublic: assessment.hasPublic,
    hasMaxAge: assessment.hasMaxAge,
    protectiveDirectivePresent: assessment.protectiveDirectivePresent,
    reason: assessment.reason,
    guidance,
  };
}

/**
 * Heuristic cache hygiene for 402 challenges.
 */
function evaluate018(ctx: RuleContext): RuleFinding | null {
  const headers = ctx.responseHeaders;
  if (!headers || ctx.status !== 402) return null;

  const assessment = assessCacheControl(headers.cacheControl);
  const evidence = cacheControlEvidence(
    assessment,
    'Set Cache-Control: no-store on 402 challenge responses; avoid public or max-age without no-store/no-cache/private.',
  );

  switch (assessment.reason) {
    case 'MISSING_CACHE_CONTROL':
      return makeFinding(
        'X402-018',
        'warn',
        '402 响应缺少 Cache-Control；建议设置 Cache-Control: no-store 以避免 challenge 被共享缓存',
        evidence,
      );
    case 'PROTECTED':
      return makeFinding(
        'X402-018',
        'pass',
        `402 响应 Cache-Control 含 ${assessment.protective}，不允许共享缓存 challenge`,
        evidence,
      );
    case 'PUBLIC_CONFLICT':
      return makeFinding(
        'X402-018',
        'warn',
        '402 响应 Cache-Control 同时包含 public 与 no-store/no-cache/private，缓存语义冲突',
        evidence,
      );
    case 'PUBLIC_CACHEABLE':
      return makeFinding(
        'X402-018',
        'warn',
        '402 响应 Cache-Control 含 public，challenge 可能被共享缓存',
        evidence,
      );
    case 'MAX_AGE_WITHOUT_PROTECTION':
      return makeFinding(
        'X402-018',
        'warn',
        '402 响应 Cache-Control 使用 max-age/s-maxage 且缺少 no-store/no-cache/private，challenge 可能被缓存',
        evidence,
      );
    case 'NO_PROTECTIVE_DIRECTIVE':
      return makeFinding(
        'X402-018',
        'warn',
        '402 响应 Cache-Control 缺少 no-store/no-cache/private，缓存策略不明确',
        evidence,
      );
  }
}

/**
 * Heuristic CORS exposure hygiene for browser-side payers.
 *
 * Only applicable when the 402 response carries Access-Control-Allow-Origin;
 * without it the evaluator returns null and the scanner reports notEvaluated.
 * Pass requires an explicit PAYMENT-REQUIRED token (case-insensitive,
 * comma-separated). `*` alone is a warning: wildcard exposure is treated as a
 * literal header name for credentialed CORS requests and does not guarantee
 * PAYMENT-REQUIRED is exposed.
 */
function evaluate019(ctx: RuleContext): RuleFinding | null {
  const headers = ctx.responseHeaders;
  if (!headers || ctx.status !== 402) return null;

  const acaoRaw = headers.accessControlAllowOrigin;
  if (acaoRaw === null || acaoRaw.trim() === '') return null;

  const exposeRaw = headers.accessControlExposeHeaders;
  const exposedHeaders = exposeRaw === null ? [] : parseHeaderTokenList(exposeRaw);
  const wildcardPresent = exposedHeaders.includes('*');
  const paymentRequiredExposed = exposedHeaders.includes('payment-required');
  const evidence = {
    accessControlAllowOrigin: acaoRaw,
    accessControlExposeHeaders: exposeRaw,
    exposedHeaders,
    paymentRequiredExposed,
    wildcardPresent,
    wildcardAccepted: false,
    guidance:
      'When the 402 response sets Access-Control-Allow-Origin, explicitly list PAYMENT-REQUIRED in Access-Control-Expose-Headers.',
  };

  if (paymentRequiredExposed) {
    return makeFinding(
      'X402-019',
      'pass',
      '402 响应通过 Access-Control-Expose-Headers 显式暴露了 PAYMENT-REQUIRED',
      { ...evidence, reason: 'PAYMENT_REQUIRED_EXPOSED' },
    );
  }
  if (wildcardPresent) {
    return makeFinding(
      'X402-019',
      'warn',
      'Access-Control-Expose-Headers 仅使用 * 通配；带凭证跨域场景不保证生效，建议显式列出 PAYMENT-REQUIRED',
      { ...evidence, reason: 'WILDCARD_ONLY' },
    );
  }
  if (exposeRaw === null || exposedHeaders.length === 0) {
    return makeFinding(
      'X402-019',
      'warn',
      '402 响应设置了 Access-Control-Allow-Origin 但缺少 Access-Control-Expose-Headers: PAYMENT-REQUIRED',
      { ...evidence, reason: 'MISSING_EXPOSE_HEADERS' },
    );
  }
  return makeFinding(
    'X402-019',
    'warn',
    'Access-Control-Expose-Headers 未包含 PAYMENT-REQUIRED，浏览器跨域脚本无法读取 402 challenge 头',
    { ...evidence, reason: 'PAYMENT_REQUIRED_NOT_EXPOSED' },
  );
}

type PaidSuccessHeaderAccess =
  | { ok: true; probe: PaidProbeObservation; headers: ResponseHeaderHygiene }
  | { ok: false; reason: string };

/**
 * Gate shared by X402-020 / X402-021 and by the scanner's notEvaluated reasons.
 * Paid response header hygiene is only evaluated after a paid probe actually
 * received a 2xx response with no credential echo and readable allow-listed
 * headers.
 */
export function accessPaidSuccessHeaders(
  probe: PaidProbeObservation | null | undefined,
): PaidSuccessHeaderAccess {
  if (!probe || !probe.attempted) {
    return { ok: false, reason: '需要支付回放（--payment 或 --generate-payment）' };
  }
  if (probe.fetchError) {
    return { ok: false, reason: `支付回放请求失败，未获得付费响应头：${probe.fetchError}` };
  }
  if (probe.status === null) {
    return { ok: false, reason: '支付回放未返回 HTTP 状态' };
  }
  if (probe.status < 200 || probe.status >= 300) {
    return { ok: false, reason: `支付回放返回 HTTP ${probe.status}，不是 2xx 成功响应` };
  }
  if (probe.echoDetected) {
    const locations = probe.echoLocations.length > 0 ? probe.echoLocations.join(', ') : '未知位置';
    return {
      ok: false,
      reason: `支付回放检测到凭证回显（${locations}），不评估付费成功响应头卫生`,
    };
  }
  if (!probe.responseHeaders) {
    return { ok: false, reason: '未能读取支付回放响应的非敏感响应头' };
  }
  return { ok: true, probe, headers: probe.responseHeaders };
}

/** Null when X402-020/021 are eligible to run; otherwise the notEvaluated reason. */
export function paidHeaderHygieneGateReason(
  probe: PaidProbeObservation | null | undefined,
): string | null {
  const access = accessPaidSuccessHeaders(probe);
  return access.ok ? null : access.reason;
}

/**
 * Heuristic cache hygiene for paid success (2xx) responses.
 * Same assessment as X402-018; never fails.
 */
function evaluate020(ctx: RuleContext): RuleFinding | null {
  const access = accessPaidSuccessHeaders(ctx.paidProbe);
  if (!access.ok) return null;

  const assessment = assessCacheControl(access.headers.cacheControl);
  const evidence = {
    ...cacheControlEvidence(
      assessment,
      'Set Cache-Control: no-store on paid success responses; avoid public or max-age without no-store/no-cache/private.',
    ),
    responseStatus: access.probe.status,
  };

  switch (assessment.reason) {
    case 'MISSING_CACHE_CONTROL':
      return makeFinding(
        'X402-020',
        'warn',
        '付费成功响应缺少 Cache-Control；建议设置 Cache-Control: no-store 以避免付费内容被共享缓存',
        evidence,
      );
    case 'PROTECTED':
      return makeFinding(
        'X402-020',
        'pass',
        `付费成功响应 Cache-Control 含 ${assessment.protective}，不允许共享缓存付费内容`,
        evidence,
      );
    case 'PUBLIC_CONFLICT':
      return makeFinding(
        'X402-020',
        'warn',
        '付费成功响应 Cache-Control 同时包含 public 与 no-store/no-cache/private，缓存语义冲突',
        evidence,
      );
    case 'PUBLIC_CACHEABLE':
      return makeFinding(
        'X402-020',
        'warn',
        '付费成功响应 Cache-Control 含 public，付费内容可能被共享缓存',
        evidence,
      );
    case 'MAX_AGE_WITHOUT_PROTECTION':
      return makeFinding(
        'X402-020',
        'warn',
        '付费成功响应 Cache-Control 使用 max-age/s-maxage 且缺少 no-store/no-cache/private，付费内容可能被缓存',
        evidence,
      );
    case 'NO_PROTECTIVE_DIRECTIVE':
      return makeFinding(
        'X402-020',
        'warn',
        '付费成功响应 Cache-Control 缺少 no-store/no-cache/private，缓存策略不明确',
        evidence,
      );
  }
}

/**
 * The paid settlement header a browser payer needs to read, per x402 version:
 * v2 reads PAYMENT-RESPONSE, v1 reads X-PAYMENT-RESPONSE (same convention as
 * X402-017). Kept strict: exposing only PAYMENT-RESPONSE on a v1 response does
 * not satisfy X402-021 because the v1 header name is X-PAYMENT-RESPONSE.
 */
function requiredPaidResponseHeader(probe: PaidProbeObservation): string {
  const label =
    probe.paymentResponseHeaderName ??
    (probe.headerName === 'X-Payment' ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE');
  return label.toUpperCase();
}

/**
 * Heuristic CORS exposure hygiene for paid success (2xx) responses.
 * Only applicable when the paid response carries a non-empty ACAO. Requires
 * the version-appropriate settlement header token explicitly (case-insensitive,
 * comma-separated); `*` alone warns. Never fails.
 */
function evaluate021(ctx: RuleContext): RuleFinding | null {
  const access = accessPaidSuccessHeaders(ctx.paidProbe);
  if (!access.ok) return null;

  const acaoRaw = access.headers.accessControlAllowOrigin;
  if (acaoRaw === null || acaoRaw.trim() === '') return null;

  const requiredHeader = requiredPaidResponseHeader(access.probe);
  const exposeRaw = access.headers.accessControlExposeHeaders;
  const exposedHeaders = exposeRaw === null ? [] : parseHeaderTokenList(exposeRaw);
  const wildcardPresent = exposedHeaders.includes('*');
  const paymentResponseExposed = exposedHeaders.includes(requiredHeader.toLowerCase());
  const evidence = {
    accessControlAllowOrigin: acaoRaw,
    accessControlExposeHeaders: exposeRaw,
    exposedHeaders,
    requiredExposedHeader: requiredHeader,
    paymentResponseExposed,
    wildcardPresent,
    wildcardAccepted: false,
    responseStatus: access.probe.status,
    guidance: `When the paid success response sets Access-Control-Allow-Origin, explicitly list ${requiredHeader} in Access-Control-Expose-Headers.`,
  };

  if (paymentResponseExposed) {
    return makeFinding(
      'X402-021',
      'pass',
      `付费成功响应通过 Access-Control-Expose-Headers 显式暴露了 ${requiredHeader}`,
      { ...evidence, reason: 'PAYMENT_RESPONSE_EXPOSED' },
    );
  }
  if (wildcardPresent) {
    return makeFinding(
      'X402-021',
      'warn',
      `Access-Control-Expose-Headers 仅使用 * 通配；带凭证跨域场景不保证生效，建议显式列出 ${requiredHeader}`,
      { ...evidence, reason: 'WILDCARD_ONLY' },
    );
  }
  if (exposeRaw === null || exposedHeaders.length === 0) {
    return makeFinding(
      'X402-021',
      'warn',
      `付费成功响应设置了 Access-Control-Allow-Origin 但缺少 Access-Control-Expose-Headers: ${requiredHeader}`,
      { ...evidence, reason: 'MISSING_EXPOSE_HEADERS' },
    );
  }
  return makeFinding(
    'X402-021',
    'warn',
    `Access-Control-Expose-Headers 未包含 ${requiredHeader}，浏览器跨域脚本无法读取付费响应头`,
    { ...evidence, reason: 'PAYMENT_RESPONSE_NOT_EXPOSED' },
  );
}

type Evaluator = (ctx: RuleContext, config: DoctorConfig) => RuleFinding | null;

const EVALUATORS: Record<string, Evaluator> = {
  'X402-001': (ctx) => evaluate001(ctx),
  'X402-002': (ctx) => evaluate002(ctx),
  'X402-003': (ctx) => evaluate003(ctx),
  'X402-004': evaluate004,
  'X402-005': evaluate005,
  'X402-006': evaluate006,
  'X402-007': evaluate007,
  'X402-008': evaluate008,
  'X402-009': evaluate009,
  'X402-010': evaluate010,
  'X402-011': evaluate011,
  'X402-012': evaluate012,
  'X402-013': evaluate013,
  'X402-014': evaluate014,
  'X402-015': evaluate015,
  'X402-016': (ctx) => evaluate016(ctx),
  'X402-017': (ctx) => evaluate017(ctx),
  'X402-018': (ctx) => evaluate018(ctx),
  'X402-019': (ctx) => evaluate019(ctx),
  'X402-020': (ctx) => evaluate020(ctx),
  'X402-021': (ctx) => evaluate021(ctx),
};

/** Run all applicable rules in stable ID order. */
export function evaluateRules(ctx: RuleContext): RuleFinding[] {
  const config = ctx.config ?? DEFAULT_CONFIG;
  const findings: RuleFinding[] = [];
  for (const definition of RULE_DEFINITIONS) {
    const evaluator = EVALUATORS[definition.id];
    const finding = evaluator(ctx, config);
    if (finding) findings.push(finding);
  }
  return findings;
}
