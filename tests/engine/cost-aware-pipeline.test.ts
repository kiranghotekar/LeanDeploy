import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { compareBuilds, runBuildPipeline } from '../../engine/pipeline/builder';
import { DEFAULT_COST_MODEL } from '../../engine/pipeline/cost-model';
import { packageRepositorySourceZip } from '../../engine/pipeline/packager';
import { createDeploymentPlan } from '../../engine/dependency/planner';
import {
  InMemoryLambdaAdapter,
  InMemoryStateStoreAdapter,
} from '../../engine/release/in-memory-adapters';
import { ReleaseManager } from '../../engine/release/release-manager';
import { ReleaseValidationError } from '../../engine/release/state-store';
import type { SourceMetadata } from '../../engine/types';

describe('engine/pipeline cost-aware builds', () => {
  const repoRoot = process.cwd();

  it('builds all three services into independent deployable ZIPs with manifests in baseline mode', async () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-base-'));
    try {
      const manifest = await runBuildPipeline({
        repoRoot,
        mode: 'baseline',
        outputDir: tmpOut,
        reuseCache: false,
        runChecks: false,
      });

      expect(manifest.actualMeasurements.servicesBuiltCount).toBe(3);
      expect(manifest.actualMeasurements.servicesSkippedCount).toBe(0);
      expect(manifest.estimatedAwsCosts.disclaimer).toMatch(/Estimated AWS charges/);
      expect(fs.existsSync(path.join(tmpOut, 'manifest.json'))).toBe(true);

      for (const svc of manifest.services) {
        expect(svc.status).toBe('built');
        expect(svc.zipSha256).toMatch(/^[a-f0-9]{64}$/);
        expect(svc.zipSizeBytes).toBeGreaterThan(200);
        const zipAbs = path.join(repoRoot, svc.zipPath!);
        const zip = await JSZip.loadAsync(fs.readFileSync(zipAbs));
        expect(zip.file('index.js')).not.toBeNull();
      }
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('builds only affected services on shared dependency change and reuses cached artifacts safely', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-intel-'));
    try {
      const outDir1 = path.join(tmpRoot, 'out1');
      const outDir2 = path.join(tmpRoot, 'out2');
      const cacheDir = path.join(tmpRoot, 'cache');

      const baseline = await runBuildPipeline({
        repoRoot,
        mode: 'baseline',
        outputDir: path.join(tmpRoot, 'baseline'),
        reuseCache: false,
        runChecks: false,
        costModel: DEFAULT_COST_MODEL,
      });

      const intelligentFirst = await runBuildPipeline({
        repoRoot,
        mode: 'intelligent',
        outputDir: outDir1,
        cacheDir,
        reuseCache: true,
        runChecks: false,
        changedFilesOverride: ['packages/shared/text.ts'],
        costModel: DEFAULT_COST_MODEL,
      });

      expect(intelligentFirst.provenance.sourceType).toBe('simulated-override');
      expect(intelligentFirst.actualMeasurements.servicesBuiltCount).toBe(2);
      expect(intelligentFirst.actualMeasurements.servicesSkippedCount).toBe(1);
      expect(
        intelligentFirst.services.find((s) => s.service === 'image-service')?.status,
      ).toBe('skipped');

      const intelligentSecond = await runBuildPipeline({
        repoRoot,
        mode: 'intelligent',
        outputDir: outDir2,
        cacheDir,
        reuseCache: true,
        runChecks: false,
        changedFilesOverride: ['packages/shared/text.ts'],
      });

      expect(intelligentSecond.actualMeasurements.servicesReusedCount).toBe(2);
      expect(intelligentSecond.actualMeasurements.servicesBuiltCount).toBe(0);
      expect(intelligentSecond.services[1]?.zipSha256).toBe(
        intelligentFirst.services[1]?.zipSha256,
      );

      const comparison = compareBuilds(baseline, intelligentFirst);
      expect(comparison.servicesSkippedIntelligent).toBe(1);
      expect(comparison.zipBytesSaved).toBeGreaterThan(0);
      expect(comparison.estimatedCostSavedUsd).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('packages repository source zip while excluding node_modules, dist, cdk.out, and secrets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-srczip-'));
    const tmpGitRepo = path.join(tmpDir, 'repo');
    try {
      fs.mkdirSync(path.join(tmpGitRepo, 'packages', 'shared'), { recursive: true });
      fs.mkdirSync(path.join(tmpGitRepo, 'services', 'image-service'), { recursive: true });
      fs.mkdirSync(path.join(tmpGitRepo, 'node_modules', 'dummy'), { recursive: true });
      fs.mkdirSync(path.join(tmpGitRepo, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(tmpGitRepo, 'cdk.out'), { recursive: true });

      fs.writeFileSync(path.join(tmpGitRepo, 'buildspec.yml'), 'version: 0.2\n');
      fs.writeFileSync(path.join(tmpGitRepo, 'package.json'), '{"name":"zip-test","version":"1.0.0"}\n');
      fs.writeFileSync(path.join(tmpGitRepo, 'packages', 'shared', 'text.ts'), 'export const ok = true;\n');
      fs.writeFileSync(path.join(tmpGitRepo, 'services', 'image-service', 'handler.ts'), 'export const handler = async () => ({});\n');
      fs.writeFileSync(path.join(tmpGitRepo, 'node_modules', 'dummy', 'index.js'), 'module.exports = {};\n');
      fs.writeFileSync(path.join(tmpGitRepo, 'dist', 'index.js'), 'console.log("dist");\n');
      fs.writeFileSync(path.join(tmpGitRepo, 'cdk.out', 'manifest.json'), '{}');
      fs.writeFileSync(path.join(tmpGitRepo, '.env'), 'SECRET=should_not_be_packaged\n');

      const git = (args: string[]): string =>
        execFileSync('git', args, { cwd: tmpGitRepo, encoding: 'utf8' }).trim();
      git(['init', '-b', 'main']);
      git(['config', 'user.name', 'LeanDeploy Test']);
      git(['config', 'user.email', 'test@leandeploy.local']);
      git(['add', 'buildspec.yml', 'package.json', 'packages', 'services']);
      git(['commit', '-m', 'init source packaging test repo']);

      const zipPath = path.join(tmpDir, 'source.zip');
      const result = await packageRepositorySourceZip({
        repoRoot: tmpGitRepo,
        outputZipPath: zipPath,
        allowDirty: true,
      });

      expect(result.fileCount).toBe(4);
      const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
      const names = Object.keys(zip.files);
      expect(names).toContain('buildspec.yml');
      expect(names).toContain('package.json');
      expect(names).toContain('.leandeploy/source-metadata.json');
      expect(names.some((n) => n.startsWith('node_modules/'))).toBe(false);
      expect(names.some((n) => n.startsWith('dist/'))).toBe(false);
      expect(names.some((n) => n.startsWith('cdk.out/'))).toBe(false);
      expect(names.some((n) => n.includes('.env'))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('generates trusted Git metadata from a clean checkout and consumes it in CodeBuild without .git', async () => {
    const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-clean-git-'));
    const tmpExtracted = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-codebuild-sim-'));
    try {
      const git = (args: string[]): string =>
        execFileSync('git', args, { cwd: tmpGit, encoding: 'utf8' }).trim();

      git(['init', '-b', 'main']);
      git(['config', 'user.name', 'LeanDeploy Test']);
      git(['config', 'user.email', 'test@leandeploy.local']);

      fs.mkdirSync(path.join(tmpGit, 'packages', 'shared'), { recursive: true });
      fs.mkdirSync(path.join(tmpGit, 'services', 'image-service'), { recursive: true });
      fs.mkdirSync(path.join(tmpGit, 'services', 'text-service'), { recursive: true });
      fs.mkdirSync(path.join(tmpGit, 'services', 'utility-service'), { recursive: true });

      fs.writeFileSync(
        path.join(tmpGit, 'package.json'),
        JSON.stringify({ name: 'test-repo', version: '1.0.0', dependencies: {} }),
      );
      fs.writeFileSync(path.join(tmpGit, 'package-lock.json'), '{}');
      fs.writeFileSync(path.join(tmpGit, 'tsconfig.json'), '{}');
      fs.writeFileSync(
        path.join(tmpGit, 'packages', 'shared', 'text.ts'),
        'export const normalize = (s: string) => s.trim();',
      );
      fs.writeFileSync(
        path.join(tmpGit, 'services', 'image-service', 'handler.ts'),
        'export const handler = async () => ({ ok: true });',
      );
      fs.writeFileSync(
        path.join(tmpGit, 'services', 'text-service', 'handler.ts'),
        "import { normalize } from '../../packages/shared/text'; export const handler = async () => normalize('hi');",
      );
      fs.writeFileSync(
        path.join(tmpGit, 'services', 'utility-service', 'handler.ts'),
        "import { normalize } from '../../packages/shared/text'; export const handler = async () => normalize('ok');",
      );

      git(['add', '.']);
      git(['commit', '-m', 'initial baseline']);
      const baseSha = git(['rev-parse', 'HEAD']);

      // Make dirty edit -> default packageRepositorySourceZip must reject dirty working tree
      fs.writeFileSync(
        path.join(tmpGit, 'packages', 'shared', 'text.ts'),
        'export const normalize = (s: string) => s.trim().normalize();',
      );

      await expect(
        packageRepositorySourceZip({
          repoRoot: tmpGit,
          outputZipPath: path.join(tmpExtracted, 'dirty.zip'),
          baseCommit: baseSha,
        }),
      ).rejects.toThrow(/dirty Git working tree/i);

      git(['add', '.']);
      git(['commit', '-m', 'update shared text']);
      const targetSha = git(['rev-parse', 'HEAD']);

      const zipPath = path.join(tmpExtracted, 'leandeploy-source.zip');
      const packaged = await packageRepositorySourceZip({
        repoRoot: tmpGit,
        outputZipPath: zipPath,
        baseCommit: baseSha,
      });

      expect(packaged.metadata.gitCleanVerified).toBe(true);
      expect(packaged.metadata.targetCommit).toBe(targetSha);
      expect(packaged.metadata.baseCommit).toBe(baseSha);
      expect(packaged.metadata.changedFiles).toEqual(['packages/shared/text.ts']);

      // Extract ZIP into tmpExtracted/workspace (NO .git directory present, simulating CodeBuild)
      const workDir = path.join(tmpExtracted, 'workspace');
      const loadedZip = await JSZip.loadAsync(fs.readFileSync(zipPath));
      for (const [relPath, entry] of Object.entries(loadedZip.files)) {
        if (entry.dir) continue;
        const dest = path.join(workDir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, await entry.async('nodebuffer'));
      }

      const embeddedMeta = JSON.parse(
        fs.readFileSync(path.join(workDir, '.leandeploy', 'source-metadata.json'), 'utf8'),
      ) as SourceMetadata;
      expect(embeddedMeta.targetCommit).toBe(targetSha);

      const cbManifest = await runBuildPipeline({
        repoRoot: workDir,
        mode: 'intelligent',
        reuseCache: false,
        runChecks: false,
        sourceMetadataPath: '.leandeploy/source-metadata.json',
      });

      expect(cbManifest.gitCommit).toBe(targetSha);
      expect(cbManifest.provenance.sourceType).toBe('trusted-source-metadata');
      expect(cbManifest.provenance.baseCommit).toBe(baseSha);
      expect(cbManifest.plan?.summary.selectedServiceNames).toEqual([
        'text-service',
        'utility-service',
      ]);
      expect(cbManifest.plan?.summary.skippedServiceNames).toEqual(['image-service']);

      // Tampering with an extracted file must fail sourceArchiveSha256 integrity verification
      fs.writeFileSync(
        path.join(workDir, 'services', 'image-service', 'handler.ts'),
        'export const handler = async () => ({ tampered: true });',
      );
      await expect(
        runBuildPipeline({
          repoRoot: workDir,
          mode: 'intelligent',
          reuseCache: false,
          runChecks: false,
          sourceMetadataPath: '.leandeploy/source-metadata.json',
        }),
      ).rejects.toThrow(/does not match trusted source metadata hash/i);
    } finally {
      fs.rmSync(tmpGit, { recursive: true, force: true });
      fs.rmSync(tmpExtracted, { recursive: true, force: true });
    }
  });

  it('respects explicit test overrides in an extracted CodeBuild workspace without .git while preserving live release provenance guards', async () => {
    const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-cb-override-git-'));
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-cb-override-work-'));
    try {
      const git = (args: string[]): string =>
        execFileSync('git', args, { cwd: tmpGit, encoding: 'utf8' }).trim();
      git(['init', '-b', 'main']);
      git(['config', 'user.name', 'LeanDeploy Test']);
      git(['config', 'user.email', 'test@leandeploy.local']);

      fs.mkdirSync(path.join(tmpGit, 'packages', 'shared'), { recursive: true });
      fs.mkdirSync(path.join(tmpGit, 'services', 'image-service'), { recursive: true });
      fs.mkdirSync(path.join(tmpGit, 'services', 'text-service'), { recursive: true });
      fs.mkdirSync(path.join(tmpGit, 'services', 'utility-service'), { recursive: true });

      fs.writeFileSync(
        path.join(tmpGit, 'package.json'),
        JSON.stringify({ name: 'cb-override-test', version: '1.0.0', dependencies: {} }),
      );
      fs.writeFileSync(path.join(tmpGit, 'package-lock.json'), '{}');
      fs.writeFileSync(path.join(tmpGit, 'tsconfig.json'), '{}');
      fs.copyFileSync(
        path.join(repoRoot, 'packages', 'shared', 'text.ts'),
        path.join(tmpGit, 'packages', 'shared', 'text.ts'),
      );
      fs.copyFileSync(
        path.join(repoRoot, 'services', 'image-service', 'handler.ts'),
        path.join(tmpGit, 'services', 'image-service', 'handler.ts'),
      );
      fs.copyFileSync(
        path.join(repoRoot, 'services', 'text-service', 'handler.ts'),
        path.join(tmpGit, 'services', 'text-service', 'handler.ts'),
      );
      fs.copyFileSync(
        path.join(repoRoot, 'services', 'utility-service', 'handler.ts'),
        path.join(tmpGit, 'services', 'utility-service', 'handler.ts'),
      );

      git(['add', '.']);
      git(['commit', '-m', 'base']);
      const baseSha = git(['rev-parse', 'HEAD']);

      fs.appendFileSync(path.join(tmpGit, 'services', 'image-service', 'handler.ts'), '\n// v2\n');
      git(['add', '.']);
      git(['commit', '-m', 'image change']);
      const headSha = git(['rev-parse', 'HEAD']);

      const zipPath = path.join(tmpWork, 'leandeploy-source.zip');
      await packageRepositorySourceZip({
        repoRoot: tmpGit,
        outputZipPath: zipPath,
        baseCommit: baseSha,
      });

      const extractedRoot = path.join(tmpWork, 'extracted');
      const loadedZip = await JSZip.loadAsync(fs.readFileSync(zipPath));
      for (const [relPath, entry] of Object.entries(loadedZip.files)) {
        if (entry.dir) continue;
        const dest = path.join(extractedRoot, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, await entry.async('nodebuffer'));
      }

      // 1. Inside CodeBuild (no .git, .leandeploy/source-metadata.json present):
      // explicit baseCommit=null must fall back to "missing", NOT auto-load source-metadata.
      const missingPlan = createDeploymentPlan({
        repoRoot: extractedRoot,
        baseCommit: null,
      });
      expect(missingPlan.baselineStatus).toBe('missing');
      expect(missingPlan.fallbackToFullBuild).toBe(true);

      // 2. Explicit simulated test overrides must keep targetCommit/baseCommit & mark simulated-override.
      const syntheticTarget = '2222222222222222222222222222222222222222';
      const syntheticBase = '1111111111111111111111111111111111111111';
      const simulatedManifest = await runBuildPipeline({
        repoRoot: extractedRoot,
        mode: 'intelligent',
        outputDir: path.join(extractedRoot, 'build-artifacts', 'sim-override'),
        reuseCache: false,
        runChecks: false,
        changedFilesOverride: ['packages/shared/text.ts'],
        baseCommit: syntheticBase,
        targetCommit: syntheticTarget,
      });
      expect(simulatedManifest.gitCommit).toBe(syntheticTarget);
      expect(simulatedManifest.plan?.targetCommit).toBe(syntheticTarget);
      expect(simulatedManifest.provenance.sourceType).toBe('simulated-override');
      expect(simulatedManifest.provenance.targetCommit).not.toBe(headSha);

      // Simulated-override manifests must still be rejected by live ReleaseManager.
      const lambda = new InMemoryLambdaAdapter();
      const store = new InMemoryStateStoreAdapter();
      const manager = new ReleaseManager(lambda, store);
      await manager.initializeBaselineRelease({
        environment: 'dev',
        baselineCommit: baseSha,
      });
      await expect(
        manager.executeRelease({
          environment: 'dev',
          manifest: simulatedManifest,
          repoRoot: extractedRoot,
        }),
      ).rejects.toThrow(ReleaseValidationError);

      // 3. Combining changedFilesOverride with --source-metadata must throw.
      await expect(
        runBuildPipeline({
          repoRoot: extractedRoot,
          mode: 'intelligent',
          outputDir: path.join(extractedRoot, 'build-artifacts', 'spoof-attempt'),
          reuseCache: false,
          runChecks: false,
          changedFilesOverride: ['packages/shared/text.ts'],
          sourceMetadataPath: '.leandeploy/source-metadata.json',
        }),
      ).rejects.toThrow(/Cannot combine changedFilesOverride/i);

      // 4. Explicit --source-metadata in baseline mode builds all 3 services cleanly with trusted provenance.
      const baselineManifest = await runBuildPipeline({
        repoRoot: extractedRoot,
        mode: 'baseline',
        outputDir: path.join(extractedRoot, 'build-artifacts', 'baseline-cb'),
        reuseCache: false,
        runChecks: false,
        sourceMetadataPath: '.leandeploy/source-metadata.json',
      });
      expect(baselineManifest.gitCommit).toBe(headSha);
      expect(baselineManifest.provenance.sourceType).toBe('trusted-source-metadata');
      expect(baselineManifest.actualMeasurements.servicesBuiltCount).toBe(3);

      // Clean intelligent release from explicit --source-metadata succeeds cleanly.
      const intelligentManifest = await runBuildPipeline({
        repoRoot: extractedRoot,
        mode: 'intelligent',
        outputDir: path.join(extractedRoot, 'build-artifacts', 'intelligent-cb'),
        reuseCache: false,
        runChecks: false,
        sourceMetadataPath: '.leandeploy/source-metadata.json',
      });
      expect(intelligentManifest.provenance.sourceType).toBe('trusted-source-metadata');
      expect(intelligentManifest.plan?.summary.selectedServiceNames).toEqual(['image-service']);
      const liveResult = await manager.executeRelease({
        environment: 'dev',
        manifest: intelligentManifest,
        repoRoot: extractedRoot,
      });
      expect(liveResult.status).toBe('COMMITTED');
      expect(liveResult.state.lastSuccessfulCommit).toBe(headSha);
    } finally {
      fs.rmSync(tmpGit, { recursive: true, force: true });
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  }, 20_000);
});
