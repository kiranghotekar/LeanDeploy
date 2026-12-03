import * as fs from 'node:fs';
import { builtinModules } from 'node:module';
import * as path from 'node:path';
import type { ServiceName, WorkspaceNode } from '../types';
import { SERVICE_NAMES } from '../types';

export class DependencyCycleError extends Error {
  public readonly cyclePath: readonly string[];

  constructor(cyclePath: readonly string[]) {
    super(`Cyclic dependency detected: ${cyclePath.join(' -> ')}`);
    this.name = 'DependencyCycleError';
    this.cyclePath = cyclePath;
  }
}

export class UnknownDependencyError extends Error {
  public readonly sourceFile: string;
  public readonly importSpecifier: string;

  constructor(sourceFile: string, importSpecifier: string, detail: string) {
    super(`Unknown dependency in ${sourceFile} ("${importSpecifier}"): ${detail}`);
    this.name = 'UnknownDependencyError';
    this.sourceFile = sourceFile;
    this.importSpecifier = importSpecifier;
  }
}

/**
 * Canonical workspace dependency graph for LeanDeploy services and shared packages.
 */
export const DEFAULT_WORKSPACE_NODES: readonly WorkspaceNode[] = [
  {
    id: 'shared-text',
    kind: 'package',
    pathPrefix: 'packages/shared/text.ts',
    dependsOn: [],
  },
  {
    id: 'image-service',
    kind: 'service',
    serviceName: 'image-service',
    pathPrefix: 'services/image-service/',
    entryFile: 'services/image-service/handler.ts',
    dependsOn: [],
  },
  {
    id: 'text-service',
    kind: 'service',
    serviceName: 'text-service',
    pathPrefix: 'services/text-service/',
    entryFile: 'services/text-service/handler.ts',
    dependsOn: ['shared-text'],
  },
  {
    id: 'utility-service',
    kind: 'service',
    serviceName: 'utility-service',
    pathPrefix: 'services/utility-service/',
    entryFile: 'services/utility-service/handler.ts',
    dependsOn: ['shared-text'],
  },
];

export const SERVICE_FUNCTION_NAMES: Readonly<Record<ServiceName, string>> = {
  'image-service': 'leandeploy-image-service',
  'text-service': 'leandeploy-text-service',
  'utility-service': 'leandeploy-utility-service',
};

export function normalizePosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Deterministic workspace dependency graph with cycle validation,
 * forward/transitive resolution, reverse dependency traversal, and static TypeScript import verification.
 */
export class DependencyGraph {
  private readonly nodesById: Map<string, WorkspaceNode>;
  private readonly reverseAdjacency: Map<string, string[]>;

  constructor(nodes: readonly WorkspaceNode[] = DEFAULT_WORKSPACE_NODES) {
    this.nodesById = new Map();
    this.reverseAdjacency = new Map();

    for (const node of nodes) {
      if (this.nodesById.has(node.id)) {
        throw new Error(`Duplicate dependency graph node id: "${node.id}"`);
      }
      this.nodesById.set(node.id, node);
      this.reverseAdjacency.set(node.id, []);
    }

    for (const node of nodes) {
      for (const depId of node.dependsOn) {
        if (!this.nodesById.has(depId)) {
          throw new UnknownDependencyError(
            node.pathPrefix,
            depId,
            `Node "${node.id}" declares unknown dependency "${depId}".`,
          );
        }
        this.reverseAdjacency.get(depId)!.push(node.id);
      }
    }

    this.assertAcyclic();
  }

  public getNodes(): readonly WorkspaceNode[] {
    return Array.from(this.nodesById.values());
  }

  public getNode(nodeId: string): WorkspaceNode | undefined {
    return this.nodesById.get(nodeId);
  }

  /**
   * Resolves all direct and transitive dependencies of `nodeId`.
   */
  public getTransitiveDependencies(nodeId: string): readonly string[] {
    const start = this.nodesById.get(nodeId);
    if (!start) {
      throw new Error(`Unknown graph node "${nodeId}"`);
    }

    const visited = new Set<string>();
    const queue = [...start.dependsOn];
    while (queue.length > 0) {
      const depId = queue.shift()!;
      if (visited.has(depId)) {
        continue;
      }
      visited.add(depId);
      const depNode = this.nodesById.get(depId);
      if (depNode) {
        for (const nestedDep of depNode.dependsOn) {
          if (!visited.has(nestedDep)) {
            queue.push(nestedDep);
          }
        }
      }
    }

    return Array.from(visited).sort();
  }

  /**
   * Performs reverse dependency traversal from a changed node to find every affected
   * service along with explicit impact chains (for example, ["shared-text", "text-service"]).
   */
  public resolveImpactedServices(nodeId: string): ReadonlyMap<ServiceName, readonly string[][]> {
    const start = this.nodesById.get(nodeId);
    if (!start) {
      throw new Error(`Unknown graph node "${nodeId}"`);
    }

    const impactMap = new Map<ServiceName, string[][]>();
    const queue: Array<{ readonly currentId: string; readonly chain: string[] }> = [
      { currentId: nodeId, chain: [nodeId] },
    ];
    const visitedPairs = new Set<string>();

    while (queue.length > 0) {
      const item = queue.shift()!;
      const node = this.nodesById.get(item.currentId);
      if (!node) {
        continue;
      }

      if (node.kind === 'service' && node.serviceName) {
        const existingChains = impactMap.get(node.serviceName) ?? [];
        existingChains.push(item.chain);
        impactMap.set(node.serviceName, existingChains);
      }

      const dependents = [...(this.reverseAdjacency.get(item.currentId) ?? [])].sort();
      for (const dependentId of dependents) {
        const edgeKey = `${item.currentId}->${dependentId}`;
        if (visitedPairs.has(edgeKey)) {
          continue;
        }
        visitedPairs.add(edgeKey);
        queue.push({
          currentId: dependentId,
          chain: [...item.chain, dependentId],
        });
      }
    }

    return impactMap;
  }

  /**
   * Maps a workspace-relative file path to the matching graph node, if any.
   * Prefers the longest matching path prefix so specific files match before directories.
   */
  public matchFileToNode(relativePath: string): WorkspaceNode | undefined {
    const normalized = normalizePosixPath(relativePath);
    const candidates = this.getNodes()
      .filter((node) => {
        const prefix = normalizePosixPath(node.pathPrefix);
        return prefix.endsWith('/')
          ? normalized.startsWith(prefix)
          : normalized === prefix || normalized.startsWith(`${prefix}/`);
      })
      .sort((a, b) => b.pathPrefix.length - a.pathPrefix.length);

    return candidates[0];
  }

  /**
   * Scans TypeScript source files inside declared `services/` and `packages/` nodes and
   * verifies that every local relative, bare, or dynamic import is explicitly accounted for.
   * Throws `UnknownDependencyError` if an undeclared, unlisted, or dynamic dependency is detected.
   */
  public verifyWorkspaceImports(repoRoot: string): void {
    const filesToScan = collectWorkspaceTsFiles(repoRoot, ['services', 'packages']);
    const declaredPackages = loadDeclaredNpmPackages(repoRoot);
    const builtins = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));

    for (const relFile of filesToScan) {
      const ownerNode = this.matchFileToNode(relFile);
      if (!ownerNode) {
        throw new UnknownDependencyError(
          relFile,
          relFile,
          'Source file under services/ or packages/ is not registered in the dependency graph.',
        );
      }

      const absFile = path.join(repoRoot, relFile);
      const sourceText = fs.readFileSync(absFile, 'utf8');
      const analysis = analyzeImports(absFile, sourceText);

      if (analysis.dynamicCalls.length > 0) {
        throw new UnknownDependencyError(
          relFile,
          analysis.dynamicCalls[0]!,
          'Dynamic or non-literal import/require expressions cannot be statically verified.',
        );
      }

      const allowedDeps = new Set([ownerNode.id, ...this.getTransitiveDependencies(ownerNode.id)]);

      for (const specifier of analysis.staticSpecifiers) {
        if (specifier.startsWith('node:')) {
          const modName = specifier.slice('node:'.length);
          if (!builtins.has(modName) && !builtins.has(modName.split('/')[0] ?? '')) {
            throw new UnknownDependencyError(
              relFile,
              specifier,
              `Unknown Node.js built-in module "${specifier}".`,
            );
          }
          continue;
        }

        if (!specifier.startsWith('.')) {
          const packageRoot = extractNpmPackageRoot(specifier);
          if (builtins.has(specifier) || builtins.has(packageRoot) || declaredPackages.has(packageRoot)) {
            continue;
          }
          throw new UnknownDependencyError(
            relFile,
            specifier,
            `Bare/non-relative import "${specifier}" is not a Node.js built-in or declared package.json dependency.`,
          );
        }

        const resolvedRel = resolveRelativeTsImport(repoRoot, absFile, specifier);
        if (!resolvedRel) {
          throw new UnknownDependencyError(
            relFile,
            specifier,
            'Relative import target could not be resolved on disk.',
          );
        }

        const targetNode = this.matchFileToNode(resolvedRel);
        if (!targetNode) {
          throw new UnknownDependencyError(
            relFile,
            specifier,
            `Resolved target "${resolvedRel}" is not registered in the dependency graph.`,
          );
        }

        if (!allowedDeps.has(targetNode.id)) {
          throw new UnknownDependencyError(
            relFile,
            specifier,
            `Node "${ownerNode.id}" imports "${targetNode.id}" (${resolvedRel}) without declaring it in the dependency graph.`,
          );
        }
      }
    }
  }

  private assertAcyclic(): void {
    const state = new Map<string, 'visiting' | 'visited'>();
    const stack: string[] = [];

    const visit = (nodeId: string): void => {
      const currentState = state.get(nodeId);
      if (currentState === 'visited') {
        return;
      }
      if (currentState === 'visiting') {
        const cycleStart = stack.indexOf(nodeId);
        const cycle = [...stack.slice(cycleStart), nodeId];
        throw new DependencyCycleError(cycle);
      }

      state.set(nodeId, 'visiting');
      stack.push(nodeId);

      const node = this.nodesById.get(nodeId);
      if (node) {
        for (const depId of node.dependsOn) {
          visit(depId);
        }
      }

      stack.pop();
      state.set(nodeId, 'visited');
    };

    for (const nodeId of this.nodesById.keys()) {
      if (!state.has(nodeId)) {
        visit(nodeId);
      }
    }
  }
}

function stripCommentsPreservingStrings(sourceText: string): string {
  let output = '';
  let index = 0;

  while (index < sourceText.length) {
    const ch = sourceText[index]!;
    const next = sourceText[index + 1];

    if (ch === '/' && next === '/') {
      index += 2;
      while (index < sourceText.length && sourceText[index] !== '\n') {
        index += 1;
      }
      output += ' ';
      continue;
    }

    if (ch === '/' && next === '*') {
      index += 2;
      while (
        index < sourceText.length &&
        !(sourceText[index] === '*' && sourceText[index + 1] === '/')
      ) {
        index += 1;
      }
      index += 2;
      output += ' ';
      continue;
    }

    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      output += ch;
      index += 1;
      while (index < sourceText.length) {
        const inner = sourceText[index]!;
        output += inner;
        if (inner === '\\' && index + 1 < sourceText.length) {
          index += 1;
          output += sourceText[index]!;
        } else if (inner === quote) {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }

    output += ch;
    index += 1;
  }

  return output;
}

export interface ImportAnalysisResult {
  readonly staticSpecifiers: readonly string[];
  readonly dynamicCalls: readonly string[];
}

function loadDeclaredNpmPackages(repoRoot: string): Set<string> {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return new Set();
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
}

function extractNpmPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return scope && name ? `${scope}/${name}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

/**
 * Extracts static ESM `import`/`export ... from`, side-effect imports, and CommonJS `require(...)`
 * specifiers while explicitly capturing dynamic/non-literal `import(...)` or `require(...)` calls.
 */
export function analyzeImports(_fileName: string, sourceText: string): ImportAnalysisResult {
  const sanitized = stripCommentsPreservingStrings(sourceText);
  const staticSpecifiers: string[] = [];
  const dynamicCalls: string[] = [];

  const staticPatterns = [
    /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:\{[^}]*\}|\*\s*(?:as\s+[\w$]+)?|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s+from\s+['"]([^'"]+)['"]/g,
    /(?:^|[\s;])import\s+['"]([^'"]+)['"]/g,
    /(?:^|[\s;])import\s+[\w$]+\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];

  for (const regex of staticPatterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(sanitized)) !== null) {
      if (match[1]) {
        staticSpecifiers.push(match[1]);
      }
    }
  }

  // Inspect EVERY call-form `require(...)` or `import(...)` so non-literal arguments are never ignored.
  const callRegex = /(?:^|[^\w$.])(require|import)\s*\(([^)]*)\)/g;
  let callMatch: RegExpExecArray | null;
  while ((callMatch = callRegex.exec(sanitized)) !== null) {
    const kind = callMatch[1]!;
    const arg = (callMatch[2] ?? '').trim();
    const literalMatch = /^['"]([^'"]+)['"]$/.exec(arg);
    if (literalMatch && literalMatch[1]) {
      staticSpecifiers.push(literalMatch[1]);
    } else {
      dynamicCalls.push(`${kind}(${arg})`);
    }
  }

  return {
    staticSpecifiers: Array.from(new Set(staticSpecifiers)),
    dynamicCalls: Array.from(new Set(dynamicCalls)),
  };
}

/**
 * Convenience wrapper returning statically resolved module specifiers.
 */
export function extractStaticImportSpecifiers(fileName: string, sourceText: string): string[] {
  return [...analyzeImports(fileName, sourceText).staticSpecifiers];
}

function resolveRelativeTsImport(
  repoRoot: string,
  fromFile: string,
  specifier: string,
): string | null {
  const basePath = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.mts`,
    `${basePath}.js`,
    path.join(basePath, 'index.ts'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return normalizePosixPath(path.relative(repoRoot, candidate));
    }
  }

  return null;
}

function collectWorkspaceTsFiles(repoRoot: string, topDirs: readonly string[]): string[] {
  const results: string[] = [];

  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) {
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        results.push(normalizePosixPath(path.relative(repoRoot, fullPath)));
      }
    }
  };

  for (const dir of topDirs) {
    walk(path.join(repoRoot, dir));
  }

  return results.sort();
}

export function getAllServiceNames(): readonly ServiceName[] {
  return [...SERVICE_NAMES];
}
