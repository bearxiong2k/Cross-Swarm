import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addMembers,
  channelOp,
  getStatus,
  initSwarm,
  joinMember,
  killMembers,
  postMessage,
  readBoard,
  setTitle,
} from '../lib/board.mjs';
import { XSWARM_BIN } from '../lib/paths.mjs';
import { waitForBoard } from '../lib/waiter.mjs';

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-board-test-'));
  const swarmDir = join(root, 'swarms', '11111111-1111-1111-1111-111111111111');
  return { root, swarmDir };
}

test('board lifecycle: init, title, add, numbered groups, channels, mentions, kill', () => {
  const { root, swarmDir } = makeTempEnv();
  try {
    initSwarm(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      coordinatorConvId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
    });
    setTitle(swarmDir, { title: 'Parser Rewrite' });

    // Create channel #parser.
    const created = channelOp(swarmDir, {
      agent: 'coordinator',
      op: 'create',
      channel: 'parser',
      topic: 'lexer and parser',
    });
    assert.equal(created.channel, 'parser');

    // Add single Codex worker on #parser and numbered Codex group on main.
    const addedParser = addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'parser',
      engine: 'codex',
      model: 'gpt-6.2-astra',
      channels: ['parser'],
      brief: 'Own src/parser.js',
    });
    assert.equal(addedParser.added.length, 1);
    assert.equal(addedParser.added[0].channel, 'parser');

    const addedGroup = addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'fix',
      engine: 'codex',
      tasks: ['Fix A', 'Fix B'],
      brief: 'Fix assigned case',
    });
    assert.deepEqual(
      addedGroup.added.map((a) => a.name),
      ['fix-1', 'fix-2']
    );

    // Add Antigravity verifier and bind conversation ID.
    addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'verifier',
      engine: 'antigravity',
      brief: 'Verify parser changes',
    });
    joinMember(swarmDir, {
      name: 'verifier',
      conversationId: '22222222-2222-2222-2222-222222222222',
      model: 'pro',
    });

    // @#parser wakes parser (subscribed) but not fix-1 / fix-2.
    const chPost = postMessage(swarmDir, {
      agent: 'coordinator',
      text: '@#parser is AST stable?',
    });
    assert.deepEqual(chPost.codexToWake, ['parser']);

    // @fix (group prefix) wakes both fix-1 and fix-2.
    const grpPost = postMessage(swarmDir, {
      agent: 'coordinator',
      text: '@fix please run tests',
    });
    assert.deepEqual(grpPost.codexToWake.sort(), ['fix-1', 'fix-2']);

    // @all wakes all active Codex workers.
    const allPost = postMessage(swarmDir, {
      agent: 'coordinator',
      text: '@all API frozen',
    });
    assert.deepEqual(allPost.codexToWake.sort(), ['fix-1', 'fix-2', 'parser']);

    // Visibility check: fix-1 does NOT see unmentioned posts inside #parser.
    postMessage(swarmDir, {
      agent: 'parser',
      text: 'internal parser note without mention',
    });
    const fixRead = readBoard(swarmDir, { agent: 'fix-1', since: 0 });
    assert.equal(
      fixRead.messages.some((m) => m.text.includes('internal parser note')),
      false
    );
    const coordRead = readBoard(swarmDir, { agent: 'coordinator', since: 0 });
    assert.equal(
      coordRead.messages.some((m) => m.text.includes('internal parser note')),
      true
    );

    // Killing group prefix kills both fix-1 and fix-2, and names cannot be reused.
    const k = killMembers(swarmDir, { name: 'fix' });
    assert.deepEqual(k.killed.map((m) => m.name).sort(), ['fix-1', 'fix-2']);
    assert.throws(() =>
      addMembers(swarmDir, {
        swarmId: '11111111-1111-1111-1111-111111111111',
        repoRoot: root,
        name: 'fix-1',
        engine: 'codex',
        brief: 'duplicate',
      })
    );

    const status = getStatus(swarmDir);
    assert.equal(status.title, 'Parser Rewrite');
    assert.equal(status.members.find((m) => m.name === 'fix-1').state, 'killed');
    assert.equal(status.members.find((m) => m.name === 'verifier').conversation_id, '22222222-2222-2222-2222-222222222222');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('waitForBoard wakes on matching mention and ignores unrelated posts', async () => {
  const { root, swarmDir } = makeTempEnv();
  try {
    initSwarm(swarmDir, { swarmId: '11111111-1111-1111-1111-111111111111', repoRoot: root });
    addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'alice',
      engine: 'antigravity',
      brief: 'Wait for work',
    });
    const st0 = getStatus(swarmDir);
    const waitPromise = waitForBoard(swarmDir, {
      agent: 'alice',
      since: st0.head,
      mentionsOnly: true,
      timeoutMs: 4000,
    });

    setTimeout(() => {
      postMessage(swarmDir, { agent: 'coordinator', text: 'unrelated status note' });
    }, 60);
    setTimeout(() => {
      postMessage(swarmDir, { agent: 'coordinator', text: '@alice wake up now' });
    }, 150);

    const res = await waitPromise;
    assert.equal(res.reason, 'message');
    assert.equal(res.messages.length, 1);
    assert.match(res.messages[0].text, /@alice wake up now/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI auto-resolves coordinator and joined Antigravity worker by ANTIGRAVITY_CONVERSATION_ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-cli-test-'));
  const dataDir = join(root, 'swarms');
  const coordConv = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const workerConv = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const baseEnv = {
    ...process.env,
    XSWARM_APP_DATA_DIR: root,
    XSWARM_DATA_DIR: dataDir,
  };
  try {
    const addOut = JSON.parse(
      execFileSync(
        process.execPath,
        [XSWARM_BIN, 'add', '--engine', 'antigravity', '--name', 'verifier', '--brief', 'Check tests', '--json'],
        { env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv }, encoding: 'utf-8' }
      )
    );
    assert.equal(addOut.swarm_id, coordConv);

    // Worker joins once with --swarm, then posts without passing --swarm or --agent.
    execFileSync(
      process.execPath,
      [XSWARM_BIN, 'join', '--swarm', coordConv, '--name', 'verifier'],
      { env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: workerConv }, encoding: 'utf-8' }
    );
    const postOut = JSON.parse(
      execFileSync(
        process.execPath,
        [XSWARM_BIN, 'post', '@coordinator [done] all tests pass', '--json'],
        { env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: workerConv }, encoding: 'utf-8' }
      )
    );
    assert.equal(postOut.message.agent, 'verifier');

    // Coordinator reads without passing --swarm or --agent.
    const readOut = JSON.parse(
      execFileSync(process.execPath, [XSWARM_BIN, 'read', '--since', '0', '--json'], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv },
        encoding: 'utf-8',
      })
    );
    assert.equal(readOut.messages.length, 2);
    assert.equal(readOut.messages[1].agent, 'verifier');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
