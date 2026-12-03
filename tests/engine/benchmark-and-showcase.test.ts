import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runBenchmarkSuite } from '../../benchmarks/run-benchmark';
import {
  collectShowcaseData,
  renderCliShowcaseReport,
  renderHtmlShowcaseDashboard,
} from '../../engine/showcase/report';

describe('benchmarks and showcase', () => {
  const repoRoot = process.cwd();

  it('executes multi-scenario benchmarks comparing conventional, path-based, and LeanDeploy pipelines', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leandeploy-bench-'));
    try {
      const reportPath = path.join(tmpDir, 'benchmark-report.json');
      const report = await runBenchmarkSuite({
        repoRoot,
        outputJsonPath: reportPath,
      });

      expect(fs.existsSync(reportPath)).toBe(true);
      expect(report.scenarios).toHaveLength(5);

      const sharedScenario = report.scenarios.find(
        (s) => s.scenarioId === 'shared-text-change',
      );
      expect(sharedScenario?.conventional.servicesBuilt).toBe(3);
      expect(sharedScenario?.pathBased.servicesBuilt).toBe(3);
      expect(sharedScenario?.intelligent.servicesBuilt).toBe(2);
      expect(sharedScenario?.intelligent.servicesSkipped).toBe(1);

      const docsScenario = report.scenarios.find((s) => s.scenarioId === 'docs-only-change');
      expect(docsScenario?.intelligent.servicesBuilt).toBe(0);
      expect(docsScenario?.intelligent.servicesSkipped).toBe(3);

      expect(report.totals.intelligentServicesBuilt).toBeLessThan(
        report.totals.conventionalServicesBuilt,
      );
      expect(report.totals.intelligentServicesBuilt).toBeLessThan(
        report.totals.pathBasedServicesBuilt,
      );
      expect(report.recoveryBenchmark.partialPromotionFailureStatus).toBe('ROLLED_BACK');
      expect(report.recoveryBenchmark.restoredLiveVersions).toEqual({
        'image-service': '1',
        'text-service': '2',
        'utility-service': '2',
      });
      expect(report.recoveryBenchmark.lastSuccessfulCommitPreserved).toBe(
        'bbbb222222222222222222222222222222222222',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('renders CLI showcase report and static HTML dashboard without external dependencies', async () => {
    const data = await collectShowcaseData({
      repoRoot,
      changedFilesOverride: ['packages/shared/text.ts'],
    });

    const cliReport = renderCliShowcaseReport(data);
    expect(cliReport).toContain('Current Commit');
    expect(cliReport).toContain('Dependency Graph');
    expect(cliReport).toContain('Affected Services (2): text-service, utility-service');
    expect(cliReport).toContain('Skipped Services (1): image-service');
    expect(cliReport).toContain('Intelligent Built : 2/3 services');
    expect(cliReport).toContain('Savings Summary');

    const html = renderHtmlShowcaseDashboard(data);
    expect(html).toContain('LeanDeploy — Cost-Aware Intelligent CI/CD');
    expect(html).toContain('Dependency Graph &amp; Change Impact');
    expect(html).toContain('Conventional vs LeanDeploy Intelligent Comparison');
  }, 20_000);
});
