import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { compareBuilds, runBuildPipeline } from '../../engine/pipeline/builder';
import { DEFAULT_COST_MODEL } from '../../engine/pipeline/cost-model';
import { packageRepositorySourceZip } from '../../engine/pipeline/packager';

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

      expect(intelligentFirst.actualMeasurements.servicesBuiltCount).toBe(2);
      expect(intelligentFirst.actualMeasurements.servicesSkippedCount).toBe(1);
      expect(
        intelligentFirst.services.find((s) => s.service === 'image-service')?.status,
      ).toBe('skipped');

      // Second run with identical fingerprints safely reuses cached ZIPs.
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
    try {
      const zipPath = path.join(tmpDir, 'source.zip');
      const result = await packageRepositorySourceZip({
        repoRoot,
        outputZipPath: zipPath,
      });

      expect(result.fileCount).toBeGreaterThan(5);
      const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
      const names = Object.keys(zip.files);
      expect(names).toContain('buildspec.yml');
      expect(names).toContain('package.json');
      expect(names.some((n) => n.startsWith('node_modules/'))).toBe(false);
      expect(names.some((n) => n.startsWith('dist/'))).toBe(false);
      expect(names.some((n) => n.startsWith('cdk.out/'))).toBe(false);
      expect(names.some((n) => n.includes('.env'))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
