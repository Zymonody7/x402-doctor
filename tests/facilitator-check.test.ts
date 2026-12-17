import { test, expect, describe } from 'bun:test';
import { resolve } from 'node:path';
import { DEFAULT_CONFIG } from '../src/config.ts';
import {
  DEFAULT_FACILITATOR_URL,
  checkFacilitatorSupported,
  evaluateSupportedDocument,
  formatFacilitatorHumanReport,
  formatFacilitatorJsonReport,
  resolveSupportedUrl,
  type FacilitatorCheckReport,
} from '../src/facilitator-check.ts';

const ROOT = resolve(import.meta.dir, '..');

function liveDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kinds: [
      { x402Version: 2, scheme: 'exact', network: 'eip155:56' },
      { x402Version: 2, scheme: 'exact', network: 'eip155:8453' },
      { x402Version: 2, scheme: 'exact', network: 'eip155:2368' },
      { x402Version: 2, scheme: 'exact', network: 'eip155:2366' },
    ],
    extensions: [],
    signers: { 'eip155:*': ['0x12343e649e6b2b2b77649DFAb88f103c02F3C78b'] },
    ...overrides,
  };
}

function byId(report: { findings: Array<{ id: string; status: string }> }): Map<string, string> {
  return new Map(report.findings.map((finding) => [finding.id, finding.status]));
}

function jsonResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

describe('resolveSupportedUrl', () => {
  test('appends /supported to a base URL and preserves the /v2 prefix', () => {
    expect(resolveSupportedUrl('https://facilitator.pieverse.io/v2')).toBe(
      'https://facilitator.pieverse.io/v2/supported',
    );
    expect(resolveSupportedUrl('https://facilitator.pieverse.io/v2/')).toBe(
      'https://facilitator.pieverse.io/v2/supported',
    );
    expect(resolveSupportedUrl('http://127.0.0.1:4020')).toBe('http://127.0.0.1:4020/supported');
  });

  test('uses an existing /supported URL as-is and strips query/hash', () => {
    expect(resolveSupportedUrl('https://facilitator.example/v2/supported')).toBe(
      'https://facilitator.example/v2/supported',
    );
    expect(resolveSupportedUrl('https://facilitator.example/v2/supported?x=1#frag')).toBe(
      'https://facilitator.example/v2/supported',
    );
  });

  test('rejects invalid or non-http(s) URLs', () => {
    expect(() => resolveSupportedUrl('not a url')).toThrow(/invalid facilitator URL/);
    expect(() => resolveSupportedUrl('file:///etc/passwd')).toThrow(/http or https/);
    expect(() => resolveSupportedUrl('ftp://facilitator.example')).toThrow(/http or https/);
  });

  test('default facilitator constant is the documented Pieverse v2 base', () => {
    expect(DEFAULT_FACILITATOR_URL).toBe('https://facilitator.pieverse.io/v2');
  });
});

describe('evaluateSupportedDocument (pure)', () => {
  test('passes when both Kite networks are advertised as x402 v2 exact', () => {
    const result = evaluateSupportedDocument(liveDocument(), DEFAULT_CONFIG, { httpStatus: 200 });
    expect(result.findings.map((finding) => finding.id)).toEqual([
      'FAC-001',
      'FAC-002',
      'FAC-003',
      'FAC-004',
      'FAC-005',
      'FAC-006',
      'FAC-007',
    ]);
    expect(result.findings.every((finding) => finding.status === 'pass')).toBe(true);
    expect(result.notEvaluated).toEqual([]);
    expect(result.supported?.kindCount).toBe(4);
    expect(result.supported?.kiteKinds).toEqual([
      { network: 'eip155:2368', x402Version: 2, scheme: 'exact' },
      { network: 'eip155:2366', x402Version: 2, scheme: 'exact' },
    ]);
    expect(result.supported?.signerKeys).toEqual(['eip155:*']);
  });

  test('fails FAC-005 when testnet eip155:2368 is missing', () => {
    const doc = liveDocument({
      kinds: [
        { x402Version: 2, scheme: 'exact', network: 'eip155:8453' },
        { x402Version: 2, scheme: 'exact', network: 'eip155:2366' },
      ],
    });
    const statuses = byId(evaluateSupportedDocument(doc, DEFAULT_CONFIG, { httpStatus: 200 }));
    expect(statuses.get('FAC-004')).toBe('pass');
    expect(statuses.get('FAC-005')).toBe('fail');
    expect(statuses.get('FAC-006')).toBe('pass');
  });

  test('fails FAC-004 when mainnet eip155:2366 is missing', () => {
    const doc = liveDocument({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:2368' }],
    });
    const statuses = byId(evaluateSupportedDocument(doc, DEFAULT_CONFIG, { httpStatus: 200 }));
    expect(statuses.get('FAC-004')).toBe('fail');
    expect(statuses.get('FAC-005')).toBe('pass');
  });

  test('fails FAC-004 when the Kite mainnet entry uses x402Version 1 or a wrong scheme', () => {
    for (const badKind of [
      { x402Version: 1, scheme: 'exact', network: 'eip155:2366' },
      { x402Version: 2, scheme: 'upto', network: 'eip155:2366' },
    ]) {
      const doc = liveDocument({
        kinds: [
          { x402Version: 2, scheme: 'exact', network: 'eip155:2368' },
          badKind,
        ],
      });
      const result = evaluateSupportedDocument(doc, DEFAULT_CONFIG, { httpStatus: 200 });
      const statuses = byId(result);
      expect(statuses.get('FAC-004')).toBe('fail');
      expect(statuses.get('FAC-005')).toBe('pass');
      expect(statuses.get('FAC-006')).toBe('fail');
    }
  });

  test('fails FAC-003 on missing, empty or malformed kinds', () => {
    const cases: unknown[] = [
      undefined,
      'not-an-array',
      [],
      [{ x402Version: '2', scheme: 'exact', network: 'eip155:2366' }],
      [{ x402Version: 2, scheme: '', network: 'eip155:2366' }],
      [{ x402Version: 2, scheme: 'exact' }],
      ['eip155:2366'],
    ];
    for (const kinds of cases) {
      const document: Record<string, unknown> = { extensions: [], signers: {} };
      if (kinds !== undefined) document.kinds = kinds;
      const result = evaluateSupportedDocument(document, DEFAULT_CONFIG, { httpStatus: 200 });
      const statuses = byId(result);
      expect(statuses.get('FAC-003')).toBe('fail');
      expect(statuses.get('FAC-004')).toBeUndefined();
      expect(result.notEvaluated.map((item) => item.id)).toEqual(['FAC-004', 'FAC-005', 'FAC-006']);
    }
  });

  test('FAC-002 fails and downstream Kite checks are not evaluated when document is null', () => {
    const result = evaluateSupportedDocument(null, DEFAULT_CONFIG, { httpStatus: 200 });
    const statuses = byId(result);
    expect(statuses.get('FAC-001')).toBe('fail');
    expect(statuses.get('FAC-002')).toBe('fail');
    expect(statuses.get('FAC-003')).toBe('fail');
    expect(result.notEvaluated.map((item) => item.id)).toContain('FAC-007');
    expect(result.supported).toBeNull();
  });

  test('FAC-007 is a warning (not failure) when signers are absent or do not cover eip155', () => {
    const noSigners = liveDocument();
    delete noSigners.signers;
    const a = evaluateSupportedDocument(noSigners, DEFAULT_CONFIG, { httpStatus: 200 });
    expect(byId(a).get('FAC-007')).toBe('warn');
    expect(byId(a).get('FAC-001')).toBe('pass');

    const solanaOnly = liveDocument({ signers: { 'solana:*': ['abc'] } });
    const b = evaluateSupportedDocument(solanaOnly, DEFAULT_CONFIG, { httpStatus: 200 });
    expect(byId(b).get('FAC-007')).toBe('warn');

    const exactKite = liveDocument({ signers: { 'eip155:2366': ['0xabc'] } });
    const c = evaluateSupportedDocument(exactKite, DEFAULT_CONFIG, { httpStatus: 200 });
    expect(byId(c).get('FAC-007')).toBe('pass');
  });

  test('configured schemes are respected by FAC-004/FAC-005/FAC-006', () => {
    const doc = liveDocument({
      kinds: [{ x402Version: 2, scheme: 'upto', network: 'eip155:2366' }],
    });
    const config = { ...DEFAULT_CONFIG, supportedSchemes: ['upto'] };
    const statuses = byId(evaluateSupportedDocument(doc, config, { httpStatus: 200 }));
    expect(statuses.get('FAC-004')).toBe('pass');
    expect(statuses.get('FAC-005')).toBe('fail');
    expect(statuses.get('FAC-006')).toBe('pass');
  });
});

describe('checkFacilitatorSupported (injected fetch)', () => {
  test('uses the resolved /supported URL with a single GET and no credentials', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const report = await checkFacilitatorSupported({
      url: 'https://facilitator.example/v2',
      fetchImpl: async (input, init) => {
        calls.push({ input, init });
        return jsonResponse(liveDocument());
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe('https://facilitator.example/v2/supported');
    expect(calls[0].init?.method).toBe('GET');
    expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0, total: 7, verdict: 'pass' });
    expect(report.scope).toEqual({
      liveReadOnly: true,
      mutationsPerformed: false,
      onChainSettlementVerified: false,
    });
    expect(report.http.status).toBe(200);
  });

  test('non-200, non-JSON and non-object responses fail without throwing', async () => {
    const cases: Array<{ response: Response; expectFailIds: string[] }> = [
      { response: jsonResponse({ error: 'nope' }, 503), expectFailIds: ['FAC-001', 'FAC-002'] },
      { response: jsonResponse('<html><body>hi</body></html>', 200, 'text/html'), expectFailIds: ['FAC-002', 'FAC-003'] },
      { response: jsonResponse('["array"]', 200), expectFailIds: ['FAC-002', 'FAC-003'] },
      { response: jsonResponse('{bad json', 200), expectFailIds: ['FAC-002', 'FAC-003'] },
    ];
    for (const item of cases) {
      const report = await checkFacilitatorSupported({
        url: 'https://facilitator.example/v2',
        fetchImpl: async () => item.response,
      });
      const statuses = byId(report);
      for (const id of item.expectFailIds) expect(statuses.get(id)).toBe('fail');
      expect(report.summary.verdict).toBe('fail');
    }
  });

  test('truncated bodies are treated as unparseable JSON', async () => {
    const report = await checkFacilitatorSupported({
      url: 'https://facilitator.example/v2',
      maxBodyBytes: 10,
      fetchImpl: async () => jsonResponse(liveDocument()),
    });
    expect(report.http.bodyTruncated).toBe(true);
    expect(byId(report).get('FAC-002')).toBe('fail');
  });

  test('network failures surface as DoctorOperationalError FETCH_FAILED', async () => {
    await expect(
      checkFacilitatorSupported({
        url: 'https://facilitator.example/v2',
        fetchImpl: async () => {
          throw new TypeError('connection refused');
        },
      }),
    ).rejects.toMatchObject({ name: 'DoctorOperationalError', code: 'FETCH_FAILED' });
  });

  test('timeout aborts the request and surfaces FETCH_FAILED', async () => {
    const reportPromise = checkFacilitatorSupported({
      url: 'https://facilitator.example/v2',
      timeoutMs: 25,
      fetchImpl: async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortError = new Error('aborted');
            abortError.name = 'AbortError';
            reject(abortError);
          });
        }),
    });
    await expect(reportPromise).rejects.toMatchObject({
      name: 'DoctorOperationalError',
      code: 'FETCH_FAILED',
    });
  });

  test('invalid options and invalid URLs never hit fetch', async () => {
    let called = false;
    const fetchImpl = async (): Promise<Response> => {
      called = true;
      return jsonResponse(liveDocument());
    };
    await expect(
      checkFacilitatorSupported({ url: 'https://facilitator.example/v2', timeoutMs: 0, fetchImpl }),
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(checkFacilitatorSupported({ url: '::bad::', fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
    expect(called).toBe(false);
  });
});

describe('facilitator report formatting', () => {
  test('human and JSON formatters include the key fields and scope disclaimer', async () => {
    const report: FacilitatorCheckReport = await checkFacilitatorSupported({
      url: 'https://facilitator.example/v2',
      fetchImpl: async () => jsonResponse(liveDocument()),
    });
    const human = formatFacilitatorHumanReport(report);
    expect(human).toContain('Kite facilitator /supported 只读检查');
    expect(human).toContain('GET https://facilitator.example/v2/supported');
    expect(human).toContain('PASS — 7 pass / 0 warn / 0 fail');
    expect(human).toContain('不签名/广播交易');
    expect(human).toContain('[PASS] FAC-004');
    const parsed = JSON.parse(formatFacilitatorJsonReport(report));
    expect(parsed.reportVersion).toBe(1);
    expect(parsed.summary.verdict).toBe('pass');
    expect(parsed.scope.liveReadOnly).toBe(true);
  });
});

async function runCli(args: string[], timeoutMs = 10_000): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn([process.execPath, 'src/cli.ts', ...args], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
    ([stdout, stderr, exitCode]) => {
      clearTimeout(timer);
      return { stdout, stderr, exitCode };
    },
  );
}

describe('CLI facilitator command (local server only)', () => {
  test('exits 0 on a compliant local /supported endpoint in human and JSON formats', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/v2/supported') return jsonResponse(liveDocument());
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}/v2`;
      const human = await runCli(['facilitator', '--url', base]);
      expect(human.exitCode).toBe(0);
      expect(human.stdout).toContain('PASS — 7 pass / 0 warn / 0 fail');
      expect(human.stdout).toContain(`${base}/supported`);

      const json = await runCli(['facilitator', '--url', base, '--format', 'json']);
      expect(json.exitCode).toBe(0);
      const report = JSON.parse(json.stdout);
      expect(report.summary.verdict).toBe('pass');
      expect(report.target.supportedUrl).toBe(`${base}/supported`);
    } finally {
      server.stop(true);
    }
  });

  test('exits 1 when Kite networks are missing, and 2 on usage or transport errors', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/v2/supported') {
          return jsonResponse({
            kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
            extensions: [],
          });
        }
        if (url.pathname === '/error/supported') return jsonResponse({ error: 'down' }, 500);
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const missing = await runCli(['facilitator', '--url', `${base}/v2`, '--format', 'json']);
      expect(missing.exitCode).toBe(1);
      const report = JSON.parse(missing.stdout);
      expect(report.summary.verdict).toBe('fail');
      expect(report.findings.find((f: any) => f.id === 'FAC-004').status).toBe('fail');
      expect(report.findings.find((f: any) => f.id === 'FAC-005').status).toBe('fail');

      const httpError = await runCli(['facilitator', '--url', `${base}/error`]);
      expect(httpError.exitCode).toBe(1);
      expect(httpError.stdout).toContain('FAC-001');

      const usage = await runCli(['facilitator', '--bogus']);
      expect(usage.exitCode).toBe(2);
      const positional = await runCli(['facilitator', 'extra']);
      expect(positional.exitCode).toBe(2);
      const badFormat = await runCli(['facilitator', '--format', 'xml']);
      expect(badFormat.exitCode).toBe(2);
      const badUrl = await runCli(['facilitator', '--url', '::bad::']);
      expect(badUrl.exitCode).toBe(2);
      expect(badUrl.stderr).toContain('INVALID_URL');

      const unreachable = await runCli([
        'facilitator',
        '--url',
        'http://127.0.0.1:1',
        '--timeout',
        '500',
        '--format',
        'json',
      ]);
      expect(unreachable.exitCode).toBe(2);
      expect(JSON.parse(unreachable.stdout).error.code).toBe('FETCH_FAILED');
    } finally {
      server.stop(true);
    }
  });

  test('help lists the facilitator command and its checks', async () => {
    const help = await runCli(['facilitator', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('FAC-001');
    expect(help.stdout).toContain('FAC-007');
    expect(help.stdout).toContain('never calls /verify or /settle');
    const top = await runCli(['--help']);
    expect(top.stdout).toContain('x402-doctor facilitator [--url <url>]');
  });
});
