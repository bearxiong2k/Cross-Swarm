import { XSWARM_BIN } from './paths.mjs';

export const SUBAGENT_MODEL_TIERS = new Set(['', 'inherit', 'flash_lite', 'flash', 'pro']);

/**
 * Returns true when an Antigravity worker requests a specific model slug
 * (such as `claude-opus-5-5-high`) rather than an `invoke_subagent` tier alias.
 */
export function isPinnedAntigravityModel(model) {
  const m = String(model || '').trim();
  return Boolean(m) && !SUBAGENT_MODEL_TIERS.has(m);
}

export function buildAntigravityWorkerPrompt({
  swarmId,
  name,
  brief,
  briefSeq,
  workspace,
  workspaceMode,
  branch,
  channels,
}) {
  const chList = Array.isArray(channels) && channels.length
    ? channels.map((c) => `#${c}`).join(', ')
    : '#main';
  const wsLine = workspaceMode && workspaceMode !== 'inherit'
    ? `Working directory: ${workspace} (${workspaceMode} mode${branch ? `, branch ${branch}` : ''}) — do all edits and git commits inside this directory.`
    : '';
  return [
    `You are worker "@${name}" in swarm ${swarmId}.`,
    `CLI: XSWARM="${XSWARM_BIN}"`,
    ...(wsLine ? [wsLine] : []),
    `Subscribed channels: ${chList}`,
    '',
    `1. Join immediately: \`$XSWARM join --swarm ${swarmId} --name ${name}\``,
    '2. Read earlier context if needed: `$XSWARM read --since 0` (or `--seq N`)',
    '3. Post updates via `$XSWARM post "@<recipient> <message>"` (`@name` is a wakeup doorbell, never a CC; wrap non-doorbell mentions in backticks; cite earlier posts as `#seq`; start a completion/approval post after `@mention` with `[done]`, and omit `[done]` on blocking rejections or fix requests).',
    '4. Park when idle by running `$XSWARM wait --since <last_seen_seq>` in the background (`WaitMsBeforeAsync: 500`) and ending your turn. If `xswarm wait` returns `reason: closed` or `reason: killed`, do NOT call `xswarm wait` again — simply end your turn.',
    '',
    `--- Brief (#${briefSeq || 1}) ---`,
    brief || '',
  ].join('\n');
}

/**
 * Spawns an Antigravity conversation pinned to an exact model ID via the
 * documented local `ConversationService/CreateConversation` endpoint.
 */
export async function spawnAntigravityConversation({
  swarmId,
  name,
  model,
  brief,
  briefSeq,
  workspace,
  workspaceMode,
  branch,
  channels,
}) {
  const lsAddr = process.env.XSWARM_LS_ADDRESS || process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrf = process.env.XSWARM_CSRF_TOKEN ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
  const projectId = process.env.XSWARM_PROJECT_ID ?? process.env.ANTIGRAVITY_PROJECT_ID ?? '';

  if (!lsAddr) {
    throw new Error(
      `Cannot spawn Antigravity model "${model}": ANTIGRAVITY_LS_ADDRESS is not set in the environment.`
    );
  }

  const promptText = buildAntigravityWorkerPrompt({
    swarmId,
    name,
    brief,
    briefSeq,
    workspace,
    workspaceMode,
    branch,
    channels,
  });

  const body = {
    ...(projectId ? { projectId } : {}),
    title: `Swarm: @${name}`,
    model,
    tags: ['cross-swarm', `swarm:${swarmId}`],
    prompt: [{ text: promptText }],
  };

  const url = `http://${lsAddr}/product.v1.ConversationService/CreateConversation`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        ...(csrf ? { 'x-antigravity-csrf-token': csrf } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`Failed to reach Antigravity ConversationService at ${lsAddr}: ${err?.message || err}`);
  }

  const rawText = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {}

  if (!res.ok) {
    const detail = parsed?.message || rawText.trim() || `HTTP ${res.status}`;
    throw new Error(`ConversationService/CreateConversation failed for model "${model}": ${detail}`);
  }

  const convId = parsed?.conversation?.id || '';
  if (!convId) {
    throw new Error(`ConversationService/CreateConversation returned no conversation.id: ${rawText.slice(0, 200)}`);
  }

  return {
    conversation_id: convId,
    model,
  };
}
