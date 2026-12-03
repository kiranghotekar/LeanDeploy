# Dependency Intelligence Engine

The intelligence engine (`engine/dependency/`) eliminates unnecessary builds and deployments while guaranteeing safety under missing baselines, global configuration edits, and unknown source dependencies.

## Change-Impact Resolution Flow

```mermaid
flowchart TD
    Start["Input: Base Commit + Target Commit (or Changed Files)"] --> VerifyImports["Scan services/ & packages/ Static Imports"]
    VerifyImports -->|"Undeclared local import"| FallbackFull["Safe Full-Build Fallback (All 3 Services)"]
    VerifyImports -->|"All imports valid"| DiffCheck["Analyze Git Diff (baseCommit..targetCommit)"]
    DiffCheck -->|"Missing / Invalid / Divergent baseline"| FallbackFull
    DiffCheck -->|"Valid ancestor diff"| Classify["Classify Changed Files"]
    Classify -->|"Matches graph node (service or package)"| ReverseBFS["Reverse Dependency Traversal"]
    Classify -->|"Global config / lockfile / infra / engine"| FallbackFull
    Classify -->|"Unknown unmapped path"| FallbackFull
    Classify -->|"Docs / markdown / tests only"| SkipCheck["0 Runtime Services Selected"]
    ReverseBFS --> PlanOut["Emit Structured DeploymentPlan JSON"]
    FallbackFull --> PlanOut
    SkipCheck --> PlanOut
```

## Workspace Dependency Graph

```mermaid
flowchart LR
    SharedText["packages/shared/text.ts (shared-text)"] --> TextSvc["services/text-service/handler.ts"]
    SharedText --> UtilSvc["services/utility-service/handler.ts"]
    ImgSvc["services/image-service/handler.ts (independent)"]
```

- **Direct & Transitive Resolution:** `DependencyGraph.getTransitiveDependencies(nodeId)` computes all forward dependencies across arbitrary hop depths.
- **Reverse Traversal:** `DependencyGraph.resolveImpactedServices(nodeId)` performs breadth-first traversal along reverse edges (`shared-text -> text-service`, `shared-text -> utility-service`) and records explicit `impactChains` for auditability.
- **Cycle Detection:** `DependencyGraph.assertAcyclic()` runs 3-color depth-first search at construction time and throws `DependencyCycleError` with the exact offending cycle path (`a -> b -> c -> a`).

## Guardrails Against False Negatives

1. **Static Import Verification (`verifyWorkspaceImports`):**
   - Scans every `.ts` file under `services/` and `packages/` (comment-stripped lexer handling ESM `import`, `export ... from`, dynamic `import(...)`, and CommonJS `require(...)`).
   - If a file imports a local module not declared in `DEFAULT_WORKSPACE_NODES` (for example, if `image-service` secretly imported `packages/shared/text.ts`), `verifyWorkspaceImports()` throws `UnknownDependencyError` and the planner falls back safely to a full build.
2. **Unmapped Path Protection:**
   - Any modified file that is neither mapped to a graph node nor classified as non-runtime documentation/test (`README.md`, `docs/**`, `benchmarks/**`, `tests/**`, `*.md`) triggers a safe full build rather than silently ignoring unknown code.
3. **Git Baseline Integrity (`analyzeGitDiff`):**
   - Validates `baseCommit` format, verifies commit existence (`git cat-file` / `rev-parse --verify <sha>^{commit}`), and checks ancestry (`git merge-base --is-ancestor`).
   - Missing, invalid, or force-pushed/divergent baselines force `fallbackToFullBuild: true` with an explicit `fallbackReason`.

## Verified Change-Impact Matrix

| Change Scenario | Affected Nodes | Services Selected | Services Skipped | Fallback? |
| :--- | :--- | :--- | :--- | :--- |
| `services/image-service/handler.ts` | `image-service` | `image-service` | `text-service`, `utility-service` | No |
| `services/text-service/handler.ts` | `text-service` | `text-service` | `image-service`, `utility-service` | No |
| `services/utility-service/handler.ts` | `utility-service` | `utility-service` | `image-service`, `text-service` | No |
| `packages/shared/text.ts` | `shared-text` | `text-service`, `utility-service` | `image-service` | No |
| `package-lock.json` / `tsconfig.json` | Global | All 3 services | None | Yes |
| `README.md`, `docs/architecture.md` | Non-runtime | None (`[]`) | All 3 services | No |
| `packages/unknown/helper.ts` | Unmapped | All 3 services | None | Yes |

## CLI Usage

```bash
# Plan from explicit files
npm run plan -- --files packages/shared/text.ts

# Plan against a real baseline commit SHA
npm run plan -- --base 3f957ff --head HEAD
```
