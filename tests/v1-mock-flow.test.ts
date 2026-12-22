import { test, expect, describe } from 'bun:test';
import { resolve } from 'node:path';
import { DEFAULT_CONFIG, type DoctorConfig } from '../src/config.ts';
import { verifyExactEvmPayment, verifyExactEvmPaymentV1 } from '../src/facilitator.ts';
import { startMockServer, type MockServer } from '../src/mock.ts';
import { generatePayment } from '../src/payment.ts';
import { scanUrl } from '../src/scanner.ts';
import { MOCK_PAYEE_ADDRESS, TEST_PAYER_ADDRESS } from '../src/test-keys.ts';
import { decodeBase64Utf8, encodeBase64Utf8 } from '../src/util/base64.ts';
import { PIEUSD, USDCE, v1Accept, v1Challenge, v2Accept } from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');
const OTHER_PAY_TO = '0x1111111111111111111111111111111111111111';

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runCli(args: string[], timeoutMs = 10_000): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, 'src/cli.ts', ...args], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  return Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => {
    clearTimeout(timer);
    return { stdout, stderr, exitCode };
  });
}

async function withMock<T>(
  options: Parameters<typeof startMockServer>[0],
  fn: (mock: MockServer) => Promise<T>,
): Promise<T> {
  const mock = startMockServer({ port: 0, ...options });
  try {
    return await fn(mock);
  } finally {
    mock.stop();
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function encodePayload(payload: unknown): string {
  return encodeBase64Utf8(JSON.stringify(payload));
}

async function paidFetchV1(mock: MockServer, credential: string): Promise<Response> {
  return fetch(mock.v1SellerUrl, {
    headers: { 'X-Payment': credential },
  });
}

async function generatedV1(
  overrides: Record<string, unknown> = {},
  nonce = `0x${'aa'.repeat(32)}`,
) {
  return generatePayment({
    version: 1,
    accept: v1Accept(overrides),
    nowSeconds: nowSeconds(),
    nonce,
  });
}

describe('v1 mock seller: unpaid 402 JSON body challenge', () => {
  test('returns a compliant x402 v1 body challenge without PAYMENT-REQUIRED', async () => {
    await withMock({}, async (mock) => {
      expect(mock.v1SellerUrl).toBe(`${mock.baseUrl}/v1/weather-v1`);

      const response = await fetch(mock.v1SellerUrl);
      expect(response.status).toBe(402);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-expose-headers')).toContain(
        'X-PAYMENT-RESPONSE',
      );
      expect(response.headers.get('payment-required')).toBeNull();

      const body = await response.json();
      expect(body.x402Version).toBe(1);
      expect(body.error).toBeUndefined();
      expect(body.mock).toBeUndefined();
      expect(body.accepts).toHaveLength(1);
      const accept = body.accepts[0];
      expect(accept).toMatchObject({
        scheme: 'exact',
        network: 'kite-testnet',
        maxAmountRequired: '1000000000000000',
        asset: PIEUSD,
        payTo: MOCK_PAYEE_ADDRESS,
        maxTimeoutSeconds: 60,
        resource: mock.v1SellerUrl,
        description: 'Mock v1 paid weather endpoint (local mock only)',
        mimeType: 'application/json',
        extra: { name: 'pieUSD', version: '1' },
      });
      expect(accept.amount).toBeUndefined();
      expect(accept.extra).toEqual({ name: 'pieUSD', version: '1' });

      expect(mock.state.sellerRequests).toEqual([
        expect.objectContaining({
          path: '/v1/weather-v1',
          paidHeaderPresent: false,
        }),
      ]);
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.facilitatorCalls).toHaveLength(0);
    });
  });

  test('maps mainnet to the kite-mainnet alias with USDC.e terms', async () => {
    await withMock({ network: 'eip155:2366' }, async (mock) => {
      const response = await fetch(mock.v1SellerUrl);
      expect(response.status).toBe(402);
      const body = await response.json();
      expect(body.x402Version).toBe(1);
      expect(body.accepts[0]).toMatchObject({
        scheme: 'exact',
        network: 'kite-mainnet',
        maxAmountRequired: '1000',
        asset: USDCE,
        payTo: MOCK_PAYEE_ADDRESS,
        extra: { name: 'Bridged USDC (Kite AI)', version: '2' },
      });

      const report = await scanUrl({ url: mock.v1SellerUrl });
      expect(report.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      expect(report.challenge.options[0]).toMatchObject({
        network: 'kite-mainnet',
        asset: USDCE,
        amount: '1000',
      });
      expect(report.findings.find((finding) => finding.id === 'X402-005')?.evidence).toMatchObject({
        options: [{ via: 'v1-alias', resolvedNetwork: 'eip155:2366', chainLabel: 'mainnet' }],
      });
    });
  });

  test('uses a custom v1Aliases entry from config and fails X402-005 with the default config', async () => {
    const customConfig: DoctorConfig = structuredClone(DEFAULT_CONFIG);
    customConfig.v1Aliases = { 'custom-net': 'eip155:2368' };
    await withMock({ config: customConfig }, async (mock) => {
      const body = await (await fetch(mock.v1SellerUrl)).json();
      expect(body.accepts[0].network).toBe('custom-net');

      const withCustom = await scanUrl({ url: mock.v1SellerUrl, config: customConfig });
      expect(withCustom.summary).toEqual({
        pass: 17,
        warn: 0,
        fail: 0,
        total: 17,
        verdict: 'pass',
      });
      expect(
        withCustom.findings.find((finding) => finding.id === 'X402-005')?.evidence,
      ).toMatchObject({
        options: [{ network: 'custom-net', via: 'v1-alias', resolvedNetwork: 'eip155:2368' }],
      });

      const withDefault = await scanUrl({ url: mock.v1SellerUrl });
      expect(withDefault.findings.find((finding) => finding.id === 'X402-005')?.status).toBe(
        'fail',
      );
    });
  });

  test('refuses to start when config has no v1 alias for the mock network', () => {
    const config: DoctorConfig = structuredClone(DEFAULT_CONFIG);
    config.v1Aliases = { 'kite-mainnet': 'eip155:2366' };
    expect(() => startMockServer({ port: 0, config })).toThrow(/v1Aliases/);
  });

  test('unpaid scan parses the v1 body challenge and passes all 17 applicable rules', async () => {
    await withMock({}, async (mock) => {
      const report = await scanUrl({ url: mock.v1SellerUrl });
      expect(report.response.status).toBe(402);
      expect(report.response.paymentRequiredHeaderPresent).toBe(false);
      expect(report.challenge.source).toBe('body');
      expect(report.challenge.x402Version).toBe(1);
      expect(report.challenge.optionCount).toBe(1);
      expect(report.paidProbe).toBeNull();
      expect(report.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
        'X402-016',
        'X402-017',
        'X402-020',
        'X402-021',
      ]);

      const statuses = Object.fromEntries(
        report.findings.map((finding) => [finding.id, finding.status]),
      );
      expect(statuses['X402-001']).toBe('pass');
      expect(statuses['X402-004']).toBe('pass');
      expect(statuses['X402-005']).toBe('pass');
      expect(statuses['X402-007']).toBe('pass');
      expect(statuses['X402-011']).toBe('pass');
      expect(statuses['X402-015']).toBe('pass');
      expect(statuses['X402-018']).toBe('pass');
      expect(statuses['X402-019']).toBe('pass');
      expect(Object.values(statuses)).not.toContain('fail');

      expect(report.findings.find((finding) => finding.id === 'X402-001')?.evidence).toMatchObject({
        source: 'body',
        headerPresent: false,
        bodyPresent: true,
        version: 1,
      });
      expect(report.findings.find((finding) => finding.id === 'X402-004')?.evidence).toMatchObject({
        version: 1,
        expectedAmountField: 'maxAmountRequired',
        forbiddenAmountField: 'amount',
        options: [
          {
            ok: true,
            hasExpectedAmountField: true,
            hasForbiddenAmountField: false,
            network: 'kite-testnet',
          },
        ],
      });
      expect(report.findings.find((finding) => finding.id === 'X402-007')?.evidence).toMatchObject({
        options: [{ field: 'maxAmountRequired', value: '1000000000000000', status: 'pass' }],
      });
      expect(report.findings.find((finding) => finding.id === 'X402-011')?.evidence).toMatchObject({
        options: [
          {
            status: 'pass',
            expectedDomain: {
              name: 'pieUSD',
              version: '1',
              chainId: 2368,
              verifyingContract: PIEUSD,
            },
          },
        ],
      });
    });
  });
});

describe('v1 mock seller: paid end-to-end flow', () => {
  test('generate-payment scan: verify -> upstream -> settle -> 200 + X-PAYMENT-RESPONSE (21 pass)', async () => {
    await withMock({}, async (mock) => {
      const report = await scanUrl({ url: mock.v1SellerUrl, generatePayment: true });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.challenge.source).toBe('body');
      expect(report.challenge.x402Version).toBe(1);
      expect(report.paidProbe).toMatchObject({
        attempted: true,
        mode: 'offline-generated-test-payment',
        headerName: 'X-Payment',
        status: 200,
        fetchError: null,
        paymentResponseHeaderPresent: true,
        paymentResponseHeaderName: 'X-PAYMENT-RESPONSE',
        paymentResponseDecodeError: null,
        echoDetected: false,
        echoLocations: [],
        simulatedSettlement: true,
        onChainSettlementVerified: false,
      });
      expect(report.paidProbe!.paymentResponseSummary).toMatchObject({
        success: true,
        network: 'eip155:2368',
        mock: true,
        simulated: true,
      });
      expect(report.paidProbe!.paymentResponseSummary!.transaction).toMatch(/^0x[0-9a-f]{64}$/);
      expect(report.scope).toEqual({
        offlineChecksOnly: true,
        onChainSettlementVerified: false,
        mockSettlementObserved: true,
      });
      expect(report.notEvaluated).toEqual([]);

      const f016 = report.findings.find((finding) => finding.id === 'X402-016')!;
      expect(f016.status).toBe('pass');
      expect(f016.evidence).toMatchObject({ headerName: 'X-Payment', echoDetected: false });
      const f017 = report.findings.find((finding) => finding.id === 'X402-017')!;
      expect(f017.status).toBe('pass');
      expect(f017.message).toContain('X-PAYMENT-RESPONSE 结构有效');
      expect(f017.evidence).toMatchObject({
        headerName: 'X-Payment',
        paymentResponseHeaderName: 'X-PAYMENT-RESPONSE',
        expectedNetwork: 'eip155:2368',
        network: 'eip155:2368',
        simulated: true,
      });

      expect(mock.state.facilitatorCalls.map((call) => `${call.endpoint}:${call.ok}`)).toEqual([
        '/verify:true',
        '/settle:true',
      ]);
      expect(mock.state.upstreamRequests).toHaveLength(1);
      expect(mock.state.upstreamRequests[0].path).toBe('/__mock/upstream?via=weather-v1');
      expect(mock.state.upstreamRequests[0].credentialHeaderNames).toEqual([]);
      expect(mock.state.upstreamRequests[0].headers['x-payment']).toBeUndefined();
      expect(mock.state.upstreamRequests[0].headers['x-mock-upstream-auth']).toBe(
        'injected-by-mock-seller',
      );
      expect(mock.state.sellerRequests).toEqual([
        expect.objectContaining({ path: '/v1/weather-v1', paidHeaderPresent: false }),
        expect.objectContaining({ path: '/v1/weather-v1', paidHeaderPresent: true }),
      ]);
      expect(mock.state.settledNonces.size).toBe(1);
      expect(mock.state.transactions).toEqual([
        report.paidProbe!.paymentResponseSummary!.transaction,
      ]);
    });
  });

  test('direct paid fetch returns X-PAYMENT-RESPONSE with mock/simulated markers and no PAYMENT-RESPONSE', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'12'.repeat(32)}`);
      const response = await paidFetchV1(mock, generated.base64);
      expect(response.status).toBe(200);
      expect(response.headers.get('payment-response')).toBeNull();
      const header = response.headers.get('x-payment-response');
      expect(header).not.toBeNull();
      expect(response.headers.get('cache-control')).toBe('no-store');

      const decoded = decodeBase64Utf8(header!);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      const settle = JSON.parse(decoded.text);
      expect(settle).toMatchObject({
        success: true,
        network: 'eip155:2368',
        payer: TEST_PAYER_ADDRESS,
        mock: true,
        simulated: true,
      });
      expect(settle.transaction).toMatch(/^0x[0-9a-f]{64}$/);
      expect(settle.note).toContain('mock');
      expect(settle.note).toContain('broadcast');

      const bodyText = await response.text();
      expect(bodyText).not.toContain(generated.signature);
      expect(bodyText).not.toContain(generated.nonce);
      expect(bodyText).not.toContain(generated.base64);
      const body = JSON.parse(bodyText);
      expect(body).toMatchObject({
        mock: true,
        upstream: 'mock-weather',
        via: 'weather-v1',
        receivedCredentialHeaders: [],
      });
      expect(body.debugEcho).toBeUndefined();
    });
  });

  test('supplied X-Payment header via scanUrl passes with supplied-header mode and no credential leak in report', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'34'.repeat(32)}`);
      const report = await scanUrl({ url: mock.v1SellerUrl, paymentHeader: generated.base64 });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.paidProbe).toMatchObject({
        mode: 'supplied-header',
        headerName: 'X-Payment',
        paymentResponseHeaderName: 'X-PAYMENT-RESPONSE',
        status: 200,
        simulatedSettlement: true,
      });
      const reportJson = JSON.stringify(report);
      expect(reportJson).not.toContain(generated.base64);
      expect(reportJson).not.toContain(generated.signature);
      expect(reportJson).not.toContain(generated.signature.slice(2));
      expect(reportJson).not.toContain(generated.nonce);
    });
  });

  test('mock facilitator /verify and /settle accept adapted v1 payloads with replay tracking', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'56'.repeat(32)}`);
      const body = {
        x402Version: 1,
        paymentPayload: generated.payload,
        paymentRequirements: v2Accept(),
      };
      const verifyRes = await fetch(`${mock.facilitatorUrl}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(verifyRes.status).toBe(200);
      expect(await verifyRes.json()).toMatchObject({
        isValid: true,
        payer: TEST_PAYER_ADDRESS,
        network: 'eip155:2368',
        mock: true,
      });
      expect(mock.state.settledNonces.size).toBe(0);

      const settleRes = await fetch(`${mock.facilitatorUrl}/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const settleJson = await settleRes.json();
      expect(settleJson).toMatchObject({
        success: true,
        network: 'eip155:2368',
        payer: TEST_PAYER_ADDRESS,
        mock: true,
        simulated: true,
      });
      expect(settleJson.transaction).toMatch(/^0x[0-9a-f]{64}$/);
      expect(mock.state.settledNonces.size).toBe(1);

      const replayRes = await fetch(`${mock.facilitatorUrl}/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(await replayRes.json()).toMatchObject({
        success: false,
        errorReason: 'nonce_already_used',
        mock: true,
      });
      expect(mock.state.transactions).toHaveLength(1);
    });
  });

  test('verifyExactEvmPaymentV1 adapter validates v1 envelopes and leaves v2 verification unchanged', async () => {
    const generated = await generatePayment({
      version: 1,
      accept: v1Accept(),
      nowSeconds: 1_700_000_000,
    });
    const options = { nowSeconds: 1_700_000_000 };
    const valid = verifyExactEvmPaymentV1(generated.payload, v2Accept(), options);
    expect(valid).toMatchObject({
      valid: true,
      reason: null,
      payer: TEST_PAYER_ADDRESS,
      network: 'eip155:2368',
      nonce: generated.nonce,
    });

    expect(
      verifyExactEvmPaymentV1('not-object', v2Accept(), options),
    ).toMatchObject({ reason: 'invalid_payment_payload' });
    expect(
      verifyExactEvmPaymentV1(generated.payload, 'not-object', options),
    ).toMatchObject({ reason: 'invalid_requirements' });

    const wrongVersion = structuredClone(generated.payload) as Record<string, any>;
    wrongVersion.x402Version = 2;
    expect(verifyExactEvmPaymentV1(wrongVersion, v2Accept(), options)).toMatchObject({
      reason: 'unsupported_payment_version',
    });

    const unknownNetwork = structuredClone(generated.payload) as Record<string, any>;
    unknownNetwork.network = 'unknown-chain';
    expect(verifyExactEvmPaymentV1(unknownNetwork, v2Accept(), options)).toMatchObject({
      reason: 'accepted_mismatch',
    });

    const wrongScheme = structuredClone(generated.payload) as Record<string, any>;
    wrongScheme.scheme = 'upto';
    expect(verifyExactEvmPaymentV1(wrongScheme, v2Accept(), options)).toMatchObject({
      reason: 'accepted_mismatch',
    });

    const otherNetwork = structuredClone(generated.payload) as Record<string, any>;
    otherNetwork.network = 'kite-mainnet';
    expect(verifyExactEvmPaymentV1(otherNetwork, v2Accept(), options)).toMatchObject({
      reason: 'accepted_mismatch',
    });

    // v2 verifier still requires x402Version 2 and is not affected by the adapter.
    expect(verifyExactEvmPayment(generated.payload, v2Accept(), options)).toMatchObject({
      reason: 'unsupported_payment_version',
    });
    const v2Generated = await generatePayment({
      version: 2,
      accept: v2Accept(),
      nowSeconds: 1_700_000_000,
    });
    expect(verifyExactEvmPaymentV1(v2Generated.payload, v2Accept(), options)).toMatchObject({
      reason: 'unsupported_payment_version',
    });
    expect(verifyExactEvmPayment(v2Generated.payload, v2Accept(), options)).toMatchObject({
      valid: true,
      network: 'eip155:2368',
    });
  });
});

describe('v1 mock seller: rejection paths (never 200)', () => {
  test('rejects a tampered signature with invalid_signature and no upstream/settle', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'21'.repeat(32)}`);
      const payload = structuredClone(generated.payload) as Record<string, any>;
      const sig: string = payload.payload.signature;
      payload.payload.signature = sig.slice(0, 2) + (sig[2] === '0' ? '1' : '0') + sig.slice(3);
      const tampered = encodePayload(payload);

      const response = await paidFetchV1(mock, tampered);
      expect(response.status).toBe(402);
      expect(response.headers.get('x-payment-response')).toBeNull();
      expect(response.headers.get('payment-response')).toBeNull();
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json();
      expect(body).toMatchObject({
        error: 'payment_rejected',
        reason: 'invalid_signature',
        x402Version: 1,
      });
      expect(Array.isArray(body.accepts)).toBe(true);
      const text = JSON.stringify(body);
      expect(text).not.toContain(payload.payload.signature);
      expect(text).not.toContain(generated.base64);
      expect(text).not.toContain(generated.nonce);

      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
      expect(mock.state.settledNonces.size).toBe(0);
      expect(
        mock.state.facilitatorCalls.map((call) => `${call.endpoint}:${call.ok}:${call.reason}`),
      ).toEqual(['/verify:false:invalid_signature']);
    });
  });

  test('rejects an expired authorization with authorization_expired', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatePayment({
        version: 1,
        accept: v1Accept(),
        nowSeconds: nowSeconds() - 3600,
        nonce: `0x${'22'.repeat(32)}`,
      });
      const response = await paidFetchV1(mock, generated.base64);
      expect(response.status).toBe(402);
      expect(response.headers.get('x-payment-response')).toBeNull();
      expect(await response.json()).toMatchObject({
        error: 'payment_rejected',
        reason: 'authorization_expired',
        x402Version: 1,
      });
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
      expect(mock.state.facilitatorCalls.map((call) => call.reason)).toEqual([
        'authorization_expired',
      ]);
    });
  });

  test('rejects a validly signed authorization for the wrong amount', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({ maxAmountRequired: '12345' }, `0x${'23'.repeat(32)}`);
      const response = await paidFetchV1(mock, generated.base64);
      expect(response.status).toBe(402);
      expect(response.headers.get('x-payment-response')).toBeNull();
      expect(await response.json()).toMatchObject({
        error: 'payment_rejected',
        reason: 'authorization_value_mismatch',
      });
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
    });
  });

  test('rejects a validly signed authorization for the wrong payTo', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({ payTo: OTHER_PAY_TO }, `0x${'24'.repeat(32)}`);
      const response = await paidFetchV1(mock, generated.base64);
      expect(response.status).toBe(402);
      expect(response.headers.get('x-payment-response')).toBeNull();
      expect(await response.json()).toMatchObject({
        error: 'payment_rejected',
        reason: 'authorization_to_mismatch',
      });
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
    });
  });

  test('rejects a signature made for a different asset / EIP-712 domain', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({ asset: USDCE }, `0x${'25'.repeat(32)}`);
      const response = await paidFetchV1(mock, generated.base64);
      expect(response.status).toBe(402);
      expect(response.headers.get('x-payment-response')).toBeNull();
      expect(await response.json()).toMatchObject({
        error: 'payment_rejected',
        reason: 'invalid_signature',
      });
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
    });
  });

  test('rejects a payload for another v1 network or scheme before calling the facilitator', async () => {
    await withMock({}, async (mock) => {
      const mainnetV1Accept = {
        ...v1Accept(),
        network: 'kite-mainnet',
        asset: USDCE,
        maxAmountRequired: '1000',
        extra: { name: 'Bridged USDC (Kite AI)', version: '2' },
      };
      const mainnetPayment = await generatePayment({
        version: 1,
        accept: mainnetV1Accept,
        nowSeconds: nowSeconds(),
        nonce: `0x${'26'.repeat(32)}`,
      });
      const wrongNetwork = await paidFetchV1(mock, mainnetPayment.base64);
      expect(wrongNetwork.status).toBe(402);
      expect(await wrongNetwork.json()).toMatchObject({
        error: 'payment_requirements_mismatch',
        x402Version: 1,
      });

      const generated = await generatedV1({}, `0x${'27'.repeat(32)}`);
      const payload = structuredClone(generated.payload) as Record<string, any>;
      payload.scheme = 'upto';
      const wrongScheme = await paidFetchV1(mock, encodePayload(payload));
      expect(wrongScheme.status).toBe(402);
      expect(await wrongScheme.json()).toMatchObject({
        error: 'payment_requirements_mismatch',
        x402Version: 1,
      });

      expect(mock.state.facilitatorCalls).toHaveLength(0);
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
    });
  });

  test('rejects a v2 payment payload sent in X-Payment with UNSUPPORTED_PAYMENT_VERSION', async () => {
    await withMock({}, async (mock) => {
      const v2 = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: nowSeconds(),
        nonce: `0x${'28'.repeat(32)}`,
      });
      const response = await paidFetchV1(mock, v2.base64);
      expect(response.status).toBe(402);
      expect(response.headers.get('x-payment-response')).toBeNull();
      expect(await response.json()).toMatchObject({
        error: 'invalid_payment_payload',
        reason: 'UNSUPPORTED_PAYMENT_VERSION',
        x402Version: 1,
      });
      expect(mock.state.facilitatorCalls).toHaveLength(0);
      expect(mock.state.upstreamRequests).toHaveLength(0);
    });
  });

  test('rejects malformed X-Payment headers with a structured reason', async () => {
    await withMock({}, async (mock) => {
      const notBase64 = await paidFetchV1(mock, 'not-base64');
      expect(notBase64.status).toBe(402);
      expect(await notBase64.json()).toMatchObject({
        error: 'invalid_payment_payload',
        reason: 'BASE64_INVALID',
      });

      const notJson = await paidFetchV1(mock, encodeBase64Utf8('not json'));
      expect(notJson.status).toBe(402);
      expect(await notJson.json()).toMatchObject({
        error: 'invalid_payment_payload',
        reason: 'JSON_INVALID',
      });

      const missingInner = await paidFetchV1(
        mock,
        encodePayload({ x402Version: 1, scheme: 'exact', network: 'kite-testnet', payload: {} }),
      );
      expect(missingInner.status).toBe(402);
      expect(await missingInner.json()).toMatchObject({
        error: 'invalid_payment_payload',
        reason: 'INVALID_PAYLOAD',
      });

      expect(mock.state.facilitatorCalls).toHaveLength(0);
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
    });
  });

  test('only reads X-Payment: a v2-style PAYMENT-SIGNATURE header is treated as unpaid', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'29'.repeat(32)}`);
      const response = await fetch(mock.v1SellerUrl, {
        headers: { 'PAYMENT-SIGNATURE': generated.base64 },
      });
      expect(response.status).toBe(402);
      expect(response.headers.get('payment-required')).toBeNull();
      const body = await response.json();
      expect(body.x402Version).toBe(1);
      expect(body.error).toBeUndefined();
      expect(body.mock).toBeUndefined();
      expect(mock.state.sellerRequests).toEqual([
        expect.objectContaining({ path: '/v1/weather-v1', paidHeaderPresent: false }),
      ]);
      expect(mock.state.facilitatorCalls).toHaveLength(0);
      expect(mock.state.upstreamRequests).toHaveLength(0);
    });
  });

  test('rejects replay with nonce_already_used and never settles or calls upstream twice', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'2a'.repeat(32)}`);
      const first = await paidFetchV1(mock, generated.base64);
      expect(first.status).toBe(200);
      expect(first.headers.get('x-payment-response')).not.toBeNull();

      const replay = await paidFetchV1(mock, generated.base64);
      expect(replay.status).toBe(402);
      expect(replay.headers.get('x-payment-response')).toBeNull();
      const replayBody = await replay.json();
      expect(replayBody).toMatchObject({
        error: 'payment_rejected',
        reason: 'nonce_already_used',
        x402Version: 1,
      });
      expect(Array.isArray(replayBody.accepts)).toBe(true);
      const text = JSON.stringify(replayBody);
      expect(text).not.toContain(generated.signature);
      expect(text).not.toContain(generated.base64);
      expect(text).not.toContain(generated.nonce);

      expect(mock.state.upstreamRequests).toHaveLength(1);
      expect(mock.state.transactions).toHaveLength(1);
      expect(mock.state.settledNonces.size).toBe(1);
      expect(
        mock.state.facilitatorCalls.map((call) => `${call.endpoint}:${call.ok}:${call.reason}`),
      ).toEqual([
        '/verify:true:null',
        '/settle:true:null',
        '/verify:false:nonce_already_used',
      ]);
    });
  });
});

describe('v1 mock seller: observations and reset', () => {
  test('observations stay sanitized and the upstream never sees X-Payment', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'2b'.repeat(32)}`);
      const response = await paidFetchV1(mock, generated.base64);
      expect(response.status).toBe(200);

      const observationsText = await (await fetch(mock.observationsUrl)).text();
      expect(observationsText).not.toContain(generated.base64);
      expect(observationsText).not.toContain(generated.signature);
      expect(observationsText).not.toContain(generated.signature.slice(2));
      expect(observationsText).not.toContain(generated.nonce);

      const observations = JSON.parse(observationsText);
      expect(observations.onChainSettlement).toBe(false);
      expect(observations.upstreamRequests).toEqual([
        expect.objectContaining({
          path: '/__mock/upstream?via=weather-v1',
          credentialHeaderNames: [],
          credentialLeaked: false,
        }),
      ]);
      expect(observations.sellerRequests).toEqual([
        expect.objectContaining({ path: '/v1/weather-v1', paidHeaderPresent: true }),
      ]);
      expect(observations.facilitatorCalls.map((call: any) => `${call.endpoint}:${call.ok}`)).toEqual([
        '/verify:true',
        '/settle:true',
      ]);
      expect(observations.transactions).toHaveLength(1);
      expect(observations.settledNoncesCount).toBe(1);
    });
  });

  test('POST /__mock/reset clears v1 observations, settled nonces and transactions', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'2c'.repeat(32)}`);
      expect((await paidFetchV1(mock, generated.base64)).status).toBe(200);
      expect((await paidFetchV1(mock, generated.base64)).status).toBe(402);
      expect(mock.state.transactions).toHaveLength(1);
      expect(mock.state.settledNonces.size).toBe(1);

      const resetRes = await fetch(`${mock.baseUrl}/__mock/reset`, { method: 'POST' });
      expect(resetRes.status).toBe(200);
      expect(await resetRes.json()).toEqual({ ok: true, mock: true });
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.facilitatorCalls).toHaveLength(0);
      expect(mock.state.sellerRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
      expect(mock.state.settledNonces.size).toBe(0);

      const afterReset = await paidFetchV1(mock, generated.base64);
      expect(afterReset.status).toBe(200);
      expect(afterReset.headers.get('x-payment-response')).not.toBeNull();
      expect(mock.state.transactions).toHaveLength(1);
      expect(mock.state.settledNonces.size).toBe(1);
    });
  });
});

describe('v1 paid probe rules and CLI', () => {
  test('scanUrl marks X402-017 fail when a v1 response lacks X-PAYMENT-RESPONSE (even with v2 PAYMENT-RESPONSE)', async () => {
    const settledPayload = {
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: 'eip155:2368',
      mock: true,
      simulated: true,
    };
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify(v1Challenge()), {
          status: 402,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, X-PAYMENT-RESPONSE',
          },
        });
      }
      // A v2-style PAYMENT-RESPONSE must not satisfy the v1 X-PAYMENT-RESPONSE check.
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'PAYMENT-RESPONSE': encodeBase64Utf8(JSON.stringify(settledPayload)) },
      });
    };

    const report = await scanUrl({
      url: 'http://seller.invalid/v1/weather',
      generatePayment: true,
      fetchImpl,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'2d'.repeat(32)}`,
    });
    expect(report.challenge.source).toBe('body');
    expect(report.challenge.x402Version).toBe(1);
    expect(report.paidProbe).toMatchObject({
      headerName: 'X-Payment',
      paymentResponseHeaderName: 'X-PAYMENT-RESPONSE',
      status: 200,
      paymentResponseHeaderPresent: false,
    });
    const f017 = report.findings.find((finding) => finding.id === 'X402-017')!;
    expect(f017.status).toBe('fail');
    expect(f017.message).toContain('缺少 X-PAYMENT-RESPONSE');
    expect(report.findings.find((finding) => finding.id === 'X402-016')?.status).toBe('pass');
    expect(report.summary).toMatchObject({ pass: 18, warn: 1, fail: 1, total: 20 });
    expect(report.findings.find((finding) => finding.id === 'X402-020')?.status).toBe('warn');
    expect(report.findings.find((finding) => finding.id === 'X402-021')).toBeUndefined();
    expect(report.notEvaluated.map((entry) => entry.id)).toEqual(['X402-021']);
  });

  test('CLI scan of the v1 mock seller (unpaid) exits 0 with 17 pass and body source', async () => {
    await withMock({}, async (mock) => {
      const result = await runCli(['scan', mock.v1SellerUrl, '--format', 'json']);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      const report = JSON.parse(result.stdout);
      expect(report.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      expect(report.response.paymentRequiredHeaderPresent).toBe(false);
      expect(report.challenge.source).toBe('body');
      expect(report.challenge.x402Version).toBe(1);
      expect(report.paidProbe).toBeNull();
      expect(report.notEvaluated.map((entry: any) => entry.id)).toEqual([
        'X402-016',
        'X402-017',
        'X402-020',
        'X402-021',
      ]);
      expect(
        report.findings.find((finding: any) => finding.id === 'X402-004').evidence,
      ).toMatchObject({ expectedAmountField: 'maxAmountRequired' });
    });
  });

  test('CLI scan --generate-payment completes the v1 flow (JSON + human) and exits 0', async () => {
    await withMock({}, async (mock) => {
      const json = await runCli(['scan', mock.v1SellerUrl, '--generate-payment', '--format', 'json']);
      expect(json.exitCode).toBe(0);
      const report = JSON.parse(json.stdout);
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.paidProbe).toMatchObject({
        mode: 'offline-generated-test-payment',
        headerName: 'X-Payment',
        paymentResponseHeaderName: 'X-PAYMENT-RESPONSE',
        status: 200,
        paymentResponseHeaderPresent: true,
        simulatedSettlement: true,
      });
      expect(report.paidProbe.paymentResponseSummary).toMatchObject({
        success: true,
        network: 'eip155:2368',
        mock: true,
        simulated: true,
      });
      expect(report.scope.mockSettlementObserved).toBe(true);

      const human = await runCli(['scan', mock.v1SellerUrl, '--generate-payment']);
      expect(human.exitCode).toBe(0);
      expect(human.stdout).toContain('Challenge : x402 v1 · 来源 body · 1 个 accepts 选项');
      expect(human.stdout).toContain('offline-generated-test-payment，X-Payment');
      expect(human.stdout).toContain('X-PAYMENT-RESPONSE 有（标有 mock/simulated');
      expect(human.stdout).toContain('结论      : PASS — 21 pass / 0 warn / 0 fail');
      expect(human.stdout).toContain('[PASS] X402-017');
    });
  });

  test('CLI scan --payment replays a supplied v1 X-Payment header and exits 0', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatedV1({}, `0x${'2e'.repeat(32)}`);
      const result = await runCli([
        'scan',
        mock.v1SellerUrl,
        '--payment',
        generated.base64,
        '--format',
        'json',
      ]);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.paidProbe.mode).toBe('supplied-header');
      expect(report.paidProbe.headerName).toBe('X-Payment');
      expect(report.paidProbe.paymentResponseHeaderName).toBe('X-PAYMENT-RESPONSE');
      expect(result.stdout).not.toContain(generated.signature);
      expect(result.stdout).not.toContain(generated.nonce);
    });
  });
});
