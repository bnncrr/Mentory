import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {agentAccessSettings, defaultAgentAccess, fullAgentAccess} from '../server/agent-access.mjs';
import {createStore} from '../server/store.mjs';
import {workspaceToolAllowed} from '../server/runtime/tool-access.mjs';

test('new spaces persist default and explicitly selected local permissions', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mentory-access-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const open = async name => {
    const store = createStore({dataDir:path.join(root, name)});
    await store.init();
    return store;
  };
  const openFresh = () => open('fresh');
  const store = await openFresh();
  const workspaceId = store.getWorkspace().id;
  assert.equal(defaultAgentAccess, 'danger-full-access');
  assert.equal(fullAgentAccess, 'danger-full-access');
  assert.equal(agentAccessSettings(store).mode, defaultAgentAccess);
  const restarted = await openFresh();
  assert.equal(restarted.getWorkspace().id, workspaceId);
  assert.equal(restarted.getAgentAccess(), defaultAgentAccess);
  await restarted.updateConfig({agentAccess:'workspace-write'});
  assert.equal((await openFresh()).getAgentAccess(), 'workspace-write');
  await restarted.updateConfig({agentAccess:'read-only'});
  assert.equal((await openFresh()).getAgentAccess(), 'read-only');

  assert.equal(workspaceToolAllowed('bash', {mode:'workspace-write'}), true);
  assert.equal(workspaceToolAllowed('attach_capability', {mode:'workspace-write'}), false);
  assert.equal(workspaceToolAllowed('attach_capability', {mode:fullAgentAccess}), true);
});
