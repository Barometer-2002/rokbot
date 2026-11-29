import test from 'node:test';
import assert from 'node:assert/strict';
import {decorateNativeMcp} from '../runtime/native-mcp.mjs';
test('a newly allocated browser provider is prepared before resolution and execution',async()=>{
  const events=[];
  class Executor{constructor(backend){this.backend=backend;}execute(ctx,args){return this.backend.executeTool(ctx,args);}}
  const original={resolveToolTransport:async()=>{events.push('resolve');return 'stdio';},
    createExecutor:()=>new Executor({executeTool:async()=>{events.push('execute');return 'ok';}})};
  const mcp=await decorateNativeMcp(original,{library:{},request:async()=>({computers:[]}),prepareProvider:async()=>{events.push('prepare');}});
  assert.equal(await mcp.resolveToolTransport('playwright-proxy-w2'),'stdio');
  assert.equal(await mcp.createExecutor().execute({}, {providerIdentifier:'playwright-proxy-w2'}),'ok');
  assert.deepEqual(events,['prepare','resolve','prepare','execute']);
});
