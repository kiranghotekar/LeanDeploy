import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { BenchmarkReport } from '../../benchmarks/run-benchmark';
import { getHeadCommitSha } from '../dependency/git-diff';
import { DependencyGraph } from '../dependency/graph';
import { createDeploymentPlan } from '../dependency/planner';
import { compareBuilds, runBuildPipeline } from '../pipeline/builder';
import type { DeploymentState } from '../release/types';
import type { BuildManifest, DeploymentPlan } from '../types';

export interface ShowcaseData {
  readonly currentCommit: string;
  readonly plan: DeploymentPlan;
  readonly dependencyGraphEdges: readonly { readonly node: string; readonly dependsOn: readonly string[] }[];
  readonly baselineManifest: BuildManifest;
  readonly intelligentManifest: BuildManifest;
  readonly comparison: ReturnType<typeof compareBuilds>;
  readonly benchmarkReport: BenchmarkReport | null;
  readonly releaseState: DeploymentState | null;
}

function readJsonIfExists<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

export async function collectShowcaseData(options: {
  readonly repoRoot: string;
  readonly changedFilesOverride?: readonly string[];
}): Promise<ShowcaseData> {
  const graph = new DependencyGraph();
  const currentCommit = getHeadCommitSha(options.repoRoot);
  const changedFiles = options.changedFilesOverride ?? ['packages/shared/text.ts'];

  const plan = createDeploymentPlan({
    repoRoot: options.repoRoot,
    changedFilesOverride: changedFiles,
    targetCommit: currentCommit,
    graph,
  });

  const cachedBaseline = readJsonIfExists<BuildManifest>(
    path.join(options.repoRoot, 'build-artifacts', 'baseline', 'manifest.json'),
  );
  const baselineManifest =
    cachedBaseline && cachedBaseline.gitCommit === currentCommit
      ? cachedBaseline
      : await runBuildPipeline({
          repoRoot: options.repoRoot,
          mode: 'baseline',
          runChecks: false,
          reuseCache: false,
          targetCommit: currentCommit,
        });

  const cachedIntelligent = readJsonIfExists<BuildManifest>(
    path.join(options.repoRoot, 'build-artifacts', 'intelligent', 'manifest.json'),
  );
  const expectedFilesKey = JSON.stringify(plan.changedFiles);
  const cachedFilesKey = JSON.stringify(cachedIntelligent?.plan?.changedFiles ?? []);
  const intelligentManifest =
    cachedIntelligent &&
    cachedIntelligent.gitCommit === currentCommit &&
    cachedFilesKey === expectedFilesKey
      ? cachedIntelligent
      : await runBuildPipeline({
          repoRoot: options.repoRoot,
          mode: 'intelligent',
          runChecks: false,
          reuseCache: false,
          targetCommit: currentCommit,
          changedFilesOverride: changedFiles,
        });

  const comparison = compareBuilds(baselineManifest, intelligentManifest);

  const benchmarkReport = readJsonIfExists<BenchmarkReport>(
    path.join(options.repoRoot, 'build-artifacts', 'benchmarks', 'benchmark-report.json'),
  );

  const releaseState = readJsonIfExists<DeploymentState>(
    path.join(options.repoRoot, '.leandeploy', 'current-state.json'),
  );

  const dependencyGraphEdges = graph.getNodes().map((n) => ({
    node: n.id,
    dependsOn: n.dependsOn,
  }));

  return {
    currentCommit,
    plan,
    dependencyGraphEdges,
    baselineManifest,
    intelligentManifest,
    comparison,
    benchmarkReport,
    releaseState,
  };
}

export function renderCliShowcaseReport(data: ShowcaseData): string {
  const lines: string[] = [];
  lines.push('========================================================================');
  lines.push('  LeanDeploy — Cost-Aware Intelligent CI/CD Showcase Report');
  lines.push('========================================================================');
  lines.push(`Current Commit      : ${data.currentCommit}`);
  lines.push(
    `Changed Files       : ${data.plan.changedFiles.length > 0 ? data.plan.changedFiles.join(', ') : '(none)'}`,
  );
  lines.push('');
  lines.push('Dependency Graph:');
  for (const edge of data.dependencyGraphEdges) {
    const deps = edge.dependsOn.length > 0 ? edge.dependsOn.join(', ') : '(independent)';
    lines.push(`  - ${edge.node.padEnd(16)} -> depends on: ${deps}`);
  }
  lines.push('');
  lines.push(
    `Affected Services (${data.plan.summary.selectedCount}): ${data.plan.summary.selectedServiceNames.join(', ') || 'none'}`,
  );
  for (const svc of data.plan.selectedServices) {
    lines.push(`  [+] ${svc.service}: ${svc.reasons.join(' ')}`);
  }
  lines.push(
    `Skipped Services (${data.plan.summary.skippedCount}): ${data.plan.summary.skippedServiceNames.join(', ') || 'none'}`,
  );
  for (const svc of data.plan.skippedServices) {
    lines.push(`  [-] ${svc.service}: ${svc.reasons.join(' ')}`);
  }
  lines.push('');
  lines.push('Pipeline Build Comparison (Conventional vs LeanDeploy Intelligent):');
  lines.push(
    `  Conventional Built: ${data.comparison.servicesBuiltBaseline}/3 services | ${data.baselineManifest.actualMeasurements.totalDurationMs} ms | ${data.baselineManifest.actualMeasurements.totalZipBytes} bytes | est $${data.baselineManifest.estimatedAwsCosts.estimatedTotalUsd}`,
  );
  lines.push(
    `  Intelligent Built : ${data.comparison.servicesBuiltIntelligent}/3 services | ${data.intelligentManifest.actualMeasurements.totalDurationMs} ms | ${data.intelligentManifest.actualMeasurements.totalZipBytes} bytes | est $${data.intelligentManifest.estimatedAwsCosts.estimatedTotalUsd}`,
  );
  lines.push(
    `  Savings Summary   : ${data.comparison.servicesSkippedIntelligent} service(s) skipped | ${data.comparison.durationSavedMs} ms saved | ${data.comparison.zipBytesSaved} bytes saved | est ${data.comparison.estimatedCostReductionPercent}% cost reduction ($${data.comparison.estimatedCostSavedUsd})`,
  );
  lines.push('');

  if (data.benchmarkReport) {
    const rec = data.benchmarkReport.recoveryBenchmark;
    lines.push('Release & Automated Failure Recovery Status:');
    lines.push(
      `  Recovery Test     : Good=${rec.successfulReleaseStatus} (${rec.successfulReleaseDurationMs} ms) | Failed=${rec.partialPromotionFailureStatus} (${rec.rollbackDurationMs} ms)`,
    );
    lines.push(
      `  Restored Versions : image=${rec.restoredLiveVersions['image-service']}, text=${rec.restoredLiveVersions['text-service']}, utility=${rec.restoredLiveVersions['utility-service']}`,
    );
    lines.push(
      `  Preserved Baseline: ${rec.lastSuccessfulCommitPreserved ?? 'n/a'}`,
    );
  } else if (data.releaseState) {
    lines.push('Live Release State:');
    lines.push(`  Baseline Commit   : ${data.releaseState.lastSuccessfulCommit ?? 'none'}`);
    for (const [svc, rec] of Object.entries(data.releaseState.services)) {
      if (rec) {
        lines.push(
          `  - ${svc}: live=v${rec.liveVersion}, prev=${rec.previousVersion ?? 'none'}`,
        );
      }
    }
  } else {
    lines.push(
      'Release Status      : Run `npm run benchmark` for recovery benchmark metrics or release CLI for live S3 state.',
    );
  }

  lines.push('========================================================================');
  return lines.join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderHtmlShowcaseDashboard(data: ShowcaseData): string {
  const recovery = data.benchmarkReport?.recoveryBenchmark;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>LeanDeploy — Local Showcase Dashboard</title>
  <style>
    :root {
      --bg: #0f172a;
      --panel: #1e293b;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --green: #22c55e;
      --amber: #f59e0b;
      --blue: #38bdf8;
      --red: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1120px; margin: 0 auto; }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 24px;
    }
    h1 { margin: 0; font-size: 1.5rem; }
    .badge {
      background: #1d4ed8; color: #dbeafe; padding: 4px 10px; border-radius: 999px;
      font-size: 0.8rem; font-family: ui-monospace, monospace;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; margin-bottom: 24px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px;
    }
    .card h2 { margin: 0 0 8px; font-size: 0.9rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .metric { font-size: 1.65rem; font-weight: 700; color: var(--blue); }
    .metric.green { color: var(--green); }
    .section { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 20px; margin-bottom: 20px; }
    .section h2 { margin-top: 0; font-size: 1.1rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; font-size: 0.85em; }
    .pill-ok { color: var(--green); font-weight: 600; }
    .pill-skip { color: var(--amber); font-weight: 600; }
    .pill-fail { color: var(--red); font-weight: 600; }
    .note { color: var(--muted); font-size: 0.85rem; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>LeanDeploy — Cost-Aware Intelligent CI/CD</h1>
        <div class="note">Local static demonstration dashboard (zero external hosting or database)</div>
      </div>
      <span class="badge">Commit: ${escapeHtml(data.currentCommit.slice(0, 12))}</span>
    </header>

    <div class="grid">
      <div class="card">
        <h2>Selected / Skipped</h2>
        <div class="metric green">${data.plan.summary.selectedCount} built / ${data.plan.summary.skippedCount} skipped</div>
        <div class="note">Changed: ${escapeHtml(data.plan.changedFiles.join(', ') || 'none')}</div>
      </div>
      <div class="card">
        <h2>Measured Bundle Savings</h2>
        <div class="metric">${data.comparison.zipBytesSaved} bytes</div>
        <div class="note">${data.comparison.durationSavedMs} ms saved locally</div>
      </div>
      <div class="card">
        <h2>Estimated Cost Reduction</h2>
        <div class="metric green">${data.comparison.estimatedCostReductionPercent}%</div>
        <div class="note">Est. saved: $${data.comparison.estimatedCostSavedUsd} (modeled)</div>
      </div>
      <div class="card">
        <h2>Recovery Status</h2>
        <div class="metric">${escapeHtml(recovery ? recovery.partialPromotionFailureStatus : 'READY')}</div>
        <div class="note">${recovery ? `Rollback in ${recovery.rollbackDurationMs} ms` : 'Run benchmark for recovery trace'}</div>
      </div>
    </div>

    <div class="section">
      <h2>Dependency Graph &amp; Change Impact</h2>
      <table>
        <thead>
          <tr><th>Service</th><th>Dependencies</th><th>Decision</th><th>Reason</th></tr>
        </thead>
        <tbody>
          ${data.plan.selectedServices
            .map(
              (s) =>
                `<tr><td><code>${escapeHtml(s.service)}</code></td><td>${escapeHtml(
                  (data.dependencyGraphEdges.find((e) => e.node === s.service)?.dependsOn ?? []).join(', ') || 'independent',
                )}</td><td class="pill-ok">BUILD</td><td>${escapeHtml(s.reasons.join(' '))}</td></tr>`,
            )
            .join('')}
          ${data.plan.skippedServices
            .map(
              (s) =>
                `<tr><td><code>${escapeHtml(s.service)}</code></td><td>${escapeHtml(
                  (data.dependencyGraphEdges.find((e) => e.node === s.service)?.dependsOn ?? []).join(', ') || 'independent',
                )}</td><td class="pill-skip">SKIP</td><td>${escapeHtml(s.reasons.join(' '))}</td></tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>

    <div class="section">
      <h2>Conventional vs LeanDeploy Intelligent Comparison</h2>
      <table>
        <thead>
          <tr><th>Pipeline Mode</th><th>Services Built</th><th>Measured Duration</th><th>Total ZIP Size</th><th>Estimated AWS Cost (Modeled)</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>Conventional Full Build</td>
            <td>${data.comparison.servicesBuiltBaseline}</td>
            <td>${data.baselineManifest.actualMeasurements.totalDurationMs} ms</td>
            <td>${data.baselineManifest.actualMeasurements.totalZipBytes} bytes</td>
            <td>$${data.baselineManifest.estimatedAwsCosts.estimatedTotalUsd}</td>
          </tr>
          <tr>
            <td>LeanDeploy Intelligent</td>
            <td>${data.comparison.servicesBuiltIntelligent}</td>
            <td>${data.intelligentManifest.actualMeasurements.totalDurationMs} ms</td>
            <td>${data.intelligentManifest.actualMeasurements.totalZipBytes} bytes</td>
            <td>$${data.intelligentManifest.estimatedAwsCosts.estimatedTotalUsd}</td>
          </tr>
        </tbody>
      </table>
      <p class="note">${escapeHtml(data.intelligentManifest.estimatedAwsCosts.disclaimer)}</p>
    </div>

    ${
      data.benchmarkReport
        ? `<div class="section">
      <h2>Multi-Scenario Benchmark Results</h2>
      <table>
        <thead>
          <tr><th>Scenario</th><th>Conventional</th><th>Path-Based</th><th>LeanDeploy</th><th>Est. Savings vs Conv.</th></tr>
        </thead>
        <tbody>
          ${data.benchmarkReport.scenarios
            .map(
              (sc) =>
                `<tr><td>${escapeHtml(sc.scenarioName)}</td><td>${sc.conventional.servicesBuilt} built (${sc.conventional.elapsedDurationMs} ms)</td><td>${sc.pathBased.servicesBuilt} built (${sc.pathBased.elapsedDurationMs} ms)</td><td class="pill-ok">${sc.intelligent.servicesBuilt} built (${sc.intelligent.elapsedDurationMs} ms)</td><td>${sc.intelligentVsConventional.estimatedCostReductionPercent}%</td></tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>`
        : ''
    }
  </div>
</body>
</html>
`;
}

export async function generateAndServeShowcase(options: {
  readonly repoRoot: string;
  readonly changedFilesOverride?: readonly string[];
  readonly serve?: boolean;
  readonly port?: number;
}): Promise<{ readonly htmlPath: string; readonly cliReport: string }> {
  const data = await collectShowcaseData({
    repoRoot: options.repoRoot,
    changedFilesOverride: options.changedFilesOverride,
  });

  const cliReport = renderCliShowcaseReport(data);
  const htmlPath = path.join(options.repoRoot, 'build-artifacts', 'showcase.html');
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, renderHtmlShowcaseDashboard(data));

  if (options.serve) {
    const port = options.port ?? 4173;
    const html = fs.readFileSync(htmlPath, 'utf8');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((resolve) => {
      server.listen(port, '127.0.0.1', () => {
        console.log(`LeanDeploy showcase dashboard listening at http://127.0.0.1:${port}`);
        resolve();
      });
    });
  }

  return { htmlPath, cliReport };
}
