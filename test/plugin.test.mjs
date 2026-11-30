import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as channels from '../sidecars/cross_swarm_board/channels.mjs';
import * as boardCache from '../sidecars/cross_swarm_board/board_cache.mjs';
import { BOARD_DIR, PLUGIN_ROOT } from '../lib/paths.mjs';

test('sidecar board modules and static UI assets are complete', () => {
  for (const fn of [
    'mentions',
    'mentionsOf',
    'channelOf',
    'controlOf',
    'effectiveChannels',
    'channelsAt',
    'channelMentions',
    'mentionsIn',
    'activeAt',
    'seesIn',
    'countsUnread',
    'memberView',
    'channelRegistry',
    'currentChannels',
    'visibleUnread',
  ]) {
    assert.equal(typeof channels[fn], 'function', `channels.mjs exports ${fn}`);
  }

  for (const fn of [
    'statOf',
    'readBoardCached',
    'readTranscriptCached',
    'computeDerivedBoard',
    'sliceEarlierMessages',
    'buildTailFields',
    'buildPinnedMessages',
    'findFirstUnreadSeq',
    'narratorRefSeqs',
    'parsePositiveInt',
    'prefixViewKey',
  ]) {
    assert.equal(typeof boardCache[fn], 'function', `board_cache.mjs exports ${fn}`);
  }

  for (const asset of [
    'index.html',
    'app.js',
    'hive.js',
    'styles.css',
    'hive.css',
    'gif.js',
    'narrator_bootstrap.js',
    'main.mjs',
    'sidecar.json',
  ]) {
    assert.ok(existsSync(join(BOARD_DIR, asset)), `sidecar asset exists: ${asset}`);
  }
});

test('plugin manifest, sidecar config, and skill frontmatter satisfy Antigravity rules', () => {
  const plugin = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'));
  assert.match(plugin.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(existsSync(join(PLUGIN_ROOT, plugin.logo)));
  assert.ok(Array.isArray(plugin.suggestedPrompts) && plugin.suggestedPrompts.length <= 3);
  const allowedTop = new Set([
    'name',
    'description',
    'logo',
    'suggestedPrompts',
    'displayName',
    'version',
    'author',
    'homepage',
    'repository',
    'disabled',
  ]);
  for (const k of Object.keys(plugin)) {
    assert.ok(allowedTop.has(k), `plugin.json top-level key "${k}" is valid`);
  }

  const sidecar = JSON.parse(readFileSync(join(BOARD_DIR, 'sidecar.json'), 'utf-8'));
  assert.equal(sidecar.has_web_ui, true);
  assert.equal(sidecar.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');

  const skill = readFileSync(join(PLUGIN_ROOT, 'skills', 'cross-swarm', 'SKILL.md'), 'utf-8');
  assert.match(skill, /^---\nname:\s*cross-swarm\n/m);
  assert.doesNotMatch(skill, /native_swarm\.md|Delta over/i);
});
