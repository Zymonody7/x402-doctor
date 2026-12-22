import { test, expect, describe } from 'bun:test';
import { applyConfigOverrides, DEFAULT_CONFIG } from '../src/config.ts';
import { domainSeparatorHex } from '../src/crypto/eip712.ts';
import { parseHttpChallenge } from '../src/parser.ts';
import { evaluateRules, summarizeFindings, type RuleFinding } from '../src/rules.ts';
import {
  cleanResponseHeaders,
  encodeChallenge,
  evaluateForTest,
  evaluateRaw,
  mainnetAccept,
  MOCK_PAY_TO,
  PIEUSD,
  USDCE,
  v1Accept,
  v1Challenge,
  v2Accept,
  v2Challenge,
  validPaidProbe,
  statusOf,
} from './helpers.ts';

describe('rule engine - baselines', () => {
  test('a valid v2 header challenge passes all 17 unpaid rules with clean response headers', () => {
    const result = evaluateForTest(v2Challenge(), { responseHeaders: cleanResponseHeaders() });
    expect(result.findings).toHaveLength(17);
    expect(result.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
    expect(result.byId.has('X402-016')).toBe(false);
    expect(result.byId.has('X402-017')).toBe(false);
    expect(result.findings.map((finding) => finding.id)).toEqual([
      'X402-001',
      'X402-002',
      'X402-003',
      'X402-004',
      'X402-005',
      'X402-006',
      'X402-007',
      'X402-008',
      'X402-009',
      'X402-010',
      'X402-011',
      'X402-012',
      'X402-013',
      'X402-014',
      'X402-015',
      'X402-018',
      'X402-019',
    ]);
  });

  test('a valid v1 JSON-body challenge passes all 17 unpaid rules with clean response headers', () => {
    const result = evaluateForTest(v1Challenge(), {
      via: 'body',
      responseHeaders: cleanResponseHeaders(),
    });
    expect(result.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
    expect(result.byId.get('X402-004')?.evidence.version).toBe(1);
    expect(result.byId.get('X402-005')?.evidence.options).toEqual([
      expect.objectContaining({ via: 'v1-alias', resolvedNetwork: 'eip155:2368' }),
    ]);
  });

  test('a valid mainnet v2 challenge passes the EIP-712 domain check', () => {
    const result = evaluateForTest(v2Challenge([mainnetAccept()]));
    expect(result.summary.verdict).toBe('pass');
    const evidence = result.byId.get('X402-011')!.evidence as {
      options: Array<Record<string, unknown>>;
    };
    const option = evidence.options[0];
    expect(option.domainSeparatorExpected).toBe(
      domainSeparatorHex({
        name: 'Bridged USDC (Kite AI)',
        version: '2',
        chainId: 2366,
        verifyingContract: USDCE,
      }),
    );
    expect(option.verifyingContractSource).toContain('asset');
    expect(option.payTo).toBe(MOCK_PAY_TO);
  });
});

describe('rule X402-001 / X402-002 / X402-003', () => {
  test('X402-001 fails on malformed base64 and reports structured errors', () => {
    const parsed = parseHttpChallenge({ header: '@@@not-base64@@@', bodyText: '' });
    const result = evaluateRaw(parsed);
    expect(statusOf(result, 'X402-001')).toBe('fail');
    expect(statusOf(result, 'X402-002')).toBe('pass');
    expect(result.byId.has('X402-003')).toBe(false);
    const evidence = result.byId.get('X402-001')!.evidence as {
      decodeErrors: Array<{ code: string }>;
    };
    expect(evidence.decodeErrors[0].code).toBe('BASE64_INVALID');
    expect(result.summary.fail).toBe(1);
  });

  test('X402-001 fails when header and body challenges disagree', () => {
    const result = evaluateForTest(v2Challenge(), {
      bodyChallenge: v2Challenge([mainnetAccept()]),
    });
    expect(statusOf(result, 'X402-001')).toBe('fail');
    const evidence = result.byId.get('X402-001')!.evidence;
    expect(evidence.headerBodyConflict).toBe(true);
    expect(evidence.headerVersion).toBe(2);
    expect(evidence.bodyVersion).toBe(2);
    expect(evidence.headerOptions).toBe(1);
    expect(evidence.bodyOptions).toBe(1);
    // The header is still the primary challenge, so field rules remain green.
    expect(statusOf(result, 'X402-005')).toBe('pass');
  });

  test('X402-001 passes when header and body carry the same challenge', () => {
    const result = evaluateForTest(v2Challenge(), { bodyChallenge: v2Challenge() });
    expect(statusOf(result, 'X402-001')).toBe('pass');
    expect(result.byId.get('X402-001')!.message).toContain('header/body 一致');
  });

  test('X402-001 fails on a malformed JSON body when no header is present', () => {
    const parsed = parseHttpChallenge({ header: null, bodyText: '{not-json' });
    const result = evaluateRaw(parsed);
    expect(statusOf(result, 'X402-001')).toBe('fail');
    expect(statusOf(result, 'X402-003')).toBeUndefined();
    const evidence = result.byId.get('X402-001')!.evidence as {
      decodeErrors: Array<{ code: string }>;
    };
    expect(evidence.decodeErrors[0].code).toBe('BODY_JSON_INVALID');
  });

  test('X402-002 fails when the unpaid request does not return 402', () => {
    const result = evaluateForTest(v2Challenge(), { status: 200 });
    expect(statusOf(result, 'X402-002')).toBe('fail');
    expect(result.byId.get('X402-002')!.evidence).toEqual({ status: 200, expected: 402 });
    expect(result.summary.fail).toBe(1);
  });

  test('X402-003 and X402-001 fail for a missing x402Version', () => {
    const result = evaluateForTest({ accepts: [v2Accept()] });
    expect(statusOf(result, 'X402-001')).toBe('fail');
    expect(statusOf(result, 'X402-003')).toBe('fail');
    expect(result.byId.get('X402-003')!.evidence.version).toBeNull();
    expect(result.findings.map((finding) => finding.id)).toEqual([
      'X402-001',
      'X402-002',
      'X402-003',
    ]);
  });

  test('X402-003 fails for unsupported versions without evaluating field rules', () => {
    const result = evaluateForTest({ x402Version: 3, accepts: [v2Accept()] });
    expect(statusOf(result, 'X402-003')).toBe('fail');
    expect(result.byId.get('X402-003')!.message).toContain('unsupported x402Version 3');
    expect(result.byId.has('X402-004')).toBe(false);
  });
});

describe('rule X402-004 version/field consistency', () => {
  test('v2 rejects maxAmountRequired and a short network name', () => {
    const result = evaluateForTest(
      v2Challenge([
        v2Accept({
          amount: undefined,
          maxAmountRequired: '1000000000000000',
          network: 'kite-testnet',
        }),
      ]),
    );
    expect(statusOf(result, 'X402-004')).toBe('fail');
    const evidence = result.byId.get('X402-004')!.evidence as {
      options: Array<Record<string, unknown>>;
    };
    expect(evidence.options[0]).toMatchObject({
      ok: false,
      hasExpectedAmountField: false,
      hasForbiddenAmountField: true,
      networkFormatOk: false,
    });
  });

  test('v2 rejects a CAIP-2 network with a leading zero or non-numeric chain id', () => {
    for (const network of ['eip155:02368', 'eip155:abc']) {
      const result = evaluateForTest(v2Challenge([v2Accept({ network })]));
      expect(statusOf(result, 'X402-004')).toBe('fail');
    }
  });

  test('v1 rejects amount and a CAIP-2 network name', () => {
    const result = evaluateForTest(
      v1Challenge([
        v1Accept({
          maxAmountRequired: undefined,
          amount: '1000000000000000',
          network: 'eip155:2368',
        }),
      ]),
      { via: 'body' },
    );
    expect(statusOf(result, 'X402-004')).toBe('fail');
    const evidence = result.byId.get('X402-004')!.evidence as {
      options: Array<Record<string, unknown>>;
    };
    expect(evidence.options[0]).toMatchObject({
      ok: false,
      hasExpectedAmountField: false,
      hasForbiddenAmountField: true,
      networkFormatOk: false,
    });
  });

  test('v2 allows both amount and maxAmountRequired only at the cost of a consistency failure', () => {
    const result = evaluateForTest(
      v2Challenge([v2Accept({ maxAmountRequired: '999' })]),
    );
    expect(statusOf(result, 'X402-004')).toBe('fail');
    expect(statusOf(result, 'X402-007')).toBe('pass');
  });
});

describe('rule X402-005 Kite network resolution', () => {
  test('fails for a non-Kite CAIP-2 chain such as Base', () => {
    const result = evaluateForTest(
      v2Challenge([v2Accept({ network: 'eip155:8453', asset: USDCE })]),
    );
    expect(statusOf(result, 'X402-005')).toBe('fail');
    expect(result.byId.get('X402-005')!.evidence.options).toEqual([
      expect.objectContaining({
        network: 'eip155:8453',
        resolvedNetwork: null,
        ok: false,
      }),
    ]);
  });

  test('fails for a v1 short name not present in configured aliases', () => {
    const result = evaluateForTest(v1Challenge([v1Accept({ network: 'base' })]), {
      via: 'body',
    });
    expect(statusOf(result, 'X402-005')).toBe('fail');
  });

  test('accepts a custom v1 alias supplied via configuration', () => {
    const config = applyConfigOverrides(DEFAULT_CONFIG, {
      v1Aliases: { 'kite-custom': 'eip155:2368' },
    });
    const result = evaluateForTest(v1Challenge([v1Accept({ network: 'kite-custom' })]), {
      via: 'body',
      config,
    });
    expect(statusOf(result, 'X402-005')).toBe('pass');
    expect(result.byId.get('X402-005')!.evidence.options).toEqual([
      expect.objectContaining({
        via: 'v1-alias',
        resolvedNetwork: 'eip155:2368',
        chainLabel: 'testnet',
      }),
    ]);
  });

  test('resolves the default testnet alias and rejects missing network', () => {
    const good = evaluateForTest(v1Challenge(), { via: 'body' });
    expect(statusOf(good, 'X402-005')).toBe('pass');
    const missing = evaluateForTest(v2Challenge([v2Accept({ network: undefined })]));
    expect(statusOf(missing, 'X402-005')).toBe('fail');
  });
});

describe('rule X402-006 asset validation', () => {
  test('fails when the asset is the other Kite network token', () => {
    const result = evaluateForTest(v2Challenge([v2Accept({ asset: USDCE })]));
    expect(statusOf(result, 'X402-006')).toBe('fail');
    const option = (
      result.byId.get('X402-006')!.evidence as { options: Array<Record<string, unknown>> }
    ).options[0];
    expect(option).toMatchObject({
      issue: 'ASSET_MISMATCH',
      matched: false,
      expectedAsset: PIEUSD,
      asset: USDCE,
    });
  });

  test('fails for a zero asset address and for an invalid address', () => {
    const zero = evaluateForTest(
      v2Challenge([v2Accept({ asset: '0x0000000000000000000000000000000000000000' })]),
    );
    expect(statusOf(zero, 'X402-006')).toBe('fail');
    expect(
      (zero.byId.get('X402-006')!.evidence as { options: Array<Record<string, unknown>> }).options[0]
        .issue,
    ).toBe('ZERO_ADDRESS');
    const invalid = evaluateForTest(v2Challenge([v2Accept({ asset: '0x1234' })]));
    expect(statusOf(invalid, 'X402-006')).toBe('fail');
    expect(
      (invalid.byId.get('X402-006')!.evidence as { options: Array<Record<string, unknown>> })
        .options[0].issue,
    ).toBe('INVALID_ADDRESS');
  });

  test('warns (does not fail) when the network is unknown but the asset is well formed', () => {
    const result = evaluateForTest(
      v2Challenge([v2Accept({ network: 'eip155:8453', asset: USDCE })]),
    );
    expect(statusOf(result, 'X402-006')).toBe('warn');
    const option = (
      result.byId.get('X402-006')!.evidence as { options: Array<Record<string, unknown>> }
    ).options[0];
    expect(option.issue).toBe('UNVERIFIABLE_NETWORK');
    expect(option.matched).toBeNull();
  });
});

describe('rule X402-007 amount validity and sanity', () => {
  test('fails for zero, negative, decimal, leading-zero, non-string, and missing amounts', () => {
    const invalidValues: unknown[] = ['0', '-1', '1.5', '01', 1000, 'abc', undefined];
    for (const amount of invalidValues) {
      const accept = v2Accept();
      if (amount === undefined) delete accept.amount;
      else accept.amount = amount;
      const result = evaluateForTest(v2Challenge([accept]));
      expect(statusOf(result, 'X402-007')).toBe('fail');
    }
  });

  test('fails when the amount exceeds uint256', () => {
    const result = evaluateForTest(v2Challenge([v2Accept({ amount: `1${'0'.repeat(80)}` })]));
    expect(statusOf(result, 'X402-007')).toBe('fail');
    const option = (
      result.byId.get('X402-007')!.evidence as { options: Array<Record<string, unknown>> }
    ).options[0];
    expect(option.issue).toBe('EXCEEDS_UINT256');
  });

  test('passes at the sanity threshold and warns above it', () => {
    const threshold = (10_000n * 10n ** 18n).toString();
    const atThreshold = evaluateForTest(v2Challenge([v2Accept({ amount: threshold })]));
    expect(statusOf(atThreshold, 'X402-007')).toBe('pass');
    const above = evaluateForTest(v2Challenge([v2Accept({ amount: '10000000000000000000001' })]));
    expect(statusOf(above, 'X402-007')).toBe('warn');
    const option = (
      above.byId.get('X402-007')!.evidence as { options: Array<Record<string, unknown>> }
    ).options[0];
    expect(option.issue).toBe('UNUSUALLY_LARGE');
    expect(option.wholeTokens).toBe('10000.000000000000000001');
    expect(above.summary.fail).toBe(0);
  });

  test('reports the canonical field name per version', () => {
    const v1 = evaluateForTest(v1Challenge(), { via: 'body' });
    expect(
      (v1.byId.get('X402-007')!.evidence as { options: Array<Record<string, unknown>> }).options[0]
        .field,
    ).toBe('maxAmountRequired');
    const v2 = evaluateForTest(v2Challenge());
    expect(
      (v2.byId.get('X402-007')!.evidence as { options: Array<Record<string, unknown>> }).options[0]
        .field,
    ).toBe('amount');
  });
});

describe('rule X402-008 payTo validation', () => {
  test('fails for zero payTo, payTo equal to asset, and malformed payTo', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ payTo: '0x0000000000000000000000000000000000000000' }, 'ZERO_ADDRESS'],
      [{ payTo: PIEUSD }, 'PAY_TO_EQUALS_ASSET'],
      [{ payTo: '0x1234' }, 'INVALID_ADDRESS'],
      [{ payTo: undefined }, 'INVALID_ADDRESS'],
    ];
    for (const [patch, issue] of cases) {
      const result = evaluateForTest(v2Challenge([v2Accept(patch)]));
      expect(statusOf(result, 'X402-008')).toBe('fail');
      const option = (
        result.byId.get('X402-008')!.evidence as { options: Array<Record<string, unknown>> }
      ).options[0];
      expect(option.issue).toBe(issue);
    }
  });

  test('accepts a valid payTo that equals asset only at the cost of rule X402-008', () => {
    const result = evaluateForTest(v2Challenge([v2Accept({ payTo: PIEUSD })]));
    expect(statusOf(result, 'X402-008')).toBe('fail');
    expect(
      (result.byId.get('X402-008')!.evidence as { options: Array<Record<string, unknown>> }).options[0]
        .equalsAsset,
    ).toBe(true);
  });
});

describe('rule X402-009 maxTimeoutSeconds', () => {
  test('accepts inclusive bounds 1 and 300', () => {
    for (const timeout of [1, 300]) {
      const result = evaluateForTest(v2Challenge([v2Accept({ maxTimeoutSeconds: timeout })]));
      expect(statusOf(result, 'X402-009')).toBe('pass');
    }
  });

  test('fails outside 1..300 and for non-integer or string values', () => {
    for (const timeout of [0, -1, 301, 60.5, '60', null, undefined]) {
      const accept = v2Accept();
      if (timeout === undefined) delete accept.maxTimeoutSeconds;
      else accept.maxTimeoutSeconds = timeout;
      const result = evaluateForTest(v2Challenge([accept]));
      expect(statusOf(result, 'X402-009')).toBe('fail');
    }
  });
});

describe('rule X402-010 and X402-011 EIP-712 domain', () => {
  test('X402-010 fails when extra or its name/version is missing or empty', () => {
    for (const extra of [undefined, null, {}, { name: '', version: '1' }, { name: 'pieUSD', version: '   ' }, { name: 'pieUSD', version: 1 }]) {
      const accept = v2Accept();
      if (extra === undefined) delete accept.extra;
      else accept.extra = extra;
      const result = evaluateForTest(v2Challenge([accept]));
      expect(statusOf(result, 'X402-010')).toBe('fail');
    }
  });

  test('X402-011 fails when extra name/version does not match the Kite token domain', () => {
    const wrongVersion = evaluateForTest(
      v2Challenge([v2Accept({ extra: { name: 'pieUSD', version: '2' } })]),
    );
    expect(statusOf(wrongVersion, 'X402-011')).toBe('fail');
    const option = (
      wrongVersion.byId.get('X402-011')!.evidence as {
        options: Array<Record<string, unknown>>;
      }
    ).options[0];
    expect(option.issue).toBe('DOMAIN_METADATA_MISMATCH');
    expect(option.domainSeparatorFromChallenge).not.toBe(option.domainSeparatorExpected);
    expect(option.expectedDomain).toEqual({
      name: 'pieUSD',
      version: '1',
      chainId: 2368,
      verifyingContract: PIEUSD,
    });

    const wrongName = evaluateForTest(
      v2Challenge([v2Accept({ extra: { name: 'USD Coin', version: '1' } })]),
    );
    expect(statusOf(wrongName, 'X402-011')).toBe('fail');
  });

  test('X402-011 fails when asset does not match the Kite chain token', () => {
    const result = evaluateForTest(v2Challenge([v2Accept({ asset: USDCE })]));
    expect(statusOf(result, 'X402-011')).toBe('fail');
    const option = (
      result.byId.get('X402-011')!.evidence as { options: Array<Record<string, unknown>> }
    ).options[0];
    expect(option.issue).toBe('ASSET_MISMATCH');
  });

  test('X402-011 warns when the network cannot be resolved', () => {
    const result = evaluateForTest(
      v2Challenge([v2Accept({ network: 'eip155:8453', asset: USDCE })]),
    );
    expect(statusOf(result, 'X402-011')).toBe('warn');
    const option = (
      result.byId.get('X402-011')!.evidence as { options: Array<Record<string, unknown>> }
    ).options[0];
    expect(option.issue).toBe('UNVERIFIABLE_NETWORK');
  });

  test('X402-011 evidence binds the separator to asset rather than payTo', () => {
    const result = evaluateForTest(v2Challenge());
    const option = (
      result.byId.get('X402-011')!.evidence as { options: Array<Record<string, unknown>> }
    ).options[0];
    expect(option.domainSeparatorExpected).toBe(
      domainSeparatorHex({ name: 'pieUSD', version: '1', chainId: 2368, verifyingContract: PIEUSD }),
    );
    expect(option.domainSeparatorExpected).not.toBe(
      domainSeparatorHex({
        name: 'pieUSD',
        version: '1',
        chainId: 2368,
        verifyingContract: MOCK_PAY_TO,
      }),
    );
    expect(option.verifyingContractIsAsset).toBe(true);
  });
});

describe('rule X402-012 multiple accepts', () => {
  test('allows options on different networks with different assets', () => {
    const result = evaluateForTest(v2Challenge([v2Accept(), mainnetAccept()]));
    expect(statusOf(result, 'X402-012')).toBe('pass');
    expect(result.byId.get('X402-012')!.evidence).toMatchObject({
      optionCount: 2,
      duplicateGroups: 0,
      conflictGroups: 0,
    });
  });

  test('warns for identical duplicate options', () => {
    const result = evaluateForTest(v2Challenge([v2Accept(), v2Accept()]));
    expect(statusOf(result, 'X402-012')).toBe('warn');
    expect(result.byId.get('X402-012')!.evidence.duplicates).toEqual([
      expect.objectContaining({ indexes: [0, 1] }),
    ]);
    expect(result.summary.fail).toBe(0);
  });

  test('fails when same scheme/network/asset options disagree on amount, payTo or extra', () => {
    const amountConflict = evaluateForTest(
      v2Challenge([v2Accept(), v2Accept({ amount: '2000000000000000' })]),
    );
    expect(statusOf(amountConflict, 'X402-012')).toBe('fail');
    expect(
      (amountConflict.byId.get('X402-012')!.evidence as { conflicts: Array<Record<string, unknown>> })
        .conflicts[0].differingFields,
    ).toEqual(['amount']);

    const payToConflict = evaluateForTest(
      v2Challenge([
        v2Accept(),
        v2Accept({ payTo: '0x1111111111111111111111111111111111111111' }),
      ]),
    );
    expect(statusOf(payToConflict, 'X402-012')).toBe('fail');

    const extraConflict = evaluateForTest(
      v2Challenge([v2Accept(), v2Accept({ extra: { name: 'pieUSD', version: '2' } })]),
    );
    expect(statusOf(extraConflict, 'X402-012')).toBe('fail');
  });
});

describe('rule X402-013 scheme', () => {
  test('fails for non-exact or missing scheme', () => {
    for (const scheme of ['upto', 'EXACT', undefined]) {
      const accept = v2Accept();
      if (scheme === undefined) delete accept.scheme;
      else accept.scheme = scheme;
      const result = evaluateForTest(v2Challenge([accept]));
      expect(statusOf(result, 'X402-013')).toBe('fail');
    }
  });

  test('honors a configured supportedSchemes list', () => {
    const config = applyConfigOverrides(DEFAULT_CONFIG, {
      supportedSchemes: ['exact', 'upto'],
    });
    const result = evaluateForTest(v2Challenge([v2Accept({ scheme: 'upto' })]), { config });
    expect(statusOf(result, 'X402-013')).toBe('pass');
  });
});

describe('rule X402-014 EIP-55 checksum hygiene', () => {
  test('warns for an invalid mixed-case address', () => {
    const badChecksum = '0xf3717C91c424BbCF7AE96E0A105253E985c616dE';
    const result = evaluateForTest(v2Challenge([v2Accept({ payTo: badChecksum })]));
    expect(statusOf(result, 'X402-008')).toBe('pass');
    expect(statusOf(result, 'X402-014')).toBe('warn');
    const evidence = result.byId.get('X402-014')!.evidence as {
      addresses: Array<Record<string, unknown>>;
    };
    expect(evidence.addresses).toContainEqual(
      expect.objectContaining({ field: 'payTo', format: 'invalid-checksum', ok: false }),
    );
  });

  test('accepts all-lowercase addresses without requiring a checksum', () => {
    const result = evaluateForTest(
      v2Challenge([v2Accept({ payTo: MOCK_PAY_TO.toLowerCase(), asset: PIEUSD.toLowerCase() })]),
    );
    expect(statusOf(result, 'X402-014')).toBe('pass');
    expect(statusOf(result, 'X402-006')).toBe('pass');
    expect(statusOf(result, 'X402-008')).toBe('pass');
  });
});

describe('rule X402-015 challenge secrets', () => {
  test('fails when credential-like keys appear anywhere in the challenge', () => {
    const result = evaluateForTest(
      v2Challenge([
        v2Accept({ extra: { name: 'pieUSD', version: '1', signature: '0xdeadbeef' } }),
      ]),
    );
    expect(statusOf(result, 'X402-015')).toBe('fail');
    const evidence = result.byId.get('X402-015')!.evidence as {
      sensitiveKeys: Array<{ path: string; key: string }>;
    };
    expect(evidence.sensitiveKeys).toEqual([
      { path: '$.accepts[0].extra.signature', key: 'signature' },
    ]);
  });

  test('fails for top-level authorization or apiKey keys', () => {
    const result = evaluateForTest({
      ...v2Challenge(),
      authorization: { from: '0x1' },
      apiKey: 'secret',
    });
    expect(statusOf(result, 'X402-015')).toBe('fail');
    const keys = (
      result.byId.get('X402-015')!.evidence as { sensitiveKeys: Array<{ key: string }> }
    ).sensitiveKeys.map((entry) => entry.key);
    expect(keys).toContain('authorization');
    expect(keys).toContain('apiKey');
  });
});

describe('rules X402-016 and X402-017 paid probes', () => {
  test('both rules are absent without a paid probe and pass with a clean mock response', () => {
    const withoutProbe = evaluateForTest(v2Challenge());
    expect(withoutProbe.byId.has('X402-016')).toBe(false);
    expect(withoutProbe.byId.has('X402-017')).toBe(false);

    const withProbe = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe(),
      responseHeaders: cleanResponseHeaders(),
    });
    expect(withProbe.findings).toHaveLength(21);
    expect(withProbe.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
    expect(statusOf(withProbe, 'X402-020')).toBe('pass');
    expect(statusOf(withProbe, 'X402-021')).toBe('pass');
    expect(withProbe.byId.get('X402-016')!.evidence).toMatchObject({
      echoDetected: false,
      echoLocations: [],
    });
    expect(withProbe.byId.get('X402-017')!.evidence).toMatchObject({
      simulated: true,
      settlementVerifiedOnChain: false,
    });
  });

  test('X402-016 fails when a credential echo is detected', () => {
    const result = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe({ echoDetected: true, echoLocations: ['body'] }),
    });
    expect(statusOf(result, 'X402-016')).toBe('fail');
    expect(result.byId.get('X402-016')!.message).toContain('body');
    expect(statusOf(result, 'X402-017')).toBe('pass');
  });

  test('X402-016 and X402-017 fail when the paid request itself fails', () => {
    const result = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe({
        status: null,
        fetchError: 'connection refused',
        paymentResponseHeaderPresent: false,
        paymentResponse: null,
      }),
    });
    expect(statusOf(result, 'X402-016')).toBe('fail');
    expect(statusOf(result, 'X402-017')).toBe('fail');
    expect(result.byId.get('X402-017')!.message).toContain('connection refused');
  });

  test('X402-017 fails for non-200, missing header, decode errors and non-object bodies', () => {
    const non200 = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe({ status: 402 }),
    });
    expect(statusOf(non200, 'X402-017')).toBe('fail');
    expect(non200.byId.get('X402-017')!.message).toContain('HTTP 402');

    const missing = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe({
        paymentResponseHeaderPresent: false,
        paymentResponse: null,
      }),
    });
    expect(statusOf(missing, 'X402-017')).toBe('fail');
    expect(missing.byId.get('X402-017')!.message).toContain('缺少 PAYMENT-RESPONSE');

    const malformed = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe({
        paymentResponseDecodeError: 'BASE64_INVALID: bad',
        paymentResponse: null,
      }),
    });
    expect(statusOf(malformed, 'X402-017')).toBe('fail');
    expect(malformed.byId.get('X402-017')!.message).toContain('BASE64_INVALID');

    const notObject = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe({ paymentResponse: ['nope'] }),
    });
    expect(statusOf(notObject, 'X402-017')).toBe('fail');
  });

  test('X402-017 fails when transaction hash, success flag or network is invalid', () => {
    const cases: Array<Record<string, unknown>> = [
      {
        success: false,
        transaction: `0x${'ab'.repeat(32)}`,
        network: 'eip155:2368',
      },
      { success: true, transaction: '0x1234', network: 'eip155:2368' },
      { success: true, transaction: `0x${'ab'.repeat(32)}`, network: null },
      { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'eip155:2366' },
    ];
    for (const paymentResponse of cases) {
      const result = evaluateForTest(v2Challenge(), {
        paidProbe: validPaidProbe({ paymentResponse }),
      });
      expect(statusOf(result, 'X402-017')).toBe('fail');
    }
  });

  test('X402-017 accepts a non-mock response but still does not claim chain verification', () => {
    const result = evaluateForTest(v2Challenge(), {
      paidProbe: validPaidProbe({
        paymentResponse: {
          success: true,
          transaction: `0x${'cd'.repeat(32)}`,
          network: 'eip155:2368',
        },
        simulationFlag: false,
      }),
    });
    expect(statusOf(result, 'X402-017')).toBe('pass');
    expect(result.byId.get('X402-017')!.message).toContain('未独立验证链上结算');
    expect(result.byId.get('X402-017')!.evidence.simulated).toBe(false);
    expect(result.byId.get('X402-017')!.evidence.settlementVerifiedOnChain).toBe(false);
  });
});

describe('summarizeFindings', () => {
  test('counts statuses and picks the worst verdict', () => {
    const findings: RuleFinding[] = [
      { id: 'A', title: 'A', status: 'pass', message: '', evidence: {} },
      { id: 'B', title: 'B', status: 'warn', message: '', evidence: {} },
    ];
    expect(summarizeFindings(findings)).toEqual({
      pass: 1,
      warn: 1,
      fail: 0,
      total: 2,
      verdict: 'warn',
    });
    findings.push({ id: 'C', title: 'C', status: 'fail', message: '', evidence: {} });
    expect(summarizeFindings(findings)).toEqual({
      pass: 1,
      warn: 1,
      fail: 1,
      total: 3,
      verdict: 'fail',
    });
    expect(summarizeFindings([])).toEqual({
      pass: 0,
      warn: 0,
      fail: 0,
      total: 0,
      verdict: 'pass',
    });
  });
});
