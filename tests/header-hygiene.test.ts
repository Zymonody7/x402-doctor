import { test, expect, describe } from 'bun:test';
import { startMockServer } from '../src/mock.ts';
import { parseHttpChallenge } from '../src/parser.ts';
import { RULE_DEFINITIONS, evaluateRules, type RuleFinding } from '../src/rules.ts';
import { buildScanSarif } from '../src/sarif.ts';
import { scanUrl, type FetchLike } from '../src/scanner.ts';
import {
  cleanResponseHeaders,
  encodeChallenge,
  evaluateForTest,
  statusOf,
  v2Challenge,
} from './helpers.ts';

function headerFinding(result: { byId: Map<string, RuleFinding> }, id: string): RuleFinding {
  const finding = result.byId.get(id);
  if (!finding) throw new Error(`missing finding ${id}`);
  return finding;
}

describe('X402-018 402 Cache-Control hygiene', () => {
  test('warns when Cache-Control is missing (null or blank) and never fails', () => {
    for (const cacheControl of [null, '', '   ']) {
      const result = evaluateForTest(v2Challenge(), {
        responseHeaders: cleanResponseHeaders({ cacheControl }),
      });
      const finding = headerFinding(result, 'X402-018');
      expect(finding.status).toBe('warn');
      expect(finding.evidence).toMatchObject({
        cacheControl,
        reason: 'MISSING_CACHE_CONTROL',
        protectiveDirectivePresent: false,
        directives: [],
      });
      expect(finding.message).toContain('Cache-Control');
      expect(result.summary.fail).toBe(0);
    }
  });

  test('warns for public, max-age=60 (shared-cacheable challenge)', () => {
    const result = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: 'public, max-age=60' }),
    });
    const finding = headerFinding(result, 'X402-018');
    expect(finding.status).toBe('warn');
    expect(finding.evidence).toMatchObject({
      cacheControl: 'public, max-age=60',
      reason: 'PUBLIC_CACHEABLE',
      hasPublic: true,
      hasMaxAge: true,
      protectiveDirectivePresent: false,
      directives: ['public', 'max-age'],
    });
    expect(result.summary).toMatchObject({ warn: 1, fail: 0 });
  });

  test('passes for no-store', () => {
    const result = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: 'no-store' }),
    });
    const finding = headerFinding(result, 'X402-018');
    expect(finding.status).toBe('pass');
    expect(finding.evidence).toMatchObject({
      cacheControl: 'no-store',
      reason: 'PROTECTED',
      hasNoStore: true,
    });
    expect(finding.message).toContain('no-store');
  });

  test('passes for private, max-age=0 and for standalone no-cache', () => {
    for (const cacheControl of ['private, max-age=0', 'no-cache']) {
      const result = evaluateForTest(v2Challenge(), {
        responseHeaders: cleanResponseHeaders({ cacheControl }),
      });
      expect(statusOf(result, 'X402-018')).toBe('pass');
      expect(headerFinding(result, 'X402-018').evidence.reason).toBe('PROTECTED');
    }
  });

  test('parses directives case-insensitively, with spaces, duplicates and quoted values', () => {
    const upper = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: '  NO-STORE  ' }),
    });
    expect(statusOf(upper, 'X402-018')).toBe('pass');
    expect(headerFinding(upper, 'X402-018').evidence).toMatchObject({
      hasNoStore: true,
      directives: ['no-store'],
    });

    const multi = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({
        cacheControl: 'Public, Max-Age=30, No-Cache="Set-Cookie", no-cache',
      }),
    });
    // public conflicts with the protective directive even when listed first.
    expect(statusOf(multi, 'X402-018')).toBe('warn');
    expect(headerFinding(multi, 'X402-018').evidence).toMatchObject({
      reason: 'PUBLIC_CONFLICT',
      hasPublic: true,
      hasNoCache: true,
      hasMaxAge: true,
    });
    expect(headerFinding(multi, 'X402-018').evidence.directives).toEqual([
      'public',
      'max-age',
      'no-cache',
      'no-cache',
    ]);

    const quotedOnly = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: 'no-cache="Set-Cookie"' }),
    });
    expect(statusOf(quotedOnly, 'X402-018')).toBe('pass');
  });

  test('warns for max-age-only, no-protective-directive and public+no-store conflict', () => {
    const maxAge = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: 'max-age=3600' }),
    });
    expect(headerFinding(maxAge, 'X402-018').status).toBe('warn');
    expect(headerFinding(maxAge, 'X402-018').evidence.reason).toBe('MAX_AGE_WITHOUT_PROTECTION');

    const sMaxAge = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: 's-maxage=120' }),
    });
    expect(headerFinding(sMaxAge, 'X402-018').status).toBe('warn');
    expect(headerFinding(sMaxAge, 'X402-018').evidence.reason).toBe('MAX_AGE_WITHOUT_PROTECTION');

    const other = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: 'no-transform, must-revalidate' }),
    });
    expect(headerFinding(other, 'X402-018').status).toBe('warn');
    expect(headerFinding(other, 'X402-018').evidence.reason).toBe('NO_PROTECTIVE_DIRECTIVE');

    const conflict = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ cacheControl: 'no-store, public' }),
    });
    expect(headerFinding(conflict, 'X402-018').status).toBe('warn');
    expect(headerFinding(conflict, 'X402-018').evidence.reason).toBe('PUBLIC_CONFLICT');
  });

  test('is not evaluated when response headers are unavailable or status is not 402', () => {
    const noHeaders = evaluateForTest(v2Challenge());
    expect(noHeaders.byId.has('X402-018')).toBe(false);

    const parsed = parseHttpChallenge({ header: encodeChallenge(v2Challenge()), bodyText: '' });
    const legacy = evaluateRules({ status: 402, challengeParse: parsed });
    expect(legacy.some((finding) => finding.id === 'X402-018')).toBe(false);

    const not402 = evaluateForTest(v2Challenge(), {
      status: 200,
      responseHeaders: cleanResponseHeaders({ cacheControl: null }),
    });
    expect(not402.byId.has('X402-018')).toBe(false);
  });
});

describe('X402-019 CORS Expose-Headers hygiene', () => {
  test('is not evaluated without Access-Control-Allow-Origin', () => {
    for (const accessControlAllowOrigin of [null, '', '   ']) {
      const result = evaluateForTest(v2Challenge(), {
        responseHeaders: cleanResponseHeaders({
          accessControlAllowOrigin,
          accessControlExposeHeaders: null,
        }),
      });
      expect(result.byId.has('X402-019')).toBe(false);
    }
  });

  test('warns when ACAO is present but Access-Control-Expose-Headers is missing or empty', () => {
    for (const accessControlExposeHeaders of [null, '', '  ']) {
      const result = evaluateForTest(v2Challenge(), {
        responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders }),
      });
      const finding = headerFinding(result, 'X402-019');
      expect(finding.status).toBe('warn');
      expect(finding.evidence).toMatchObject({
        accessControlAllowOrigin: '*',
        accessControlExposeHeaders,
        exposedHeaders: [],
        paymentRequiredExposed: false,
        reason: 'MISSING_EXPOSE_HEADERS',
      });
      expect(result.summary.fail).toBe(0);
    }
  });

  test('warns when expose headers exist but omit PAYMENT-REQUIRED', () => {
    const result = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({
        accessControlExposeHeaders: 'PAYMENT-RESPONSE, X-Trace-Id',
      }),
    });
    const finding = headerFinding(result, 'X402-019');
    expect(finding.status).toBe('warn');
    expect(finding.evidence).toMatchObject({
      accessControlExposeHeaders: 'PAYMENT-RESPONSE, X-Trace-Id',
      exposedHeaders: ['payment-response', 'x-trace-id'],
      paymentRequiredExposed: false,
      reason: 'PAYMENT_REQUIRED_NOT_EXPOSED',
    });
  });

  test('passes case-insensitively with comma-separated and spaced expose lists', () => {
    for (const accessControlExposeHeaders of [
      'payment-required',
      'PAYMENT-REQUIRED',
      'PAYMENT-RESPONSE, Payment-Required , X-Trace-Id',
    ]) {
      const result = evaluateForTest(v2Challenge(), {
        responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders }),
      });
      const finding = headerFinding(result, 'X402-019');
      expect(finding.status).toBe('pass');
      expect(finding.evidence).toMatchObject({
        accessControlExposeHeaders,
        paymentRequiredExposed: true,
        reason: 'PAYMENT_REQUIRED_EXPOSED',
      });
    }
  });

  test('treats a bare * wildcard as a warning but accepts explicit PAYMENT-REQUIRED beside *', () => {
    const wildcard = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: '*' }),
    });
    const finding = headerFinding(wildcard, 'X402-019');
    expect(finding.status).toBe('warn');
    expect(finding.evidence).toMatchObject({
      reason: 'WILDCARD_ONLY',
      wildcardPresent: true,
      wildcardAccepted: false,
      paymentRequiredExposed: false,
    });

    const explicit = evaluateForTest(v2Challenge(), {
      responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: '*, PAYMENT-REQUIRED' }),
    });
    expect(statusOf(explicit, 'X402-019')).toBe('pass');
    expect(headerFinding(explicit, 'X402-019').evidence.wildcardPresent).toBe(true);
  });

  test('is not evaluated when response headers are unavailable or status is not 402', () => {
    const noHeaders = evaluateForTest(v2Challenge());
    expect(noHeaders.byId.has('X402-019')).toBe(false);

    const not402 = evaluateForTest(v2Challenge(), {
      status: 200,
      responseHeaders: cleanResponseHeaders({
        accessControlAllowOrigin: '*',
        accessControlExposeHeaders: null,
      }),
    });
    expect(not402.byId.has('X402-019')).toBe(false);
  });
});

describe('scanUrl header plumbing and end-to-end hygiene', () => {
  test('passes clean 402 headers to rules and keeps Set-Cookie out of the report', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ error: 'payment_required' }), {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'Access-Control-Allow-Origin': 'https://payer.example',
          'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED',
          'PAYMENT-REQUIRED': encodeChallenge(v2Challenge()),
          'set-cookie': 'session=super-secret-cookie; HttpOnly',
        },
      });
    const report = await scanUrl({ url: 'http://seller.invalid/paid', fetchImpl });
    expect(report.findings.find((finding) => finding.id === 'X402-018')?.status).toBe('pass');
    expect(report.findings.find((finding) => finding.id === 'X402-019')?.status).toBe('pass');
    expect(report.findings.find((finding) => finding.id === 'X402-019')?.evidence).toMatchObject({
      accessControlAllowOrigin: 'https://payer.example',
      accessControlExposeHeaders: 'PAYMENT-REQUIRED',
      paymentRequiredExposed: true,
    });
    expect(JSON.stringify(report)).not.toContain('super-secret-cookie');
    expect(JSON.stringify(report)).not.toContain('set-cookie');
  });

  test('missing Cache-Control and Expose-Headers yield warns (not fails) for a valid challenge', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ error: 'payment_required' }), {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'PAYMENT-REQUIRED': encodeChallenge(v2Challenge()),
        },
      });
    const report = await scanUrl({ url: 'http://seller.invalid/paid', fetchImpl });
    expect(report.summary).toEqual({ pass: 15, warn: 2, fail: 0, total: 17, verdict: 'warn' });
    expect(report.findings.find((finding) => finding.id === 'X402-018')?.status).toBe('warn');
    expect(report.findings.find((finding) => finding.id === 'X402-019')?.status).toBe('warn');
    expect(report.findings.filter((finding) => finding.status === 'fail')).toEqual([]);
    expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
      'X402-016',
      'X402-017',
      'X402-020',
      'X402-021',
    ]);
  });

  test('without ACAO, X402-019 is listed in notEvaluated with a concrete reason', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ error: 'payment_required' }), {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'PAYMENT-REQUIRED': encodeChallenge(v2Challenge()),
        },
      });
    const report = await scanUrl({ url: 'http://seller.invalid/paid', fetchImpl });
    expect(report.summary).toEqual({ pass: 16, warn: 0, fail: 0, total: 16, verdict: 'pass' });
    expect(report.notEvaluated).toEqual([
      expect.objectContaining({ id: 'X402-016' }),
      expect.objectContaining({ id: 'X402-017' }),
      expect.objectContaining({ id: 'X402-019', reason: expect.stringContaining('Access-Control-Allow-Origin') }),
      expect.objectContaining({ id: 'X402-020' }),
      expect.objectContaining({ id: 'X402-021' }),
    ]);
  });

  test('non-402 responses mark both header rules as not evaluated', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response('', {
        status: 200,
        headers: { 'cache-control': 'no-store', 'Access-Control-Allow-Origin': '*' },
      });
    const report = await scanUrl({ url: 'http://seller.invalid/free', fetchImpl });
    const notEvaluated = new Map(report.notEvaluated.map((entry) => [entry.id, entry.reason]));
    expect(notEvaluated.get('X402-018')).toContain('HTTP 200');
    expect(notEvaluated.get('X402-019')).toContain('HTTP 200');
    expect(report.findings.some((finding) => finding.id === 'X402-018')).toBe(false);
    expect(report.findings.some((finding) => finding.id === 'X402-019')).toBe(false);
  });

  test('local mock: clean seller passes all 17 unpaid rules, sloppy seller warns without failing', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const clean = await scanUrl({ url: mock.sellerUrl });
      expect(clean.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      expect(clean.findings.find((finding) => finding.id === 'X402-018')?.status).toBe('pass');
      expect(clean.findings.find((finding) => finding.id === 'X402-019')?.status).toBe('pass');

      const sloppy = await scanUrl({ url: mock.sloppyUrl });
      expect(sloppy.summary).toEqual({ pass: 15, warn: 2, fail: 0, total: 17, verdict: 'warn' });
      expect(sloppy.findings.find((finding) => finding.id === 'X402-018')?.status).toBe('warn');
      expect(sloppy.findings.find((finding) => finding.id === 'X402-019')?.status).toBe('warn');
    } finally {
      mock.stop();
    }
  });
});

describe('SARIF and catalog coverage for header hygiene rules', () => {
  test('rules catalog contains 21 definitions in order with header hygiene metadata', () => {
    expect(RULE_DEFINITIONS).toHaveLength(21);
    expect(RULE_DEFINITIONS.map((definition) => definition.id)).toEqual(
      Array.from({ length: 21 }, (_, index) => `X402-${String(index + 1).padStart(3, '0')}`),
    );
    const byId = new Map(RULE_DEFINITIONS.map((definition) => [definition.id, definition]));
    expect(byId.get('X402-018')).toMatchObject({ group: 'headers', when: 'always' });
    expect(byId.get('X402-019')).toMatchObject({ group: 'headers', when: 'always' });
    expect(byId.get('X402-020')).toMatchObject({ group: 'headers', when: 'paid-probe' });
    expect(byId.get('X402-021')).toMatchObject({ group: 'headers', when: 'paid-probe' });
    for (const id of ['X402-018', 'X402-019', 'X402-020', 'X402-021']) {
      expect(byId.get(id)?.summary).toContain('not an x402 spec requirement');
    }
  });

  test('SARIF emits header hygiene warns as warning-level results with rule metadata', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const report = await scanUrl({ url: mock.sloppyUrl });
      const sarif = buildScanSarif(report);
      const run = sarif.runs[0];
      expect(run.results.map((result) => result.ruleId)).toEqual(['X402-018', 'X402-019']);
      expect(run.results.map((result) => result.level)).toEqual(['warning', 'warning']);
      expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual(['X402-018', 'X402-019']);
      expect(
        run.tool.driver.rules.map((rule) => rule.defaultConfiguration.level),
      ).toEqual(['warning', 'warning']);
      const definitions = new Map(RULE_DEFINITIONS.map((definition) => [definition.id, definition]));
      for (const rule of run.tool.driver.rules) {
        const definition = definitions.get(rule.id)!;
        expect(rule.shortDescription.text).toBe(definition.title);
        expect(rule.fullDescription.text).toBe(definition.summary);
        expect(rule.properties).toMatchObject({ group: 'headers', when: 'always' });
      }
      expect(run.results[0].properties).toMatchObject({
        status: 'warn',
        httpStatus: 402,
        evidence: expect.objectContaining({ cacheControl: 'public, max-age=60' }),
      });
    } finally {
      mock.stop();
    }
  });
});
