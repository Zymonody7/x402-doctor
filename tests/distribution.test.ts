import { test, expect, describe } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

// Lightweight static checks only: the real `bun build --compile` / `docker build`
// runs in the `binary` / `docker` CI jobs (and via `bun run build:binary`), never
// inside `bun test` (compiling downloads/embeds the Bun runtime and takes seconds).
describe('single-file binary distribution (static checks, no compile)', () => {
  test('build-binary.sh and smoke-binary.sh are executable bash scripts with strict mode', () => {
    for (const rel of ['scripts/build-binary.sh', 'scripts/smoke-binary.sh']) {
      const stat = statSync(join(ROOT, rel));
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o111).not.toBe(0);
      const text = read(rel);
      expect(text.startsWith('#!/usr/bin/env bash')).toBe(true);
      expect(text).toContain('set -euo pipefail');
    }
  });

  test('build-binary.sh wraps bun build --compile with outfile override and dist cleanup', () => {
    const build = read('scripts/build-binary.sh');
    expect(build).toContain('bun build --compile');
    expect(build).toContain('"$BUN" build --compile "$ENTRY" --outfile "$OUTFILE"');
    expect(build).toContain('ENTRY="$ROOT/src/cli.ts"');
    expect(build).toContain('OUTFILE="$ROOT/dist/x402-doctor"');
    expect(build).toContain('--outfile <path>');
    expect(build).toContain('--clean');
    expect(build).toContain('rm -rf "$ROOT/dist"');
    expect(build).toContain('rm -f "$OUTFILE"');
    expect(build).toContain('BUN="${BUN:-bun}"');
    expect(build).toContain('scripts/smoke-binary.sh');
    // Bun 1.4.5 drops a hidden *.bun-build temp file in the compile cwd:
    // build-binary.sh compiles from a mktemp dir cleaned up by a trap.
    expect(build).toContain('WORK_TMP="$(mktemp -d');
    expect(build).toContain('trap cleanup EXIT INT TERM');
    expect(build).toContain('( cd "$WORK_TMP" && "$BUN" build --compile "$ENTRY" --outfile "$OUTFILE" )');
  });

  test('smoke-binary.sh covers quick checks and a localhost-only mock/scan e2e with cleanup', () => {
    const smoke = read('scripts/smoke-binary.sh');
    expect(smoke).toContain('--version');
    expect(smoke).toContain('--help');
    expect(smoke).toContain('rules --format json');
    expect(smoke).toContain('stable rule catalog (21 rules)');
    expect(smoke).toContain('check-manifest');
    expect(smoke).toContain('check-catalog');
    expect(smoke).toContain('mock --port 0');
    expect(smoke).toContain('--generate-payment');
    expect(smoke).toContain('v1/weather');
    expect(smoke).toContain('v1/broken');
    expect(smoke).toContain('127\\.0\\.0\\.1');
    expect(smoke).toContain('trap cleanup EXIT INT TERM');
    expect(smoke).toContain('rm -rf "$TMP"');
    // The smoke script must never contact external hosts.
    expect(smoke).not.toContain('https://');
    expect(smoke).not.toContain('curl ');
  });

  test('scripts pass bash -n and reject bad arguments or a missing binary without compiling', () => {
    for (const rel of ['scripts/build-binary.sh', 'scripts/smoke-binary.sh']) {
      const syntax = Bun.spawnSync(['bash', '-n', join(ROOT, rel)], { cwd: ROOT });
      expect(syntax.exitCode).toBe(0);
    }

    const buildHelp = Bun.spawnSync(['bash', join(ROOT, 'scripts/build-binary.sh'), '--help'], { cwd: ROOT });
    expect(buildHelp.exitCode).toBe(0);
    expect(buildHelp.stdout.toString()).toContain('--outfile <path>');
    expect(buildHelp.stdout.toString()).toContain('--clean');
    expect(buildHelp.stdout.toString()).toContain('--smoke');

    const smokeHelp = Bun.spawnSync(['bash', join(ROOT, 'scripts/smoke-binary.sh'), '--help'], { cwd: ROOT });
    expect(smokeHelp.exitCode).toBe(0);
    expect(smokeHelp.stdout.toString()).toContain('--mode all|quick|e2e');

    const missingOutfile = Bun.spawnSync(['bash', join(ROOT, 'scripts/build-binary.sh'), '--outfile'], { cwd: ROOT });
    expect(missingOutfile.exitCode).toBe(2);
    expect(missingOutfile.stderr.toString()).toContain('--outfile requires a path');

    const badOption = Bun.spawnSync(['bash', join(ROOT, 'scripts/build-binary.sh'), '--nope'], { cwd: ROOT });
    expect(badOption.exitCode).toBe(2);
    expect(badOption.stderr.toString()).toContain('unknown option: --nope');

    const missingBin = Bun.spawnSync(
      [
        'bash',
        join(ROOT, 'scripts/smoke-binary.sh'),
        '--bin',
        join(ROOT, 'dist', 'definitely-missing-x402-doctor'),
        '--mode',
        'quick',
      ],
      { cwd: ROOT },
    );
    expect(missingBin.exitCode).toBe(2);
    expect(missingBin.stderr.toString()).toContain('binary not found');

    const badMode = Bun.spawnSync(
      ['bash', join(ROOT, 'scripts/smoke-binary.sh'), '--mode', 'bogus'],
      { cwd: ROOT },
    );
    expect(badMode.exitCode).toBe(2);
    expect(badMode.stderr.toString()).toContain('--mode must be all, quick or e2e');
  });

  test('package.json exposes build:binary / smoke:binary and stays zero-dependency', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['build:binary']).toBe('bash scripts/build-binary.sh');
    expect(pkg.scripts['smoke:binary']).toBe('bash scripts/smoke-binary.sh');
    expect(pkg.scripts.build).toBe(
      'bun build ./src/cli.ts --target bun --outfile ./dist/x402-doctor.js',
    );
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
    expect(pkg.optionalDependencies).toBeUndefined();
  });

  test('.gitignore excludes dist/ and .dockerignore trims the build context', () => {
    const gitignore = read('.gitignore').split('\n').map((line) => line.trim());
    expect(gitignore).toContain('dist/');
    expect(gitignore).toContain('*.bun-build');
    expect(existsSync(join(ROOT, '.dockerignore'))).toBe(true);
    const dockerignore = read('.dockerignore').split('\n').map((line) => line.trim());
    for (const entry of ['.git', 'node_modules', 'dist', 'tests', 'docs', '.github']) {
      expect(dockerignore).toContain(entry);
    }
  });

  test('Dockerfile is multi-stage with pinned bases, no install step and a non-root runtime', () => {
    const dockerfile = read('Dockerfile');
    const fromLines = dockerfile.split('\n').filter((line) => /^FROM\s/.test(line));
    expect(fromLines).toEqual([
      'FROM oven/bun:1.4.5 AS build',
      'FROM gcr.io/distroless/base-debian12:nonroot',
    ]);
    expect(dockerfile).toContain('COPY package.json ./');
    expect(dockerfile).toContain('COPY src ./src');
    expect(dockerfile).toContain('RUN bun build --compile ./src/cli.ts --outfile /out/x402-doctor');
    expect(dockerfile).toContain(
      'COPY --from=build /out/x402-doctor /usr/local/bin/x402-doctor',
    );
    expect(dockerfile).toContain('USER nonroot:nonroot');
    expect(dockerfile).toContain('ENTRYPOINT ["x402-doctor"]');
    // Zero runtime deps: no install step in any instruction, and no tsconfig.json copy
    // (the repo has none).
    const instructions = dockerfile
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(instructions).not.toMatch(/\b(bun|npm|yarn|pnpm)\s+(install|ci|add)\b/);
    expect(instructions).not.toContain('tsconfig.json');
    expect(existsSync(join(ROOT, 'tsconfig.json'))).toBe(false);
  });
});

describe('workflow distribution jobs', () => {
  test('workflow declares tests, binary, docker, scan and live-readonly jobs', () => {
    const workflow = Bun.YAML.parse(read('.github/workflows/x402-doctor.yml')) as any;
    expect(Object.keys(workflow.jobs)).toEqual(['tests', 'binary', 'docker', 'scan', 'live-readonly']);
    for (const jobName of ['binary', 'docker']) {
      const job = workflow.jobs[jobName];
      expect(job['runs-on']).toBe('ubuntu-latest');
      const steps = job.steps as Array<Record<string, any>>;
      expect(steps[0]).toEqual(expect.objectContaining({ uses: 'actions/checkout@v4' }));
    }
    const dockerSteps = workflow.jobs.docker.steps as Array<Record<string, any>>;
    expect(dockerSteps[dockerSteps.length - 1]).toEqual(
      expect.objectContaining({ if: 'always()', run: expect.stringContaining('docker rm -f x402-mock') }),
    );
    const binaryJob = workflow.jobs.binary;
    const setupBun = binaryJob.steps.find((step: any) => step.uses === 'oven-sh/setup-bun@v2');
    expect(setupBun.with['bun-version']).toBe('1.4.5');
    const binaryRuns = binaryJob.steps.map((s: any) => s.run).filter(Boolean).join('\n');
    expect(binaryRuns).toContain('scripts/build-binary.sh');
    expect(binaryRuns).toContain('dist/x402-doctor --version');
    expect(binaryRuns).toContain('dist/x402-doctor rules --format json');
    expect(binaryRuns).toContain('dist/x402-doctor check-manifest examples/service.yaml');
    expect(binaryRuns).toContain('dist/x402-doctor check-catalog examples');
    expect(binaryRuns).toContain('scripts/smoke-binary.sh');
    expect(binaryRuns).toContain('rule_count');
    const upload = binaryJob.steps.find((step: any) => step.uses === 'actions/upload-artifact@v4');
    expect(upload.with.path).toBe('dist/x402-doctor');

    const dockerJob = workflow.jobs.docker;
    const dockerRuns = dockerJob.steps.map((s: any) => s.run).filter(Boolean).join('\n');
    expect(dockerRuns).toContain('docker build -t x402-doctor:ci .');
    expect(dockerRuns).toContain('docker run --rm x402-doctor:ci --version');
    expect(dockerRuns).toContain('x402-doctor:ci rules --format json');
    expect(dockerRuns).toContain('x402-doctor:ci check-manifest /examples/service.yaml');
    expect(dockerRuns).toContain('x402-doctor:ci check-catalog /examples');
    expect(dockerRuns).toContain('x402-doctor:ci mock --port 14020');
    expect(dockerRuns).toContain('x402-doctor:ci scan http://127.0.0.1:14020/v1/weather');
  });
});
