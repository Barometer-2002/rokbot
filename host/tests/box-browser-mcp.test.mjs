import test from 'node:test';
import assert from 'node:assert/strict';
import {browserBoxServers} from '../runtime/box-browser-mcp.mjs';

test('browser servers follow live seats and their CDP endpoints',()=>{
  const connections=new Map(); const box={windowConnections:connections};
  assert.deepEqual(Object.keys(browserBoxServers(box)),['playwright-proxy-w0']);
  connections.set('agent:3',{window:{windowIndex:3}});
  const servers=browserBoxServers({inner:box});
  assert.deepEqual(Object.keys(servers),['playwright-proxy-w0','playwright-proxy-w3']);
  assert.equal(servers['playwright-proxy-w3'].args[1],'http://127.0.0.1:9225');
  connections.clear();assert.equal(browserBoxServers(box)['playwright-proxy-w3'],undefined);
});
