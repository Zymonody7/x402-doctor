import { test, expect, describe } from 'bun:test';
import { startMockServer, type MockServer } from '../src/mock.ts';
import { generatePayment } from '../src/payment.ts';
import { scanUrl } from '../src/scanner.ts';
import { parsePaymentRequiredHeader } from '../src/parser.ts';
import { decodeBase64Utf8 } from '../src/util/base64.ts';
import { MOCK_PAYEE_ADDRESS, TEST_PAYER_ADDRESS } from '../src/test-keys.ts';
import { mainnetAccept, MOCK_PAY_TO, PIEUSD, USDCE, v2Accept } from './helpers.ts';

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

async function paidFetch(mock: MockServer, path: string, credential: string): Promise<Response> {
  return fetch(`${mock.baseUrl}${path}`, {
    headers: { 'PAYMENT-SIGNATURE': credential },
  });
}

describe('mock facilitator HTTP surface', () => {
  test('serves /supported at root and under /v2 with both Kite networks', async () => {
    await withMock({}, async (mock) => {
      for (const path of ['/supported', '/v2/supported']) {
        const response = await fetch(`${mock.baseUrl}${path}`);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('application/json');
        const body = await response.json();
        expect(body.x402Version).toBe(2);
        expect(body.mock).toBe(true);
        expect(body.kinds).toEqual([
          { x402Version: 2, scheme: 'exact', network: 'eip155:2366' },
          { x402Version: 2, scheme: 'exact', network: 'eip155:2368' },
        ]);
        expect(body.extensions).toEqual([]);
        expect(body.signers).toEqual({});
      }
      expect(mock.state.facilitatorCalls).toHaveLength(2);
      expect(mock.state.facilitatorCalls.every((call) => call.endpoint === '/supported')).toBe(true);
      expect(mock.facilitatorUrl).toBe(`${mock.baseUrl}/v2`);
      expect(mock.network).toBe('eip155:2368');
      expect(mock.amount).toBe('1000000000000000');
      expect(mock.payTo).toBe(MOCK_PAYEE_ADDRESS);
    });
  });

  test('rejects non-POST calls to /verify and invalid JSON bodies', async () => {
    await withMock({}, async (mock) => {
      const getVerify = await fetch(`${mock.baseUrl}/verify`);
      expect(getVerify.status).toBe(405);
      const badVerify = await fetch(`${mock.baseUrl}/v2/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{broken',
      });
      expect(badVerify.status).toBe(400);
      expect(await badVerify.json()).toMatchObject({
        isValid: false,
        invalidReason: 'invalid_json',
        mock: true,
      });
      const badSettle = await fetch(`${mock.baseUrl}/v2/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(badSettle.status).toBe(400);
      expect(await badSettle.json()).toMatchObject({
        success: false,
        errorReason: 'invalid_request',
        mock: true,
      });
      expect((await fetch(`${mock.baseUrl}/healthz`)).status).toBe(200);
      expect((await fetch(`${mock.baseUrl}/does-not-exist`)).status).toBe(404);
    });
  });

  test('verifies and settles through the real HTTP endpoints with replay tracking', async () => {
    await withMock({}, async (mock) => {
      const accept = v2Accept();
      const generated = await generatePayment({
        version: 2,
        accept,
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      const verifyBody = {
        x402Version: 2,
        paymentPayload: generated.payload,
        paymentRequirements: accept,
      };
      const verifyRes = await fetch(`${mock.facilitatorUrl}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(verifyBody),
      });
      expect(verifyRes.status).toBe(200);
      const verifyJson = await verifyRes.json();
      expect(verifyJson).toMatchObject({
        isValid: true,
        payer: TEST_PAYER_ADDRESS,
        network: 'eip155:2368',
        mock: true,
      });
      expect(mock.state.settledNonces.size).toBe(0);

      const settleRes = await fetch(`${mock.facilitatorUrl}/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(verifyBody),
      });
      expect(settleRes.status).toBe(200);
      const settleJson = await settleRes.json();
      expect(settleJson).toMatchObject({
        success: true,
        network: 'eip155:2368',
        payer: TEST_PAYER_ADDRESS,
        mock: true,
        simulated: true,
      });
      expect(settleJson.transaction).toMatch(/^0x[0-9a-f]{64}$/);
      expect(settleJson.note).toContain('mock');
      expect(mock.state.settledNonces.size).toBe(1);
      expect(mock.state.transactions).toEqual([settleJson.transaction]);

      const replayRes = await fetch(`${mock.facilitatorUrl}/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(verifyBody),
      });
      expect(await replayRes.json()).toMatchObject({
        success: false,
        errorReason: 'nonce_already_used',
        mock: true,
      });
      expect(mock.state.transactions).toHaveLength(1);
      expect(mock.state.facilitatorCalls.map((call) => `${call.endpoint}:${call.ok}`)).toEqual([
        '/verify:true',
        '/settle:true',
        '/settle:false',
      ]);
    });
  });
});

describe('mock seller fixture', () => {
  test('clean seller returns a compliant v2 402 challenge and passes the unpaid scan', async () => {
    await withMock({}, async (mock) => {
      const response = await fetch(mock.sellerUrl);
      expect(response.status).toBe(402);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-expose-headers')).toContain('PAYMENT-REQUIRED');
      const header = response.headers.get('payment-required');
      expect(header).not.toBeNull();
      const body = await response.json();
      expect(body).toMatchObject({ error: 'payment_required', mock: true });
      expect(body.accepts).toBeUndefined();
      const parsed = parsePaymentRequiredHeader(header);
      expect(parsed.ok).toBe(true);
      expect(parsed.challenge?.accepts[0]).toMatchObject({
        scheme: 'exact',
        network: 'eip155:2368',
        asset: PIEUSD,
        amount: '1000000000000000',
        payTo: MOCK_PAY_TO,
        maxTimeoutSeconds: 60,
      });
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.facilitatorCalls).toHaveLength(0);

      const report = await scanUrl({ url: mock.sellerUrl });
      expect(report.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      expect(report.paidProbe).toBeNull();
      expect(report.findings.find((finding) => finding.id === 'X402-018')?.status).toBe('pass');
      expect(report.findings.find((finding) => finding.id === 'X402-019')?.status).toBe('pass');
      expect(report.scope).toEqual({
        offlineChecksOnly: true,
        onChainSettlementVerified: false,
        mockSettlementObserved: false,
      });
      expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
        'X402-016',
        'X402-017',
        'X402-020',
        'X402-021',
      ]);
      expect(report.challenge.options[0]).toMatchObject({
        network: 'eip155:2368',
        asset: PIEUSD,
        amount: '1000000000000000',
      });
      expect(mock.state.sellerRequests).toHaveLength(2);
      expect(mock.state.sellerRequests).toEqual([
        expect.objectContaining({ path: '/v1/weather', paidHeaderPresent: false }),
        expect.objectContaining({ path: '/v1/weather', paidHeaderPresent: false }),
      ]);
    });
  });

  test('clean seller completes generate-payment scan: verify -> upstream -> settle -> 200 + PAYMENT-RESPONSE', async () => {
    await withMock({}, async (mock) => {
      const report = await scanUrl({ url: mock.sellerUrl, generatePayment: true });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.paidProbe).toMatchObject({
        attempted: true,
        mode: 'offline-generated-test-payment',
        headerName: 'PAYMENT-SIGNATURE',
        status: 200,
        fetchError: null,
        paymentResponseHeaderPresent: true,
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
      expect(report.scope.mockSettlementObserved).toBe(true);
      expect(report.notEvaluated).toEqual([]);

      expect(mock.state.upstreamRequests).toHaveLength(1);
      expect(mock.state.upstreamRequests[0].credentialHeaderNames).toEqual([]);
      expect(mock.state.upstreamRequests[0].headers['payment-signature']).toBeUndefined();
      expect(mock.state.upstreamRequests[0].headers['x-payment']).toBeUndefined();
      expect(mock.state.upstreamRequests[0].headers['x-mock-upstream-auth']).toBe(
        'injected-by-mock-seller',
      );
      expect(mock.state.facilitatorCalls.map((call) => `${call.endpoint}:${call.ok}`)).toEqual([
        '/verify:true',
        '/settle:true',
      ]);
      expect(mock.state.transactions).toEqual([
        report.paidProbe!.paymentResponseSummary!.transaction,
      ]);
      expect(mock.state.settledNonces.size).toBe(1);
    });
  });

  test('leaky seller: upstream sees the credential and X402-016 catches the echoed signature', async () => {
    await withMock({}, async (mock) => {
      const report = await scanUrl({ url: mock.leakyUrl, generatePayment: true });
      expect(report.summary).toEqual({ pass: 18, warn: 0, fail: 1, total: 19, verdict: 'fail' });
      // Credential echo skips paid success header hygiene (X402-020/021 notEvaluated).
      expect(report.notEvaluated.map((entry) => entry.id)).toEqual(['X402-020', 'X402-021']);
      const leak = report.findings.find((finding) => finding.id === 'X402-016')!;
      expect(leak.status).toBe('fail');
      expect(leak.evidence).toMatchObject({
        echoDetected: true,
        echoLocations: ['body'],
        credentialFingerprintsLogged: false,
      });
      expect(report.findings.find((finding) => finding.id === 'X402-017')!.status).toBe('pass');
      expect(report.paidProbe?.echoDetected).toBe(true);
      expect(report.paidProbe?.echoLocations).toEqual(['body']);

      expect(mock.state.upstreamRequests).toHaveLength(1);
      expect(mock.state.upstreamRequests[0].credentialHeaderNames).toEqual(['payment-signature']);
      expect(mock.state.upstreamRequests[0].headers['payment-signature']).toBeString();

      const observationsRes = await fetch(mock.observationsUrl);
      const observations = await observationsRes.json();
      expect(observations.upstreamRequests[0]).toMatchObject({
        credentialHeaderNames: ['payment-signature'],
        credentialLeaked: true,
      });
      expect(observations.onChainSettlement).toBe(false);
    });
  });

  test('direct leaky flow echoes the credential in the body but observations stay sanitized', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
        nonce: `0x${'33'.repeat(32)}`,
      });
      const response = await paidFetch(mock, '/v1/leaky', generated.base64);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.debugEcho['payment-signature']).toBe(generated.base64);
      expect(body.receivedCredentialHeaders).toEqual(['payment-signature']);

      const paymentResponseHeader = response.headers.get('payment-response');
      expect(paymentResponseHeader).not.toBeNull();
      const decoded = decodeBase64Utf8(paymentResponseHeader!);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) {
        expect(JSON.parse(decoded.text)).toMatchObject({
          success: true,
          simulated: true,
          mock: true,
        });
      }

      const observationsText = await (await fetch(mock.observationsUrl)).text();
      expect(observationsText).not.toContain(generated.signature);
      expect(observationsText).not.toContain(generated.signature.slice(2));
      expect(observationsText).not.toContain(generated.nonce);
      expect(observationsText).not.toContain(generated.base64);
      const observations = JSON.parse(observationsText);
      expect(observations.upstreamRequests).toEqual([
        expect.objectContaining({
          credentialHeaderNames: ['payment-signature'],
          credentialLeaked: true,
        }),
      ]);
      expect(observations.transactions).toHaveLength(1);
    });
  });

  test('replaying the same paid credential is rejected with a fresh 402 and no second settle', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      const first = await paidFetch(mock, '/v1/weather', generated.base64);
      expect(first.status).toBe(200);
      expect(first.headers.get('payment-response')).not.toBeNull();
      const firstBody = await first.json();
      expect(firstBody.receivedCredentialHeaders).toEqual([]);

      const replay = await paidFetch(mock, '/v1/weather', generated.base64);
      expect(replay.status).toBe(402);
      expect(replay.headers.get('payment-response')).toBeNull();
      expect(replay.headers.get('payment-required')).not.toBeNull();
      const replayBody = await replay.json();
      expect(replayBody).toMatchObject({ error: 'payment_rejected', mock: true });
      expect(JSON.stringify(replayBody)).not.toContain(generated.signature);
      expect(JSON.stringify(replayBody)).not.toContain(generated.base64);

      expect(mock.state.transactions).toHaveLength(1);
      expect(mock.state.upstreamRequests).toHaveLength(1);
      expect(mock.state.settledNonces.size).toBe(1);
      expect(mock.state.facilitatorCalls.map((call) => `${call.endpoint}:${call.ok}:${call.reason}`)).toEqual([
        '/verify:true:null',
        '/settle:true:null',
        '/verify:false:nonce_already_used',
      ]);
    });
  });

  test('seller rejects a tampered payment before calling upstream or settle', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      const payload = structuredClone(generated.payload) as Record<string, any>;
      payload.payload.authorization.value = '999999999999999999999999';
      const tampered = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      const response = await paidFetch(mock, '/v1/weather', tampered);
      expect(response.status).toBe(402);
      expect(response.headers.get('payment-response')).toBeNull();
      const body = await response.json();
      expect(body).toMatchObject({ error: 'payment_rejected', mock: true });
      expect(mock.state.upstreamRequests).toHaveLength(0);
      expect(mock.state.transactions).toHaveLength(0);
      expect(mock.state.facilitatorCalls.map((call) => `${call.endpoint}:${call.ok}:${call.reason}`)).toEqual([
        '/verify:false:authorization_value_mismatch',
      ]);
    });
  });

  test('seller rejects mismatched accepted requirements without calling the facilitator', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      const payload = structuredClone(generated.payload) as Record<string, any>;
      payload.accepted.amount = '1';
      const mismatched = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      const response = await paidFetch(mock, '/v1/weather', mismatched);
      expect(response.status).toBe(402);
      expect(await response.json()).toMatchObject({
        error: 'payment_requirements_mismatch',
        mock: true,
      });
      expect(mock.state.facilitatorCalls).toHaveLength(0);
      expect(mock.state.upstreamRequests).toHaveLength(0);

      const malformed = await paidFetch(mock, '/v1/weather', 'not-base64');
      expect(malformed.status).toBe(402);
      expect(await malformed.json()).toMatchObject({
        error: 'invalid_payment_payload',
        reason: 'BASE64_INVALID',
      });
    });
  });

  test('broken seller serves a deliberately non-compliant challenge with seven failed rules', async () => {
    await withMock({}, async (mock) => {
      const raw = await fetch(mock.brokenUrl);
      expect(raw.status).toBe(402);
      const parsed = parsePaymentRequiredHeader(raw.headers.get('payment-required'));
      expect(parsed.ok).toBe(true);
      expect(parsed.challenge?.accepts[0]).toMatchObject({
        scheme: 'exact',
        network: 'base',
        amountField: 'amount',
        payTo: '0x1234',
        maxTimeoutSeconds: 900,
        extra: { name: '', version: '' },
      });

      const report = await scanUrl({ url: mock.brokenUrl });
      expect(report.summary).toEqual({ pass: 8, warn: 1, fail: 7, total: 16, verdict: 'fail' });
      const statuses = Object.fromEntries(report.findings.map((finding) => [finding.id, finding.status]));
      expect(statuses).toEqual({
        'X402-001': 'pass',
        'X402-002': 'pass',
        'X402-003': 'pass',
        'X402-004': 'fail',
        'X402-005': 'fail',
        'X402-006': 'fail',
        'X402-007': 'fail',
        'X402-008': 'fail',
        'X402-009': 'fail',
        'X402-010': 'fail',
        'X402-011': 'warn',
        'X402-012': 'pass',
        'X402-013': 'pass',
        'X402-014': 'pass',
        'X402-015': 'pass',
        'X402-018': 'pass',
      });
      expect(report.notEvaluated.map((entry) => entry.id)).toContain('X402-019');
      expect(report.paidProbe).toBeNull();
    });
  });

  test('sloppy seller serves a compliant challenge with warning-only header hygiene issues', async () => {
    await withMock({}, async (mock) => {
      const raw = await fetch(mock.sloppyUrl);
      expect(raw.status).toBe(402);
      expect(raw.headers.get('cache-control')).toBe('public, max-age=60');
      expect(raw.headers.get('access-control-allow-origin')).toBe('*');
      expect(raw.headers.get('access-control-expose-headers')).toBeNull();
      expect(raw.headers.get('payment-required')).not.toBeNull();

      const report = await scanUrl({ url: mock.sloppyUrl });
      expect(report.summary).toEqual({ pass: 15, warn: 2, fail: 0, total: 17, verdict: 'warn' });
      const statuses = Object.fromEntries(report.findings.map((finding) => [finding.id, finding.status]));
      expect(statuses['X402-001']).toBe('pass');
      expect(statuses['X402-018']).toBe('warn');
      expect(statuses['X402-019']).toBe('warn');
      expect(Object.values(statuses)).not.toContain('fail');
      expect(report.findings.find((finding) => finding.id === 'X402-018')?.evidence).toMatchObject({
        cacheControl: 'public, max-age=60',
        reason: 'PUBLIC_CACHEABLE',
        hasPublic: true,
      });
      expect(report.findings.find((finding) => finding.id === 'X402-019')?.evidence).toMatchObject({
        accessControlAllowOrigin: '*',
        accessControlExposeHeaders: null,
        reason: 'MISSING_EXPOSE_HEADERS',
      });
      expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
        'X402-016',
        'X402-017',
        'X402-020',
        'X402-021',
      ]);
    });
  });

  test('reset clears observations, settled nonces and synthetic transactions', async () => {
    await withMock({}, async (mock) => {
      const generated = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      expect((await paidFetch(mock, '/v1/weather', generated.base64)).status).toBe(200);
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

      const replayAfterReset = await paidFetch(mock, '/v1/weather', generated.base64);
      expect(replayAfterReset.status).toBe(200);
      expect(mock.state.transactions).toHaveLength(1);
    });
  });

  test('mock defaults to testnet and supports a mainnet configuration end-to-end', async () => {
    await withMock({ network: 'eip155:2366' }, async (mock) => {
      expect(mock.network).toBe('eip155:2366');
      expect(mock.amount).toBe('1000');
      const report = await scanUrl({ url: mock.sellerUrl, generatePayment: true });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.challenge.options[0]).toMatchObject({
        network: 'eip155:2366',
        asset: USDCE,
        amount: '1000',
        extra: { name: 'Bridged USDC (Kite AI)', version: '2' },
      });
      expect(report.paidProbe?.paymentResponseSummary).toMatchObject({
        success: true,
        network: 'eip155:2366',
        simulated: true,
      });
    });
  });

  test('mock validates its configuration and supports custom amounts/payTo', async () => {
    expect(() => startMockServer({ port: 0, network: 'eip155:1' as never })).toThrow();
    expect(() => startMockServer({ port: 0, amount: '0' })).toThrow();
    expect(() => startMockServer({ port: 0, payTo: PIEUSD })).toThrow();
    expect(() => startMockServer({ port: 0, maxTimeoutSeconds: 0 })).toThrow();
    await withMock({ amount: '2500', payTo: MOCK_PAY_TO }, async (mock) => {
      const parsed = parsePaymentRequiredHeader(
        (await fetch(mock.sellerUrl)).headers.get('payment-required'),
      );
      expect(parsed.challenge?.accepts[0].amount).toBe('2500');
      expect(parsed.challenge?.accepts[0].payTo).toBe(MOCK_PAY_TO);
    });
  });
});
