import {
  DEFAULT_CONFIG,
  type DoctorConfig,
  isKiteNetwork,
  type KiteNetwork,
  resolveChain,
} from './config.ts';
import {
  mockTransactionHash,
  replayKeyFor,
  verifyExactEvmPayment,
  verifyExactEvmPaymentV1,
} from './facilitator.ts';
import { decodePaymentPayload } from './payment.ts';
import { MOCK_PAYEE_ADDRESS } from './test-keys.ts';
import { ADDRESS_RE, isZeroAddress, sameAddress } from './util/address.ts';
import { encodeBase64Utf8 } from './util/base64.ts';

/**
 * Local mock ecosystem (single localhost HTTP server):
 *   - facilitator: /supported, /verify, /settle (also under /v2/*)
 *   - clean seller:   /v1/weather  (strips credentials before mock upstream)
 *   - v1 seller:      /v1/weather-v1 (x402 v1 JSON body + X-Payment + X-PAYMENT-RESPONSE)
 *   - leaky seller:   /v1/leaky    (deliberately forwards/echoes credentials)
 *   - sloppy seller:  /v1/sloppy   (compliant challenge, poor 402 and paid-200 header hygiene)
 *   - broken seller:  /v1/broken   (deliberately non-compliant challenge)
 *   - mock upstream:  /__mock/upstream
 *   - observations:   /__mock/observations, POST /__mock/reset
 *
 * It performs real EIP-712 signature recovery and replay tracking, but NEVER
 * broadcasts a transaction. Every settlement response is marked mock/simulated.
 */

export type MockChallengeVariant = 'compliant' | 'broken';

export interface MockOptions {
  /** 0 asks the OS for a free port (useful for tests). CLI defaults to 4020. */
  port?: number;
  hostname?: string;
  network?: KiteNetwork;
  amount?: string;
  payTo?: string;
  maxTimeoutSeconds?: number;
  now?: () => number;
  config?: DoctorConfig;
}

export interface UpstreamRequestObservation {
  sequence: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  credentialHeaderNames: string[];
}

export interface FacilitatorCallObservation {
  sequence: number;
  endpoint: '/supported' | '/verify' | '/settle';
  ok: boolean;
  network: string | null;
  reason: string | null;
}

export interface SellerRequestObservation {
  sequence: number;
  method: string;
  path: string;
  paidHeaderPresent: boolean;
}

export interface MockState {
  upstreamRequests: UpstreamRequestObservation[];
  facilitatorCalls: FacilitatorCallObservation[];
  sellerRequests: SellerRequestObservation[];
  settledNonces: Map<string, { network: string; payer: string; transaction: string }>;
  transactions: string[];
  nextSequence: number;
}

export interface MockServer {
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
  facilitatorUrl: string;
  sellerUrl: string;
  /** x402 v1 endpoint: 402 JSON body challenge + X-Payment / X-PAYMENT-RESPONSE. */
  v1SellerUrl: string;
  leakyUrl: string;
  sloppyUrl: string;
  brokenUrl: string;
  upstreamUrl: string;
  observationsUrl: string;
  network: KiteNetwork;
  amount: string;
  payTo: string;
  state: MockState;
  reset(): void;
  stop(): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nextSequence(state: MockState): number {
  state.nextSequence += 1;
  return state.nextSequence;
}

function createState(): MockState {
  return {
    upstreamRequests: [],
    facilitatorCalls: [],
    sellerRequests: [],
    settledNonces: new Map(),
    transactions: [],
    nextSequence: 0,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, error: 'could not read request body' };
  }
  if (text.length > 64 * 1024) return { ok: false, error: 'request body too large' };
  if (text.trim() === '') return { ok: false, error: 'empty request body' };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
}

export function startMockServer(options: MockOptions = {}): MockServer {
  const config = options.config ?? DEFAULT_CONFIG;
  const network: KiteNetwork = options.network ?? 'eip155:2368';
  if (!isKiteNetwork(network) || !config.chains[network]) {
    throw new Error('mock network must be eip155:2366 or eip155:2368');
  }
  const chain = config.chains[network];

  const amount =
    options.amount ?? (network === 'eip155:2368' ? '1000000000000000' : '1000');
  if (typeof amount !== 'string' || !/^[1-9][0-9]*$/.test(amount) || BigInt(amount) >= 1n << 256n) {
    throw new Error('mock amount must be a positive uint256 integer string');
  }

  const payTo = options.payTo ?? MOCK_PAYEE_ADDRESS;
  if (!ADDRESS_RE.test(payTo) || isZeroAddress(payTo) || sameAddress(payTo, chain.asset)) {
    throw new Error('mock payTo must be a non-zero address that is not the asset contract');
  }

  const maxTimeoutSeconds = options.maxTimeoutSeconds ?? 60;
  if (
    !Number.isInteger(maxTimeoutSeconds) ||
    maxTimeoutSeconds < config.timeoutSeconds.min ||
    maxTimeoutSeconds > config.timeoutSeconds.max
  ) {
    throw new Error(
      `mock maxTimeoutSeconds must be an integer from ${config.timeoutSeconds.min} to ${config.timeoutSeconds.max}`,
    );
  }

  // v1 challenges use a short network name resolved through config.v1Aliases.
  // Prefer `kite-testnet` / `kite-mainnet`, then any `kite*` alias, then the
  // first configured alias that maps to this chain.
  const v1AliasEntries = Object.entries(config.v1Aliases).filter(
    ([, target]) => target === network,
  );
  const v1AliasEntry =
    v1AliasEntries.find(([alias]) => alias === `kite-${chain.label}`) ??
    v1AliasEntries.find(([alias]) => alias.startsWith('kite')) ??
    v1AliasEntries[0];
  if (!v1AliasEntry) {
    throw new Error(`mock v1 seller requires a config.v1Aliases entry mapping to ${network}`);
  }
  const v1NetworkAlias = v1AliasEntry[0];

  const port = options.port ?? 0;
  const hostname = options.hostname ?? '127.0.0.1';
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const state = createState();

  let baseUrl = '';

  const offeredRequirement = (): Record<string, unknown> => ({
    scheme: 'exact',
    network: chain.network,
    asset: chain.asset,
    amount,
    payTo,
    maxTimeoutSeconds,
    extra: { name: chain.eip712.name, version: chain.eip712.version },
  });

  const buildChallenge = (variant: MockChallengeVariant): Record<string, unknown> => {
    if (variant === 'broken') {
      // Deliberately non-compliant fixture for negative demos and tests:
      // v2 version + v1 field names/network, zero asset, bad payTo, timeout 900, empty extra.
      return {
        x402Version: 2,
        accepts: [
          {
            scheme: 'exact',
            network: 'base',
            asset: '0x0000000000000000000000000000000000000000',
            maxAmountRequired: '0',
            payTo: '0x1234',
            maxTimeoutSeconds: 900,
            extra: { name: '', version: '' },
          },
        ],
      };
    }
    return {
      x402Version: 2,
      accepts: [offeredRequirement()],
    };
  };

  // x402 v1 challenge: JSON body with maxAmountRequired and a short network alias.
  const offeredV1Requirement = (): Record<string, unknown> => ({
    scheme: 'exact',
    network: v1NetworkAlias,
    maxAmountRequired: amount,
    resource: `${baseUrl}/v1/weather-v1`,
    description: 'Mock v1 paid weather endpoint (local mock only)',
    mimeType: 'application/json',
    payTo,
    maxTimeoutSeconds,
    asset: chain.asset,
    extra: { name: chain.eip712.name, version: chain.eip712.version },
  });

  const buildV1Challenge = (): Record<string, unknown> => ({
    x402Version: 1,
    accepts: [offeredV1Requirement()],
  });

  // Clean / leaky 402 responses expose the challenge to browsers and forbid
  // shared caching (X402-018 / X402-019 pass). The same headers are repeated on
  // paid success 200 responses so X402-020 / X402-021 pass. The sloppy seller
  // deliberately sends a shared-cacheable Cache-Control and omits
  // Expose-Headers on both 402 and paid 200 responses (warn only).
  const COMPLIANT_HEADERS: Record<string, string | null> = {
    'cache-control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
  };
  const SLOPPY_HEADERS: Record<string, string | null> = {
    'cache-control': 'public, max-age=60',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': null,
  };
  const V1_COMPLIANT_HEADERS: Record<string, string> = {
    'cache-control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers':
      'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE',
  };

  const challengeResponse = (
    variant: MockChallengeVariant,
    errorBody: Record<string, unknown> = { error: 'payment_required' },
    headerOverrides: Record<string, string | null> = {},
  ): Response => {
    const headerValue = encodeBase64Utf8(JSON.stringify(buildChallenge(variant)));
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'PAYMENT-REQUIRED': headerValue,
    };
    for (const [name, value] of Object.entries(headerOverrides)) {
      if (value === null) {
        delete headers[name.toLowerCase()];
      } else {
        headers[name] = value;
      }
    }
    return new Response(JSON.stringify({ ...errorBody, mock: true }), { status: 402, headers });
  };

  // v1 402: the JSON body itself is the challenge (plus optional error/reason
  // fields on rejected paid retries). Headers stay cache/CORS compliant.
  const v1ChallengeResponse = (errorBody: Record<string, unknown> = {}): Response =>
    new Response(JSON.stringify({ ...errorBody, ...buildV1Challenge() }), {
      status: 402,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...V1_COMPLIANT_HEADERS,
      },
    });

  const acceptedMatchesOffered = (accepted: unknown): boolean => {
    if (!isPlainObject(accepted)) return false;
    const offered = offeredRequirement();
    const offeredExtra = offered.extra as { name: string; version: string };
    const acceptedExtra = accepted.extra;
    return (
      accepted.scheme === offered.scheme &&
      accepted.network === offered.network &&
      typeof accepted.asset === 'string' &&
      sameAddress(accepted.asset, offered.asset as string) &&
      accepted.amount === offered.amount &&
      typeof accepted.payTo === 'string' &&
      sameAddress(accepted.payTo, offered.payTo as string) &&
      isPlainObject(acceptedExtra) &&
      acceptedExtra.name === offeredExtra.name &&
      acceptedExtra.version === offeredExtra.version
    );
  };

  const recordFacilitatorCall = (
    endpoint: FacilitatorCallObservation['endpoint'],
    ok: boolean,
    callNetwork: string | null,
    reason: string | null,
  ): void => {
    state.facilitatorCalls.push({
      sequence: nextSequence(state),
      endpoint,
      ok,
      network: callNetwork,
      reason,
    });
  };

  const observationsPayload = (): Record<string, unknown> => ({
    mock: true,
    onChainSettlement: false,
    upstreamRequests: state.upstreamRequests.map((entry) => ({
      sequence: entry.sequence,
      method: entry.method,
      path: entry.path,
      credentialHeaderNames: entry.credentialHeaderNames,
      credentialLeaked: entry.credentialHeaderNames.some(
        (name) => name === 'payment-signature' || name === 'x-payment',
      ),
    })),
    facilitatorCalls: state.facilitatorCalls,
    sellerRequests: state.sellerRequests,
    settledNoncesCount: state.settledNonces.size,
    transactions: [...state.transactions],
  });

  const handleSupported = (): Response => {
    recordFacilitatorCall('/supported', true, null, null);
    return jsonResponse({
      x402Version: 2,
      kinds: Object.values(config.chains).map((entry) => ({
        x402Version: 2,
        scheme: 'exact',
        network: entry.network,
      })),
      extensions: [],
      signers: {},
      mock: true,
    });
  };

  // Route v1 payloads through the dedicated adapter; v2 payloads go through
  // verifyExactEvmPayment unchanged.
  const verifyPayment = (paymentPayload: unknown, requirements: unknown) => {
    const options = {
      config,
      nowSeconds: now(),
      settledNonces: state.settledNonces,
    };
    if (isPlainObject(paymentPayload) && paymentPayload.x402Version === 1) {
      return verifyExactEvmPaymentV1(paymentPayload, requirements, options);
    }
    return verifyExactEvmPayment(paymentPayload, requirements, options);
  };

  const handleVerify = (body: unknown): Response => {
    if (!isPlainObject(body) || !isPlainObject(body.paymentRequirements)) {
      recordFacilitatorCall('/verify', false, null, 'invalid_request');
      return jsonResponse({ isValid: false, invalidReason: 'invalid_request', mock: true }, 400);
    }
    const requirements = body.paymentRequirements;
    const verification = verifyPayment(body.paymentPayload, requirements);
    recordFacilitatorCall('/verify', verification.valid, verification.network, verification.reason);
    if (verification.valid) {
      return jsonResponse({
        isValid: true,
        payer: verification.payer,
        network: verification.network,
        mock: true,
      });
    }
    return jsonResponse({
      isValid: false,
      invalidReason: verification.reason,
      network: verification.network,
      payer: verification.payer,
      mock: true,
    });
  };

  const handleSettle = (body: unknown): Response => {
    if (!isPlainObject(body) || !isPlainObject(body.paymentRequirements)) {
      recordFacilitatorCall('/settle', false, null, 'invalid_request');
      return jsonResponse({ success: false, errorReason: 'invalid_request', mock: true }, 400);
    }
    const requirements = body.paymentRequirements;
    const verification = verifyPayment(body.paymentPayload, requirements);
    if (!verification.valid || !verification.replayKey || !verification.network || !verification.payer || !verification.nonce) {
      recordFacilitatorCall('/settle', false, verification.network, verification.reason);
      return jsonResponse({
        success: false,
        errorReason: verification.reason ?? 'verification_failed',
        network: verification.network,
        payer: verification.payer,
        mock: true,
      });
    }
    if (state.settledNonces.has(verification.replayKey)) {
      recordFacilitatorCall('/settle', false, verification.network, 'nonce_already_used');
      return jsonResponse({
        success: false,
        errorReason: 'nonce_already_used',
        network: verification.network,
        payer: verification.payer,
        mock: true,
      });
    }

    const transaction = mockTransactionHash(
      verification.network,
      verification.payer,
      verification.nonce,
    );
    state.settledNonces.set(verification.replayKey, {
      network: verification.network,
      payer: verification.payer,
      transaction,
    });
    state.transactions.push(transaction);
    recordFacilitatorCall('/settle', true, verification.network, null);
    return jsonResponse({
      success: true,
      transaction,
      network: verification.network,
      payer: verification.payer,
      mock: true,
      simulated: true,
      note: 'Local mock settlement only; nothing was broadcast on-chain.',
    });
  };

  const handleFacilitator = async (
    request: Request,
    endpoint: '/supported' | '/verify' | '/settle',
  ): Promise<Response> => {
    if (endpoint === '/supported') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse({ error: 'method_not_allowed', mock: true }, 405);
      }
      return handleSupported();
    }
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed', mock: true }, 405);
    }
    const parsed = await readJsonBody(request);
    if (!parsed.ok) {
      recordFacilitatorCall(endpoint, false, null, 'invalid_json');
      return jsonResponse(
        endpoint === '/verify'
          ? { isValid: false, invalidReason: 'invalid_json', mock: true }
          : { success: false, errorReason: 'invalid_json', mock: true },
        400,
      );
    }
    return endpoint === '/verify' ? handleVerify(parsed.value) : handleSettle(parsed.value);
  };

  const handleUpstream = (request: Request, url: URL): Response => {
    const headers: Record<string, string> = {};
    for (const [name, value] of request.headers.entries()) headers[name.toLowerCase()] = value;
    const credentialHeaderNames = [
      'payment-signature',
      'x-payment',
      'authorization',
      'cookie',
    ].filter((name) => name in headers);

    state.upstreamRequests.push({
      sequence: nextSequence(state),
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers,
      credentialHeaderNames,
    });

    const echoHeader = headers['payment-signature'] !== undefined
      ? 'payment-signature'
      : headers['x-payment'] !== undefined
        ? 'x-payment'
        : null;

    const body: Record<string, unknown> = {
      mock: true,
      upstream: 'mock-weather',
      via: url.searchParams.get('via') ?? 'unknown',
      receivedCredentialHeaders: credentialHeaderNames,
      data: {
        forecast: 'mocked-sunny',
        temperatureC: 21,
        note: 'Synthetic upstream response; no real weather API was called.',
      },
    };
    if (echoHeader) {
      // Only reached when a seller (deliberately /v1/leaky) forwards the
      // credential upstream. This simulates a chatty upstream echoing headers.
      body.debugEcho = { [echoHeader]: headers[echoHeader] };
      body.warning = 'MOCK LEAK DEMO: payment credential was forwarded to the upstream.';
    }
    return jsonResponse(body, 200);
  };

  const handleV1Seller = async (request: Request, url: URL): Promise<Response> => {
    const credentialHeader = request.headers.get('x-payment');
    state.sellerRequests.push({
      sequence: nextSequence(state),
      method: request.method,
      path: url.pathname,
      paidHeaderPresent: credentialHeader !== null && credentialHeader.trim() !== '',
    });

    if (credentialHeader === null || credentialHeader.trim() === '') {
      return v1ChallengeResponse();
    }

    const decoded = decodePaymentPayload(credentialHeader);
    if (!decoded.ok) {
      return v1ChallengeResponse({ error: 'invalid_payment_payload', reason: decoded.code });
    }
    if (decoded.x402Version !== 1) {
      return v1ChallengeResponse({
        error: 'invalid_payment_payload',
        reason: 'UNSUPPORTED_PAYMENT_VERSION',
      });
    }
    const payloadNetwork = decoded.payload.network;
    const payloadChain =
      typeof payloadNetwork === 'string' ? resolveChain(payloadNetwork, 1, config) : undefined;
    if (
      decoded.payload.scheme !== 'exact' ||
      !payloadChain ||
      payloadChain.network !== chain.network
    ) {
      return v1ChallengeResponse({ error: 'payment_requirements_mismatch' });
    }

    const requirement = offeredRequirement();
    let verifyJson: unknown;
    try {
      const verifyResponse = await fetch(`${baseUrl}/v2/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          x402Version: 1,
          paymentPayload: decoded.payload,
          paymentRequirements: requirement,
        }),
      });
      verifyJson = await verifyResponse.json();
      if (!verifyResponse.ok) {
        return jsonResponse({ error: 'mock_verify_failed', mock: true }, 502);
      }
    } catch {
      return jsonResponse({ error: 'mock_verify_transport_failed', mock: true }, 502);
    }
    const verifyObject = isPlainObject(verifyJson) ? verifyJson : {};
    if (verifyObject.isValid !== true) {
      return v1ChallengeResponse({
        error: 'payment_rejected',
        reason:
          typeof verifyObject.invalidReason === 'string'
            ? verifyObject.invalidReason
            : 'verify_failed',
      });
    }

    let upstreamResponse: Response;
    try {
      // Clean v1 seller: never forward X-Payment or other client credentials.
      upstreamResponse = await fetch(`${baseUrl}/__mock/upstream?via=weather-v1`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'x-mock-upstream-auth': 'injected-by-mock-seller',
        },
      });
    } catch {
      return jsonResponse({ error: 'mock_upstream_transport_failed', mock: true }, 502);
    }
    const upstreamText = await upstreamResponse.text();
    if (!upstreamResponse.ok) {
      return jsonResponse(
        { error: 'mock_upstream_failed', upstreamStatus: upstreamResponse.status, mock: true },
        502,
      );
    }

    let settleJson: unknown;
    try {
      const settleResponse = await fetch(`${baseUrl}/v2/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          x402Version: 1,
          paymentPayload: decoded.payload,
          paymentRequirements: requirement,
        }),
      });
      settleJson = await settleResponse.json();
      if (!settleResponse.ok) {
        return jsonResponse({ error: 'mock_settlement_failed', mock: true }, 502);
      }
    } catch {
      return jsonResponse({ error: 'mock_settlement_transport_failed', mock: true }, 502);
    }
    const settleObject = isPlainObject(settleJson) ? settleJson : {};
    if (settleObject.success !== true) {
      return jsonResponse(
        {
          error: 'mock_settlement_failed',
          reason:
            typeof settleObject.errorReason === 'string' ? settleObject.errorReason : 'settle_failed',
          mock: true,
        },
        502,
      );
    }

    return new Response(upstreamText, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...V1_COMPLIANT_HEADERS,
        'cache-control': 'no-store',
        'X-PAYMENT-RESPONSE': encodeBase64Utf8(JSON.stringify(settleObject)),
      },
    });
  };

  const handleSeller = async (request: Request, url: URL): Promise<Response> => {
    const isBroken = url.pathname === '/v1/broken';
    const isLeaky = url.pathname === '/v1/leaky';
    const isSloppy = url.pathname === '/v1/sloppy';
    const compliantChallenge = (errorBody: Record<string, unknown>): Response =>
      challengeResponse('compliant', errorBody, isSloppy ? SLOPPY_HEADERS : COMPLIANT_HEADERS);
    const credentialHeader =
      request.headers.get('payment-signature') ?? request.headers.get('x-payment');

    state.sellerRequests.push({
      sequence: nextSequence(state),
      method: request.method,
      path: url.pathname,
      paidHeaderPresent: credentialHeader !== null && credentialHeader.trim() !== '',
    });

    if (isBroken) {
      return challengeResponse('broken', {
        error: 'intentionally_non_compliant_challenge',
        message: 'Demo fixture: this 402 challenge is deliberately inconsistent.',
      });
    }
    if (credentialHeader === null || credentialHeader.trim() === '') {
      return compliantChallenge({ error: 'payment_required' });
    }

    const decoded = decodePaymentPayload(credentialHeader);
    if (!decoded.ok) {
      return compliantChallenge({
        error: 'invalid_payment_payload',
        reason: decoded.code,
      });
    }
    const requirement = offeredRequirement();
    if (!acceptedMatchesOffered(decoded.payload.accepted)) {
      return compliantChallenge({ error: 'payment_requirements_mismatch' });
    }

    let verifyJson: unknown;
    try {
      const verifyResponse = await fetch(`${baseUrl}/v2/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          x402Version: 2,
          paymentPayload: decoded.payload,
          paymentRequirements: requirement,
        }),
      });
      verifyJson = await verifyResponse.json();
      if (!verifyResponse.ok) {
        return jsonResponse({ error: 'mock_verify_failed', mock: true }, 502);
      }
    } catch {
      return jsonResponse({ error: 'mock_verify_transport_failed', mock: true }, 502);
    }
    const verifyObject = isPlainObject(verifyJson) ? verifyJson : {};
    if (verifyObject.isValid !== true) {
      return compliantChallenge({
        error: 'payment_rejected',
        reason:
          typeof verifyObject.invalidReason === 'string'
            ? verifyObject.invalidReason
            : 'verify_failed',
      });
    }

    let upstreamResponse: Response;
    try {
      const upstreamHeaders: Record<string, string> = { accept: 'application/json' };
      if (isLeaky) {
        for (const name of ['payment-signature', 'x-payment', 'authorization', 'cookie']) {
          const value = request.headers.get(name);
          if (value !== null) upstreamHeaders[name] = value;
        }
      } else {
        // Clean seller: strip every client credential header and inject only
        // its own upstream auth. This is what X402-016 + observations assert.
        upstreamHeaders['x-mock-upstream-auth'] = 'injected-by-mock-seller';
      }
      upstreamResponse = await fetch(
        `${baseUrl}/__mock/upstream?via=${isLeaky ? 'leaky' : 'weather'}`,
        { method: 'GET', headers: upstreamHeaders },
      );
    } catch {
      return jsonResponse({ error: 'mock_upstream_transport_failed', mock: true }, 502);
    }
    const upstreamText = await upstreamResponse.text();
    if (!upstreamResponse.ok) {
      return jsonResponse(
        { error: 'mock_upstream_failed', upstreamStatus: upstreamResponse.status, mock: true },
        502,
      );
    }

    let settleJson: unknown;
    try {
      const settleResponse = await fetch(`${baseUrl}/v2/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          x402Version: 2,
          paymentPayload: decoded.payload,
          paymentRequirements: requirement,
        }),
      });
      settleJson = await settleResponse.json();
      if (!settleResponse.ok) {
        return jsonResponse({ error: 'mock_settlement_failed', mock: true }, 502);
      }
    } catch {
      return jsonResponse({ error: 'mock_settlement_transport_failed', mock: true }, 502);
    }
    const settleObject = isPlainObject(settleJson) ? settleJson : {};
    if (settleObject.success !== true) {
      return jsonResponse(
        {
          error: 'mock_settlement_failed',
          reason:
            typeof settleObject.errorReason === 'string' ? settleObject.errorReason : 'settle_failed',
          mock: true,
        },
        502,
      );
    }

    // Clean/leaky paid 200 responses repeat the compliant cache/CORS hygiene
    // headers (X402-020/021 pass); sloppy deliberately keeps the same poor
    // headers as its 402 response so the paid path warns as well.
    const paidSuccessHeaderEntries: Array<[string, string]> = isSloppy
      ? [
          ['cache-control', 'public, max-age=60'],
          ['Access-Control-Allow-Origin', '*'],
        ]
      : [
          ['cache-control', 'no-store'],
          ['Access-Control-Allow-Origin', '*'],
          ['Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE'],
        ];
    return new Response(upstreamText, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...Object.fromEntries(paidSuccessHeaderEntries),
        'PAYMENT-RESPONSE': encodeBase64Utf8(JSON.stringify(settleObject)),
      },
    });
  };

  const bunServer = Bun.serve({
    port,
    hostname,
    async fetch(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url);
        const path = url.pathname;

        if (path === '/' && request.method === 'GET') {
          return jsonResponse({ mock: true, ...publicUrls(), endpoints: { seller: '/v1/weather', v1Seller: '/v1/weather-v1', leaky: '/v1/leaky', sloppy: '/v1/sloppy', broken: '/v1/broken', health: '/healthz', observations: '/__mock/observations', reset: 'POST /__mock/reset', facilitator: ['/supported', '/verify', '/settle', '/v2/supported', '/v2/verify', '/v2/settle'] } });
        }
        if (path === '/healthz') return jsonResponse({ status: 'ok', mock: true });
        if (path === '/__mock/observations' && request.method === 'GET') {
          return jsonResponse(observationsPayload());
        }
        if (path === '/__mock/reset' && request.method === 'POST') {
          resetState();
          return jsonResponse({ ok: true, mock: true });
        }
        if (path === '/__mock/upstream') return handleUpstream(request, url);

        const facilitatorPath = path.startsWith('/v2/') ? path.slice(3) : path;
        if (
          facilitatorPath === '/supported' ||
          facilitatorPath === '/verify' ||
          facilitatorPath === '/settle'
        ) {
          return await handleFacilitator(request, facilitatorPath);
        }

        if (path === '/v1/weather-v1') {
          return await handleV1Seller(request, url);
        }
        if (
          path === '/v1/weather' ||
          path === '/v1/leaky' ||
          path === '/v1/sloppy' ||
          path === '/v1/broken'
        ) {
          return await handleSeller(request, url);
        }

        return jsonResponse({ error: 'not_found', path, mock: true }, 404);
      } catch (error) {
        return jsonResponse(
          {
            error: 'mock_internal_error',
            message: error instanceof Error ? error.message : String(error),
            mock: true,
          },
          500,
        );
      }
    },
  });

  const internalHost =
    hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname;
  const formattedHost = internalHost.includes(':') ? `[${internalHost}]` : internalHost;
  baseUrl = `http://${formattedHost}:${bunServer.port}`;

  function publicUrls(): {
    baseUrl: string;
    facilitatorUrl: string;
    sellerUrl: string;
    v1SellerUrl: string;
    leakyUrl: string;
    sloppyUrl: string;
    brokenUrl: string;
    upstreamUrl: string;
    observationsUrl: string;
  } {
    return {
      baseUrl,
      facilitatorUrl: `${baseUrl}/v2`,
      sellerUrl: `${baseUrl}/v1/weather`,
      v1SellerUrl: `${baseUrl}/v1/weather-v1`,
      leakyUrl: `${baseUrl}/v1/leaky`,
      sloppyUrl: `${baseUrl}/v1/sloppy`,
      brokenUrl: `${baseUrl}/v1/broken`,
      upstreamUrl: `${baseUrl}/__mock/upstream`,
      observationsUrl: `${baseUrl}/__mock/observations`,
    };
  }

  function resetState(): void {
    const fresh = createState();
    state.upstreamRequests.length = 0;
    state.facilitatorCalls.length = 0;
    state.sellerRequests.length = 0;
    state.settledNonces.clear();
    state.transactions.length = 0;
    state.nextSequence = fresh.nextSequence;
  }

  return {
    server: bunServer,
    ...publicUrls(),
    network: chain.network,
    amount,
    payTo,
    state,
    reset: resetState,
    stop(): void {
      bunServer.stop(true);
    },
  };
}

export { replayKeyFor };
