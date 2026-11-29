import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceJson } from '../server/media-http.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebServices } from '../runtime/web-services.mjs';

test('upstream quota errors retain a redacted reason and retry metadata', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(JSON.stringify({error:{message:'Quota exhausted for secret-test-key'}}),
    {status:429,headers:{'content-type':'application/json','retry-after':'30'}});
  await assert.rejects(serviceJson('https://example.test/search',{apiKey:'secret-test-key'}), error => {
    assert.equal(error.upstreamStatus,429);
    assert.equal(error.retryAfter,'30');
    assert.match(error.message,/Quota exhausted/);
    assert.doesNotMatch(error.message,/secret-test-key/);
    return true;
  });
});

for (const adapter of ['http-json','responses-search','anthropic-tools']) {
  test(`${adapter} web search reports the real 429 reason`, async t => {
    const dir=await mkdtemp(join(tmpdir(),'rokbot-error-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    await writeFile(join(dir,'web-services.json'),JSON.stringify({version:1,models:[],defaults:{search:'p'},
      providers:[{id:'p',enabled:true,adapter,baseUrl:'https://example.test',model:'m',apiKey:'secret-test-key'}]}));
    const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
    let calls=0;
    globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({error:{message:'quota exhausted; Bearer secret-test-key'}}),
      {status:429,headers:{'content-type':'application/json','retry-after':'30'}});};
    await assert.rejects(new WebServices(dir).invoke('search','test'),e=>{
      assert.match(e.message,/HTTP 429.*quota exhausted/);assert.doesNotMatch(e.message,/secret-test-key/);return true;
    });
    assert.equal(calls,1);
  });
}

test('HTML error pages are not echoed into tool output', async t => {
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async()=>new Response('<html>private token</html>',{status:502});
  await assert.rejects(serviceJson('https://example.test'),e=>{
    assert.equal(e.message,'Service returned HTTP 502');return true;
  });
});

test('serviceError redacts internal URLs, auth headers, sk- keys, and trims whitespace-only messages', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: {
      message: 'Relay http://127.0.0.1:8080/v1/chat failed via http://10.0.0.5:9000/proxy with Basic dXNlcjpwYXNz, x-api-key: raw-header-key, api_key=inline-key, sk-proj1234567890abcdef',
    },
  }), { status: 502, headers: { 'content-type': 'application/json' } });
  await assert.rejects(serviceJson('https://example.test/search', { apiKey: 'other-key' }), error => {
    assert.match(error.message, /\[redacted-url\]/);
    assert.doesNotMatch(error.message, /127\.0\.0\.1|10\.0\.0\.5/);
    assert.doesNotMatch(error.message, /dXNlcjpwYXNz|raw-header-key|inline-key|sk-proj1234567890abcdef/);
    assert.match(error.message, /Basic \[redacted\]/);
    return true;
  });

  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: '  \n\t  ' } }),
    { status: 503, headers: { 'content-type': 'application/json' } });
  await assert.rejects(serviceJson('https://example.test/search'), error => {
    assert.equal(error.message, 'Service returned HTTP 503');
    return true;
  });
});
