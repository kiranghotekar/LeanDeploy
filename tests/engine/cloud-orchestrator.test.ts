import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { runBuildPipeline } from '../../engine/pipeline/builder';
import { runCloudPipelineWorkflow } from '../../engine/release/cloud-orchestrator';
import {
  InMemoryLambdaAdapter,
  InMemoryStateStoreAdapter,
} from '../../engine/release/in-memory-adapters';
import { ReleaseManager } from '../../engine/release/release-manager';
import type {
  CodeBuildBuildResult,
  CodeBuildClientAdapter,
  CodeBuildStartOptions,
} from '../../engine/release/types';

describe('engine/release/cloud-orchestrator', () => {
  it('uploads clean-Git source with metadata, runs CodeBuild, validates downloaded artifacts, and releases on approval', async () => {
    const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-orch-git-'));
    const tmpCodeBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-orch-cb-'));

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
        path.join(tmpGit, '.gitignore'),
        'build-artifacts/\n.leandeploy/\nnode_modules/\n',
      );
      fs.writeFileSync(
        path.join(tmpGit, 'package.json'),
        JSON.stringify({ name: 'orch-test', version: '1.0.0', dependencies: {} }),
      );
      fs.writeFileSync(path.join(tmpGit, 'package-lock.json'), '{}');
      fs.writeFileSync(path.join(tmpGit, 'tsconfig.json'), '{}');
      fs.copyFileSync(
        path.join(process.cwd(), 'packages', 'shared', 'text.ts'),
        path.join(tmpGit, 'packages', 'shared', 'text.ts'),
      );
      fs.copyFileSync(
        path.join(process.cwd(), 'services', 'image-service', 'handler.ts'),
        path.join(tmpGit, 'services', 'image-service', 'handler.ts'),
      );
      fs.copyFileSync(
        path.join(process.cwd(), 'services', 'text-service', 'handler.ts'),
        path.join(tmpGit, 'services', 'text-service', 'handler.ts'),
      );
      fs.copyFileSync(
        path.join(process.cwd(), 'services', 'utility-service', 'handler.ts'),
        path.join(tmpGit, 'services', 'utility-service', 'handler.ts'),
      );

      git(['add', '.']);
      git(['commit', '-m', 'initial deployed baseline']);
      const baseSha = git(['rev-parse', 'HEAD']);

      const lambda = new InMemoryLambdaAdapter();
      const store = new InMemoryStateStoreAdapter();
      const releaseManager = new ReleaseManager(lambda, store);
      await releaseManager.initializeBaselineRelease({
        environment: 'dev',
        baselineCommit: baseSha,
      });

      // Second commit modifies shared text utility
      fs.appendFileSync(
        path.join(tmpGit, 'packages', 'shared', 'text.ts'),
        '\n// updated comment for selective cloud build\n',
      );
      git(['add', '.']);
      git(['commit', '-m', 'update shared text']);
      const headSha = git(['rev-parse', 'HEAD']);

      const mockCodeBuild: CodeBuildClientAdapter = {
        async startBuild(opts: CodeBuildStartOptions): Promise<{ readonly buildId: string }> {
          const uploadedZip = await store.downloadArtifactBuffer('tmp/source/leandeploy-source.zip');
          expect(uploadedZip).not.toBeNull();

          const zip = await JSZip.loadAsync(uploadedZip!);
          const extractDir = path.join(tmpCodeBuild, 'extracted');
          for (const [relPath, entry] of Object.entries(zip.files)) {
            if (entry.dir) continue;
            const dest = path.join(extractDir, relPath);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, await entry.async('nodebuffer'));
          }

          const cbManifest = await runBuildPipeline({
            repoRoot: extractDir,
            mode: opts.mode,
            reuseCache: false,
            runChecks: false,
            sourceMetadataPath: '.leandeploy/source-metadata.json',
          });

          const prefix = 'releases/codebuild/build-123';
          await store.putArtifactBuffer(
            `${prefix}/build-artifacts/${opts.mode}/manifest.json`,
            Buffer.from(JSON.stringify(cbManifest)),
          );
          for (const svc of cbManifest.services) {
            if (svc.status === 'built' && svc.zipPath) {
              await store.putArtifactBuffer(
                `${prefix}/build-artifacts/${opts.mode}/${svc.service}.zip`,
                fs.readFileSync(path.join(extractDir, svc.zipPath)),
              );
            }
          }

          return { buildId: 'leandeploy-ci-pipeline:build-123' };
        },
        async getBuild(buildId: string): Promise<CodeBuildBuildResult> {
          return {
            buildId,
            buildStatus: 'SUCCEEDED',
            durationMs: 1200,
            artifactBucketName: 'mock-bucket',
            artifactKeyPrefix: 'releases/codebuild/build-123',
          };
        },
      };

      // Step 1: Run build-only workflow without --apply-release
      const buildOnly = await runCloudPipelineWorkflow({
        repoRoot: tmpGit,
        mode: 'intelligent',
        pollIntervalMs: 1,
        applyRelease: false,
        codebuild: mockCodeBuild,
        store,
        lambda,
      });

      expect(buildOnly.buildStatus).toBe('SUCCEEDED');
      expect(buildOnly.targetCommit).toBe(headSha);
      expect(buildOnly.baseCommit).toBe(baseSha);
      expect(buildOnly.manifest.provenance.sourceType).toBe('trusted-source-metadata');
      expect(buildOnly.manifest.plan?.summary.selectedServiceNames).toEqual([
        'text-service',
        'utility-service',
      ]);
      expect(buildOnly.releaseApplied).toBe(false);
      expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('1');

      // Step 2: Run with human approval applyRelease=true
      const applied = await runCloudPipelineWorkflow({
        repoRoot: tmpGit,
        mode: 'intelligent',
        pollIntervalMs: 1,
        applyRelease: true,
        codebuild: mockCodeBuild,
        store,
        lambda,
      });

      expect(applied.releaseApplied).toBe(true);
      expect(applied.releaseResult?.status).toBe('COMMITTED');
      expect(applied.releaseResult?.promotedServices).toEqual([
        'text-service',
        'utility-service',
      ]);
      expect((await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion).toBe('2');
      expect((await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion).toBe('2');
      expect((await lambda.getAlias('leandeploy-image-service', 'live'))?.functionVersion).toBe('1');

      // Step 3: Untracked / uncommitted change in working tree must be rejected before CodeBuild upload
      fs.writeFileSync(path.join(tmpGit, 'uncommitted-change.txt'), 'dirty');
      await expect(
        runCloudPipelineWorkflow({
          repoRoot: tmpGit,
          mode: 'intelligent',
          pollIntervalMs: 1,
          applyRelease: false,
          codebuild: mockCodeBuild,
          store,
          lambda,
        }),
      ).rejects.toThrow(/dirty Git working tree/i);
    } finally {
      fs.rmSync(tmpGit, { recursive: true, force: true });
      fs.rmSync(tmpCodeBuild, { recursive: true, force: true });
    }
  }, 20_000);
});
