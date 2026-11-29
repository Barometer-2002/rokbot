import test from 'node:test';
import assert from 'node:assert/strict';
import {createLocalMcpWriter} from '../runtime/local-mcp-writer.mjs';
import {validateLocalMcp} from '../runtime/host-mcp.mjs';
test('native add/remove edits persist local stdio servers and leave remote entries alone',async()=>{
  let local={mcpServers:{old:{command:'node',args:[]}}};
  const remote={enabled:true,writer:{installPlugin(){}},snapshot:()=>({config:{mcpServers:{'host-a':{url:'https://example.test/mcp',type:'http'}}},display:{servers:[{id:'9',serverIdentifier:'host-a'}]}})};
  const writer=createLocalMcpWriter({remote,readLocal:()=>local,writeLocal:async next=>{local=next;},validate:validateLocalMcp,idFor:()=> '7'});
  const editable=await writer.getConfigForEdit();assert.equal(editable.serverIdsByName.old,'7');
  editable.config.mcpServers.added={command:'python',args:['server.py']};delete editable.config.mcpServers.old;
  await writer.setConfig(editable.config);
  assert.deepEqual(Object.keys(local.mcpServers),['added']);
  assert.equal(typeof writer.installPlugin,'function');
  await assert.rejects(writer.setConfig({mcpServers:{bad:{url:'https://other.test/mcp'}}}),/Connect Apps/);
  assert.deepEqual(Object.keys(local.mcpServers),['added']);
});

test('setConfig rejects null configs cleanly, avoids prototype collisions, and reserves playwright-proxy-w*', async () => {
  let local = { mcpServers: {} };
  const remote = {
    enabled: true,
    snapshot: () => ({ config: { mcpServers: {} }, display: { servers: [] } }),
  };
  const writer = createLocalMcpWriter({
    remote,
    readLocal: () => local,
    writeLocal: async next => { local = next; },
    validate: validateLocalMcp,
    idFor: name => name,
  });
  await assert.rejects(writer.setConfig({ mcpServers: { broken: null } }), /Invalid stdio configuration/);
  await writer.setConfig({ mcpServers: { toString: { command: 'node', args: ['ok.mjs'] } } });
  assert.deepEqual(Object.keys(local.mcpServers), ['toString']);
  assert.throws(() => validateLocalMcp({ mcpServers: { 'playwright-proxy-w0': { command: 'node', args: [] } } }), /reserved/);
});

test('setConfig requires an explicit service map before replacing local configuration', async () => {
  const existing = { mcpServers: { kept: { command: 'node', args: [] } } };
  const writes = [];
  const writer = createLocalMcpWriter({
    remote: { enabled: false, snapshot: () => ({ config: { mcpServers: {} } }) },
    readLocal: () => existing,
    writeLocal: async next => { writes.push(next); },
    validate: validateLocalMcp,
    idFor: name => name,
  });
  for (const invalid of [undefined, null, {}, { mcpServers: null }, { mcpServers: [] }]) {
    await assert.rejects(writer.setConfig(invalid), /Expected \{mcpServers:/);
  }
  assert.deepEqual(writes, []);
  await writer.setConfig({ mcpServers: {} });
  assert.deepEqual(writes, [{ mcpServers: {} }]);
});
