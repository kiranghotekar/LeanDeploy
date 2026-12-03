import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import * as esbuild from 'esbuild';
import JSZip from 'jszip';
import {
  DependencyGraph,
  normalizePosixPath,
  SERVICE_FUNCTION_NAMES,
} from '../dependency/graph';
import type { ServiceName } from '../types';

const DETERMINISTIC_ZIP_DATE = new Date('2026-01-01T00:00:00.000Z');

export interface PackageServiceResult {
  readonly service: ServiceName;
  readonly functionName: string;
  readonly bundlePath: string;
  readonly zipPath: string;
  readonly bundleSha256: string;
  readonly zipSha256: string;
  readonly sourceFingerprint: string;
  readonly bundleSizeBytes: number;
  readonly zipSizeBytes: number;
  readonly durationMs: number;
}

export function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export const BUNDLER_CONFIG_SIGNATURE = 'esbuild:platform=node:target=node24:format=cjs:minify=true';

/**
 * Computes a deterministic SHA-256 fingerprint across a service's own files,
 * its transitive dependency files (e.g., packages/shared/text.ts), package manifests,
 * TypeScript config, and bundler target/format configuration.
 */
export function computeServiceSourceFingerprint(
  repoRoot: string,
  service: ServiceName,
  graph: DependencyGraph = new DependencyGraph(),
): string {
  const transitiveIds = [service, ...graph.getTransitiveDependencies(service)];
  const filesToHash = new Set<string>(['package.json', 'package-lock.json', 'tsconfig.json']);

  for (const nodeId of transitiveIds) {
    const node = graph.getNode(nodeId);
    if (!node) {
      continue;
    }
    const targetPath = path.join(repoRoot, node.pathPrefix);
    if (!fs.existsSync(targetPath)) {
      continue;
    }
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) {
      filesToHash.add(normalizePosixPath(node.pathPrefix));
    } else if (stat.isDirectory()) {
      collectFilesRecursively(repoRoot, targetPath, filesToHash);
    }
  }

  const hash = createHash('sha256');
  hash.update(BUNDLER_CONFIG_SIGNATURE);
  hash.update('\0');
  for (const relPath of Array.from(filesToHash).sort()) {
    const absPath = path.join(repoRoot, relPath);
    if (!fs.existsSync(absPath)) {
      continue;
    }
    hash.update(relPath);
    hash.update('\0');
    hash.update(fs.readFileSync(absPath));
    hash.update('\0');
  }

  return hash.digest('hex');
}

function collectFilesRecursively(repoRoot: string, dir: string, output: Set<string>): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursively(repoRoot, fullPath, output);
    } else if (entry.isFile()) {
      output.add(normalizePosixPath(path.relative(repoRoot, fullPath)));
    }
  }
}

/**
 * Bundles a TypeScript Lambda handler using local esbuild (CJS, node24 target) and
 * packages an independently deployable ZIP archive with deterministic timestamps.
 */
export async function bundleAndPackageService(args: {
  readonly repoRoot: string;
  readonly service: ServiceName;
  readonly outDir: string;
  readonly graph?: DependencyGraph;
}): Promise<PackageServiceResult> {
  const startedAt = performance.now();
  const graph = args.graph ?? new DependencyGraph();
  const node = graph.getNode(args.service);
  if (!node || !node.entryFile) {
    throw new Error(`Service "${args.service}" does not have a configured entryFile.`);
  }

  const entryPath = path.join(args.repoRoot, node.entryFile);
  const serviceOutDir = path.join(args.outDir, args.service);
  fs.mkdirSync(serviceOutDir, { recursive: true });

  const bundlePath = path.join(serviceOutDir, 'index.js');
  const mapPath = path.join(serviceOutDir, 'index.js.map');

  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    minify: true,
    sourcemap: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
  });

  const bundleBytes = fs.readFileSync(bundlePath);
  const mapBytes = fs.existsSync(mapPath) ? fs.readFileSync(mapPath) : null;

  const zip = new JSZip();
  zip.file('index.js', bundleBytes, { date: DETERMINISTIC_ZIP_DATE });
  if (mapBytes) {
    zip.file('index.js.map', mapBytes, { date: DETERMINISTIC_ZIP_DATE });
  }

  const zipBuffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });

  const zipPath = path.join(args.outDir, `${args.service}.zip`);
  fs.writeFileSync(zipPath, zipBuffer);

  const sourceFingerprint = computeServiceSourceFingerprint(args.repoRoot, args.service, graph);
  const durationMs = Number((performance.now() - startedAt).toFixed(2));

  return {
    service: args.service,
    functionName: SERVICE_FUNCTION_NAMES[args.service],
    bundlePath: normalizePosixPath(path.relative(args.repoRoot, bundlePath)),
    zipPath: normalizePosixPath(path.relative(args.repoRoot, zipPath)),
    bundleSha256: sha256Buffer(bundleBytes),
    zipSha256: sha256Buffer(zipBuffer),
    sourceFingerprint,
    bundleSizeBytes: bundleBytes.byteLength,
    zipSizeBytes: zipBuffer.byteLength,
    durationMs,
  };
}

/**
 * Packages repository source files (excluding node_modules, dist, cdk.out, .git, secrets)
 * into a clean ZIP suitable for S3 upload to AWS CodeBuild.
 */
export async function packageRepositorySourceZip(args: {
  readonly repoRoot: string;
  readonly outputZipPath: string;
}): Promise<{ readonly zipPath: string; readonly zipSha256: string; readonly sizeBytes: number; readonly fileCount: number }> {
  const zip = new JSZip();
  const includedRoots = [
    'infra',
    'services',
    'packages',
    'engine',
    'tests',
    'benchmarks',
    'docs',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'vitest.config.mts',
    'buildspec.yml',
    'cdk.json',
    'README.md',
  ];

  let fileCount = 0;

  const addFile = (absPath: string, relPosix: string): void => {
    const content = fs.readFileSync(absPath);
    zip.file(relPosix, content, { date: DETERMINISTIC_ZIP_DATE });
    fileCount += 1;
  };

  const walk = (absDir: string): void => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === 'cdk.out' ||
        entry.name === '.git' ||
        entry.name === 'build-artifacts' ||
        entry.name.startsWith('.env')
      ) {
        continue;
      }
      const fullPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        addFile(fullPath, normalizePosixPath(path.relative(args.repoRoot, fullPath)));
      }
    }
  };

  for (const item of includedRoots) {
    const full = path.join(args.repoRoot, item);
    if (!fs.existsSync(full)) {
      continue;
    }
    const stat = fs.statSync(full);
    if (stat.isFile()) {
      addFile(full, normalizePosixPath(item));
    } else if (stat.isDirectory()) {
      walk(full);
    }
  }

  fs.mkdirSync(path.dirname(args.outputZipPath), { recursive: true });
  const zipBuffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });
  fs.writeFileSync(args.outputZipPath, zipBuffer);

  return {
    zipPath: normalizePosixPath(path.relative(args.repoRoot, args.outputZipPath)),
    zipSha256: sha256Buffer(zipBuffer),
    sizeBytes: zipBuffer.byteLength,
    fileCount,
  };
}
