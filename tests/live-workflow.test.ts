import { test, expect, describe } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const WORKFLOW_PATH = join(ROOT, '.github/workflows/x402-doctor.yml');
const SCRIPT_PATH = join(ROOT, 'scripts/live-readonly.sh');
const readWorkflowText = () => readFileSync(WORKFLOW_PATH, 'utf8');
const loadWorkflow = () => Bun.YAML.parse(readWorkflowText()) as any;

// Lightweight static checks only: the real live-readonly job runs the three
// read-only commands against facilitator.pieverse.io and the Kite RPC hosts on
// a GitHub-hosted runner (manual workflow_dispatch with live=true). `bun test`
// never touches the network; the script behavior below is exercised with a fake
// `bun` binary that records invocations and returns configured exit codes.
describe('workflow: opt-in live-readonly job (static, offline)', () => {
  test('workflow parses and declares tests/binary/docker/scan plus live-readonly; no schedule trigger', () => {
    const workflow = loadWorkflow();
    expect(workflow.name).toBe('x402-doctor');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs)).toEqual(['tests', 'binary', 'docker', 'scan', 'live-readonly']);
    expect(Object.keys(workflow.on)).toEqual(['push', 'pull_request', 'workflow_dispatch']);
    expect(workflow.on.schedule).toBeUndefined();
  });

  test('workflow_dispatch inputs: live is boolean default false, url is optional, format is a choice', () => {
    const inputs = loadWorkflow().on.workflow_dispatch.inputs;
    expect(inputs.live.type).toBe('boolean');
    expect(inputs.live.default).toBe(false);
    expect(inputs.live.required).toBe(false);
    expect(inputs.live.description).toContain('read-only');
    expect(inputs.url.required).toBe(false);
    expect(inputs.url.default).toBe('');
    expect(inputs.url.type).toBe('string');
    expect(inputs.format.required).toBe(false);
    expect(inputs.format.default).toBe('human');
    expect(inputs.format.options).toEqual(['human', 'json']);
  });

  test('live-readonly runs only for workflow_dispatch && inputs.live == true', () => {
    const job = loadWorkflow().jobs['live-readonly'];
    const cond = String(job.if);
    expect(cond).toContain("github.event_name == 'workflow_dispatch'");
    expect(cond).toContain('inputs.live == true');
    expect(cond).not.toContain('||');
    expect(job['runs-on']).toBe('ubuntu-latest');
  });

  test('scan requires a non-empty url on workflow_dispatch; push/PR jobs stay offline-only', () => {
    const workflow = loadWorkflow();
    const scanIf = String(workflow.jobs.scan.if);
    expect(scanIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(scanIf).toContain("inputs.url != ''");
    expect(workflow.jobs.scan.steps[1]).toEqual(expect.objectContaining({ uses: './' }));
    for (const jobName of ['tests', 'binary', 'docker']) {
      expect(workflow.jobs[jobName].if).toBeUndefined();
      const runs = workflow.jobs[jobName].steps
        .map((step: any) => `${step.run ?? ''}\n${JSON.stringify(step.with ?? {})}`)
        .join('\n');
      // These jobs run on every push/PR and must not invoke the live checks.
      expect(runs).not.toContain('live-readonly');
      expect(runs).not.toContain('facilitator');
      expect(runs).not.toContain('chain-check');
      expect(runs).not.toContain('https://');
    }
  });

  test('live-readonly steps: checkout, bun 1.4.5, read-only script, upload-artifact with if: always()', () => {
    const workflow = loadWorkflow();
    const job = workflow.jobs['live-readonly'];
    const steps = job.steps as Array<Record<string, any>>;
    expect(steps[0]).toEqual(expect.objectContaining({ uses: 'actions/checkout@v4' }));
    const setupBun = steps.find((step) => step.uses === 'oven-sh/setup-bun@v2');
    expect(setupBun).toBeDefined();
    expect(setupBun!.with['bun-version']).toBe('1.4.5');
    const liveStep = steps.find(
      (step) => typeof step.run === 'string' && step.run.includes('scripts/live-readonly.sh'),
    );
    expect(liveStep).toBeDefined();
    expect(liveStep!.run).toBe('bash scripts/live-readonly.sh live-reports');
    expect(liveStep!.if).toBeUndefined();
    expect(liveStep!['continue-on-error']).toBeUndefined();
    const upload = steps.find((step) => step.uses === 'actions/upload-artifact@v4');
    expect(upload).toBeDefined();
    expect(upload!.if).toBe('always()');
    expect(upload!.with.name).toBe('live-readonly-reports');
    expect(upload!.with.path).toBe('live-reports/');
    // Nothing in the job may mask a failing live check or send payments.
    const text = readWorkflowText();
    const jobSection = text.slice(text.indexOf('  live-readonly:'));
    expect(jobSection).not.toContain('|| true');
    expect(jobSection).not.toContain('continue-on-error');
    expect(jobSection).not.toContain('--generate-payment');
    expect(jobSection).not.toContain('--payment');
    expect(jobSection).not.toContain('/settle');
    expect(jobSection).not.toContain('/verify');
  });
});

describe('scripts/live-readonly.sh (offline, fake bun)', () => {
  const script = readFileSync(SCRIPT_PATH, 'utf8');

  test('script is executable, strict, runs the three read-only commands with --format json --out, and has no write/payment commands', () => {
    const stat = statSync(SCRIPT_PATH);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o111).not.toBe(0);
    expect(script.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('run_check facilitator facilitator');
    expect(script).toContain('run_check chain-check-testnet chain-check --network testnet');
    expect(script).toContain('run_check chain-check-mainnet chain-check --network mainnet');
    expect(script).toContain('--format json --out "$report_file"');
    expect(script).toContain('OUT_DIR="${1:-$ROOT/live-reports}"');
    expect(script).toContain('facilitator.json');
    expect(script).toContain('chain-check-testnet.json');
    expect(script).toContain('chain-check-mainnet.json');
    expect(script).toContain('exit 1');
    const codeLines = script
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    for (const forbidden of [
      '|| true',
      '--generate-payment',
      '--payment',
      '/settle',
      '/verify',
      'transferWithAuthorization',
      'eth_sendRawTransaction',
      'PRIVATE_KEY',
    ]) {
      expect(codeLines).not.toContain(forbidden);
    }
  });

  test('bash -n passes and --help prints usage without invoking bun', () => {
    const syntax = Bun.spawnSync(['bash', '-n', SCRIPT_PATH], { cwd: ROOT });
    expect(syntax.exitCode).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), 'x402-live-help-'));
    try {
      const log = join(dir, 'calls.log');
      const help = Bun.spawnSync(['bash', SCRIPT_PATH, '--help'], {
        cwd: ROOT,
        env: { ...process.env, BUN: join(dir, 'missing-bun'), FAKE_BUN_LOG: log },
      });
      expect(help.exitCode).toBe(0);
      expect(help.stdout.toString()).toContain('Usage: bash scripts/live-readonly.sh [out-dir]');
      expect(help.stdout.toString()).toContain('live-reports');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeFakeBun(dir: string): string {
    const fake = join(dir, 'fake-bun');
    writeFileSync(
      fake,
      [
        '#!/usr/bin/env bash',
        'if [ "${1:-}" = "-e" ]; then exit 0; fi',
        'printf "%s\\n" "$*" >> "$FAKE_BUN_LOG"',
        'case "$*" in',
        '  *" chain-check --network testnet "*) exit "${FAKE_TESTNET_CODE:-0}" ;;',
        '  *" chain-check --network mainnet "*) exit "${FAKE_MAINNET_CODE:-0}" ;;',
        '  *" facilitator "*) exit "${FAKE_FACILITATOR_CODE:-0}" ;;',
        '  *) exit 0 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return fake;
  }

  function runWithFakeBun(codes: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'x402-live-script-'));
    const log = join(dir, 'calls.log');
    const outDir = join(dir, 'reports');
    const fake = writeFakeBun(dir);
    const proc = Bun.spawnSync(['bash', SCRIPT_PATH, outDir], {
      cwd: ROOT,
      env: {
        ...process.env,
        BUN: fake,
        FAKE_BUN_LOG: log,
        FAKE_FACILITATOR_CODE: codes.facilitator ?? '0',
        FAKE_TESTNET_CODE: codes.testnet ?? '0',
        FAKE_MAINNET_CODE: codes.mainnet ?? '0',
      },
    });
    const calls = (() => {
      try {
        return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
      } catch {
        return [] as string[];
      }
    })();
    return { dir, outDir, proc, calls };
  }

  test('runs facilitator, testnet and mainnet in order with --format json --out and exits 0 when all pass', () => {
    const run = runWithFakeBun();
    try {
      expect(run.proc.exitCode).toBe(0);
      expect(run.calls.length).toBe(3);
      expect(run.calls[0]).toContain(`${join(ROOT, 'src/cli.ts')} facilitator --format json --out ${join(run.outDir, 'facilitator.json')}`);
      expect(run.calls[1]).toContain(`${join(ROOT, 'src/cli.ts')} chain-check --network testnet --format json --out ${join(run.outDir, 'chain-check-testnet.json')}`);
      expect(run.calls[2]).toContain(`${join(ROOT, 'src/cli.ts')} chain-check --network mainnet --format json --out ${join(run.outDir, 'chain-check-mainnet.json')}`);
      expect(run.calls.join('\n')).not.toContain('--payment');
      expect(run.calls.join('\n')).not.toContain('--generate-payment');
      const stdout = run.proc.stdout.toString();
      expect(stdout).toContain('-- facilitator: exit=0');
      expect(stdout).toContain('-- chain-check-testnet: exit=0');
      expect(stdout).toContain('-- chain-check-mainnet: exit=0');
      expect(stdout).toContain('live read-only checks passed: 3/3 commands exited 0');
      expect(statSync(run.outDir).isDirectory()).toBe(true);
    } finally {
      rmSync(run.dir, { recursive: true, force: true });
    }
  });

  test('a failing check exits non-zero after still attempting all three commands (no masking, no early abort)', () => {
    const run = runWithFakeBun({ facilitator: '1', testnet: '0', mainnet: '2' });
    try {
      expect(run.proc.exitCode).toBe(1);
      expect(run.calls.length).toBe(3);
      const stderr = run.proc.stderr.toString();
      expect(stderr).toContain('-- facilitator: exit=1 (check failed)');
      expect(stderr).toContain('-- chain-check-mainnet: exit=2 (check failed)');
      expect(stderr).toContain('live read-only checks: 2 of 3 command(s) exited non-zero');
      expect(run.proc.stdout.toString()).toContain('-- chain-check-testnet: exit=0');
    } finally {
      rmSync(run.dir, { recursive: true, force: true });
    }
  });

  test('only the mainnet failure is enough to make the script exit 1', () => {
    const run = runWithFakeBun({ mainnet: '1' });
    try {
      expect(run.proc.exitCode).toBe(1);
      expect(run.calls.length).toBe(3);
      expect(run.proc.stderr.toString()).toContain('live read-only checks: 1 of 3 command(s) exited non-zero');
    } finally {
      rmSync(run.dir, { recursive: true, force: true });
    }
  });

  test('package.json exposes live:readonly and stays zero-dependency; .gitignore ignores live-reports/', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['live:readonly']).toBe('bash scripts/live-readonly.sh');
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies).toBeUndefined();
    const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n').map((line) => line.trim());
    expect(gitignore).toContain('live-reports/');
  });
});
