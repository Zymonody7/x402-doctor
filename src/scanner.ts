import { DEFAULT_CONFIG, type DoctorConfig, resolveChain } from './config.ts';
import { DoctorOperationalError } from './errors.ts';
import { parseHttpChallenge, type ChallengeSource, type HttpChallengeParseResult, type ParseIssue } from './parser.ts';
import {
  decodePaymentPayload,
  extractCredentialFingerprints,
  generatePayment,
  type X402Signer,
} from './payment.ts';
import {
  RULE_DEFINITIONS,
  evaluateRules,
  paidHeaderHygieneGateReason,
  summarizeFindings,
  type PaidProbeObservation,
  type ResponseHeaderHygiene,
  type RuleFinding,
  type RuleSummary,
} from './rules.ts';
import { TOOL_NAME, VERSION } from './version.ts';
import { decodeBase64Utf8 } from './util/base64.ts';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ScanOptions {
  url: string;
  method?: string;
  timeoutMs?: number;
  /** Raw base64 value to replay in PAYMENT-SIGNATURE (or X-Payment for v1 challenges). */
  paymentHeader?: string;
  /** Build and sign a deterministic offline test payment for accept[0], then replay it. */
  generatePayment?: boolean;
  config?: DoctorConfig;
  fetchImpl?: FetchLike;
  signer?: X402Signer;
  nowSeconds?: number;
  /** Optional explicit nonce for generated test payments (must be bytes32). */
  nonce?: string;
  maxBodyBytes?: number;
}

export interface ScanPaidProbeReport {
  attempted: true;
  mode: 'supplied-header' | 'offline-generated-test-payment';
  headerName: string;
  status: number | null;
  fetchError: string | null;
  paymentResponseHeaderPresent: boolean;
  /** `PAYMENT-RESPONSE` (v2) or `X-PAYMENT-RESPONSE` (v1). */
  paymentResponseHeaderName: string;
  paymentResponseDecodeError: string | null;
  paymentResponseSummary: Record<string, unknown> | null;
  echoDetected: boolean;
  echoLocations: string[];
  /** Allow-listed non-sensitive headers from the paid response (null when unavailable). */
  responseHeaders: ResponseHeaderHygiene | null;
  simulatedSettlement: boolean | null;
  onChainSettlementVerified: false;
}

export interface ScanReport {
  reportVersion: 1;
  tool: {
    name: string;
    version: string;
  };
  target: {
    url: string;
    method: string;
  };
  scope: {
    offlineChecksOnly: true;
    onChainSettlementVerified: false;
    mockSettlementObserved: boolean;
  };
  response: {
    status: number;
    paymentRequiredHeaderPresent: boolean;
    bodyBytesRead: number;
    bodyTruncated: boolean;
  };
  challenge: {
    source: ChallengeSource | null;
    x402Version: 1 | 2 | null;
    optionCount: number;
    options: Array<{
      scheme: string | null;
      network: string | null;
      asset: string | null;
      amount: unknown;
      payTo: string | null;
      maxTimeoutSeconds: unknown;
      extra: {
        name: string | null;
        version: string | null;
      };
    }>;
    decodeErrors: ParseIssue[];
  };
  paidProbe: ScanPaidProbeReport | null;
  findings: RuleFinding[];
  summary: RuleSummary;
  notEvaluated: Array<{
    id: string;
    reason: string;
  }>;
}

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BODY_BYTES = 128 * 1024;
const PAYMENT_RESPONSE_SUMMARY_KEYS = [
  'success',
  'settled',
  'transaction',
  'txHash',
  'network',
  'mock',
  'simulated',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function randomNonceHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = '0x';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'request timed out';
    return error.message;
  }
  return String(error);
}

/**
 * Normalize the paid network into the CAIP-2 form used by PAYMENT-RESPONSE /
 * X-PAYMENT-RESPONSE settlement results. v1 credentials carry a short alias.
 */
function normalizePaidNetwork(
  rawNetwork: string | null,
  version: 1 | 2 | null,
  config: DoctorConfig,
): string | null {
  if (rawNetwork === null) return null;
  if (version === 1) {
    return resolveChain(rawNetwork, 1, config)?.network ?? rawNetwork;
  }
  return rawNetwork;
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      redirect: 'manual',
    });
  } catch (error) {
    throw new DoctorOperationalError(
      'FETCH_FAILED',
      `request to ${url} failed: ${errorMessage(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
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

function detectEcho(
  headers: Headers,
  bodyText: string,
  fingerprints: string[],
): string[] {
  if (fingerprints.length === 0) return [];
  const locations = new Set<string>();
  for (const [name, value] of headers.entries()) {
    if (fingerprints.some((fingerprint) => value.includes(fingerprint))) {
      locations.add(`header:${name.toLowerCase()}`);
    }
  }
  if (fingerprints.some((fingerprint) => bodyText.includes(fingerprint))) {
    locations.add('body');
  }
  return [...locations];
}

function summarizePaymentResponse(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  const summary: Record<string, unknown> = {};
  for (const key of PAYMENT_RESPONSE_SUMMARY_KEYS) {
    if (key in value) summary[key] = value[key];
  }
  return summary;
}

function decodePaymentResponseHeader(headerValue: string | null): {
  parsed: unknown | null;
  decodeError: string | null;
} {
  if (headerValue === null) return { parsed: null, decodeError: null };
  const decoded = decodeBase64Utf8(headerValue);
  if (!decoded.ok) {
    return { parsed: null, decodeError: `${decoded.code}: ${decoded.message}` };
  }
  try {
    return { parsed: JSON.parse(decoded.text), decodeError: null };
  } catch (error) {
    return {
      parsed: null,
      decodeError: `JSON_INVALID: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Only the three non-sensitive headers needed by the header hygiene rules
 * (X402-018/019 on the unpaid 402 response, X402-020/021 on the paid success
 * response) ever leave the fetch layer; Set-Cookie and other headers are
 * deliberately ignored.
 */
function pickResponseHeaders(headers: Headers): ResponseHeaderHygiene {
  return {
    cacheControl: headers.get('cache-control'),
    accessControlAllowOrigin: headers.get('access-control-allow-origin'),
    accessControlExposeHeaders: headers.get('access-control-expose-headers'),
  };
}

function notEvaluatedReason(
  definition: (typeof RULE_DEFINITIONS)[number],
  challengeParse: HttpChallengeParseResult,
  status: number,
  responseHeaders: ResponseHeaderHygiene | null | undefined,
  paidProbe: PaidProbeObservation | null,
): string {
  if (definition.id === 'X402-020' || definition.id === 'X402-021') {
    const gateReason = paidHeaderHygieneGateReason(paidProbe);
    if (gateReason) return gateReason;
    if (definition.id === 'X402-021') {
      return '付费成功响应未带 Access-Control-Allow-Origin（不适用浏览器跨域头暴露检查）';
    }
    return '未能评估付费成功响应的 Cache-Control';
  }
  if (definition.when === 'paid-probe') {
    return '需要支付回放（--payment 或 --generate-payment）';
  }
  if (definition.id === 'X402-018') {
    if (!responseHeaders) return '未能读取初始响应头';
    if (status !== 402) return `初始响应状态为 HTTP ${status}，不是 402`;
    return '未能评估 402 响应的 Cache-Control';
  }
  if (definition.id === 'X402-019') {
    if (!responseHeaders) return '未能读取初始响应头';
    if (status !== 402) return `初始响应状态为 HTTP ${status}，不是 402`;
    return '402 响应未包含 Access-Control-Allow-Origin（不适用浏览器跨域头暴露检查）';
  }
  if (!challengeParse.primary) {
    return '未获得可解析的 402 challenge';
  }
  return 'challenge 缺少受支持的 x402Version 或有效 accepts 选项';
}

export async function scanUrl(options: ScanOptions): Promise<ScanReport> {
  const config = options.config ?? DEFAULT_CONFIG;
  const fetchImpl: FetchLike = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const method = (options.method ?? 'GET').toUpperCase();

  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw new DoctorOperationalError('INVALID_OPTIONS', 'timeoutMs must be a positive number');
  }
  if (options.paymentHeader !== undefined && options.generatePayment) {
    throw new DoctorOperationalError(
      'INVALID_OPTIONS',
      'paymentHeader and generatePayment are mutually exclusive',
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(options.url);
  } catch {
    throw new DoctorOperationalError('INVALID_URL', `invalid URL: ${options.url}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new DoctorOperationalError(
      'INVALID_URL',
      `only http:// and https:// URLs are supported (got ${parsedUrl.protocol})`,
    );
  }

  const commonHeaders = {
    Accept: 'application/json, text/plain, */*',
    'User-Agent': `${TOOL_NAME}/${VERSION}`,
  };

  // Initial request is always unpaid: never include a caller-supplied credential.
  const initialResponse = await fetchWithTimeout(
    fetchImpl,
    parsedUrl.toString(),
    { method, headers: commonHeaders },
    timeoutMs,
  );
  let initialBody: { text: string; bytesRead: number; truncated: boolean };
  try {
    initialBody = await readBodyLimited(initialResponse, maxBodyBytes);
  } catch (error) {
    throw new DoctorOperationalError(
      'BODY_READ_FAILED',
      `could not read response body: ${errorMessage(error)}`,
    );
  }

  const paymentRequiredHeader = initialResponse.headers.get('payment-required');
  const challengeParse = parseHttpChallenge({
    header: paymentRequiredHeader,
    bodyText: initialBody.text,
  });
  const primary = challengeParse.primary;
  const parsedChallenge = primary?.challenge ?? null;

  let paidProbe: PaidProbeObservation | null = null;

  if (options.generatePayment || options.paymentHeader !== undefined) {
    let credential: string;
    let headerName: string;
    let paidNetwork: string | null = null;
    let paidVersion: 1 | 2 | null = parsedChallenge?.x402Version ?? null;
    let mode: PaidProbeObservation['mode'];

    if (options.generatePayment) {
      mode = 'offline-generated-test-payment';
      if (!primary?.ok || !parsedChallenge || parsedChallenge.accepts.length === 0) {
        throw new DoctorOperationalError(
          'PAYMENT_GENERATION_FAILED',
          'cannot generate an offline payment: no valid parsed challenge is available',
        );
      }
      try {
        const generated = await generatePayment({
          version: parsedChallenge.x402Version,
          accept: parsedChallenge.accepts[0].raw,
          config,
          signer: options.signer,
          nowSeconds: options.nowSeconds,
          nonce: options.nonce ?? randomNonceHex(),
        });
        credential = generated.base64;
        headerName = generated.headerName;
        paidVersion = parsedChallenge.x402Version;
        paidNetwork = normalizePaidNetwork(generated.network, paidVersion, config);
      } catch (error) {
        throw new DoctorOperationalError(
          'PAYMENT_GENERATION_FAILED',
          `offline test payment generation failed: ${errorMessage(error)}`,
        );
      }
    } else {
      mode = 'supplied-header';
      credential = (options.paymentHeader ?? '').trim();
      if (credential === '') {
        throw new DoctorOperationalError('INVALID_PAYMENT_HEADER', 'payment header value is empty');
      }
      headerName = parsedChallenge?.x402Version === 1 ? 'X-Payment' : 'PAYMENT-SIGNATURE';
      const decoded = decodePaymentPayload(credential);
      if (decoded.ok) {
        paidVersion = decoded.x402Version;
        headerName = decoded.x402Version === 1 ? 'X-Payment' : 'PAYMENT-SIGNATURE';
        if (decoded.x402Version === 2) {
          paidNetwork =
            isPlainObject(decoded.payload.accepted) &&
            typeof decoded.payload.accepted.network === 'string'
              ? decoded.payload.accepted.network
              : null;
        } else {
          const rawNetwork =
            typeof decoded.payload.network === 'string' ? decoded.payload.network : null;
          paidNetwork = normalizePaidNetwork(rawNetwork, 1, config);
        }
      }
    }

    // x402 v2 reads `PAYMENT-RESPONSE`; x402 v1 reads `X-PAYMENT-RESPONSE`.
    const paymentResponseHeaderName =
      paidVersion === 1 ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE';

    try {
      const paidResponse = await fetchWithTimeout(
        fetchImpl,
        parsedUrl.toString(),
        {
          method,
          headers: { ...commonHeaders, [headerName]: credential },
        },
        timeoutMs,
      );
      let paidBody: { text: string; bytesRead: number; truncated: boolean } | null = null;
      let paidBodyError: string | null = null;
      try {
        paidBody = await readBodyLimited(paidResponse, maxBodyBytes);
      } catch (error) {
        paidBodyError = `could not read paid response body: ${errorMessage(error)}`;
      }

      if (paidBodyError !== null || paidBody === null) {
        paidProbe = {
          attempted: true,
          mode,
          headerName,
          status: paidResponse.status,
          fetchError: paidBodyError ?? 'could not read paid response body',
          echoDetected: false,
          echoLocations: [],
          paymentResponseHeaderPresent:
            paidResponse.headers.get(paymentResponseHeaderName) !== null,
          paymentResponseHeaderName,
          paymentResponseRaw: null,
          paymentResponse: null,
          paymentResponseDecodeError: null,
          simulationFlag: null,
          paidNetwork,
          responseHeaders: pickResponseHeaders(paidResponse.headers),
        };
      } else {
        const fingerprints = extractCredentialFingerprints(credential);
        const echoLocations = detectEcho(paidResponse.headers, paidBody.text, fingerprints);
        const responseHeader = paidResponse.headers.get(paymentResponseHeaderName);
        const decodedResponse = decodePaymentResponseHeader(responseHeader);
        const simulationFlag =
          isPlainObject(decodedResponse.parsed) &&
          (decodedResponse.parsed.mock === true || decodedResponse.parsed.simulated === true)
            ? true
            : isPlainObject(decodedResponse.parsed) &&
                (decodedResponse.parsed.mock === false || decodedResponse.parsed.simulated === false)
              ? false
              : null;

        paidProbe = {
          attempted: true,
          mode,
          headerName,
          status: paidResponse.status,
          fetchError: null,
          echoDetected: echoLocations.length > 0,
          echoLocations,
          paymentResponseHeaderPresent: responseHeader !== null,
          paymentResponseHeaderName,
          paymentResponseRaw: responseHeader,
          paymentResponse: decodedResponse.parsed,
          paymentResponseDecodeError: decodedResponse.decodeError,
          simulationFlag,
          paidNetwork,
          responseHeaders: pickResponseHeaders(paidResponse.headers),
        };
      }
    } catch (error) {
      paidProbe = {
        attempted: true,
        mode,
        headerName,
        status: null,
        fetchError: errorMessage(error),
        echoDetected: false,
        echoLocations: [],
        paymentResponseHeaderPresent: false,
        paymentResponseHeaderName,
        paymentResponseRaw: null,
        paymentResponse: null,
        paymentResponseDecodeError: null,
        simulationFlag: null,
        paidNetwork,
        responseHeaders: null,
      };
    }
  }

  const responseHeaders = pickResponseHeaders(initialResponse.headers);

  const findings = evaluateRules({
    status: initialResponse.status,
    challengeParse,
    config,
    paidProbe,
    responseHeaders,
  });
  const summary = summarizeFindings(findings);
  const evaluatedIds = new Set(findings.map((finding) => finding.id));
  const notEvaluated = RULE_DEFINITIONS.filter((definition) => !evaluatedIds.has(definition.id)).map(
    (definition) => ({
      id: definition.id,
      reason: notEvaluatedReason(
        definition,
        challengeParse,
        initialResponse.status,
        responseHeaders,
        paidProbe,
      ),
    }),
  );

  const paidProbeReport: ScanPaidProbeReport | null = paidProbe
    ? {
        attempted: true,
        mode: paidProbe.mode,
        headerName: paidProbe.headerName,
        status: paidProbe.status,
        fetchError: paidProbe.fetchError,
        paymentResponseHeaderPresent: paidProbe.paymentResponseHeaderPresent,
        paymentResponseHeaderName: paidProbe.paymentResponseHeaderName ?? 'PAYMENT-RESPONSE',
        paymentResponseDecodeError: paidProbe.paymentResponseDecodeError,
        paymentResponseSummary: summarizePaymentResponse(paidProbe.paymentResponse),
        echoDetected: paidProbe.echoDetected,
        echoLocations: paidProbe.echoLocations,
        responseHeaders: paidProbe.responseHeaders ?? null,
        simulatedSettlement: paidProbe.simulationFlag,
        onChainSettlementVerified: false,
      }
    : null;

  const report: ScanReport = {
    reportVersion: 1,
    tool: { name: TOOL_NAME, version: VERSION },
    target: { url: parsedUrl.toString(), method },
    scope: {
      offlineChecksOnly: true,
      onChainSettlementVerified: false,
      mockSettlementObserved: paidProbe?.simulationFlag === true,
    },
    response: {
      status: initialResponse.status,
      paymentRequiredHeaderPresent: paymentRequiredHeader !== null,
      bodyBytesRead: initialBody.bytesRead,
      bodyTruncated: initialBody.truncated,
    },
    challenge: {
      source: challengeParse.source,
      x402Version: parsedChallenge?.x402Version ?? primary?.version ?? null,
      optionCount: parsedChallenge?.accepts.length ?? 0,
      options: parsedChallenge
        ? parsedChallenge.accepts.map((accept) => ({
            scheme: accept.scheme,
            network: accept.network,
            asset: accept.asset,
            amount: accept.amount ?? null,
            payTo: accept.payTo,
            maxTimeoutSeconds: accept.maxTimeoutSeconds ?? null,
            extra: {
              name: accept.extra.name,
              version: accept.extra.version,
            },
          }))
        : [],
      decodeErrors: primary?.errors ?? challengeParse.errors,
    },
    paidProbe: paidProbeReport,
    findings,
    summary,
    notEvaluated,
  };

  return report;
}
