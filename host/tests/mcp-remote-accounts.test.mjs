import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRemoteMcp} from '../runtime/host-mcp-remote.mjs';
test('configured accounts report sign-in and removal uses the local connector API',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-account-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const oldUrl=process.env.ROKBOT_CONNECTORS_URL, oldToken=process.env.ROKBOT_INTERNAL_HOST_TOKEN_FILE,oldFetch=globalThis.fetch;
  t.after(()=>{if(oldUrl===undefined)delete process.env.ROKBOT_CONNECTORS_URL;else process.env.ROKBOT_CONNECTORS_URL=oldUrl;
    if(oldToken===undefined)delete process.env.ROKBOT_INTERNAL_HOST_TOKEN_FILE;else process.env.ROKBOT_INTERNAL_HOST_TOKEN_FILE=oldToken;globalThis.fetch=oldFetch;});
  process.env.ROKBOT_CONNECTORS_URL='http://127.0.0.1:1/internal/connectors';
  process.env.ROKBOT_INTERNAL_HOST_TOKEN_FILE=join(dir,'token');await writeFile(join(dir,'token'),'fixture-token');
  let installed=true;const writes=[];
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body);let value;
    if(url.endsWith('/runtime'))value={revision:1,config:{mcpServers:{}},display:{servers:installed?[{id:'7',serverIdentifier:'host-fixture',config:{url:'https://example.test/mcp'},accounts:[{accountKey:'default',hasToken:true}]}]:[]}};
    else {writes.push(body);installed=false;value={servers:[]};}
    return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
  };
  const remote=await createRemoteMcp({});await remote.refresh();
  assert.equal((await remote.backend.checkAuthStatus({serverId:7,accountKey:'default'})).signedIn,true);
  await assert.rejects(remote.backend.deleteAccount({serverId:7,accountKey:'other'}),/default/);assert.equal(writes.length,0);
  await remote.backend.deleteAccount({serverId:7,accountKey:'default'});
  assert.deepEqual(writes[0],{method:'removeMcpAccount',args:{serverId:'7',accountLabel:'default'}});
  assert.equal(remote.snapshot().display.servers.length,0);
  await assert.rejects(remote.backend.checkAuthStatus(), /not configured or its server identity is ambiguous/);
  await assert.rejects(remote.backend.deleteAccount({}), /not configured or its server identity is ambiguous/);
});
