import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { SessionError } from './rpc.js';

const execute = promisify(execFile);
export const WORKSPACE_MODES = ['existing', 'create_dir', 'git_worktree'];
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const SAFE_BRANCH = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/;

async function runGit(args, timeout = 15000) {
  try {
    return await execute('git', args, { timeout, maxBuffer: 2 * 1024 * 1024 });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new SessionError('DEPENDENCY_MISSING', 'Required binary "git" was not found in PATH.');
    }
    const detail = (error?.stderr || error?.stdout || '').toString().trim().slice(0, 240);
    throw new SessionError('WORKSPACE_FAILED', detail || 'Git workspace operation failed.');
  }
}

function assertAbsolutePath(value, label) {
  if (typeof value !== 'string' || !value.trim() || CONTROL_CHARS.test(value) || !isAbsolute(value)) {
    throw new SessionError('INVALID_ARGUMENT', `${label} must be an absolute local directory path without control characters.`);
  }
  return value.trim();
}

export function normalizeBranchName(branch, fallbackDirPath) {
  let candidate = branch;
  if (candidate === undefined) {
    const slug = basename(fallbackDirPath).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'workspace';
    candidate = `task/${slug}`;
  }
  if (typeof candidate !== 'string') {
    throw new SessionError('INVALID_ARGUMENT', 'branch must be a valid git branch name.');
  }
  const trimmed = candidate.trim();
  if (!SAFE_BRANCH.test(trimmed) || trimmed.includes('..') || trimmed.includes('@{') || trimmed.endsWith('/') || trimmed.endsWith('.lock') || trimmed.includes('//')) {
    throw new SessionError('INVALID_ARGUMENT', 'branch contains invalid git ref characters.');
  }
  return trimmed;
}

export async function inspectExistingDirectory(dirPath, { run = runGit, exists = existsSync } = {}) {
  const raw = assertAbsolutePath(dirPath, 'Workspace');
  let resolved;
  try {
    resolved = await realpath(raw);
    if (!(await stat(resolved)).isDirectory()) {
      throw new SessionError('INVALID_ARGUMENT', 'Workspace must be an existing local directory.');
    }
  } catch (error) {
    if (error instanceof SessionError) throw error;
    throw new SessionError('INVALID_ARGUMENT', 'Workspace must be an existing local directory.');
  }
  const isGitRepo = exists(join(resolved, '.git'));
  let gitBranch = null;
  if (isGitRepo) {
    try {
      const { stdout } = await run(['-C', resolved, 'symbolic-ref', '--short', 'HEAD'], 3000);
      gitBranch = stdout.trim() || null;
    } catch {
      gitBranch = null;
    }
  }
  return {
    workspace_path: resolved,
    workspace_uri: pathToFileURL(resolved).href,
    is_git_repo: isGitRepo,
    git_branch: gitBranch,
  };
}

export async function prepareWorkspace({
  workspace_path,
  workspace_mode = 'existing',
  git_repo_path,
  branch,
  init_git = false,
} = {}, { run = runGit, exists = existsSync } = {}) {
  if (!WORKSPACE_MODES.includes(workspace_mode)) {
    throw new SessionError('INVALID_ARGUMENT', `workspace_mode must be one of: ${WORKSPACE_MODES.join(', ')}.`);
  }
  if (typeof init_git !== 'boolean') {
    throw new SessionError('INVALID_ARGUMENT', 'init_git must be a boolean.');
  }
  const rawTarget = assertAbsolutePath(workspace_path, 'workspace_path');

  if (workspace_mode === 'existing') {
    if (git_repo_path !== undefined || branch !== undefined || init_git) {
      throw new SessionError('INVALID_ARGUMENT', 'git_repo_path, branch, and init_git require workspace_mode create_dir or git_worktree.');
    }
    const info = await inspectExistingDirectory(rawTarget, { run, exists });
    return { ...info, workspace_mode, workspace_created: false };
  }

  if (workspace_mode === 'create_dir') {
    if (git_repo_path !== undefined || branch !== undefined) {
      throw new SessionError('INVALID_ARGUMENT', 'git_repo_path and branch are only valid when workspace_mode is git_worktree.');
    }
    const normalizedTarget = resolve(rawTarget);
    if (exists(normalizedTarget)) {
      throw new SessionError('WORKSPACE_EXISTS', 'Target workspace_path already exists. Use workspace_mode="existing" or choose a fresh directory.');
    }
    await mkdir(normalizedTarget, { recursive: true });
    const resolved = await realpath(normalizedTarget);
    if (init_git) {
      await run(['init', resolved]);
    }
    const info = await inspectExistingDirectory(resolved, { run, exists });
    return { ...info, workspace_mode, workspace_created: true };
  }

  // workspace_mode === 'git_worktree'
  if (init_git) {
    throw new SessionError('INVALID_ARGUMENT', 'init_git is not valid when workspace_mode is git_worktree.');
  }
  if (git_repo_path === undefined) {
    throw new SessionError('INVALID_ARGUMENT', 'git_repo_path is required when workspace_mode is git_worktree.');
  }
  const repoInfo = await inspectExistingDirectory(git_repo_path, { run, exists });
  const normalizedTarget = resolve(rawTarget);
  if (exists(normalizedTarget)) {
    throw new SessionError('WORKSPACE_EXISTS', 'Target worktree workspace_path already exists. Choose a fresh directory.');
  }
  const { stdout: topOut } = await run(['-C', repoInfo.workspace_path, 'rev-parse', '--show-toplevel'], 5000);
  const repoTop = topOut.trim();
  if (!repoTop) {
    throw new SessionError('INVALID_ARGUMENT', 'git_repo_path must point inside an existing Git repository.');
  }
  const targetBranch = normalizeBranchName(branch, normalizedTarget);
  let branchExists = false;
  try {
    await run(['-C', repoTop, 'show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`], 5000);
    branchExists = true;
  } catch {
    branchExists = false;
  }
  if (branchExists) {
    throw new SessionError('BRANCH_EXISTS', `Git branch "${targetBranch}" already exists. Choose a fresh branch name for the new worktree.`);
  }
  await run(['-C', repoTop, 'worktree', 'add', '-b', targetBranch, normalizedTarget]);
  const resolved = await realpath(normalizedTarget);
  return {
    workspace_path: resolved,
    workspace_uri: pathToFileURL(resolved).href,
    workspace_mode,
    workspace_created: true,
    is_git_repo: true,
    git_branch: targetBranch,
  };
}
