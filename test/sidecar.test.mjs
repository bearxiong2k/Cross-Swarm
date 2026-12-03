import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { addMembers, closeSwarm, initSwarm, joinMember, postMessage } from '../lib/board.mjs';
import { PLUGIN_ROOT } from '../lib/paths.mjs';
import {
  handleMessagesRequest,
  handleRawRequest,
  handleSwarmRequest,
} from '../sidecars/cross_swarm_board/main.mjs';

test('sidecar handlers produce native-compatible snapshots for mixed Antigravity + Codex swarms', () => {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-sidecar-test-'));
  const dataDir = join(root, 'sidecar_data', 'cross-swarm', 'cross_swarm_board', 'data', 'swarms');
  const coordConv = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const agyConv = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  const swarmDir = join(dataDir, coordConv);

  const prevApp = process.env.XSWARM_APP_DATA_DIR;
  const prevData = process.env.XSWARM_DATA_DIR;
  process.env.XSWARM_APP_DATA_DIR = root;
  process.env.XSWARM_DATA_DIR = dataDir;

  try {
    initSwarm(swarmDir, { swarmId: coordConv, coordinatorConvId: coordConv, title: 'Mixed Swarm', repoRoot: root });
    addMembers(swarmDir, {
      swarmId: coordConv,
      repoRoot: root,
      name: 'coder',
      engine: 'codex',
      model: 'gpt-6.2-astra',
      brief: 'Write parser',
    });
    addMembers(swarmDir, {
      swarmId: coordConv,
      repoRoot: root,
      name: 'verifier',
      engine: 'antigravity',
      brief: 'Verify parser',
    });
    joinMember(swarmDir, { name: 'verifier', conversationId: agyConv, model: 'pro' });
    postMessage(swarmDir, { agent: 'coder', text: '@verifier [done] ready for check' });

    // Create Antigravity transcript for verifier.
    const agyLogDir = join(root, 'brain', agyConv, '.system_generated', 'logs');
    mkdirSync(agyLogDir, { recursive: true });
    writeFileSync(
      join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', step_index: 0 }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          tool_calls: [{ name: 'run_command', args: { toolSummary: '"Run unit tests"' } }],
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    // Create Codex JSONL log for coder (showing a turn.failed quota error).
    const codexDir = join(swarmDir, 'codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, 'coder.jsonl'),
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'codex-t-1' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: 'src/a.js' }] } }),
        JSON.stringify({ type: 'turn.failed', error: { message: '429 rate limit' } }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const snap = handleSwarmRequest({ conversationId: coordConv, omitRaw: '1', tail: '2' });
    assert.equal(snap.swarm, coordConv);
    assert.equal(snap.title, 'Mixed Swarm');
    assert.equal(snap.head, 3);
    assert.equal(snap.messages.length, 2);
    assert.equal(snap.messagesOffset, 1);
    assert.ok(snap.rosterKey);

    const coder = snap.members.find((m) => m.name === 'coder');
    assert.equal(coder.local, false);
    assert.deepEqual(coder.owner, { label: 'codex-cli', kind: 'AGENT' });
    assert.equal(coder.steps, 1);
    assert.equal(coder.failure?.kind, 'quota');

    const verifier = snap.members.find((m) => m.name === 'verifier');
    assert.equal(verifier.conversation_id, agyConv);
    assert.equal(verifier.activity, 'Run unit tests');
    assert.equal(verifier.local, undefined);

    // Worker conversation resolves back to the same swarm!
    const workerSnap = handleSwarmRequest({ conversationId: agyConv, etag: snap.etag });
    assert.equal(workerSnap.swarm, coordConv);
    assert.equal(workerSnap.member, 'verifier');

    // Etag match returns unchanged: true.
    const cached = handleSwarmRequest({ conversationId: coordConv, etag: snap.etag });
    assert.equal(cached.unchanged, true);

    // Delta poll returns only newly appended message.
    postMessage(swarmDir, { agent: 'verifier', text: '@coordinator [done] verified #3' });
    const delta = handleSwarmRequest({
      conversationId: coordConv,
      omitRaw: '1',
      since: '3',
      known: '3',
      rosterKey: snap.rosterKey,
    });
    assert.equal(delta.delta, true);
    assert.equal(delta.messages.length, 1);
    assert.equal(delta.messages[0].seq, 4);

    // Earlier history pagination and raw endpoint.
    const earlier = handleMessagesRequest({
      conversationId: coordConv,
      before: '1',
      beforeSeq: '2',
      rosterKey: snap.rosterKey,
    });
    assert.equal(earlier.messages.length, 1);
    assert.equal(earlier.messages[0].seq, 1);

    const raw = handleRawRequest({ conversationId: coordConv });
    assert.ok(raw.raw.members.includes('Mixed Swarm'));
    assert.ok(raw.raw.board.includes('@verifier [done]'));
  } finally {
    if (prevApp === undefined) delete process.env.XSWARM_APP_DATA_DIR;
    else process.env.XSWARM_APP_DATA_DIR = prevApp;
    if (prevData === undefined) delete process.env.XSWARM_DATA_DIR;
    else process.env.XSWARM_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar serves swarm board UI over real sidecar_sdk HTTP server', async (t) => {
  const loader = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'register_loader.js');
  if (!existsSync(loader)) {
    t.skip('sidecar_sdk register_loader.js not installed on this machine');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'xswarm-http-test-'));
  const execDataDir = join(root, 'sidecar_data', 'cross-swarm', 'cross_swarm_board', 'data');
  const conv = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  const swarmDir = join(execDataDir, 'swarms', conv);
  initSwarm(swarmDir, { swarmId: conv, coordinatorConvId: conv, title: 'HTTP Test Swarm', repoRoot: root });
  const port = 43100 + Math.floor(Math.random() * 1000);

  const child = spawn(
    process.execPath,
    ['--import', loader, join(PLUGIN_ROOT, 'sidecars', 'cross_swarm_board', 'main.mjs')],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        ANTIGRAVITY_CSRF_TOKEN: 'test-token',
        ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  try {
    let ok = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/swarm?conversationId=${conv}`);
        if (res.ok) {
          const body = await res.json();
          assert.equal(body.title, 'HTTP Test Swarm');
          ok = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ok, 'sidecar HTTP server responded on /api/swarm');

    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /app\.js/);

    const jsRes = await fetch(`http://127.0.0.1:${port}/app.js`);
    assert.equal(jsRes.status, 200);
  } finally {
    child.kill('SIGTERM');
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar resolves active Round 2 over closed Round 1 and shows newest round after both close', () => {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-sidecar-multiround-'));
  const dataDir = join(root, 'sidecar_data', 'cross-swarm', 'cross_swarm_board', 'data', 'swarms');
  const conv = 'abababab-abab-abab-abab-abababababab';
  const r1Dir = join(dataDir, conv);
  const r2Dir = join(dataDir, `${conv}-r2`);

  const prevApp = process.env.XSWARM_APP_DATA_DIR;
  const prevData = process.env.XSWARM_DATA_DIR;
  process.env.XSWARM_APP_DATA_DIR = root;
  process.env.XSWARM_DATA_DIR = dataDir;

  try {
    initSwarm(r1Dir, { swarmId: conv, coordinatorConvId: conv, title: 'Round 1 Swarm', repoRoot: root });
    closeSwarm(r1Dir, { agent: 'coordinator', summary: 'R1 complete' });
    const s1 = handleSwarmRequest({ conversationId: conv, omitRaw: '1' });
    assert.equal(s1.swarm, conv);
    assert.equal(s1.title, 'Round 1 Swarm');

    // Create Round 2 for the same coordinator conversation — sidecar must switch immediately to Round 2!
    initSwarm(r2Dir, { swarmId: `${conv}-r2`, coordinatorConvId: conv, title: 'Round 2 Swarm', repoRoot: root });
    const s2 = handleSwarmRequest({ conversationId: conv, omitRaw: '1' });
    assert.equal(s2.swarm, `${conv}-r2`);
    assert.equal(s2.title, 'Round 2 Swarm');

    // Even after Round 2 closes, sidecar stays on the newest round (Round 2) rather than reverting to Round 1.
    closeSwarm(r2Dir, { agent: 'coordinator', summary: 'R2 complete' });
    const s2Closed = handleSwarmRequest({ conversationId: conv, omitRaw: '1' });
    assert.equal(s2Closed.swarm, `${conv}-r2`);
    assert.equal(s2Closed.title, 'Round 2 Swarm');
  } finally {
    if (prevApp === undefined) delete process.env.XSWARM_APP_DATA_DIR;
    else process.env.XSWARM_APP_DATA_DIR = prevApp;
    if (prevData === undefined) delete process.env.XSWARM_DATA_DIR;
    else process.env.XSWARM_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});
