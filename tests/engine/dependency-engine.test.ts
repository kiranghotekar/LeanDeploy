import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeGitDiff } from '../../engine/dependency/git-diff';
import {
  DependencyCycleError,
  DependencyGraph,
  UnknownDependencyError,
} from '../../engine/dependency/graph';
import { createDeploymentPlan } from '../../engine/dependency/planner';

describe('engine/dependency', () => {
  const repoRoot = process.cwd();

  describe('DependencyGraph', () => {
    it('resolves direct and transitive dependencies and reverse impacts', () => {
      const graph = new DependencyGraph();
      expect(graph.getTransitiveDependencies('image-service')).toEqual([]);
      expect(graph.getTransitiveDependencies('text-service')).toEqual(['shared-text']);
      expect(graph.getTransitiveDependencies('utility-service')).toEqual(['shared-text']);

      const sharedImpacts = graph.resolveImpactedServices('shared-text');
      expect(Array.from(sharedImpacts.keys()).sort()).toEqual([
        'text-service',
        'utility-service',
      ]);
      expect(sharedImpacts.get('text-service')).toEqual([['shared-text', 'text-service']]);
    });

    it('resolves multi-hop transitive reverse dependencies', () => {
      const graph = new DependencyGraph([
        { id: 'core', kind: 'package', pathPrefix: 'packages/core/', dependsOn: [] },
        { id: 'text-lib', kind: 'package', pathPrefix: 'packages/text/', dependsOn: ['core'] },
        {
          id: 'text-service',
          kind: 'service',
          serviceName: 'text-service',
          pathPrefix: 'services/text-service/',
          dependsOn: ['text-lib'],
        },
      ]);

      expect(graph.getTransitiveDependencies('text-service')).toEqual(['core', 'text-lib']);
      const impacts = graph.resolveImpactedServices('core');
      expect(impacts.get('text-service')).toEqual([['core', 'text-lib', 'text-service']]);
    });

    it('detects dependency cycles and throws DependencyCycleError', () => {
      expect(
        () =>
          new DependencyGraph([
            { id: 'a', kind: 'package', pathPrefix: 'packages/a/', dependsOn: ['b'] },
            { id: 'b', kind: 'package', pathPrefix: 'packages/b/', dependsOn: ['c'] },
            { id: 'c', kind: 'package', pathPrefix: 'packages/c/', dependsOn: ['a'] },
          ]),
      ).toThrow(DependencyCycleError);
    });

    it('verifies actual TypeScript imports across the live LeanDeploy workspace', () => {
      const graph = new DependencyGraph();
      expect(() => graph.verifyWorkspaceImports(repoRoot)).not.toThrow();
    });

    it('rejects undeclared local imports instead of silently ignoring unknown dependencies', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-graph-'));
      try {
        fs.mkdirSync(path.join(tmpRoot, 'services', 'image-service'), { recursive: true });
        fs.mkdirSync(path.join(tmpRoot, 'packages', 'shared'), { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, 'packages', 'shared', 'text.ts'), 'export const x = 1;');
        fs.writeFileSync(
          path.join(tmpRoot, 'services', 'image-service', 'handler.ts'),
          "import { x } from '../../packages/shared/text'; export const handler = () => x;",
        );

        const graph = new DependencyGraph();
        expect(() => graph.verifyWorkspaceImports(tmpRoot)).toThrow(UnknownDependencyError);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('rejects dynamic non-literal imports and unlisted bare imports', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-dyn-'));
      try {
        fs.mkdirSync(path.join(tmpRoot, 'services', 'image-service'), { recursive: true });
        fs.writeFileSync(
          path.join(tmpRoot, 'package.json'),
          JSON.stringify({ name: 'test', dependencies: {} }),
        );
        fs.writeFileSync(
          path.join(tmpRoot, 'services', 'image-service', 'handler.ts'),
          'const target = "mod"; export const handler = async () => import(target);',
        );

        const graph = new DependencyGraph();
        expect(() => graph.verifyWorkspaceImports(tmpRoot)).toThrow(/Dynamic or non-literal/);

        fs.writeFileSync(
          path.join(tmpRoot, 'services', 'image-service', 'handler.ts'),
          "import { x } from 'packages/shared/text'; export const handler = async () => x;",
        );
        expect(() => graph.verifyWorkspaceImports(tmpRoot)).toThrow(/not a Node\.js built-in/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('createDeploymentPlan change impact matrix', () => {
    it.each([
      {
        label: 'image handler only',
        files: ['services/image-service/handler.ts'],
        expectedSelected: ['image-service'],
        expectedSkipped: ['text-service', 'utility-service'],
        fallback: false,
      },
      {
        label: 'text handler only',
        files: ['services/text-service/handler.ts'],
        expectedSelected: ['text-service'],
        expectedSkipped: ['image-service', 'utility-service'],
        fallback: false,
      },
      {
        label: 'utility handler only',
        files: ['services/utility-service/handler.ts'],
        expectedSelected: ['utility-service'],
        expectedSkipped: ['image-service', 'text-service'],
        fallback: false,
      },
      {
        label: 'shared text package',
        files: ['packages/shared/text.ts'],
        expectedSelected: ['text-service', 'utility-service'],
        expectedSkipped: ['image-service'],
        fallback: false,
      },
      {
        label: 'global package-lock.json',
        files: ['package-lock.json'],
        expectedSelected: ['image-service', 'text-service', 'utility-service'],
        expectedSkipped: [],
        fallback: true,
      },
      {
        label: 'global tsconfig.json',
        files: ['tsconfig.json'],
        expectedSelected: ['image-service', 'text-service', 'utility-service'],
        expectedSkipped: [],
        fallback: true,
      },
      {
        label: 'documentation only',
        files: ['README.md', 'docs/architecture.md'],
        expectedSelected: [],
        expectedSkipped: ['image-service', 'text-service', 'utility-service'],
        fallback: false,
      },
      {
        label: 'unknown unmapped source file (safe full-build fallback)',
        files: ['packages/unknown/helper.ts'],
        expectedSelected: ['image-service', 'text-service', 'utility-service'],
        expectedSkipped: [],
        fallback: true,
      },
    ])(
      'selects expected services for $label',
      ({ files, expectedSelected, expectedSkipped, fallback }) => {
        const plan = createDeploymentPlan({
          repoRoot,
          changedFilesOverride: files,
        });

        expect(plan.summary.selectedServiceNames).toEqual(expectedSelected);
        expect(plan.summary.skippedServiceNames).toEqual(expectedSkipped);
        expect(plan.fallbackToFullBuild).toBe(fallback);

        for (const decision of [...plan.selectedServices, ...plan.skippedServices]) {
          expect(decision.reasons.length).toBeGreaterThan(0);
        }
      },
    );
  });

  describe('analyzeGitDiff & baseline fallbacks', () => {
    it('falls back safely when baseline commit is missing, invalid, or divergent', () => {
      const missingPlan = createDeploymentPlan({
        repoRoot,
        baseCommit: null,
      });
      expect(missingPlan.baselineStatus).toBe('missing');
      expect(missingPlan.fallbackToFullBuild).toBe(true);
      expect(missingPlan.summary.selectedServiceNames).toEqual([
        'image-service',
        'text-service',
        'utility-service',
      ]);

      const invalidPlan = createDeploymentPlan({
        repoRoot,
        baseCommit: 'deadbeef00000000000000000000000000000000',
      });
      expect(invalidPlan.baselineStatus).toBe('invalid');
      expect(invalidPlan.fallbackToFullBuild).toBe(true);
    });

    it('detects changed files from real git history and rejects divergent branches safely', () => {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-git-'));
      try {
        const git = (args: string[]): string =>
          execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8' }).trim();

        git(['init', '-b', 'main']);
        git(['config', 'user.name', 'LeanDeploy Test']);
        git(['config', 'user.email', 'test@leandeploy.local']);

        fs.mkdirSync(path.join(tmpRepo, 'packages', 'shared'), { recursive: true });
        fs.mkdirSync(path.join(tmpRepo, 'services', 'image-service'), { recursive: true });
        fs.mkdirSync(path.join(tmpRepo, 'services', 'text-service'), { recursive: true });
        fs.mkdirSync(path.join(tmpRepo, 'services', 'utility-service'), { recursive: true });

        fs.writeFileSync(path.join(tmpRepo, 'packages', 'shared', 'text.ts'), 'export const a = 1;');
        fs.writeFileSync(
          path.join(tmpRepo, 'services', 'image-service', 'handler.ts'),
          'export const handler = async () => ({});',
        );
        fs.writeFileSync(
          path.join(tmpRepo, 'services', 'text-service', 'handler.ts'),
          "import { a } from '../../packages/shared/text'; export const handler = async () => ({ a });",
        );
        fs.writeFileSync(
          path.join(tmpRepo, 'services', 'utility-service', 'handler.ts'),
          "import { a } from '../../packages/shared/text'; export const handler = async () => ({ a });",
        );

        git(['add', '.']);
        git(['commit', '-m', 'base commit']);
        const baseSha = git(['rev-parse', 'HEAD']);

        // Second commit modifying shared text
        fs.writeFileSync(path.join(tmpRepo, 'packages', 'shared', 'text.ts'), 'export const a = 2;');
        git(['add', '.']);
        git(['commit', '-m', 'update shared text']);

        const validPlan = createDeploymentPlan({
          repoRoot: tmpRepo,
          baseCommit: baseSha,
          targetCommit: 'HEAD',
        });
        expect(validPlan.baselineStatus).toBe('valid');
        expect(validPlan.fallbackToFullBuild).toBe(false);
        expect(validPlan.changedFiles).toEqual(['packages/shared/text.ts']);
        expect(validPlan.summary.selectedServiceNames).toEqual([
          'text-service',
          'utility-service',
        ]);

        // Orphan divergent commit
        git(['checkout', '--orphan', 'divergent']);
        fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Divergent');
        git(['add', 'README.md']);
        git(['commit', '-m', 'orphan commit']);

        const diffDivergent = analyzeGitDiff({
          repoRoot: tmpRepo,
          baseCommit: baseSha,
          targetCommit: 'HEAD',
        });
        expect(diffDivergent.status).toBe('divergent');
        expect(diffDivergent.fallbackReason).toMatch(/not an ancestor/i);
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    }, 20_000);
  });
});
