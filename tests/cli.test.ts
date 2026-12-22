import { test, expect, describe } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMockServer, type MockServer } from '../src/mock.ts';
import { generatePayment } from '../src/payment.ts';
import { v2Accept, v2Challenge, encodeChallenge } from './helpers.ts';

const ROOT = resolve(import.meta.dir, '..');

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

async function withMock<T>(fn: (mock: MockServer) => Promise<T>): Promise<T> {
  const mock = startMockServer({ port: 0 });
  try {
    return await fn(mock);
  } finally {
    mock.stop();
  }
}

function firstJson<T = any>(text: string): T {
  return JSON.parse(text) as T;
}

describe('CLI metadata and usage', () => {
  test('--version and --help exit 0 with the expected text', async () => {
    const version = await runCli(['--version']);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.trim()).toBe('x402-doctor 0.1.0');
    expect(version.stderr).toBe('');

    const help = await runCli(['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('USAGE');
    expect(help.stdout).toContain('x402-doctor scan <url>');
    expect(help.stdout).toContain('LOCAL MOCK ONLY');
  });

  test('missing or unknown commands exit 2 and explain usage on stderr', async () => {
    const none = await runCli([]);
    expect(none.exitCode).toBe(2);
    expect(none.stderr).toContain('USAGE');
    const unknown = await runCli(['frobnicate']);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain('unknown command "frobnicate"');
  });

  test('bad scan options exit 2 during argument parsing', async () => {
    const cases: string[][] = [
      ['scan'],
      ['scan', 'http://seller.invalid', '--format', 'xml'],
      ['scan', 'http://seller.invalid', '--timeout', '0'],
      ['scan', 'http://seller.invalid', '--timeout', 'abc'],
      ['scan', 'http://seller.invalid', '--bogus'],
      ['scan', 'http://seller.invalid', 'extra-positional'],
    ];
    for (const args of cases) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('error:');
    }
  });

  test('rules --format json lists all 21 stable rule ids', async () => {
    const result = await runCli(['rules', '--format', 'json']);
    expect(result.exitCode).toBe(0);
    const parsed = firstJson(result.stdout);
    expect(parsed.rules).toHaveLength(21);
    const ids: string[] = parsed.rules.map((rule: { id: string }) => rule.id);
    expect(ids).toEqual([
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
      'X402-016',
      'X402-017',
      'X402-018',
      'X402-019',
      'X402-020',
      'X402-021',
    ]);
    expect(new Set(ids).size).toBe(21);
    const human = await runCli(['rules']);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain('stable rule catalog (21 rules)');
  });
});

describe('CLI scan', () => {
  test('clean seller JSON scan exits 0 with 17 pass and no paid probe', async () => {
    await withMock(async (mock) => {
      const result = await runCli(['scan', mock.sellerUrl, '--format', 'json']);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      const report = firstJson(result.stdout);
      expect(report.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      expect(report.paidProbe).toBeNull();
      expect(report.target.url).toBe(mock.sellerUrl);
      expect(report.findings.find((finding: any) => finding.id === 'X402-018').status).toBe('pass');
      expect(report.findings.find((finding: any) => finding.id === 'X402-019').status).toBe('pass');
    });
  });

  test('human scan output includes target, verdict, rule rows and scope disclaimer', async () => {
    await withMock(async (mock) => {
      const result = await runCli(['scan', mock.sellerUrl]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('x402-doctor v0.1.0 — x402 Kite 卖方一致性报告');
      expect(result.stdout).toContain(`目标      : GET ${mock.sellerUrl}`);
      expect(result.stdout).toContain('结论      : PASS — 17 pass / 0 warn / 0 fail');
      expect(result.stdout).toContain('[PASS] X402-001');
      expect(result.stdout).toContain('[PASS] X402-018');
      expect(result.stdout).toContain('[PASS] X402-019');
      expect(result.stdout).toContain('证据:');
      expect(result.stdout).toContain('仅离线协议/结构检查；不广播交易，也不证明链上结算。');
      expect(result.stdout).toContain('未评估    : X402-016');
    });
  });

  test('clean seller with --generate-payment exits 0 and reports simulated mock settlement', async () => {
    await withMock(async (mock) => {
      const result = await runCli([
        'scan',
        mock.sellerUrl,
        '--generate-payment',
        '--format',
        'json',
      ]);
      expect(result.exitCode).toBe(0);
      const report = firstJson(result.stdout);
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.scope).toEqual({
        offlineChecksOnly: true,
        onChainSettlementVerified: false,
        mockSettlementObserved: true,
      });
      expect(report.paidProbe.paymentResponseSummary).toMatchObject({
        success: true,
        simulated: true,
        mock: true,
      });
    });
  });

  test('leaky seller with --generate-payment exits 1 and human output shows the echo failure', async () => {
    await withMock(async (mock) => {
      const human = await runCli(['scan', mock.leakyUrl, '--generate-payment']);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain('结论      : FAIL — 18 pass / 0 warn / 1 fail');
      expect(human.stdout).toContain('[FAIL] X402-016');
      expect(human.stdout).toContain('凭证回显: 检测到（body）');
      expect(human.stdout).toContain('PAYMENT-RESPONSE 标有 mock/simulated');

      const json = await runCli(['scan', mock.leakyUrl, '--generate-payment', '--format', 'json']);
      expect(json.exitCode).toBe(1);
      const report = firstJson(json.stdout);
      expect(report.findings.find((finding: any) => finding.id === 'X402-016').status).toBe('fail');
      expect(report.paidProbe.echoLocations).toEqual(['body']);
    });
  });

  test('broken seller exits 1 and the report lists the failed rules', async () => {
    await withMock(async (mock) => {
      const result = await runCli(['scan', mock.brokenUrl]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('结论      : FAIL — 8 pass / 1 warn / 7 fail');
      expect(result.stdout).toContain('[FAIL] X402-004');
      expect(result.stdout).toContain('[WARN] X402-011');
    });
  });

  test('replays a supplied --payment header and exits 0 for the clean mock seller', async () => {
    await withMock(async (mock) => {
      const generated = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
        nonce: `0x${'88'.repeat(32)}`,
      });
      const result = await runCli([
        'scan',
        mock.sellerUrl,
        '--payment',
        generated.base64,
        '--format',
        'json',
      ]);
      expect(result.exitCode).toBe(0);
      const report = firstJson(result.stdout);
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.paidProbe.mode).toBe('supplied-header');
    });
  });

  test('--fail-on-warn turns a warning-only report into exit 1', async () => {
    const warnChallenge = v2Challenge([
      v2Accept({
        // 20,000 pieUSD exceeds the 10,000 whole-token sanity threshold.
        amount: '20000000000000000000000',
      }),
    ]);
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Response(JSON.stringify({ error: 'payment required' }), {
          status: 402,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'PAYMENT-REQUIRED': encodeChallenge(warnChallenge),
          },
        });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}/v1/warn`;
      const normal = await runCli(['scan', url, '--format', 'json']);
      expect(normal.exitCode).toBe(0);
      const report = firstJson(normal.stdout);
      expect(report.summary).toEqual({ pass: 15, warn: 1, fail: 0, total: 16, verdict: 'warn' });

      const strict = await runCli(['scan', url, '--format', 'json', '--fail-on-warn']);
      expect(strict.exitCode).toBe(1);
      expect(firstJson(strict.stdout).summary.verdict).toBe('warn');
    } finally {
      server.stop(true);
    }
  });

  test('sloppy mock seller: header hygiene warns exit 0 normally and 1 with --fail-on-warn', async () => {
    await withMock(async (mock) => {
      const normal = await runCli(['scan', mock.sloppyUrl, '--format', 'json']);
      expect(normal.exitCode).toBe(0);
      const report = firstJson(normal.stdout);
      expect(report.summary).toEqual({ pass: 15, warn: 2, fail: 0, total: 17, verdict: 'warn' });
      expect(report.findings.find((finding: any) => finding.id === 'X402-018').status).toBe('warn');
      expect(report.findings.find((finding: any) => finding.id === 'X402-019').status).toBe('warn');

      const strict = await runCli(['scan', mock.sloppyUrl, '--format', 'json', '--fail-on-warn']);
      expect(strict.exitCode).toBe(1);
      expect(firstJson(strict.stdout).summary.verdict).toBe('warn');
    });
  });
});

describe('CLI operational errors', () => {
  test('connection failure with --format json exits 2 with a structured error', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('ok'),
    });
    const port = server.port;
    server.stop(true);
    const result = await runCli([
      'scan',
      `http://127.0.0.1:${port}/v1/weather`,
      '--format',
      'json',
      '--timeout',
      '2000',
    ]);
    expect(result.exitCode).toBe(2);
    const error = firstJson(result.stdout).error;
    expect(error.code).toBe('FETCH_FAILED');
    expect(error.message).toContain(`127.0.0.1:${port}`);
  });

  test('invalid URL and mutually exclusive payment flags exit 2', async () => {
    const badUrl = await runCli(['scan', 'ftp://example.com/x', '--format', 'json']);
    expect(badUrl.exitCode).toBe(2);
    expect(firstJson(badUrl.stdout).error.code).toBe('INVALID_URL');

    const conflict = await runCli([
      'scan',
      'http://seller.invalid',
      '--payment',
      'abc',
      '--generate-payment',
    ]);
    expect(conflict.exitCode).toBe(2);
    expect(conflict.stderr).toContain('INVALID_OPTIONS');
  });

  test('invalid --config JSON exits 2 with CONFIG_INVALID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x402-doctor-cli-'));
    try {
      const configPath = join(dir, 'config.json');
      writeFileSync(configPath, '{"unknownKey": true}', 'utf8');
      const result = await runCli([
        'scan',
        'http://seller.invalid',
        '--config',
        configPath,
        '--format',
        'json',
      ]);
      expect(result.exitCode).toBe(2);
      expect(firstJson(result.stdout).error.code).toBe('CONFIG_INVALID');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI check-manifest', () => {
  test('valid manifest exits 0 in human and JSON formats', async () => {
    const human = await runCli(['check-manifest', 'examples/service.yaml']);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain('结论      : PASS — 0 error(s) / 0 warning(s)');
    expect(human.stdout).toContain('name      : mock-weather');

    const json = await runCli(['check-manifest', 'examples/service.yaml', '--format', 'json']);
    expect(json.exitCode).toBe(0);
    const parsed = firstJson(json.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      name: 'mock-weather',
      status: 'testnet',
      network: 'eip155:2368',
      errors: [],
    });
  });

  test('invalid manifest exits 1 and lists errors in both formats', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x402-doctor-cli-'));
    try {
      const manifestPath = join(dir, 'broken.yaml');
      writeFileSync(
        manifestPath,
        'schema: 1\nname: bad name\nstatus: live\nnetwork: eip155:2368\npay_to: "0x1234"\n',
        'utf8',
      );
      const human = await runCli(['check-manifest', manifestPath]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain('结论      : FAIL');
      expect(human.stdout).toContain('[MF-VALUE] $.name');

      const json = await runCli(['check-manifest', manifestPath, '--format', 'json']);
      expect(json.exitCode).toBe(1);
      const parsed = firstJson(json.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.errors.length).toBeGreaterThan(3);
      expect(parsed.errors.map((entry: any) => entry.path)).toContain('$.base_url');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('missing manifest file exits 2 with a structured FILE_READ_FAILED error in JSON mode', async () => {
    const result = await runCli([
      'check-manifest',
      '/definitely/not/here/service.yaml',
      '--format',
      'json',
    ]);
    expect(result.exitCode).toBe(2);
    expect(firstJson(result.stdout).error.code).toBe('FILE_READ_FAILED');
  });
});

describe('CLI mock server', () => {
  test('starts a localhost mock, prints endpoints, serves /healthz and a 402 challenge, and stops on SIGTERM', async () => {
    const proc = Bun.spawn([process.execPath, 'src/cli.ts', 'mock', '--port', '0'], {
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let output = '';
    let baseUrl: string | null = null;
    const deadline = Date.now() + 8000;
    try {
      while (Date.now() < deadline) {
        const read = await Promise.race([
          reader.read(),
          new Promise<{ done: boolean; value?: Uint8Array }>((resolveTimeout) =>
            setTimeout(() => resolveTimeout({ done: false, value: undefined }), 250),
          ),
        ]);
        if (read.value) output += decoder.decode(read.value, { stream: true });
        const match = output.match(/Base URL\s*:\s*(http:\/\/127\.0\.0\.1:\d+)/);
        if (match) {
          baseUrl = match[1];
          break;
        }
        if (read.done) break;
      }
      expect(baseUrl).not.toBeNull();
      expect(output).toContain('LOCAL MOCK ONLY');
      expect(output).toContain('Settlement      : simulated only');
      expect(output).toContain('Seller (v1)');
      expect(output).toContain(`${baseUrl}/v1/weather-v1`);

      const health = await fetch(`${baseUrl}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok', mock: true });

      const seller = await fetch(`${baseUrl}/v1/weather`);
      expect(seller.status).toBe(402);
      expect(seller.headers.get('payment-required')).not.toBeNull();

      const v1Seller = await fetch(`${baseUrl}/v1/weather-v1`);
      expect(v1Seller.status).toBe(402);
      expect(v1Seller.headers.get('payment-required')).toBeNull();
      expect(await v1Seller.json()).toMatchObject({ x402Version: 1 });
    } finally {
      proc.kill('SIGTERM');
      try {
        await reader.cancel();
      } catch {
        // stream may already be closed when the process exits
      }
    }
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
  }, 15_000);
});
