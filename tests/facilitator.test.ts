import { test, expect, describe } from 'bun:test';
import {
  mockTransactionHash,
  replayKeyFor,
  verifyExactEvmPayment,
} from '../src/facilitator.ts';
import { generatePayment } from '../src/payment.ts';
import { MOCK_PAYEE_ADDRESS, TEST_PAYER_ADDRESS } from '../src/test-keys.ts';
import { mainnetAccept, PIEUSD, v2Accept } from './helpers.ts';

const NOW = 1_700_000_000;

interface Fixture {
  requirement: Record<string, unknown>;
  paymentPayload: Record<string, any>;
  signature: string;
}

async function fixture(): Promise<Fixture> {
  const accept = v2Accept();
  const generated = await generatePayment({ version: 2, accept, nowSeconds: NOW });
  const requirement = structuredClone(accept);
  const paymentPayload = structuredClone(generated.payload) as Record<string, any>;
  return { requirement, paymentPayload, signature: generated.signature };
}

function verify(
  fx: Fixture,
  overrides: Partial<Parameters<typeof verifyExactEvmPayment>[2]> = {},
) {
  return verifyExactEvmPayment(fx.paymentPayload, fx.requirement, {
    nowSeconds: NOW,
    ...overrides,
  });
}

describe('mock facilitator verification', () => {
  test('accepts a valid exact EIP-3009 payment and returns payer, nonce and replay key', async () => {
    const fx = await fixture();
    const result = verify(fx);
    expect(result).toEqual({
      valid: true,
      reason: null,
      payer: TEST_PAYER_ADDRESS,
      network: 'eip155:2368',
      nonce: fx.paymentPayload.payload.authorization.nonce,
      replayKey: replayKeyFor(
        'eip155:2368',
        TEST_PAYER_ADDRESS,
        fx.paymentPayload.payload.authorization.nonce,
      ),
    });
  });

  test('rejects a tampered signature with invalid_signature', async () => {
    const fx = await fixture();
    const signature = fx.signature;
    const mutated = '0x' + (signature[2] === '0' ? '1' : '0') + signature.slice(3);
    fx.paymentPayload.payload.signature = mutated;
    expect(verify(fx)).toMatchObject({ valid: false, reason: 'invalid_signature' });
  });

  test('rejects a signature made for the wrong EIP-712 domain even when accepted matches', async () => {
    const fx = await fixture();
    // Signature was produced for version "1". Change the required domain to "2"
    // everywhere in the payload, leaving the signature untouched.
    fx.requirement.extra = { name: 'pieUSD', version: '2' };
    fx.paymentPayload.accepted.extra = { name: 'pieUSD', version: '2' };
    expect(verify(fx)).toMatchObject({ valid: false, reason: 'invalid_signature' });

    const fx2 = await fixture();
    fx2.requirement.extra = { name: 'Wrong Domain', version: '1' };
    fx2.paymentPayload.accepted.extra = { name: 'Wrong Domain', version: '1' };
    expect(verify(fx2)).toMatchObject({ valid: false, reason: 'invalid_signature' });
  });

  test('rejects invalid signature formats and malformed payload envelopes', async () => {
    const fx = await fixture();
    fx.paymentPayload.payload.signature = '0x1234';
    expect(verify(fx)).toMatchObject({ valid: false, reason: 'invalid_signature_format' });

    const badPayload = await fixture();
    expect(
      verifyExactEvmPayment('not-object', badPayload.requirement, { nowSeconds: NOW }),
    ).toMatchObject({ reason: 'invalid_payment_payload' });

    const wrongVersion = await fixture();
    wrongVersion.paymentPayload.x402Version = 1;
    expect(verify(wrongVersion)).toMatchObject({ reason: 'unsupported_payment_version' });

    const missingAccepted = await fixture();
    delete missingAccepted.paymentPayload.accepted;
    expect(verify(missingAccepted)).toMatchObject({ reason: 'missing_accepted' });

    const missingAuth = await fixture();
    delete missingAuth.paymentPayload.payload.authorization;
    expect(verify(missingAuth)).toMatchObject({ reason: 'invalid_authorization' });
  });

  test('rejects accepted mismatches before checking the signature', async () => {
    const amount = await fixture();
    amount.paymentPayload.accepted.amount = '1';
    expect(verify(amount)).toMatchObject({ reason: 'accepted_mismatch' });

    const network = await fixture();
    network.paymentPayload.accepted.network = 'eip155:2366';
    expect(verify(network)).toMatchObject({ reason: 'accepted_mismatch' });

    const payTo = await fixture();
    payTo.paymentPayload.accepted.payTo = '0x1111111111111111111111111111111111111111';
    expect(verify(payTo)).toMatchObject({ reason: 'accepted_mismatch' });

    const extra = await fixture();
    extra.paymentPayload.accepted.extra = { name: 'pieUSD', version: '2' };
    expect(verify(extra)).toMatchObject({ reason: 'accepted_extra_mismatch' });
  });

  test('rejects authorization mismatches: recipient and value', async () => {
    const to = await fixture();
    to.paymentPayload.payload.authorization.to = '0x1111111111111111111111111111111111111111';
    expect(verify(to)).toMatchObject({ reason: 'authorization_to_mismatch' });

    const value = await fixture();
    value.paymentPayload.payload.authorization.value = '1';
    expect(verify(value)).toMatchObject({ reason: 'authorization_value_mismatch' });

    const zeroFrom = await fixture();
    zeroFrom.paymentPayload.payload.authorization.from =
      '0x0000000000000000000000000000000000000000';
    expect(verify(zeroFrom)).toMatchObject({ reason: 'invalid_authorization_from' });

    const badNonce = await fixture();
    badNonce.paymentPayload.payload.authorization.nonce = '0x1234';
    expect(verify(badNonce)).toMatchObject({ reason: 'invalid_nonce' });
  });

  test('enforces the authorization validity window', async () => {
    const fx = await fixture();
    expect(verify(fx, { nowSeconds: NOW + 59 }).valid).toBe(true);
    expect(verify(fx, { nowSeconds: NOW + 60 })).toMatchObject({
      valid: false,
      reason: 'authorization_expired',
    });
    expect(verify(fx, { nowSeconds: NOW + 61 })).toMatchObject({
      valid: false,
      reason: 'authorization_expired',
    });

    const future = await fixture();
    future.paymentPayload.payload.authorization.validAfter = String(NOW + 10);
    expect(verify(future)).toMatchObject({ reason: 'authorization_not_yet_valid' });

    const badWindow = await fixture();
    badWindow.paymentPayload.payload.authorization.validAfter = 'not-a-number';
    expect(verify(badWindow)).toMatchObject({ reason: 'invalid_authorization_window' });
  });

  test('rejects a nonce that is already settled', async () => {
    const fx = await fixture();
    const first = verify(fx);
    expect(first.valid).toBe(true);
    const settled = new Map([[first.replayKey!, { transaction: '0xabc' }]]);
    expect(verify(fx, { settledNonces: settled })).toMatchObject({
      valid: false,
      reason: 'nonce_already_used',
    });
    // A different nonce is still accepted.
    const other = await fixture();
    other.paymentPayload.payload.authorization.nonce = `0x${'cd'.repeat(32)}`;
    // Signature is now invalid for the new nonce, but replay check must not fire.
    const otherResult = verify(other, { settledNonces: settled });
    expect(otherResult.reason).toBe('invalid_signature');
  });

  test('rejects unsupported or inconsistent requirements', async () => {
    const fx = await fixture();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...fx.requirement, scheme: 'upto' }, 'unsupported_scheme'],
      [{ ...fx.requirement, network: 'eip155:8453' }, 'unsupported_network'],
      [
        { ...fx.requirement, asset: '0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e' },
        'unsupported_asset',
      ],
      [{ ...fx.requirement, payTo: '0x0000000000000000000000000000000000000000' }, 'invalid_requirements_pay_to'],
      [{ ...fx.requirement, amount: '0' }, 'invalid_requirements_amount'],
      [{ ...fx.requirement, amount: '1.5' }, 'invalid_requirements_amount'],
      [{ ...fx.requirement, extra: { name: 'pieUSD' } }, 'invalid_requirements_extra'],
      [{ ...fx.requirement, extra: { name: '', version: '1' } }, 'invalid_requirements_extra'],
    ];
    for (const [requirements, reason] of cases) {
      expect(verifyExactEvmPayment(fx.paymentPayload, requirements, { nowSeconds: NOW })).toMatchObject({
        valid: false,
        reason,
      });
    }
    expect(verifyExactEvmPayment(fx.paymentPayload, null, { nowSeconds: NOW })).toMatchObject({
      reason: 'invalid_requirements',
    });
  });

  test('accepts a valid mainnet USDC.e payment', async () => {
    const accept = mainnetAccept();
    const generated = await generatePayment({ version: 2, accept, nowSeconds: NOW });
    const result = verifyExactEvmPayment(generated.payload, accept, { nowSeconds: NOW });
    expect(result).toMatchObject({
      valid: true,
      network: 'eip155:2366',
      payer: TEST_PAYER_ADDRESS,
    });
  });

  test('mockTransactionHash is deterministic, well formed and nonce-specific', () => {
    const first = mockTransactionHash('eip155:2368', TEST_PAYER_ADDRESS, `0x${'11'.repeat(32)}`);
    const second = mockTransactionHash('eip155:2368', TEST_PAYER_ADDRESS, `0x${'11'.repeat(32)}`);
    const third = mockTransactionHash('eip155:2368', TEST_PAYER_ADDRESS, `0x${'22'.repeat(32)}`);
    expect(first).toMatch(/^0x[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(first.toLowerCase()).not.toContain('settle');
    expect(replayKeyFor('EIP155:2368', TEST_PAYER_ADDRESS, `0x${'AB'.repeat(32)}`)).toBe(
      `eip155:2368|${TEST_PAYER_ADDRESS.toLowerCase()}|0x${'ab'.repeat(32)}`,
    );
    expect(PIEUSD.length).toBe(42);
    expect(MOCK_PAYEE_ADDRESS.length).toBe(42);
  });
});
