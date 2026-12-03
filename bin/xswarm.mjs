#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import {
  addMembers,
  channelOp,
  closeSwarm,
  getStatus,
  initSwarm,
  joinMember,
  killMembers,
  postMessage,
  readBoard,
  removeMembers,
  setTitle,
  updateMemberFields,
} from '../lib/board.mjs';
import {
  isPinnedAntigravityModel,
  spawnAntigravityConversation,
} from '../lib/antigravity_runner.mjs';
import { wakeCodexWorkers } from '../lib/codex_runner.mjs';
import {
  OPEN_BOARD_PILL,
  isProcessAlive,
  resolveCallerContext,
} from '../lib/paths.mjs';
import { formatMessagesForAgent, waitForBoard } from '../lib/waiter.mjs';
import {
  createCodexWorkspace,
  findGitRoot,
  removeCodexWorkspace,
} from '../lib/worktree.mjs';

function parseArgs(argv) {
  const flags = {};
  const multi = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith('--') || tok === '--') {
      pos.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    let key, val;
    if (eq >= 0) {
      key = tok.slice(2, eq);
      val = tok.slice(eq + 1);
    } else {
      key = tok.slice(2);
      const isBool = [
        'json',
        'all',
        'no-cursor',
        'keep-workspace',
        'help',
        'unread',
      ].includes(key);
      if (isBool) {
        val = true;
      } else {
        val = argv[++i];
        if (val === undefined) throw new Error(`Missing value for --${key}`);
      }
    }
    flags[key] = val;
    if (!multi[key]) multi[key] = [];
    multi[key].push(val);
  }
  return { flags, multi, pos };
}

function readTextValue(val, fileFlag) {
  if (fileFlag) return readFileSync(fileFlag, 'utf-8');
  if (val === '-') return readFileSync(0, 'utf-8');
  return val || '';
}

function printJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function killPidGroup(pid) {
  if (!isProcessAlive(pid)) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
}

const GLOBAL_FLAGS = new Set(['swarm', 'agent', 'json', 'help']);
const COMMAND_FLAGS = {
  init: new Set(['title', 'repo']),
  title: new Set(['title']),
  add: new Set([
    'name',
    'engine',
    'model',
    'brief',
    'brief-file',
    'channels',
    'task',
    'tasks',
    'n',
    'workspace',
    'sandbox',
    'config',
    'repo',
  ]),
  join: new Set(['name', 'conv', 'model']),
  post: new Set(['text', 'text-file', 'channel']),
  read: new Set(['since', 'channel', 'no-cursor', 'unread', 'limit', 'seq']),
  wait: new Set(['since', 'all', 'timeout']),
  status: new Set([]),
  kill: new Set(['name', 'keep-workspace']),
  close: new Set(['text', 'text-file', 'summary']),
  channel: new Set(['op', 'channel', 'name', 'topic']),
  board: new Set([]),
};

function validateFlags(cmd, flags) {
  const allowed = COMMAND_FLAGS[cmd];
  if (!allowed) return;
  for (const key of Object.keys(flags)) {
    if (!GLOBAL_FLAGS.has(key) && !allowed.has(key)) {
      throw new Error(`Unknown flag "--${key}" for "xswarm ${cmd}". Run "xswarm --help".`);
    }
  }
}

function parseOptionalNonNegInt(raw, flagName) {
  if (raw === undefined) return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid value for --${flagName}: ${JSON.stringify(raw)} (expected non-negative integer).`);
  }
  return n;
}

function printHelp() {
  console.log(`xswarm — Cross-Swarm CLI (Antigravity + Codex shared board)

Usage:
  xswarm init [--title "..."] [--repo <dir>] [--swarm <id>]
  xswarm title "<title>"
  xswarm add --name <name> [--engine codex|antigravity] [--model <m>]
             [--workspace inherit|share|branch] [--sandbox workspace-write|read-only|danger-full-access]
             [--channels c1,c2] [--n <k> | --task <slice>...] [--config k=v]...
             --brief "<brief>" | --brief-file <path> | --brief -
  xswarm join --swarm <id> --name <name> [--conv <uuid>] [--model <m>]
  xswarm post [--channel <ch>] "<text>" | --text-file <path> | -
  xswarm read [--since <N>] [--seq <N>] [--limit <N>] [--channel <ch>|*] [--no-cursor] [--unread] [--json]
  xswarm wait [--since <N>] [--all] [--timeout <sec>] [--json]
  xswarm status [--json]
  xswarm kill <name> [--keep-workspace]
  xswarm close ["<summary>" | --text-file <path> | -]
  xswarm channel <create|subscribe|unsubscribe|list|archive> ...
  xswarm board

Global flags: --swarm <id>  --agent <name>  --json`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }

  const { flags, multi, pos } = parseArgs(argv.slice(1));
  if (flags.help) {
    printHelp();
    return;
  }
  if (!COMMAND_FLAGS[cmd]) {
    throw new Error(`Unknown subcommand "${cmd}". Run "xswarm --help".`);
  }
  validateFlags(cmd, flags);

  const baseCtx = { swarmId: flags.swarm, agent: flags.agent };

  if (cmd === 'init') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: true });
    const repoRoot = flags.repo || findGitRoot(process.cwd()) || process.cwd();
    const res = initSwarm(ctx.swarmDir, {
      swarmId: ctx.swarmId,
      coordinatorConvId: ctx.convId || ctx.swarmId,
      title: flags.title || '',
      repoRoot,
    });
    if (flags.json) return printJson({ swarm_id: ctx.swarmId, swarm_dir: ctx.swarmDir, ...res });
    console.log(`Swarm initialized: ${ctx.swarmId}`);
    console.log(`open_board: ${res.open_board}`);
    return;
  }

  if (cmd === 'title') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: true });
    const title = flags.title || pos.join(' ').trim();
    const repoRoot = findGitRoot(process.cwd()) || process.cwd();
    const res = setTitle(ctx.swarmDir, {
      title,
      coordinatorConvId: ctx.convId || ctx.swarmId,
      repoRoot,
    });
    if (flags.json) return printJson({ swarm_id: ctx.swarmId, ...res });
    console.log(`Title set: ${res.title}`);
    console.log(`open_board: ${res.open_board}`);
    return;
  }

  if (cmd === 'add') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: true });
    const name = flags.name || pos[0];
    const engine = flags.engine || 'codex';
    const brief = readTextValue(flags.brief, flags['brief-file']);
    const channels = flags.channels
      ? String(flags.channels).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const tasks = multi.task || multi.tasks || [];
    const n = flags.n ? Number(flags.n) : 0;
    const workspaceMode = flags.workspace || 'inherit';
    const sandbox = flags.sandbox || 'workspace-write';
    const codexConfig = multi.config || [];
    const repoRoot = flags.repo || findGitRoot(process.cwd()) || process.cwd();
    const pinnedAgy = engine === 'antigravity' && isPinnedAntigravityModel(flags.model);

    const res = addMembers(ctx.swarmDir, {
      swarmId: ctx.swarmId,
      coordinatorConvId: ctx.convId || ctx.swarmId,
      repoRoot,
      addedBy: ctx.agent,
      name,
      engine,
      model: flags.model || '',
      brief,
      tasks,
      n,
      workspaceMode,
      workspaceResolver: (opts) => createCodexWorkspace({ ...opts, appData: ctx.appData }),
      createManagedWorkspace: engine === 'codex' || pinnedAgy,
      sandbox,
      channels,
      codexConfig,
    });

    if (engine === 'codex' && process.env.XSWARM_DEFER_WAKE !== '1') {
      const names = res.added.map((a) => a.name);
      wakeCodexWorkers(ctx.swarmDir, ctx.swarmId, names, ctx.appData);
    }

    if (pinnedAgy) {
      const unlaunched = [...res.added];
      try {
        for (const a of res.added) {
          const spawned = await spawnAntigravityConversation({
            swarmId: res.swarm_id,
            name: a.name,
            model: flags.model,
            brief: a.brief,
            briefSeq: a.brief_seq,
            workspace: a.workspace,
            workspaceMode: a.workspace_mode,
            branch: a.branch,
            channels: a.channels,
          });
          updateMemberFields(ctx.swarmDir, a.name, {
            conversation_id: spawned.conversation_id,
            spawn_via: 'conversation_api',
          });
          a.conversation_id = spawned.conversation_id;
          a.spawn_via = 'conversation_api';
          unlaunched.shift();
        }
      } catch (err) {
        if (unlaunched.length > 0) {
          removeMembers(ctx.swarmDir, unlaunched.map((u) => u.name));
          for (const u of unlaunched) {
            if (u.managed_workspace) {
              removeCodexWorkspace({
                repoRoot,
                workspace: u.workspace,
                workspaceMode: u.workspace_mode,
                appData: ctx.appData,
              });
            }
          }
        }
        throw err;
      }
    }

    if (flags.json) return printJson(res);
    for (const a of res.added) {
      const convNote = a.conversation_id
        ? `, conv=${a.conversation_id} (spawned via ConversationService; do not call invoke_subagent)`
        : '';
      console.log(
        `Added @${a.name} (${a.engine}, model=${a.model}, workspace=${a.workspace_mode}:${a.workspace}${a.branch ? `, branch=${a.branch}` : ''}, brief=#${a.brief_seq}${convNote})`
      );
    }
    console.log(`swarm_id: ${res.swarm_id}`);
    console.log(`head: #${res.head}`);
    console.log(`open_board: ${res.open_board}`);
    return;
  }

  if (cmd === 'join') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    const name = flags.name || pos[0] || ctx.agent;
    const convId = flags.conv || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
    const res = joinMember(ctx.swarmDir, {
      name,
      conversationId: convId,
      model: flags.model || '',
    });
    if (flags.json) return printJson({ swarm_id: ctx.swarmId, ...res });
    console.log(`Joined swarm ${ctx.swarmId} as @${res.name} (conv=${res.conversation_id || 'none'}, cursor=#${res.last_read_seq})`);
    return;
  }

  if (cmd === 'post') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    const raw = flags.text !== undefined ? flags.text : pos.join(' ');
    const text = readTextValue(raw, flags['text-file']);
    const res = postMessage(ctx.swarmDir, {
      agent: ctx.agent,
      text,
      channel: flags.channel || '',
    });
    const deferWake = process.env.XSWARM_DEFER_WAKE === '1';
    if (res.codexToWake.length > 0 && !deferWake) {
      wakeCodexWorkers(ctx.swarmDir, ctx.swarmId, res.codexToWake, ctx.appData);
    }
    if (flags.json) {
      return printJson({ ...res, ...(deferWake && res.codexToWake.length ? { wake_deferred: true } : {}) });
    }
    const ch = res.message.channel ? ` [#${res.message.channel}]` : '';
    const woke = res.codexToWake.length
      ? ` (${deferWake ? 'queued wake for' : 'woke'} codex: ${res.codexToWake.map((n) => `@${n}`).join(', ')})`
      : '';
    console.log(`Posted #${res.message.seq}${ch} as @${ctx.agent}${woke}`);
    return;
  }

  if (cmd === 'read') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    const seq = parseOptionalNonNegInt(flags.seq, 'seq');
    const limit = parseOptionalNonNegInt(flags.limit, 'limit');
    let since = flags.since !== undefined ? parseOptionalNonNegInt(flags.since, 'since') : 0;
    if (flags.unread) {
      const st = getStatus(ctx.swarmDir);
      const me = st.members.find((m) => m.name === ctx.agent);
      since = me ? me.last_read_seq : 0;
    }
    const res = readBoard(ctx.swarmDir, {
      agent: ctx.agent,
      since,
      channel: flags.channel || '',
      seq,
      limit,
      updateCursor: !flags['no-cursor'],
    });
    if (flags.json) return printJson(res);
    const truncNote = res.truncated ? ', truncated by --limit' : '';
    console.log(`Board head: #${res.head} (${res.messages.length} message(s)${truncNote})`);
    if (res.messages.length) {
      console.log('');
      console.log(formatMessagesForAgent(res.messages));
    }
    return;
  }

  if (cmd === 'wait') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    let since;
    if (flags.since !== undefined) {
      since = parseOptionalNonNegInt(flags.since, 'since');
    } else {
      const st = getStatus(ctx.swarmDir);
      const me = st.members.find((m) => m.name === ctx.agent);
      since = me ? me.last_read_seq : st.head;
    }
    const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : 0;
    const res = await waitForBoard(ctx.swarmDir, {
      agent: ctx.agent,
      since: Number.isFinite(since) ? since : 0,
      mentionsOnly: !flags.all,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 0,
    });
    if (flags.json) return printJson(res);
    const hint =
      res.reason === 'closed'
        ? ' — swarm is complete; do NOT call xswarm wait again.'
        : res.reason === 'killed'
          ? ' — you have been removed from the swarm; do NOT call xswarm wait again.'
          : res.reason === 'worker_died'
            ? ` — Codex worker process died unexpectedly (${(res.dead_workers || []).map((n) => `@${n}`).join(', ')}); check status and re-mention or replace.`
            : '';
    console.log(`Wake reason: ${res.reason} (head=#${res.head})${hint}`);
    if (res.messages.length) {
      console.log('');
      console.log(formatMessagesForAgent(res.messages));
    }
    return;
  }

  if (cmd === 'status') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    const res = getStatus(ctx.swarmDir);
    if (flags.json) return printJson({ swarm_id: ctx.swarmId, ...res });
    console.log(`Swarm: ${res.title || ctx.swarmId}${res.closed ? ' [closed]' : ''} (id=${ctx.swarmId}, head=#${res.head})`);
    if (res.channels.length) {
      console.log(
        `Channels: ${res.channels.map((c) => `#${c.name}${c.archived ? ' (archived)' : ''}`).join(', ')}`
      );
    }
    for (const m of res.members) {
      const ws = m.workspace_mode !== 'inherit' ? ` ws=${m.workspace_mode}:${m.workspace}` : '';
      const ch = Array.isArray(m.channels) && m.channels.length ? ` ch=${m.channels.join(',')}` : '';
      const cid = m.conversation_id ? ` conv=${m.conversation_id}` : '';
      const sid = m.codex_session_id ? ` codex=${m.codex_session_id}` : '';
      console.log(
        `  @${m.name} [${m.engine}] state=${m.state} model=${m.model || '-'} unread=${m.unread} posts=${m.posts}${ch}${ws}${cid}${sid}`
      );
    }
    console.log(`open_board: ${res.open_board}`);
    return;
  }

  if (cmd === 'close') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    const raw = flags.summary !== undefined ? flags.summary : flags.text !== undefined ? flags.text : pos.join(' ');
    const summary = readTextValue(raw, flags['text-file']);
    const res = closeSwarm(ctx.swarmDir, { agent: ctx.agent, summary });
    for (const w of res.codexWorkers) {
      if (w.codex_pid) killPidGroup(w.codex_pid);
    }
    if (flags.json) return printJson({ swarm_id: ctx.swarmId, ...res });
    const postNote = res.message ? ` (posted #${res.message.seq})` : '';
    console.log(`Swarm closed${postNote}; head=#${res.head}`);
    const subagentConvs = res.antigravityWorkers.filter(
      (w) => w.conversation_id && w.spawn_via !== 'conversation_api'
    );
    if (subagentConvs.length) {
      console.log(
        `Antigravity subagents (kill via manage_subagents if still active): ${subagentConvs
          .map((w) => `@${w.name}=${w.conversation_id}`)
          .join(', ')}`
      );
    }
    const convApiConvs = res.antigravityWorkers.filter(
      (w) => w.conversation_id && w.spawn_via === 'conversation_api'
    );
    if (convApiConvs.length) {
      console.log(
        `Pinned-model Antigravity workers (exit on reason=closed): ${convApiConvs
          .map((w) => `@${w.name}=${w.conversation_id}`)
          .join(', ')}`
      );
    }
    console.log(`open_board: ${res.open_board}`);
    return;
  }

  if (cmd === 'kill') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    const name = flags.name || pos[0];
    const res = killMembers(ctx.swarmDir, { agent: ctx.agent, name });
    const results = [];
    for (const m of res.killed) {
      if (m.engine === 'codex' && m.codex_pid) {
        killPidGroup(m.codex_pid);
      }
      let workspaceRemoved = false;
      if ((m.engine === 'codex' || m.managed_workspace) && !flags['keep-workspace']) {
        workspaceRemoved = removeCodexWorkspace({
          repoRoot: res.repo_root,
          workspace: m.workspace,
          workspaceMode: m.workspace_mode,
          appData: ctx.appData,
        });
      }
      results.push({
        name: m.name,
        engine: m.engine,
        spawn_via: m.spawn_via || (m.engine === 'antigravity' ? 'subagent' : ''),
        conversation_id: m.conversation_id || '',
        workspace_removed: workspaceRemoved,
      });
    }
    if (flags.json) return printJson({ killed: results });
    for (const r of results) {
      const convHint = r.conversation_id
        ? r.spawn_via === 'conversation_api'
          ? `conv=${r.conversation_id} (exits on reason=killed)`
          : `conv=${r.conversation_id} (also kill subagent if running)`
        : '';
      const extra = [r.workspace_removed ? 'workspace deleted' : '', convHint].filter(Boolean).join('; ');
      console.log(`Killed @${r.name} (${r.engine})${extra ? ` — ${extra}` : ''}`);
    }
    return;
  }

  if (cmd === 'channel') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    const op = flags.op || pos[0];
    const channel = flags.channel || pos[1] || '';
    const targetName = flags.name || pos[2] || '';
    const topic = flags.topic || (op === 'create' ? pos.slice(2).join(' ') : '');
    const res = channelOp(ctx.swarmDir, {
      agent: ctx.agent,
      op,
      channel,
      topic,
      targetName,
    });
    if (flags.json) return printJson(res);
    if (op === 'list') {
      if (!res.channels.length) console.log('No channels (main only).');
      for (const c of res.channels) {
        console.log(`  #${c.name} subscribers=${c.subscribers}${c.archived ? ' [archived]' : ''}${c.topic ? ` — ${c.topic}` : ''}`);
      }
    } else {
      console.log(`Channel ${op}: #${res.channel}${res.member ? ` (@${res.member})` : ''} (#${res.seq})`);
    }
    return;
  }

  if (cmd === 'board') {
    const ctx = resolveCallerContext({ ...baseCtx, allowCreate: false });
    if (flags.json) return printJson({ swarm_id: ctx.swarmId, swarm_dir: ctx.swarmDir, open_board: OPEN_BOARD_PILL });
    console.log(`swarm_id: ${ctx.swarmId}`);
    console.log(`swarm_dir: ${ctx.swarmDir}`);
    console.log(`open_board: ${OPEN_BOARD_PILL}`);
    return;
  }

  throw new Error(`Unknown subcommand "${cmd}". Run "xswarm --help".`);
}

main().catch((err) => {
  console.error(`xswarm error: ${err?.message || err}`);
  process.exit(1);
});
