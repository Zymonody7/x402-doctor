import { DEFAULT_CONFIG, type DoctorConfig } from '../src/config.ts';
import { parseHttpChallenge, type HttpChallengeParseResult } from '../src/parser.ts';
import {
  evaluateRules,
  summarizeFindings,
  type PaidProbeObservation,
  type ResponseHeaderHygiene,
  type RuleFinding,
  type RuleSummary,
} from '../src/rules.ts';
import { encodeBase64Utf8 } from '../src/util/base64.ts';

export const PIEUSD = '0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A';
export const USDCE = '0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e';
export const MOCK_PAY_TO = '0xf3717C91c424BbCF7AE96E0A105253E985c616de';

export function v2Accept(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: 'eip155:2368',
    asset: PIEUSD,
    amount: '1000000000000000',
    payTo: MOCK_PAY_TO,
    maxTimeoutSeconds: 60,
    extra: { name: 'pieUSD', version: '1' },
    ...overrides,
  };
}

export function mainnetAccept(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: 'eip155:2366',
    asset: USDCE,
    amount: '1000',
    payTo: MOCK_PAY_TO,
    maxTimeoutSeconds: 60,
    extra: { name: 'Bridged USDC (Kite AI)', version: '2' },
    ...overrides,
  };
}

export function v1Accept(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: 'kite-testnet',
    maxAmountRequired: '1000000000000000',
    resource: 'https://seller.example/v1/weather',
    description: 'Example paid endpoint',
    mimeType: 'application/json',
    payTo: MOCK_PAY_TO,
    maxTimeoutSeconds: 60,
    asset: PIEUSD,
    extra: { name: 'pieUSD', version: '1' },
    ...overrides,
  };
}

export function v2Challenge(accepts: unknown[] = [v2Accept()]): Record<string, unknown> {
  return { x402Version: 2, accepts };
}

export function v1Challenge(accepts: unknown[] = [v1Accept()]): Record<string, unknown> {
  return { x402Version: 1, accepts };
}

export function encodeChallenge(challenge: unknown): string {
  return encodeBase64Utf8(JSON.stringify(challenge));
}

export interface ParseTestOptions {
  via?: 'header' | 'body';
  bodyChallenge?: unknown;
  status?: number;
  config?: DoctorConfig;
  paidProbe?: PaidProbeObservation | null;
  responseHeaders?: ResponseHeaderHygiene | null;
}

/** Fully clean header hygiene for X402-018/019 (no-store + ACAO + explicit expose). */
export function cleanResponseHeaders(
  overrides: Partial<ResponseHeaderHygiene> = {},
): ResponseHeaderHygiene {
  return {
    cacheControl: 'no-store',
    accessControlAllowOrigin: '*',
    accessControlExposeHeaders: 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
    ...overrides,
  };
}

export function parseForTest(
  challenge: unknown,
  options: ParseTestOptions = {},
): HttpChallengeParseResult {
  const via = options.via ?? 'header';
  if (via === 'header') {
    return parseHttpChallenge({
      header: encodeChallenge(challenge),
      bodyText:
        options.bodyChallenge !== undefined ? JSON.stringify(options.bodyChallenge) : '',
    });
  }
  return parseHttpChallenge({ header: null, bodyText: JSON.stringify(challenge) });
}

export function evaluateForTest(
  challenge: unknown,
  options: ParseTestOptions = {},
): { findings: RuleFinding[]; byId: Map<string, RuleFinding>; summary: RuleSummary } {
  const challengeParse = parseForTest(challenge, options);
  const findings = evaluateRules({
    status: options.status ?? 402,
    challengeParse,
    config: options.config ?? DEFAULT_CONFIG,
    paidProbe: options.paidProbe ?? null,
    responseHeaders: options.responseHeaders ?? null,
  });
  return {
    findings,
    byId: new Map(findings.map((finding) => [finding.id, finding])),
    summary: summarizeFindings(findings),
  };
}

export function evaluateRaw(
  challengeParse: HttpChallengeParseResult,
  options: {
    status?: number;
    config?: DoctorConfig;
    paidProbe?: PaidProbeObservation | null;
    responseHeaders?: ResponseHeaderHygiene | null;
  } = {},
): { findings: RuleFinding[]; byId: Map<string, RuleFinding>; summary: RuleSummary } {
  const findings = evaluateRules({
    status: options.status ?? 402,
    challengeParse,
    config: options.config ?? DEFAULT_CONFIG,
    paidProbe: options.paidProbe ?? null,
    responseHeaders: options.responseHeaders ?? null,
  });
  return {
    findings,
    byId: new Map(findings.map((finding) => [finding.id, finding])),
    summary: summarizeFindings(findings),
  };
}

export function statusOf(
  result: { byId: Map<string, RuleFinding> },
  id: string,
): RuleFinding['status'] | undefined {
  return result.byId.get(id)?.status;
}

export function validPaidProbe(
  overrides: Partial<PaidProbeObservation> = {},
): PaidProbeObservation {
  return {
    attempted: true,
    mode: 'offline-generated-test-payment',
    headerName: 'PAYMENT-SIGNATURE',
    status: 200,
    fetchError: null,
    echoDetected: false,
    echoLocations: [],
    paymentResponseHeaderPresent: true,
    paymentResponseHeaderName: 'PAYMENT-RESPONSE',
    paymentResponseRaw: null,
    paymentResponse: {
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: 'eip155:2368',
      mock: true,
      simulated: true,
    },
    paymentResponseDecodeError: null,
    simulationFlag: true,
    paidNetwork: 'eip155:2368',
    responseHeaders: cleanResponseHeaders(),
    ...overrides,
  };
}
