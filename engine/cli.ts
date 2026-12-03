import * as fs from 'node:fs';
import * as path from 'node:path';
import { runBenchmarkSuite } from '../benchmarks/run-benchmark';
import { createDeploymentPlan } from './dependency/planner';
import { compareBuilds, runBuildPipeline } from './pipeline/builder';
import { packageRepositorySourceZip } from './pipeline/packager';
import { AwsLambdaAdapter, AwsS3StateStoreAdapter } from './release/aws-clients';
import { InMemoryLambdaAdapter, InMemoryStateStoreAdapter } from './release/in-memory-adapters';
import { ReleaseManager } from './release/release-manager';
import { generateAndServeShowcase } from './showcase/report';
import type { BuildManifest } from './types';

function parseArgs(argv: readonly string[]): {
  readonly command: string;
  readonly flags: Map<string, string | boolean>;
} {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith('--')) {
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith('--')) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }

  return { command, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === 'string' ? val : undefined;
}

function getListFlag(flags: Map<string, string | boolean>, key: string): string[] | undefined {
  const raw = getStringFlag(flags, key);
  if (!raw) {
    return undefined;
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const { command, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'plan': {
      const plan = createDeploymentPlan({
        repoRoot,
        baseCommit: getStringFlag(flags, 'base') ?? null,
        targetCommit: getStringFlag(flags, 'head'),
        changedFilesOverride: getListFlag(flags, 'files'),
      });
      const out = getStringFlag(flags, 'out');
      if (out) {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(plan, null, 2));
      }
      console.log(JSON.stringify(plan, null, 2));
      break;
    }

    case 'build': {
      const modeArg = getStringFlag(flags, 'mode') ?? 'baseline';
      if (modeArg !== 'baseline' && modeArg !== 'intelligent' && modeArg !== 'path-based') {
        throw new Error(`Invalid build mode "${modeArg}". Use baseline, intelligent, or path-based.`);
      }
      const skipChecks = flags.get('skip-checks') === true;
      const manifest = await runBuildPipeline({
        repoRoot,
        mode: modeArg,
        runChecks: !skipChecks,
        reuseCache: flags.get('no-cache') !== true && modeArg === 'intelligent',
        baseCommit: getStringFlag(flags, 'base') ?? null,
        targetCommit: getStringFlag(flags, 'head'),
        changedFilesOverride: getListFlag(flags, 'files'),
      });
      console.log(JSON.stringify(manifest, null, 2));
      break;
    }

    case 'compare': {
      const baseline = await runBuildPipeline({
        repoRoot,
        mode: 'baseline',
        runChecks: false,
      });
      const intelligent = await runBuildPipeline({
        repoRoot,
        mode: 'intelligent',
        runChecks: false,
        changedFilesOverride: getListFlag(flags, 'files') ?? ['packages/shared/text.ts'],
      });
      console.log(JSON.stringify(compareBuilds(baseline, intelligent), null, 2));
      break;
    }

    case 'package-source': {
      const outPath =
        getStringFlag(flags, 'out') ??
        path.join(repoRoot, 'build-artifacts', 'source', 'leandeploy-source.zip');
      const result = await packageRepositorySourceZip({
        repoRoot,
        outputZipPath: path.resolve(repoRoot, outPath),
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'benchmark': {
      const report = await runBenchmarkSuite({
        repoRoot,
        outputJsonPath: getStringFlag(flags, 'out'),
      });
      console.log(JSON.stringify(report, null, 2));
      break;
    }

    case 'showcase': {
      const { htmlPath, cliReport } = await generateAndServeShowcase({
        repoRoot,
        changedFilesOverride: getListFlag(flags, 'files'),
        serve: flags.get('serve') === true,
      });
      console.log(cliReport);
      console.log(`Static HTML dashboard written to: ${htmlPath}`);
      break;
    }

    case 'release-discover': {
      const profile = getStringFlag(flags, 'profile') ?? 'leandeploy';
      const region = getStringFlag(flags, 'region') ?? 'ap-south-1';
      const bucket =
        getStringFlag(flags, 'bucket') ??
        'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb';
      const lambda = new AwsLambdaAdapter({ profile, region });
      const store = new AwsS3StateStoreAdapter(bucket, { profile, region });
      const manager = new ReleaseManager(lambda, store);
      const discovered = await manager.discoverLiveState(
        getStringFlag(flags, 'alias') ?? 'live',
      );
      console.log(JSON.stringify(discovered, null, 2));
      break;
    }

    case 'release-init-baseline': {
      const profile = getStringFlag(flags, 'profile') ?? 'leandeploy';
      const region = getStringFlag(flags, 'region') ?? 'ap-south-1';
      const bucket =
        getStringFlag(flags, 'bucket') ??
        'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb';
      const commit = getStringFlag(flags, 'commit');
      if (!commit) {
        throw new Error('Missing --commit <sha> for release-init-baseline.');
      }
      const lambda = new AwsLambdaAdapter({ profile, region });
      const store = new AwsS3StateStoreAdapter(bucket, { profile, region });
      const manager = new ReleaseManager(lambda, store);
      const state = await manager.initializeBaselineRelease({
        environment: getStringFlag(flags, 'env') ?? 'dev',
        aliasName: getStringFlag(flags, 'alias') ?? 'live',
        baselineCommit: commit,
      });
      console.log(JSON.stringify(state, null, 2));
      break;
    }

    case 'release-apply': {
      const profile = getStringFlag(flags, 'profile') ?? 'leandeploy';
      const region = getStringFlag(flags, 'region') ?? 'ap-south-1';
      const bucket =
        getStringFlag(flags, 'bucket') ??
        'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb';
      const manifestPath =
        getStringFlag(flags, 'manifest') ??
        path.join(repoRoot, 'build-artifacts', 'intelligent', 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BuildManifest;
      const lambda = new AwsLambdaAdapter({ profile, region });
      const store = new AwsS3StateStoreAdapter(bucket, { profile, region });
      const manager = new ReleaseManager(lambda, store);
      const result = await manager.executeRelease({
        environment: getStringFlag(flags, 'env') ?? 'dev',
        aliasName: getStringFlag(flags, 'alias') ?? 'live',
        manifest,
        repoRoot,
        uploadArtifactsToS3: flags.get('no-upload') !== true,
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'release-recover': {
      const profile = getStringFlag(flags, 'profile') ?? 'leandeploy';
      const region = getStringFlag(flags, 'region') ?? 'ap-south-1';
      const bucket =
        getStringFlag(flags, 'bucket') ??
        'leandeploystack-artifactsbucket2aac5544-uzrwsszcsqbb';
      const releaseId = getStringFlag(flags, 'release-id');
      if (!releaseId) {
        throw new Error('Missing --release-id <id> for release-recover.');
      }
      const lambda = new AwsLambdaAdapter({ profile, region });
      const store = new AwsS3StateStoreAdapter(bucket, { profile, region });
      const manager = new ReleaseManager(lambda, store);
      const recovered = await manager.recoverInterruptedRelease(
        getStringFlag(flags, 'env') ?? 'dev',
        releaseId,
      );
      console.log(JSON.stringify(recovered, null, 2));
      break;
    }

    case 'release-simulate': {
      const lambda = new InMemoryLambdaAdapter();
      const store = new InMemoryStateStoreAdapter();
      const manager = new ReleaseManager(lambda, store);

      const baselineState = await manager.initializeBaselineRelease({
        environment: 'sim',
        baselineCommit: 'sim-baseline-v1',
      });

      const sharedManifest = await runBuildPipeline({
        repoRoot,
        mode: 'intelligent',
        outputDir: path.join(repoRoot, 'build-artifacts', 'sim-release'),
        reuseCache: false,
        runChecks: false,
        changedFilesOverride: ['packages/shared/text.ts'],
        targetCommit: 'sim-shared-v2',
      });

      const successResult = await manager.executeRelease({
        environment: 'sim',
        manifest: sharedManifest,
        repoRoot,
        expectedBaseCommit: 'sim-baseline-v1',
      });

      lambda.failLiveVerifyFor.add('leandeploy-utility-service:3');
      const failureResult = await manager.executeRelease({
        environment: 'sim',
        manifest: { ...sharedManifest, gitCommit: 'sim-bad-v3' },
        repoRoot,
        expectedBaseCommit: 'sim-shared-v2',
      });

      console.log(
        JSON.stringify(
          {
            simulationMode: 'in-memory-adapters (no live AWS mutation)',
            baselineVersions: {
              'image-service': baselineState.services['image-service']?.liveVersion,
              'text-service': baselineState.services['text-service']?.liveVersion,
              'utility-service': baselineState.services['utility-service']?.liveVersion,
            },
            successfulRelease: {
              releaseId: successResult.releaseId,
              status: successResult.status,
              durationMs: successResult.durationMs,
              promotedServices: successResult.promotedServices,
              liveVersions: {
                'image-service': successResult.state.services['image-service']?.liveVersion,
                'text-service': successResult.state.services['text-service']?.liveVersion,
                'utility-service': successResult.state.services['utility-service']?.liveVersion,
              },
              lastSuccessfulCommit: successResult.state.lastSuccessfulCommit,
            },
            failedReleaseAndRollback: {
              releaseId: failureResult.releaseId,
              status: failureResult.status,
              durationMs: failureResult.durationMs,
              failureReason: failureResult.failureReason,
              promotedBeforeFailure: failureResult.promotedServices,
              rolledBackServices: failureResult.rolledBackServices,
              restoredVersions: {
                'image-service': (await lambda.getAlias('leandeploy-image-service', 'live'))?.functionVersion,
                'text-service': (await lambda.getAlias('leandeploy-text-service', 'live'))?.functionVersion,
                'utility-service': (await lambda.getAlias('leandeploy-utility-service', 'live'))?.functionVersion,
              },
              lastSuccessfulCommitPreserved: failureResult.state.lastSuccessfulCommit,
            },
          },
          null,
          2,
        ),
      );
      break;
    }

    default:
      console.log(
        [
          'LeanDeploy CLI commands:',
          '  plan [--base <sha>] [--head <sha>] [--files a,b] [--out path]',
          '  build --mode baseline|intelligent|path-based [--skip-checks] [--files a,b]',
          '  compare [--files a,b]',
          '  package-source [--out path]',
          '  benchmark [--out path]',
          '  showcase [--files a,b] [--serve]',
          '  release-simulate',
          '  release-discover [--profile leandeploy] [--region ap-south-1]',
          '  release-init-baseline --commit <sha> [--profile leandeploy]',
          '  release-apply [--manifest path] [--profile leandeploy]',
          '  release-recover --release-id <id> [--env dev] [--profile leandeploy]',
        ].join('\n'),
      );
      break;
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).stack ?? String(error));
  process.exit(1);
});
