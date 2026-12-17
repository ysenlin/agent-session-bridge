import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareWorkspace, normalizeBranchName } from '../src/workspace.js';

function initSyntheticRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-ws-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Synthetic Test'], { stdio: 'ignore' });
  writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return { root, repo };
}

test('prepareWorkspace validates existing, creates fresh directories with optional git init, and creates isolated git worktrees', async t => {
  const { root, repo } = initSyntheticRepo(t);

  const existing = await prepareWorkspace({ workspace_path: repo, workspace_mode: 'existing' });
  assert.equal(existing.workspace_created, false);
  assert.equal(existing.is_git_repo, true);
  assert.ok(existing.workspace_uri.startsWith('file:///'));

  const freshPlain = join(root, 'plain-space');
  const createdPlain = await prepareWorkspace({ workspace_path: freshPlain, workspace_mode: 'create_dir' });
  assert.equal(createdPlain.workspace_created, true);
  assert.equal(createdPlain.is_git_repo, false);
  assert.equal(existsSync(freshPlain), true);

  await assert.rejects(
    prepareWorkspace({ workspace_path: freshPlain, workspace_mode: 'create_dir' }),
    { code: 'WORKSPACE_EXISTS' },
  );

  const freshGit = join(root, 'git-space');
  const createdGit = await prepareWorkspace({ workspace_path: freshGit, workspace_mode: 'create_dir', init_git: true });
  assert.equal(createdGit.workspace_created, true);
  assert.equal(createdGit.is_git_repo, true);
  assert.equal(existsSync(join(freshGit, '.git')), true);

  const wtPath = join(root, 'wt-feature');
  const createdWt = await prepareWorkspace({
    workspace_path: wtPath,
    workspace_mode: 'git_worktree',
    git_repo_path: repo,
    branch: 'task/wt-feature',
  });
  assert.equal(createdWt.workspace_created, true);
  assert.equal(createdWt.is_git_repo, true);
  assert.equal(createdWt.git_branch, 'task/wt-feature');
  assert.equal(existsSync(join(wtPath, 'README.md')), true);

  await assert.rejects(
    prepareWorkspace({
      workspace_path: join(root, 'wt-feature-2'),
      workspace_mode: 'git_worktree',
      git_repo_path: repo,
      branch: 'task/wt-feature',
    }),
    { code: 'BRANCH_EXISTS' },
  );

  assert.equal(normalizeBranchName(undefined, join(root, 'My Task 01')), 'task/My-Task-01');
  for (const bad of ['-bad', 'a..b', 'a@{0}', 'bad branch', 'ends/']) {
    assert.throws(() => normalizeBranchName(bad, root), { code: 'INVALID_ARGUMENT' });
  }
});
