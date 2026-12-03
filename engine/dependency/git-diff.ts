import { execFileSync } from 'node:child_process';
import type { GitDiffAnalysis } from '../types';
import { normalizePosixPath } from './graph';

export interface GitCommandRunner {
  run(repoRoot: string, args: readonly string[]): string;
}

export const defaultGitRunner: GitCommandRunner = {
  run(repoRoot: string, args: readonly string[]): string {
    return execFileSync('git', [...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  },
};

export interface AnalyzeGitDiffOptions {
  readonly repoRoot: string;
  readonly baseCommit?: string | null;
  readonly targetCommit?: string;
  readonly gitRunner?: GitCommandRunner;
}

const VALID_GIT_REF_PATTERN = /^[0-9A-Za-z._/-]{4,64}$/;

/**
 * Resolves the target commit SHA (defaults to HEAD) and compares against `baseCommit`.
 * Automatically detects missing, invalid, or divergent baselines so callers fall back
 * safely to a full build rather than missing impacted services.
 */
export function analyzeGitDiff(options: AnalyzeGitDiffOptions): GitDiffAnalysis {
  const git = options.gitRunner ?? defaultGitRunner;
  const targetRef = options.targetCommit ?? 'HEAD';
  const rawBase = options.baseCommit?.trim() ?? '';

  if (rawBase.length === 0) {
    let resolvedTarget = options.targetCommit ?? '';
    if (!resolvedTarget) {
      resolvedTarget = getHeadCommitSha(options.repoRoot, git);
    }
    return {
      status: 'missing',
      baseCommit: null,
      targetCommit: resolvedTarget === 'unknown' ? targetRef : resolvedTarget,
      changedFiles: [],
      fallbackReason:
        'No last successfully deployed commit baseline recorded; falling back to safe full build.',
    };
  }

  let targetCommit: string;
  try {
    targetCommit = git.run(options.repoRoot, ['rev-parse', targetRef]);
  } catch (error) {
    return {
      status: 'invalid',
      baseCommit: options.baseCommit ?? null,
      targetCommit: targetRef,
      changedFiles: [],
      fallbackReason: `Unable to resolve target Git ref "${targetRef}": ${(error as Error).message}`,
    };
  }

  if (!VALID_GIT_REF_PATTERN.test(rawBase)) {
    return {
      status: 'invalid',
      baseCommit: rawBase,
      targetCommit,
      changedFiles: [],
      fallbackReason: `Baseline commit "${rawBase}" is malformed; falling back to safe full build.`,
    };
  }

  let resolvedBase: string;
  try {
    resolvedBase = git.run(options.repoRoot, ['rev-parse', '--verify', `${rawBase}^{commit}`]);
  } catch {
    return {
      status: 'invalid',
      baseCommit: rawBase,
      targetCommit,
      changedFiles: [],
      fallbackReason: `Baseline commit "${rawBase}" does not exist in local Git history; falling back to safe full build.`,
    };
  }

  try {
    git.run(options.repoRoot, ['merge-base', '--is-ancestor', resolvedBase, targetCommit]);
  } catch {
    return {
      status: 'divergent',
      baseCommit: resolvedBase,
      targetCommit,
      changedFiles: [],
      fallbackReason: `Baseline commit "${resolvedBase}" is not an ancestor of target "${targetCommit}" (divergent or rewritten history); falling back to safe full build.`,
    };
  }

  try {
    const rawDiff = git.run(options.repoRoot, [
      'diff',
      '--name-only',
      '--no-renames',
      resolvedBase,
      targetCommit,
    ]);
    const changedFiles = rawDiff
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map(normalizePosixPath)
      .sort();

    return {
      status: 'valid',
      baseCommit: resolvedBase,
      targetCommit,
      changedFiles: Array.from(new Set(changedFiles)),
      fallbackReason: null,
    };
  } catch (error) {
    return {
      status: 'invalid',
      baseCommit: resolvedBase,
      targetCommit,
      changedFiles: [],
      fallbackReason: `Git diff between "${resolvedBase}" and "${targetCommit}" failed: ${(error as Error).message}`,
    };
  }
}

export function getHeadCommitSha(repoRoot: string, gitRunner: GitCommandRunner = defaultGitRunner): string {
  try {
    return gitRunner.run(repoRoot, ['rev-parse', 'HEAD']);
  } catch {
    return 'unknown';
  }
}

export function isValidFullCommitSha(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
}

export function verifyCleanGitCheckout(
  repoRoot: string,
  gitRunner: GitCommandRunner = defaultGitRunner,
): { readonly clean: boolean; readonly statusOutput: string; readonly headCommit: string } {
  const headCommit = gitRunner.run(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const statusOutput = gitRunner.run(repoRoot, ['status', '--porcelain']);
  return {
    clean: statusOutput.length === 0,
    statusOutput,
    headCommit,
  };
}
