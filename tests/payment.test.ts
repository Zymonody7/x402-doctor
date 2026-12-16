import { test, expect, describe } from 'bun:test';
import {
  decodePaymentPayload,
  extractCredentialFingerprints,
  generatePayment,
  PaymentError,
  createPrivateKeySigner,
} from '../src/payment.ts';
import {
  digestTransferWithAuthorization,
  type Eip712Domain,
} from '../src/crypto/eip712.ts';
import { parseSignatureHex, recoverAddress } from '../src/crypto/secp256k1.ts';
import {
  MOCK_PAYEE_ADDRESS,
  TEST_PAYER_ADDRESS,
  TEST_PAYER_PRIVATE_KEY,
} from '../src/test-keys.ts';
import { encodeBase64Utf8 } from '../src/util/base64.ts';
import {
  mainnetAccept,
  MOCK_PAY_TO,
  PIEUSD,
  USDCE,
  v1Accept,
  v2Accept,
} from './helpers.ts';

const NOW = 1_700_000_000;

async function expectPaymentError(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PaymentError);
  expect((caught as PaymentError).code).toBe(code);
}

describe('offline test payment generation', () => {
  test('builds a v2 PAYMENT-SIGNATURE payload with a real EIP-712 signature', async () => {
    const accept = v2Accept();
    const generated = await generatePayment({
      version: 2,
      accept,
      nowSeconds: NOW,
    });
    expect(generated.headerName).toBe('PAYMENT-SIGNATURE');
    expect(generated.network).toBe('eip155:2368');
    expect(generated.chainId).toBe(2368);
    expect(generated.payer).toBe(TEST_PAYER_ADDRESS);
    expect(generated.digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(generated.signature).toMatch(/^0x[0-9a-f]{130}$/);

    const decoded = decodePaymentPayload(generated.base64);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.x402Version).toBe(2);
    const payload = decoded.payload;
    expect(payload).toMatchObject({
      x402Version: 2,
      accepted: accept,
      payload: {
        signature: generated.signature,
        authorization: {
          from: TEST_PAYER_ADDRESS,
          to: MOCK_PAY_TO,
          value: '1000000000000000',
          validAfter: '0',
          validBefore: String(NOW + 60),
          nonce: generated.nonce,
        },
      },
    });
    expect(generated.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(JSON.parse(Buffer.from(generated.base64, 'base64').toString('utf8'))).toEqual(payload);
  });

  test('signature recovers to the payer only with verifyingContract = asset', async () => {
    const generated = await generatePayment({ version: 2, accept: v2Accept(), nowSeconds: NOW });
    const domain: Eip712Domain = {
      name: 'pieUSD',
      version: '1',
      chainId: 2368,
      verifyingContract: PIEUSD,
    };
    const digest = digestTransferWithAuthorization(domain, {
      from: generated.authorization.from,
      to: generated.authorization.to,
      value: generated.authorization.value,
      validAfter: generated.authorization.validAfter,
      validBefore: generated.authorization.validBefore,
      nonce: generated.authorization.nonce,
    });
    const signature = parseSignatureHex(generated.signature)!;
    expect(recoverAddress(digest, signature)?.toLowerCase()).toBe(TEST_PAYER_ADDRESS.toLowerCase());

    const wrongDigest = digestTransferWithAuthorization(
      { ...domain, verifyingContract: MOCK_PAYEE_ADDRESS },
      {
        from: generated.authorization.from,
        to: generated.authorization.to,
        value: generated.authorization.value,
        validAfter: generated.authorization.validAfter,
        validBefore: generated.authorization.validBefore,
        nonce: generated.authorization.nonce,
      },
    );
    expect(recoverAddress(wrongDigest, signature)?.toLowerCase()).not.toBe(
      TEST_PAYER_ADDRESS.toLowerCase(),
    );
  });

  test('is deterministic for fixed inputs and changes with nonce or time', async () => {
    const a = await generatePayment({ version: 2, accept: v2Accept(), nowSeconds: NOW });
    const b = await generatePayment({ version: 2, accept: v2Accept(), nowSeconds: NOW });
    expect(b.base64).toBe(a.base64);
    expect(b.signature).toBe(a.signature);
    expect(b.nonce).toBe(a.nonce);

    const later = await generatePayment({
      version: 2,
      accept: v2Accept(),
      nowSeconds: NOW + 1,
    });
    expect(later.signature).not.toBe(a.signature);
    expect(later.nonce).not.toBe(a.nonce);

    const explicitNonce = `0x${'ab'.repeat(32)}`;
    const c = await generatePayment({
      version: 2,
      accept: v2Accept(),
      nowSeconds: NOW,
      nonce: explicitNonce,
    });
    const d = await generatePayment({
      version: 2,
      accept: v2Accept(),
      nowSeconds: NOW,
      nonce: explicitNonce,
    });
    expect(c.nonce).toBe(explicitNonce);
    expect(d.signature).toBe(c.signature);
    expect(c.signature).not.toBe(a.signature);
  });

  test('supports an injected signer and passes the asset domain, not payTo', async () => {
    const baseSigner = createPrivateKeySigner(TEST_PAYER_PRIVATE_KEY);
    const calls: Array<Parameters<typeof baseSigner.signTypedData>[0]> = [];
    const signer = {
      address: baseSigner.address,
      signTypedData(params: Parameters<typeof baseSigner.signTypedData>[0]) {
        calls.push(params);
        return baseSigner.signTypedData(params);
      },
    };
    const generated = await generatePayment({
      version: 2,
      accept: v2Accept(),
      nowSeconds: NOW,
      signer,
    });
    expect(generated.payer).toBe(TEST_PAYER_ADDRESS);
    expect(calls).toHaveLength(1);
    expect(calls[0].primaryType).toBe('TransferWithAuthorization');
    expect(calls[0].domain).toEqual({
      name: 'pieUSD',
      version: '1',
      chainId: 2368,
      verifyingContract: PIEUSD,
    });
    expect(calls[0].domain.verifyingContract).not.toBe(MOCK_PAY_TO);
    expect(calls[0].message.value).toBe('1000000000000000');
  });

  test('supports the mainnet USDC.e EIP-712 domain', async () => {
    const generated = await generatePayment({
      version: 2,
      accept: mainnetAccept(),
      nowSeconds: NOW,
    });
    expect(generated.chainId).toBe(2366);
    const digest = digestTransferWithAuthorization(
      {
        name: 'Bridged USDC (Kite AI)',
        version: '2',
        chainId: 2366,
        verifyingContract: USDCE,
      },
      {
        from: generated.authorization.from,
        to: generated.authorization.to,
        value: '1000',
        validAfter: '0',
        validBefore: String(NOW + 60),
        nonce: generated.nonce,
      },
    );
    expect(recoverAddress(digest, parseSignatureHex(generated.signature)!)?.toLowerCase()).toBe(
      TEST_PAYER_ADDRESS.toLowerCase(),
    );
  });

  test('builds a v1 X-Payment payload using maxAmountRequired and a short network name', async () => {
    const generated = await generatePayment({
      version: 1,
      accept: v1Accept(),
      nowSeconds: NOW,
    });
    expect(generated.headerName).toBe('X-Payment');
    expect(generated.payload).toMatchObject({
      x402Version: 1,
      scheme: 'exact',
      network: 'kite-testnet',
      payload: {
        signature: generated.signature,
        authorization: { value: '1000000000000000', to: MOCK_PAY_TO },
      },
    });
    expect(generated.payload.accepted).toBeUndefined();
    const digest = digestTransferWithAuthorization(
      { name: 'pieUSD', version: '1', chainId: 2368, verifyingContract: PIEUSD },
      {
        from: generated.authorization.from,
        to: generated.authorization.to,
        value: generated.authorization.value,
        validAfter: generated.authorization.validAfter,
        validBefore: generated.authorization.validBefore,
        nonce: generated.authorization.nonce,
      },
    );
    expect(recoverAddress(digest, parseSignatureHex(generated.signature)!)?.toLowerCase()).toBe(
      TEST_PAYER_ADDRESS.toLowerCase(),
    );
  });

  test('rejects unsupported networks, schemes, assets, payTo, extra, amount and nonce', async () => {
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept({ network: 'eip155:8453' }),
        nowSeconds: NOW,
      }),
      'UNSUPPORTED_NETWORK',
    );
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept({ scheme: 'upto' }),
        nowSeconds: NOW,
      }),
      'UNSUPPORTED_SCHEME',
    );
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept({ asset: '0x1234' }),
        nowSeconds: NOW,
      }),
      'INVALID_ASSET',
    );
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept({ payTo: '0x0000000000000000000000000000000000000000' }),
        nowSeconds: NOW,
      }),
      'INVALID_PAY_TO',
    );
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept({ extra: { name: '', version: '1' } }),
        nowSeconds: NOW,
      }),
      'MISSING_EXTRA',
    );
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept({ amount: '0' }),
        nowSeconds: NOW,
      }),
      'INVALID_AMOUNT',
    );
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: NOW,
        nonce: '0x1234',
      }),
      'INVALID_NONCE',
    );
  });

  test('rejects a signer whose signature does not recover to its claimed address', async () => {
    const realSigner = createPrivateKeySigner(TEST_PAYER_PRIVATE_KEY);
    const impostor = {
      address: MOCK_PAYEE_ADDRESS,
      signTypedData: (params: Parameters<typeof realSigner.signTypedData>[0]) =>
        realSigner.signTypedData(params),
    };
    await expectPaymentError(
      generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: NOW,
        signer: impostor,
      }),
      'INVALID_SIGNATURE',
    );
  });
});

describe('payment payload decoding and fingerprints', () => {
  test('decodePaymentPayload returns structured errors for malformed input', () => {
    expect(decodePaymentPayload('@@@')).toMatchObject({ ok: false, code: 'BASE64_INVALID' });
    expect(
      decodePaymentPayload(encodeBase64Utf8('not json')),
    ).toMatchObject({ ok: false, code: 'JSON_INVALID' });
    expect(
      decodePaymentPayload(encodeBase64Utf8(JSON.stringify({ x402Version: 3, payload: {} }))),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(
      decodePaymentPayload(
        encodeBase64Utf8(JSON.stringify({ x402Version: 2, payload: { signature: '0x12' } })),
      ),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
  });

  test('decodePaymentPayload accepts generated v2 and v1 headers', async () => {
    const v2 = await generatePayment({ version: 2, accept: v2Accept(), nowSeconds: NOW });
    const decodedV2 = decodePaymentPayload(v2.base64);
    expect(decodedV2.ok).toBe(true);
    const v1 = await generatePayment({ version: 1, accept: v1Accept(), nowSeconds: NOW });
    const decodedV1 = decodePaymentPayload(v1.base64);
    expect(decodedV1.ok).toBe(true);
    if (decodedV1.ok) expect(decodedV1.x402Version).toBe(1);
  });

  test('extractCredentialFingerprints covers the raw header, signature and nonce', async () => {
    const generated = await generatePayment({ version: 2, accept: v2Accept(), nowSeconds: NOW });
    const fingerprints = extractCredentialFingerprints(generated.base64);
    expect(fingerprints).toContain(generated.base64);
    expect(fingerprints).toContain(generated.signature);
    expect(fingerprints).toContain(generated.signature.slice(2));
    expect(fingerprints).toContain(generated.nonce);
    expect(fingerprints).toContain(generated.nonce.slice(2));
    // Public addresses are not credential fingerprints.
    expect(fingerprints).not.toContain(TEST_PAYER_ADDRESS);
    expect(fingerprints).not.toContain(MOCK_PAY_TO);
  });

  test('extractCredentialFingerprints tolerates non-payment-header input', () => {
    expect(extractCredentialFingerprints('short')).toEqual([]);
    expect(extractCredentialFingerprints('a-plain-token-longer-than-16-chars')).toEqual([
      'a-plain-token-longer-than-16-chars',
    ]);
  });
});
