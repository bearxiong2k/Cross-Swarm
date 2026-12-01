import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isPinnedAntigravityModel } from '../lib/antigravity_runner.mjs';
import { readRoster } from '../lib/board.mjs';
import { XSWARM_BIN } from '../lib/paths.mjs';

const execFileAsync = promisify(execFile);

function initTempGitRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('isPinnedAntigravityModel distinguishes subagent tier aliases from exact model IDs', () => {
  for (const tier of ['', 'inherit', 'flash_lite', 'flash', 'pro']) {
    assert.equal(isPinnedAntigravityModel(tier), false, `tier alias "${tier}" is not pinned`);
  }
  for (const id of ['claude-opus-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-low', 'gemini-4-neon-xhigh']) {
    assert.equal(isPinnedAntigravityModel(id), true, `model ID "${id}" is pinned`);
  }
});

test('xswarm add spawns pinned Antigravity model via ConversationService, rolls back on invalid model, and cleans up worktree', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf-8');
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push({ url: req.url, headers: req.headers, body });
      if (body.model === 'claude-opus-5-5-max') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'invalid_argument',
            message: 'unknown model "claude-opus-5-5-max"; available models: claude-opus-5-5-high, claude-opus-5-5-medium, claude-opus-5-5-low',
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversation: {
            id: '77777777-7777-7777-7777-777777777777',
          },
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const root = mkdtempSync(join(tmpdir(), 'xswarm-agy-pinned-'));
  const repo = initTempGitRepo(root);
  const dataDir = join(root, 'swarms');
  const worktreesDir = join(root, 'worktrees');
  const swarmId = '66666666-6666-6666-6666-666666666666';
  const swarmDir = join(dataDir, swarmId);
  const env = {
    ...process.env,
    ANTIGRAVITY_CONVERSATION_ID: swarmId,
    XSWARM_APP_DATA_DIR: root,
    XSWARM_DATA_DIR: dataDir,
    XSWARM_WORKTREES_DIR: worktreesDir,
    XSWARM_LS_ADDRESS: `127.0.0.1:${port}`,
    XSWARM_CSRF_TOKEN: 'test-csrf',
    XSWARM_PROJECT_ID: 'proj-123',
  };

  try {
    // 1. Unknown model fails loudly and rolls back the roster entry + managed worktree so name can be reused.
    await assert.rejects(
      execFileAsync(
        XSWARM_BIN,
        [
          'add',
          '--engine',
          'antigravity',
          '--model',
          'claude-opus-5-5-max',
          '--workspace',
          'share',
          '--name',
          'opus',
          '--brief',
          'Review design',
        ],
        { cwd: repo, env, encoding: 'utf-8' }
      ),
      /unknown model "claude-opus-5-5-max"/
    );
    const rosterAfterFail = readRoster(swarmDir);
    assert.equal(rosterAfterFail?.members?.opus, undefined, 'failed spawn rolled back member slot');
    assert.equal(existsSync(join(worktreesDir, swarmId, 'opus')), false, 'failed spawn cleaned up worktree');

    // 2. Valid pinned model (claude-opus-5-5-high) spawns via ConversationService and binds conversation_id.
    const { stdout: addStdout } = await execFileAsync(
      XSWARM_BIN,
      [
        'add',
        '--engine',
        'antigravity',
        '--model',
        'claude-opus-5-5-high',
        '--workspace',
        'share',
        '--name',
        'opus',
        '--brief',
        'Review design',
        '--json',
      ],
      { cwd: repo, env, encoding: 'utf-8' }
    );
    const added = JSON.parse(addStdout);
    assert.equal(added.added[0].conversation_id, '77777777-7777-7777-7777-777777777777');
    assert.equal(added.added[0].spawn_via, 'conversation_api');
    const worktreePath = added.added[0].workspace;
    assert.ok(existsSync(worktreePath), 'managed worktree created for pinned Antigravity author');

    const okReq = requests[requests.length - 1];
    assert.equal(okReq.url, '/product.v1.ConversationService/CreateConversation');
    assert.equal(okReq.headers['x-antigravity-csrf-token'], 'test-csrf');
    assert.equal(okReq.body.projectId, 'proj-123');
    assert.equal(okReq.body.model, 'claude-opus-5-5-high');
    assert.match(okReq.body.prompt[0].text, /Review design/);
    assert.match(okReq.body.prompt[0].text, new RegExp(worktreePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // 3. Close reports pinned-model workers separately from subagents.
    const { stdout: closeOut } = await execFileAsync(XSWARM_BIN, ['close', 'done'], { cwd: repo, env, encoding: 'utf-8' });
    assert.match(closeOut, /Pinned-model Antigravity workers.*@opus=77777777-7777-7777-7777-777777777777/);
    assert.doesNotMatch(closeOut, /manage_subagents/);

    // 4. Kill removes managed worktree cleanly.
    await execFileAsync(XSWARM_BIN, ['kill', 'opus'], { cwd: repo, env, encoding: 'utf-8' });
    assert.equal(existsSync(worktreePath), false, 'managed worktree removed on kill');
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
