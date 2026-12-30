import { test, expect, describe } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMockServer } from '../src/mock.ts';

const ROOT = resolve(import.meta.dir, '..');

describe('GitHub Action and workflow configuration', () => {
  test('action.yml is valid YAML and declares the composite scan interface', () => {
    const action = Bun.YAML.parse(readFileSync(join(ROOT, 'action.yml'), 'utf8')) as any;
    expect(action.name).toBe('x402-doctor');
    expect(action.runs.using).toBe('composite');
    expect(action.inputs.url.required).toBe(true);
    expect(action.inputs.format.default).toBe('human');
    expect(action.inputs.timeout.default).toBe('8000');
    expect(action.inputs['generate-payment'].default).toBe('false');
    expect(action.outputs['exit-code'].value).toContain('steps.scan.outputs.exit-code');
    expect(action.outputs.report.value).toContain('steps.scan.outputs.report-file');
    const steps = action.runs.steps as Array<Record<string, any>>;
    const scanStep = steps.find((step) => step.id === 'scan');
    expect(scanStep).toBeDefined();
    expect(scanStep.shell).toBe('bash');
    expect(scanStep.run).toContain('scripts/action-scan.sh');
    expect(scanStep.env.INPUT_URL).toContain('inputs.url');
  });

  test('the workflow YAML references the local action and test commands', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(join(ROOT, '.github/workflows/x402-doctor.yml'), 'utf8'),
    ) as any;
    expect(workflow.name).toBe('x402-doctor');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs)).toEqual(['tests', 'binary', 'docker', 'scan', 'live-readonly']);
    const testRuns = workflow.jobs.tests.steps.map((step: any) => step.run).filter(Boolean);
    expect(testRuns).toContain('bun test');
    expect(testRuns).toContain('bun src/cli.ts check-manifest examples/service.yaml');
    const scanSteps = workflow.jobs.scan.steps;
    expect(scanSteps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uses: './' }),
        expect.objectContaining({ uses: 'actions/upload-artifact@v4' }),
      ]),
    );
    expect(workflow.jobs.scan.if).toContain('workflow_dispatch');
    expect(workflow.jobs.scan.if).toContain("inputs.url != ''");
  });

  test('action-scan.sh runs a real scan locally, writes report/output and exits 0 on clean seller', async () => {
    const mock = startMockServer({ port: 0 });
    const dir = mkdtempSync(join(tmpdir(), 'x402-doctor-action-'));
    try {
      const githubOutput = join(dir, 'github-output.txt');
      const proc = Bun.spawn(['bash', join(ROOT, 'scripts/action-scan.sh')], {
        cwd: ROOT,
        env: {
          ...process.env,
          ACTION_PATH: ROOT,
          INPUT_URL: mock.sellerUrl,
          INPUT_FORMAT: 'json',
          INPUT_TIMEOUT: '5000',
          INPUT_PAYMENT: '',
          INPUT_GENERATE_PAYMENT: 'false',
          INPUT_FAIL_ON_WARN: 'false',
          INPUT_CONFIG: '',
          GITHUB_OUTPUT: githubOutput,
          RUNNER_TEMP: dir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toBe('');
      expect(exitCode).toBe(0);
      const reportPath = join(dir, 'x402-doctor-report.json');
      const fileText = readFileSync(reportPath, 'utf8');
      expect(stdout).toBe(fileText);
      const report = JSON.parse(fileText);
      expect(report.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      const outputText = readFileSync(githubOutput, 'utf8');
      expect(outputText).toContain('exit-code=0');
      expect(outputText).toContain(`report-file=${reportPath}`);
    } finally {
      mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('action-scan.sh fails with exit 1 for a leaky seller when generate-payment is enabled', async () => {
    const mock = startMockServer({ port: 0 });
    const dir = mkdtempSync(join(tmpdir(), 'x402-doctor-action-'));
    try {
      const githubOutput = join(dir, 'github-output.txt');
      const proc = Bun.spawn(['bash', join(ROOT, 'scripts/action-scan.sh')], {
        cwd: ROOT,
        env: {
          ...process.env,
          ACTION_PATH: ROOT,
          INPUT_URL: mock.leakyUrl,
          INPUT_FORMAT: 'json',
          INPUT_TIMEOUT: '5000',
          INPUT_GENERATE_PAYMENT: 'true',
          INPUT_FAIL_ON_WARN: 'false',
          GITHUB_OUTPUT: githubOutput,
          RUNNER_TEMP: dir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(1);
      const report = JSON.parse(stdout);
      expect(report.summary).toEqual({ pass: 18, warn: 0, fail: 1, total: 19, verdict: 'fail' });
      expect(report.findings.find((finding: any) => finding.id === 'X402-016').status).toBe('fail');
      expect(readFileSync(githubOutput, 'utf8')).toContain('exit-code=1');
    } finally {
      mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
