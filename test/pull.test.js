import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {gateway, svg} from './helpers.js';
import {CmpReader, PullError} from '../src/pull-remote.js';
import {localClient, runPull} from '../src/pull-cli.js';
import {graphDocument, TYPE_MODEL} from '../src/graph-sync.js';
import {fingerprint} from '../src/pull-session.js';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {Store} from '../src/store.js';

// Invented fixtures only. Neither remote traffic nor credentials from a real account are used.
const credentials = {client_id:'synthetic-developer-client',client_secret:'synthetic-developer-secret',refresh_token:'synthetic-refresh-before'};
const access = 'synthetic-access-in-memory'; const rotated = 'synthetic-refresh-after';
const nativeFetch = globalThis.fetch;
let blocked = 0;
const localFetch = (url,options) => {
  if (new URL(url).hostname !== '127.0.0.1') { blocked++; throw new Error('Test forbids external network'); }
  return nativeFetch(url,options);
};
test.before(()=>{globalThis.fetch = localFetch;});
test.after(()=>{globalThis.fetch = nativeFetch;assert.equal(blocked,0,'No test should attempt a real-service call');});

async function fixture(t, options = {}) {
  const calls = []; let mode = ''; let delays = 0; let binaryMode = ''; let blockedPath = ''; let pageLength = 100;
  let base;
  const source = [{id:'asset-one',title:'Synthetic river',type:'image',folder_id:'child-folder',file_extension:'svg',mime_type:'image/svg+xml',created_at:'2026-01-01T00:00:00Z',modified_at:'2026-01-02T00:00:00Z'},
    {id:'asset-two',title:'Synthetic paper',type:'raw_file',folder_id:'parent-folder',file_extension:'txt',mime_type:'text/plain',created_at:'2026-01-01T00:00:00Z',modified_at:'2026-01-02T00:00:00Z'}];
  const server = http.createServer(async (req,res)=>{
    let body=''; for await(const bytes of req) body+=bytes;
    calls.push({method:req.method,path:req.url,body,authorization:req.headers.authorization});
    const path = new URL(req.url,'http://127.0.0.1').pathname;
    if (path.startsWith('/v3/') && mode==='slow') { delays++; await new Promise(accept=>setTimeout(accept,150)); }
    if (path===blockedPath) { res.destroy(); return; }
    if (path.startsWith('/v3/') && mode==='cut' && path==='/v3/raw-files/asset-two') {res.destroy();return;}
    if (path.startsWith('/v3/') && /^(401|403|429)$/.test(mode)) {res.writeHead(Number(mode),{'Retry-After':'0.04'});res.end(credentials.client_secret);return;}
    if (path.startsWith('/v3/') && mode==='once429') {mode='';res.writeHead(429,{'Retry-After':'0.04'});res.end();return;}
    if (path==='/oauth/token') {res.setHeader('Content-Type','application/json');res.end(JSON.stringify({access_token:access,refresh_token:rotated,expires_in:3600}));return;}
    let value;
    if (path==='/v3/folders') {
      const offset=Number(new URL(req.url,'http://127.0.0.1').searchParams.get('offset'));
      value={data:[{id:'child-folder',name:'Child',parent_folder_id:'parent-folder'},{id:'parent-folder',name:'Parent',parent_folder_id:null}].slice(offset,offset+pageLength),total_count:2};
    }
    if (path==='/v3/assets') {
      const offset=Number(new URL(req.url,'http://127.0.0.1').searchParams.get('offset'));
      value={data:source.slice(offset,offset+pageLength),total_count:source.length};
    }
    const detail=/^\/v3\/(images|raw-files)\/(asset-one|asset-two)$/.exec(path);
    if(detail){const row=source.find(a=>a.id===detail[2]);value={...row,url:`${base}/media/${row.id}`,file_size:20,image_resolution:{width:120,height:80},
      // Secret echoes and signed links must never reach staging or diagnostics.
      description:mode==='echo'?`${credentials.client_secret} ${access} ${rotated}`:'Synthetic description',
      thumbnail_url:`${base}/media/not-copied?signature=synthetic-signed-value`,extra:{link:`${base}/media/asset-two`,protocolRelative:'//synthetic.invalid/uncopied'}};}
    if (/\/fields$/.test(path)) value={data:[{name:'Colour',value:'Teal'},{name:'Nested',value:{kept:true}}]};
    if (/\/assets\/asset-one\/renditions$/.test(path)) value={data:[{id:'rendition-one'}]};
    if (/\/assets\/asset-two\/renditions$/.test(path)) value={data:[]};
    if(path==='/v3/renditions/rendition-one') value={id:'rendition-one',title:'Small river',url:`${base}/media/rendition-one`,file_size:4,file_extension:'txt',mime_type:'text/plain'};
    if(path.startsWith('/media/')) {
      assert.equal(req.headers.authorization,undefined,'Downloads must not receive OAuth');
      if(binaryMode==='forbidden'){res.writeHead(403);res.end('Synthetic unavailable file');return;}
      if(binaryMode==='oversize'){res.writeHead(200,{'Content-Length':'2000000'});res.end('X');return;}
      if(binaryMode==='streamOversize'){res.writeHead(200);res.write('0123456789');res.end('0123456789');return;}
      if(binaryMode==='secret'){res.writeHead(200);res.write('synthetic-access-');await new Promise(accept=>setTimeout(accept,5));res.end('in-memory');return;}
      res.writeHead(200,{'Content-Type':path.endsWith('asset-one')?'image/svg+xml':'text/plain'});
      res.end(path.endsWith('asset-one')?svg().data:'synthetic file bytes');return;
    }
    if (!value) {res.writeHead(404);res.end('Unknown synthetic route');return;}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));
  });
  await new Promise(accept=>server.listen(0,'127.0.0.1',accept));base=`http://127.0.0.1:${server.address().port}`;
  let closed=false; const close=async()=>{if(!closed){closed=true;await new Promise(accept=>{server.close(accept);server.closeAllConnections();});}};
  t.after(close);
  const app=await gateway(t); const local=await localClient(app.base,'site-a',localFetch);
  const vault={value:{...credentials},reads:0,writes:0,async read(){this.reads++;return {...this.value};},async write(target,value){this.writes++;this.value={...value};}};
  const readerOptions={vault,target:'synthetic-entry',api:base+'/v3',tokenUrl:base+'/oauth/token',testRemote:true,fetchImpl:localFetch,interval:0,timeout:1000,...options};
  const reader=()=>new CmpReader(readerOptions);
  const run=(extra={})=>runPull({local,reader:reader(),tenant:'site-a',options:{consent:true,...extra},output(){}});
  return {...app,local,reader,readerOptions,vault,calls,source,run,remote:base,close,setMode:value=>{mode=value;},setBinary:value=>{binaryMode=value;},setPageLength:value=>{pageLength=value;},setBlocked:value=>{blockedPath=value;},delays:()=>delays};
}
const allFiles = root => existsSync(root)?readdirSync(root,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?allFiles(join(root,entry.name)):[join(root,entry.name)]):[];

async function localGraph(t) {
  const docs = new Map(); let offline = false;
  const server = http.createServer(async (req,res)=>{
    let body=''; for await (const bytes of req) body+=bytes;
    if (offline) { res.writeHead(503); res.end('{}'); return; }
    if (req.url==='/_stream') {
      const lines=body.trim().split('\n').map(JSON.parse);
      for (let i=0;i<lines.length;i++) {
        if (lines[i].delete) docs.delete(lines[i].delete._id);
        else if (lines[i].index) docs.set(lines[i].index._id,lines[++i]);
      }
    }
    res.setHeader('Content-Type','application/json'); res.end('{}');
  });
  await new Promise(accept=>server.listen(0,'127.0.0.1',accept));
  t.after(()=>new Promise(accept=>server.close(accept)));
  return {docs,setOffline:value=>{offline=value;},connection:{gatewayAddress:`http://127.0.0.1:${server.address().port}`,appKey:'synthetic-local-app',secret:'synthetic-local-secret'}};
}

for (const change of ['unlink','replace']) test(`review #1: ${change} Graph cleans the original projection before changing settings`,async t=>{
  const f=await fixture(t); const original=await localGraph(t); const replacement=await localGraph(t);
  await f.form('/tenants/site-a/graph',original.connection);
  await f.local('configure'); await f.run();
  const runtime=f.server.tenants.get('site-a'); await runtime.sync.sync(); assert.equal(original.docs.size,3);
  const path='/tenants/site-a/graph'+(change==='unlink'?'/unlink':'');
  const values=change==='unlink'?{}:replacement.connection;
  original.setOffline(true);
  const before=readFileSync(f.file,'utf8');
  const rejected=await f.form(path,values);
  assert.equal(rejected.status,400,'Graph settings must remain linked when cleanup fails');
  assert.deepEqual(runtime.tenant.graph,original.connection); assert.equal(readFileSync(f.file,'utf8'),before);
  assert.equal(original.docs.size,3); assert.equal(replacement.docs.size,0); assert.equal(runtime.busy,false);
  original.setOffline(false);
  assert.equal((await f.form(path,values)).status,303);
  assert.equal(original.docs.size,0);
  if (change==='replace') { await runtime.sync.sync(); assert.equal(replacement.docs.size,3); }
  await f.local('delete');
  assert.equal(original.docs.size,0); assert.equal(replacement.docs.size,0); assert.equal(runtime.store.assets.length,0);
});

for (const step of ['files','staging','history','logs']) test(`review #2: interrupted ${step} deletion retains durable provenance and retries content-log cleanup`,async t=>{
  const f=await fixture(t); await f.local('configure'); await f.run({files:true,cap:10000});
  const runtime=f.server.tenants.get('site-a'); const store=runtime.store;
  const marker='Synthetic client content retained only until deletion';
  await f.form(`/tenants/site-a/assets/${store.assets[0].id}/edit`,{description:marker}); store.flush();
  const logContainsMarker=()=>allFiles(runtime.log.dir).some(file=>readFileSync(file,'utf8').includes(marker));
  assert.ok(logContainsMarker());
  const failure=new Error('Synthetic cleanup failure'); let injected=false;
  const target={files:join(store.dataDir,'files'),staging:runtime.pull.dir,history:runtime.pull.audit}[step];
  if (step==='logs') t.mock.method(runtime.log,'clear',()=>{injected=true;throw failure;});
  else {
    const remove=fs.rmSync;
    t.mock.method(fs,'rmSync',(path,options)=>{if(String(path)===target){injected=true;throw failure;}return remove(path,options);});
    syncBuiltinESMExports();
  }
  try { await assert.rejects(runtime.pull.deleteData(),/Synthetic cleanup failure/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(injected); assert.equal(runtime.busy,false);
  assert.ok(store.state.pull,'A failed deletion must retain its cleanup marker in memory');
  assert.ok(JSON.parse(readFileSync(join(store.dataDir,'assets.json'),'utf8')).pull,'A failed deletion must retain its cleanup marker on disk');
  assert.ok(logContainsMarker());
  // Restart from the durable store so retry cannot rely on transient controller state.
  runtime.store=new Store({dataDir:store.dataDir,logger:store.logger});
  runtime.pull=new runtime.pull.constructor(runtime,f.server.config);
  await f.local('delete');
  assert.equal(runtime.store.state.pull,undefined); assert.equal(runtime.store.assets.length,0);
  assert.equal(runtime.log.recent.some(entry=>JSON.stringify(entry).includes(marker)),false);
  assert.equal(logContainsMarker(),false);
  assert.equal(existsSync(join(store.dataDir,'files')),false);
  assert.equal(existsSync(runtime.pull.dir),false); assert.equal(existsSync(runtime.pull.audit),false);
});

test('PW1: fresh install CLI and button say no remote set; outbound reads are blocked', async t=>{
  const f=await fixture(t);const reader=f.reader();reader.fetch=()=>{assert.fail('No outbound request is allowed');};
  await assert.rejects(runPull({local:f.local,reader,tenant:'site-a',output(){}}),/no remote set/);
  const button=await f.form('/tenants/site-a/pull/instructions',{});assert.match(button.headers.get('location'),/no%20remote%20set/);
  assert.equal(f.calls.length,0);assert.equal(f.vault.reads,0);
  const child=spawn(process.execPath,[join(import.meta.dirname,'../src/pull-cli.js'),'run','site-a','--server',f.base],{windowsHide:true});
  let stderr='';child.stderr.on('data',bytes=>{stderr+=bytes;});child.stdout.resume();
  assert.equal(await new Promise(accept=>child.on('close',accept)),1);assert.match(stderr,/no remote set/);
});

test('PW2: metadata, folders, custom fields and rendition identities preserve synthetic query parity', async t=>{
  const f=await fixture(t);await f.local('configure');await f.run();
  const runtime=f.server.tenants.get('site-a');const store=runtime.store;
  assert.deepEqual(store.assets.filter(a=>!a.isRendition).map(a=>[a.remoteId,a.title]),f.source.map(a=>[a.id,a.title]));
  const image=store.assets.find(a=>a.remoteId==='asset-one');const rendition=store.assets.find(a=>a.isRendition);
  assert.equal(rendition.parentAssetId,image.id);assert.deepEqual(image.renditionIds,[rendition.id]);
  assert.equal(image.fields.data[1].value.kept,true);assert.equal(store.folder(image.folderId).name,'Child');
  assert.equal(store.folder(store.folder(image.folderId).parentId).name,'Parent');assert.ok(store.assets.every(a=>!store.hasFile(a)));
  const graph=graphDocument(image,runtime.tenant,f.base);assert.equal(JSON.parse(graph.PullMetadata).fields.data[0].value,'Teal');
  const picker=await f.request('/i/site-a/cloud/library-picker');assert.equal(picker.status,200);assert.match(picker.data,/Synthetic river/);
  assert.equal(f.vault.writes,1);assert.equal(f.vault.value.refresh_token,rotated);assert.equal(f.vault.value.access_token,undefined);
  assert.ok(f.calls.every(call=>call.method==='GET'||call.path==='/oauth/token'));
});

test('PW3: remote unreachable retains last good copy and site keeps serving', async t=>{
  const f=await fixture(t,{timeout:80});await f.local('configure');await f.run();const store=f.server.tenants.get('site-a').store;
  const before=JSON.stringify(store.state);await f.close();const start=performance.now();
  await assert.rejects(f.run(),/unreachable|timed out/);assert.ok(performance.now()-start<1000);
  assert.equal(JSON.stringify(store.state),before);assert.equal((await f.request('/i/site-a/cloud/library-picker')).status,200);
});

test('PW4: slow remote and HTTP 401/403/429 give safe errors without changing the library', async t=>{
  const f=await fixture(t,{timeout:40});await f.local('configure');const store=f.server.tenants.get('site-a').store;
  const before=JSON.stringify(store.state);
  for(const mode of ['slow','401','403','429']) {
    f.setMode(mode);await assert.rejects(f.run(),mode==='slow'?/timed out/:new RegExp(mode));assert.equal(JSON.stringify(store.state),before);
  }
});

test('PW4: default request interval is 1000ms; numeric and date Retry-After are honored', async t=>{
  const f=await fixture(t);assert.equal(new CmpReader().interval,1000);
  let now=0;const waits=[];const times=[];let count=0;
  const r=new CmpReader({...f.readerOptions,interval:1000,now:()=>now,wait:async ms=>{waits.push(ms);now+=ms;},fetchImpl:async()=>{
    times.push(now);count++;return count===1?new Response('',{status:429,headers:{'Retry-After':'3'}}):new Response('{}');
  }});
  await r.request('GET',f.remote+'/v3/assets?offset=0&page_size=100',undefined,'api');
  await r.request('GET',f.remote+'/v3/folders?offset=0&page_size=100',undefined,'api');
  assert.deepEqual(times,[0,3000,4000]);assert.ok(waits.includes(3000));
  count=0;now=0;r.next=0;r.fetch=async()=>++count===1?new Response('',{status:429,headers:{'Retry-After':new Date(5000).toUTCString()}}):new Response('{}');
  await r.request('GET',f.remote+'/v3/assets',undefined,'api');assert.equal(now,5000);
});

test('PW5: only fixed method/address/body reads leave the boundary; every write-shaped request is blocked', async t=>{
  const f=await fixture(t);await f.local('configure');await f.run({files:true,cap:10000});
  for(const call of f.calls){
    if(call.path==='/oauth/token'){assert.equal(call.method,'POST');assert.equal(JSON.parse(call.body).grant_type,'refresh_token');}
    else {assert.equal(call.method,'GET');assert.equal(call.body,'');assert.match(call.path,/^\/(v3\/(folders|assets|images|raw-files|renditions)|media\/)/);}
  }
  const r=f.reader();const before=f.calls.length;
  for(const method of ['POST','PUT','PATCH','DELETE','CONNECT','TRACE']) for(const path of ['/assets','/folders','/images/asset-one','/_stream','/reindex']) {
    await assert.rejects(r.request(method,f.remote+'/v3'+path,{delete:{}},'api'),/allowlist/);
  }
  for(const [url,body,kind] of [[f.remote+'/v3/assets',{mutation:'x'},'api'],[f.remote+'/v3/assets?delete=true',undefined,'api'],[f.remote+'/v3/users',undefined,'api'],[f.remote+'/oauth/token',{grant_type:'client_credentials'},'token'],[f.remote+'/media/arbitrary',undefined,'file']]) await assert.rejects(r.request(kind==='token'?'POST':'GET',url,body,kind),/allowlist/);
  assert.equal(f.calls.length,before);
  assert.equal(r.registerDownload('https://api.cmp.optimizely.com/v3/assets'),false);
  assert.equal(r.registerDownload('https://accounts.cmp.optimizely.com/o/oauth2/v1/token'),false);
});

test('PW6: credential/derived values and signed query strings have zero matches in all created files and logs', async t=>{
  const messages=[];const f=await fixture(t);f.server.config.logger.error=(...args)=>messages.push(args.join(' '));
  await f.local('configure');f.setMode('echo');await f.run({files:true,cap:10000});
  await f.request('/tenants/site-a');await f.request('/i/site-a/cloud/library-picker');f.server.tenants.get('site-a').store.flush();
  const secrets=[...Object.values(credentials),access,rotated,Buffer.from(`${credentials.client_id}:${credentials.client_secret}`).toString('base64'),'synthetic-signed-value'];
  for(const file of allFiles(f.root)) for(const secret of secrets) assert.equal(readFileSync(file).includes(Buffer.from(secret)),false,`Credential leak in ${file}`);
  for(const secret of secrets) assert.equal(messages.join('\n').includes(secret),false);
  assert.ok(!allFiles(f.root).some(file=>/pull-stage/.test(file)));
});

test('PW7: first notice is exact; existing and subsequent local edits require replace or cancel', async t=>{
  const f=await fixture(t);await f.local('configure');await f.upload([svg('Local edit')]);const store=f.server.tenants.get('site-a').store;
  const before=JSON.stringify(store.state);const prompts=[];const output=[];
  const cancelled=await runPull({local:f.local,reader:f.reader(),tenant:'site-a',options:{},confirm:async(prompt)=>{prompts.push(prompt);return prompts.length===1;},output:text=>output.push(text)});
  assert.equal(cancelled.result,'cancelled');assert.equal(JSON.stringify(store.state),before);assert.equal(f.calls.length,0);
  assert.equal(output[0],"This copies Site A's content from Optimizely DAM (CMP) to this computer. Only continue if your contract with the site owner allows you to keep a copy of its content on your computer. Delete it when the work ends.");
  await f.run({replace:true});store.edit(store.assets[0].id,{title:'Changed locally'});
  const after=JSON.stringify(store.state);await assert.rejects(f.local('begin',{options:{}}),/Local changes/);assert.equal(JSON.stringify(store.state),after);
});

test('PW8: one delete removes copied content, files, failed staging, history, provenance and content logs', async t=>{
  const f=await fixture(t);await f.local('configure');await f.run({files:true,cap:10000});
  await f.form('/tenants/site-a/assets/'+f.server.tenants.get('site-a').store.assets[0].id+'/edit',{description:'Synthetic client data in log'});
  f.setMode('cut');await assert.rejects(f.run({files:true,cap:10000,replace:true}));
  await f.local('delete');const status=await f.local('status');assert.equal(status.provenance,null);assert.deepEqual(status.history,[]);
  const store=f.server.tenants.get('site-a').store;assert.equal(store.assets.length,0);assert.equal(store.state.folders.length,1);
  assert.ok(!existsSync(join(store.dataDir,'files')));assert.ok(!existsSync(join(store.dataDir,'pull-stage')));
  assert.match((await f.request('/tenants/site-a')).data,/no remote content/);
  for(const file of allFiles(f.root)) assert.equal(readFileSync(file,'utf8').includes('Synthetic client data in log'),false);
});

test('PW9: half-failed pull leaves library identical; restart/resume completes from checkpoint', async t=>{
  const f=await fixture(t);await f.local('configure');await f.upload([svg('Last good')]);const runtime=f.server.tenants.get('site-a');const before=JSON.stringify(runtime.store.state);
  f.setMode('cut');await assert.rejects(f.run({replace:true,files:true,cap:10000}));assert.equal(JSON.stringify(runtime.store.state),before);
  const first=f.calls.filter(call=>call.path==='/v3/images/asset-one').length;assert.equal(first,1);
  // Simulate service restart by reconstructing only its session controller from disk.
  runtime.pull=new runtime.pull.constructor(runtime,f.server.config);f.setMode('');
  await f.run({resume:true,replace:true,files:true,cap:10000});
  assert.equal(f.calls.filter(call=>call.path==='/v3/images/asset-one').length,first);assert.equal(runtime.store.assets.length,3);
  assert.ok(runtime.store.assets.every(a=>runtime.store.hasFile(a)));
});

test('PW10: picker and local queries serve during a slow pull; measured p95 stays under 250ms', async t=>{
  const f=await fixture(t);await f.local('configure');await f.run();f.setMode('slow');
  const pending=f.run();const times=[];
  for(let i=0;i<30;i++) {const start=performance.now();assert.equal((await f.request('/i/site-a/cloud/library-picker')).status,200);assert.equal((await f.request('/tenants/site-a/stats')).status,200);times.push(performance.now()-start);}
  await pending;assert.ok(f.delays()>0);times.sort((a,b)=>a-b);const p95=times[Math.ceil(times.length*.95)-1];t.diagnostic(`Synthetic picker + stats p95: ${p95.toFixed(1)}ms (limit 250ms)`);assert.ok(p95<250);
});

test('PW11: copied site uses local files and metadata only; zero remote calls after pull', async t=>{
  const f=await fixture(t);await f.local('configure');await f.run({files:true,cap:10000});
  const count=f.calls.length;await f.close();const runtime=f.server.tenants.get('site-a');
  for(const asset of runtime.store.assets){
    assert.equal((await f.request(`/i/site-a/files/${asset.id}.${asset.ext}`)).status,200);
    const doc=graphDocument(asset,runtime.tenant,f.base);assert.ok(doc.Url.startsWith(f.base));assert.ok(!JSON.stringify(asset).includes(f.remote));
  }
  const page=await f.request('/i/site-a/cloud/library-picker');assert.equal(page.status,200);
  assert.equal(f.calls.length,count);assert.ok(runtime.store.state.pull.report.some(row=>/not-copied/.test(row.address)));
  const image=runtime.store.assets.find(a=>a.remoteId==='asset-one');const paper=runtime.store.assets.find(a=>a.remoteId==='asset-two');
  assert.equal(image.metadata.extra.link,`${f.base}/i/site-a/files/${paper.id}.${paper.ext}`);
  assert.equal(image.metadata.extra.protocolRelative,`${f.base}/i/site-a/files/unavailable`);
});

test('PW12: local CMS tenant writes leave the pulled tenant unchanged', async t=>{
  const f=await fixture(t);await f.local('configure');await f.run();const store=f.server.tenants.get('site-a').store;const before=fingerprint(store);
  assert.equal((await f.upload([svg('CMS library')],'/tenants/site-b/upload')).status,303);
  assert.equal((await f.form('/tenants/site-b/samples',{})).status,303);assert.equal(fingerprint(store),before);
});

test('concurrent pull refused; concurrent local edits prevent publication; leases recover abandoned pulls', async t=>{
  const f=await fixture(t);await f.local('configure');const start=await f.local('begin',{options:{consent:true}});
  await assert.rejects(f.local('begin',{options:{consent:true}}),/already running/);
  await f.upload([svg('During pull')]);await assert.rejects(f.local('commit',{session:start.session}),/Local changes occurred/);
  await f.local('fail',{session:start.session});const runtime=f.server.tenants.get('site-a');
  const next=await f.local('begin',{options:{consent:true,replace:true}});runtime.pull.active.expires=0;
  const recovered=await f.local('begin',{options:{consent:true,replace:true,resume:true}});assert.notEqual(next.session,recovered.session);
  await assert.rejects(f.local('save',{session:next.session,checkpoint:next.checkpoint}),/expired/);await f.local('fail',{session:recovered.session});
});

test('pull refuses non-loopback hosting, public addresses, remote Graph links and remote IPC', async t=>{
  const f=await fixture(t);await f.local('configure');const config=f.server.config;
  for(const [key,value] of [['host','0.0.0.0'],['host','::1'],['allowRemoteApi',true],['publicBaseUrl','https://synthetic.invalid'],['publicHostnames','synthetic.invalid']]) {
    const old=config[key];config[key]=value;assert.throws(()=>f.server.tenants.get('site-a').pull.begin({consent:true}),/127.0.0.1/);config[key]=old;
  }
  await assert.rejects(localClient('http://synthetic.invalid','site-a'),/127.0.0.1/);
  const response=await f.form('/tenants/site-a/graph',{gatewayAddress:'https://api.cmp.optimizely.com',appKey:'synthetic',secret:'synthetic'});assert.equal(response.status,400);
});

test('file cap is explicit, streamed and reported; metadata-only omission is reported', async t=>{
  const f=await fixture(t);await f.local('configure');await assert.rejects(f.run({files:true}),/size cap/);
  await f.run();assert.ok((await f.local('status')).provenance.report.some(row=>row.reason==='Files were not requested'));
  for(const binary of ['oversize','streamOversize']) {
    f.setBinary(binary);await f.run({files:true,cap:21});const store=f.server.tenants.get('site-a').store;
    assert.ok(store.assets.reduce((sum,a)=>sum+(a.downloaded?a.fileSize:0),0)<=21);
    assert.ok(store.state.pull.report.some(row=>/cap/.test(row.reason)));
  }
  f.setBinary('forbidden');await f.run({files:true,cap:10000});
  assert.ok(f.server.tenants.get('site-a').store.state.pull.report.some(row=>/download unavailable \(HTTP 403\)/.test(row.reason)));
});

test('redirects, untrusted download hosts, malformed metadata and vault failures cannot publish', async t=>{
  const f=await fixture(t);await f.local('configure');const reader=f.reader();
  assert.equal(reader.registerDownload('https://untrusted.invalid/client-file'),false);assert.equal(reader.registerDownload('http://127.0.0.1@untrusted.invalid/file'),false);
  reader.fetch=async()=>new Response('',{status:302,headers:{Location:'https://untrusted.invalid'}});
  await assert.rejects(reader.get('/assets'),/HTTP 302/);
  const broken=f.reader();broken.vault={read:async()=>({...credentials}),write:async()=>{throw new Error(credentials.client_secret);}};
  await assert.rejects(runPull({local:f.local,reader:broken,tenant:'site-a',options:{consent:true},output(){}}),/Cannot save the rotated/);
  assert.equal(f.server.tenants.get('site-a').store.assets.length,0);
});

test('paginated lists preserve nested folders; edit-then-undo still counts as a local write',async t=>{
  const f=await fixture(t);f.setPageLength(1);await f.local('configure');await f.run();
  assert.ok(f.calls.some(call=>call.path==='/v3/assets?offset=1&page_size=100'));
  assert.ok(f.calls.some(call=>call.path==='/v3/folders?offset=1&page_size=100'));
  const store=f.server.tenants.get('site-a').store;
  const folder=store.createFolder('Temporary folder');store.deleteFolder(folder.id);
  assert.equal((await f.local('status')).hasLocalChanges,true);
  const calls=f.calls.length;const result=await runPull({local:f.local,reader:f.reader(),tenant:'site-a',options:{consent:true},output(){},confirm:async()=>false});
  assert.equal(result.result,'cancelled');assert.equal(f.calls.length,calls);
});

test('binary credential echoes split across chunks fail before credential bytes reach files',async t=>{
  const f=await fixture(t);await f.local('configure');f.setBinary('secret');
  await assert.rejects(f.run({files:true,cap:10000}),/credential value/);
  assert.equal(f.server.tenants.get('site-a').store.assets.length,0);
  for(const file of allFiles(f.root)) assert.equal(readFileSync(file).includes(Buffer.from(access)),false);
});

test('resume recovers a crash after binary move; invalid staged metadata never publishes',async t=>{
  const f=await fixture(t);await f.local('configure');
  const local=async(action,data)=>{if(action==='commit')throw new PullError('Synthetic interruption before commit');return f.local(action,data);};local.base=f.base;
  await assert.rejects(runPull({local,reader:f.reader(),tenant:'site-a',options:{consent:true,files:true,cap:10000},output(){}}),/Synthetic interruption/);
  const runtime=f.server.tenants.get('site-a');const fs=await import('node:fs');
  const stage=runtime.pull.stage;const asset=stage.assets[0];const key=`${asset.id}.${asset.ext}`;
  fs.mkdirSync(join(runtime.store.dataDir,'files'),{recursive:true});fs.renameSync(join(runtime.pull.dir,'files',key),join(runtime.store.dataDir,'files',key));
  await f.run({resume:true,files:true,cap:10000});assert.ok(runtime.store.assets.every(a=>runtime.store.hasFile(a)));
  const before=JSON.stringify(runtime.store.state);const next=await f.local('begin',{options:{}});
  await f.local('save',{session:next.session,delta:{base:next.checkpoint.base,signature:next.checkpoint.signature,folders:[{id:'a'.repeat(32),name:'cycle',parentId:'a'.repeat(32)}]}});
  await assert.rejects(f.local('commit',{session:next.session}),/Folder cycle/);assert.equal(JSON.stringify(runtime.store.state),before);await f.local('fail',{session:next.session});
});

test('active settings cannot change; deleting failed first-pull staging keeps pre-existing local content',async t=>{
  const f=await fixture(t);await f.local('configure');await f.upload([svg('Keep local')]);const runtime=f.server.tenants.get('site-a');const before=JSON.stringify(runtime.store.state);
  const next=await f.local('begin',{options:{consent:true,replace:true}});
  await assert.rejects(f.server.tenants.edit(entries=>entries.map(entry=>entry.id==='site-a'?{...entry,name:'Rename during pull'}:entry)),/Cancel the active pull/);
  await assert.rejects(f.local('delete'),/pull is running/);await f.local('fail',{session:next.session});
  await f.local('delete');assert.equal(JSON.stringify(runtime.store.state),before);
});

test('pull modules have a single fixed remote transport; Windows vault bridge never accepts secrets on argv', ()=>{
  for(const name of ['pull-session.js','pull-import.js','pull-cli.js','pull-vault.js']) {
    const source=readFileSync(join(import.meta.dirname,'../src',name),'utf8');
    if(name!=='pull-cli.js') assert.doesNotMatch(source,/https?:\/\/(?!127\.0\.0\.1)/);
    assert.doesNotMatch(source,/node:(?:https|net|tls)|XMLHttpRequest|axios/);
  }
  const script=readFileSync(join(import.meta.dirname,'../src/pull-vault.ps1'),'utf8');
  assert.match(script,/CredReadW/);assert.match(script,/CredWriteW/);assert.match(script,/AsSecureString/);
  assert.doesNotMatch(script,/WriteAllText|Out-File|Set-Content|Start-Transcript/);
  if(process.platform==='win32') {
    const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'../src/pull-vault.ps1')],{input:JSON.stringify({action:'invalid',target:'invalid'}),encoding:'utf8',windowsHide:true});
    assert.equal(result.status,1);assert.equal(result.stdout,'');assert.equal(result.stderr,'Windows credential operation failed');
  }
});

test('required legal notice and documentation wording are present exactly',()=>{
  const root=join(import.meta.dirname,'..');
  assert.ok(readFileSync(join(root,'README.md'),'utf8').includes('Pulled data may include personal information. Keep it on an encrypted computer and delete it when the work ends.'));
  assert.ok(readFileSync(join(root,'PRIVACY.md'),'utf8').includes("**Pull (off by default).** If you set up a remote and run a pull, the tool connects from your computer to the Optimizely service you name, using your own credentials, and makes read-only requests to copy that content to this computer. Nothing is sent to Coding Koalas Pty Ltd. Your credentials are not stored in the tool's files or logs. Pulled content stays in the tool's data folder until you delete it."));
  const legalNotice = readFileSync(join(root,'LEGAL-NOTICE.md'),'utf8');
  assert.ok(legalNotice.includes("**Pulling from a real service.** You are responsible for having permission from the site owner to copy its content to your computer, and for following your Optimizely subscription terms. The pull only reads; it doesn't change anything on the real service."));
  assert.ok(legalNotice.includes('Not affiliated with or endorsed by Optimizely.'));
});

test('delete also removes the local Graph projection, refusing to silently leave data if Graph is offline',async t=>{
  const f=await fixture(t);const docs=new Map();let refuse=false;
  const graph=http.createServer(async(req,res)=>{
    let body='';for await(const bytes of req)body+=bytes;
    if(refuse){res.writeHead(503);res.end('{}');return;}
    if(req.url==='/_stream') {
      const lines=body.trim().split('\n').map(JSON.parse);
      for(let i=0;i<lines.length;i++){if(lines[i].delete)docs.delete(lines[i].delete._id);else if(lines[i].index)docs.set(lines[i].index._id,lines[++i]);}
    }
    res.setHeader('Content-Type','application/json');res.end('{}');
  });
  await new Promise(accept=>graph.listen(0,'127.0.0.1',accept));t.after(()=>new Promise(accept=>graph.close(accept)));
  await f.server.tenants.edit(entries=>entries.map(entry=>entry.id==='site-a'?{...entry,graph:{gatewayAddress:`http://127.0.0.1:${graph.address().port}`,appKey:'local-synthetic',secret:'local-synthetic-secret'}}:entry));
  await f.local('configure');await f.run();const runtime=f.server.tenants.get('site-a');await runtime.sync.sync();assert.equal(docs.size,3);
  refuse=true;await assert.rejects(f.local('delete'),/Start that local tool/);assert.equal(runtime.store.assets.length,3);assert.equal(docs.size,3);
  refuse=false;await f.local('delete');assert.equal(docs.size,0);assert.equal(runtime.store.assets.length,0);
});

test('short download query parameters do not corrupt IDs or block binaries while signatures remain scrubbed', async t=>{
  const f=await fixture(t);
  const r=f.reader();
  const targetUrl=`${f.remote}/media/asset-one?v=1&w=800&sr=b&sp=r&signature=synthetic-long-secret-sig`;
  assert.equal(r.registerDownload(targetUrl),true);
  assert.equal(r.secrets.has('1'),false);
  assert.equal(r.secrets.has('800'),false);
  assert.equal(r.secrets.has('b'),false);
  assert.equal(r.secrets.has('r'),false);
  assert.equal(r.secrets.has('synthetic-long-secret-sig'),false,'per-URL signatures stay out of global metadata scrub set');
  assert.ok(r.downloadSecrets.get(new URL(targetUrl).href).some(buf=>buf.equals(Buffer.from('synthetic-long-secret-sig'))));
  assert.equal(r.scrub('2026-01-01T00:00:00Z asset-1 b r'),'2026-01-01T00:00:00Z asset-1 b r');
  assert.ok(TYPE_MODEL.contentTypes.cmp_PublicVideoAssetRendition.properties.Width);
  assert.ok(TYPE_MODEL.contentTypes.cmp_PublicVideoAssetRendition.properties.Height);
});

test('unsynced broken Graph link never traps unlink or delete, dashboard delete confirms and redirects, and host changes allow cleanup', async t=>{
  const f=await fixture(t); const graph=await localGraph(t);
  await f.form('/tenants/site-a/graph',graph.connection);
  await f.local('configure'); await f.run();
  // Graph was never synced (syncedIds is empty), so even with Graph offline the user can unlink or fix credentials.
  graph.setOffline(true);
  assert.equal((await f.form('/tenants/site-a/graph/unlink',{})).status,303);
  const confirmPage=await f.form('/tenants/site-a/confirm',{action:'pull-delete'});
  assert.equal(confirmPage.status,200);
  assert.match(confirmPage.data,/Delete pulled data/);
  assert.equal((await f.form('/tenants/site-a/pull/delete',{confirmation:'wrong'})).status,400);
  // Even if server config later changed to a non-default public URL, deleting copied client data still succeeds.
  f.server.config.publicBaseUrl='https://synthetic.invalid';
  try {
    const redirected=await f.form('/tenants/site-a/pull/delete',{confirmation:'site-a'});
    assert.equal(redirected.status,303);
    assert.match(redirected.headers.get('location'),/Pulled%20data%20deleted/);
  } finally { f.server.config.publicBaseUrl=''; }
  assert.equal(f.server.tenants.get('site-a').store.assets.length,0);
});

test('replace-local over samples allows offline unlink before sync, secret rotation fixes broken auth, and torn checkpoint tail recovers', async t=>{
  const f=await fixture(t); const graph=await localGraph(t);
  await f.form('/tenants/site-a/samples',{});
  await f.form('/tenants/site-a/graph',graph.connection);
  await f.local('configure');
  await f.run({replace:true});
  // Replaced local samples put IDs in pendingDeletes, but no pulled asset was projected to Graph yet.
  graph.setOffline(true);
  assert.equal((await f.form('/tenants/site-a/graph/unlink',{})).status,303);
  // Relink, project pulled assets, then simulate Graph secret rotation while offline: updating secret on same target must succeed.
  graph.setOffline(false);
  await f.form('/tenants/site-a/graph',graph.connection);
  const runtime=f.server.tenants.get('site-a');
  await runtime.sync.sync();
  assert.equal(runtime.store.state.pullProjected,true);
  graph.setOffline(true);
  const rotatedSecret={...graph.connection,secret:'rotated-local-secret'};
  assert.equal((await f.form('/tenants/site-a/graph',rotatedSecret)).status,303);
  assert.equal(runtime.tenant.graph.secret,'rotated-local-secret');
  // Torn NDJSON tail recovery on --resume.
  f.setMode('cut');
  await assert.rejects(f.run({replace:true}));
  fs.appendFileSync(join(runtime.pull.dir,'checkpoint.ndjson'),'{"delta":{"truncated":');
  runtime.pull=new runtime.pull.constructor(runtime,f.server.config);
  f.setMode('');
  await f.run({resume:true,replace:true});
  assert.equal(runtime.store.assets.length,3);
});

test('partial Graph sync with journal error still marks pullProjected so delete cleans up Graph', async t=>{
  const f=await fixture(t); const docs=new Map(); let journalErrors=true;
  const graph=http.createServer(async(req,res)=>{
    let body=''; for await (const bytes of req) body+=bytes;
    if (req.url==='/_stream') {
      const lines=body.trim().split('\n').map(JSON.parse);
      for (let i=0;i<lines.length;i++) {
        if (lines[i].delete) docs.delete(lines[i].delete._id);
        else if (lines[i].index) docs.set(lines[i].index._id,lines[++i]);
      }
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({journalId:'j-partial'}));
      return;
    }
    if (req.url==='/journal/stream/j-partial') {
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({errors:journalErrors,items:[]}));
      return;
    }
    res.setHeader('Content-Type','application/json'); res.end('{}');
  });
  await new Promise(accept=>graph.listen(0,'127.0.0.1',accept)); t.after(()=>new Promise(accept=>graph.close(accept)));
  await f.form('/tenants/site-a/graph',{gatewayAddress:`http://127.0.0.1:${graph.address().port}`,appKey:'partial-app',secret:'partial-secret'});
  await f.local('configure'); await f.run();
  const runtime=f.server.tenants.get('site-a');
  const firstSync=await runtime.sync.sync();
  assert.ok(firstSync.error);
  assert.equal(docs.size,3);
  assert.equal(runtime.store.state.pullProjected,true);
  journalErrors=false;
  await f.local('delete');
  assert.equal(docs.size,0);
  assert.equal(runtime.store.assets.length,0);
});

test('skipGraph unlinks offline projected Graph, deleteData retains pre-pull pendingDeletes, and chunk enforces cumulative cap', async t=>{
  const f=await fixture(t); const graph=await localGraph(t);
  await f.form('/tenants/site-a/samples',{});
  await f.form('/tenants/site-a/graph',graph.connection);
  const runtime=f.server.tenants.get('site-a');
  await runtime.sync.sync();
  await f.local('configure');
  await f.run({replace:true});
  assert.equal(runtime.store.state.pullProjected,false);
  const sampleDeletes=[...runtime.store.state.pendingDeletes];
  assert.ok(sampleDeletes.length>0);
  await f.local('delete');
  await runtime.sync.sync();
  assert.equal(graph.docs.size,0);
  await f.run({consent:true});
  await runtime.sync.sync();
  assert.equal(runtime.store.state.pullProjected,true);
  graph.setOffline(true);
  assert.equal((await f.form('/tenants/site-a/graph/unlink',{})).status,400);
  assert.equal((await f.form('/tenants/site-a/graph/unlink',{skipGraph:'yes'})).status,303);
  assert.equal(runtime.store.state.pullProjected,false);
  const started=await f.local('begin',{options:{replace:true,files:true,cap:10}});
  await f.local('chunk',{session:started.session,key:'a'.repeat(32)+'.bin',data:Buffer.from('123456').toString('base64'),reset:true});
  await assert.rejects(f.local('chunk',{session:started.session,key:'b'.repeat(32)+'.bin',data:Buffer.from('123456').toString('base64'),reset:true}),/cap exceeded/);
  await f.local('fail',{session:started.session});
});

test('inaccessible parent folder fails fast, null expires_in defaults safely, split secret never reaches staging, and video poster rendition keeps image type', async t=>{
  const f=await fixture(t);
  await f.local('configure');
  f.setBinary('secret');
  await assert.rejects(f.run({consent:true,files:true,cap:10000}),/credential/);
  const runtime=f.server.tenants.get('site-a');
  const stageFilesDir=join(runtime.pull.dir,'files');
  if (fs.existsSync(stageFilesDir)) {
    for (const file of fs.readdirSync(stageFilesDir)) {
      assert.equal(fs.readFileSync(join(stageFilesDir,file),'utf8'), '');
    }
  }
  f.setBinary('');
  const makeCustomReader = ({folders, assets, details, renditions, tokenExpires = null}) => new CmpReader({
    ...f.readerOptions,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/oauth/token') return Response.json({access_token: access, refresh_token: rotated, expires_in: tokenExpires});
      if (path === '/v3/folders') return Response.json({data: folders, total_count: folders.length});
      if (path === '/v3/assets') return Response.json({data: assets, total_count: assets.length});
      if (details[path]) return Response.json(details[path]);
      if (/\/fields$/.test(path)) return Response.json({data: []});
      if (/\/renditions$/.test(path)) return Response.json({data: renditions});
      return localFetch(url, init);
    },
  });
  const orphanReader = makeCustomReader({
    folders: [{id: 'orphan-folder', name: 'Orphan', parent_folder_id: 'missing-parent'}],
    assets: [], details: {}, renditions: [],
  });
  await assert.rejects(runPull({local: f.local, reader: orphanReader, tenant: 'site-a', options: {consent: true}, output() {}}), /inaccessible parent folder/);
  await assert.rejects(runPull({local: f.local, reader: orphanReader, tenant: 'site-a', options: {consent: true, resume: true}, output() {}}), /inaccessible parent folder/);
  const videoReader = makeCustomReader({
    folders: [{id: 'root-f', name: 'RootF', parent_folder_id: null}],
    assets: [{id: 'video-one', type: 'video', title: 'Demo video', folder_id: 'root-f', mime_type: 'video/mp4', file_extension: 'mp4', file_size: 18}],
    details: {
      '/v3/videos/video-one': {id: 'video-one', type: 'video', title: 'Demo video', folder_id: 'root-f', mime_type: 'video/mp4', file_extension: 'mp4', file_size: 18, url: `${f.remote}/media/redirect-video`},
      '/v3/renditions/poster-one': {id: 'poster-one', title: 'Poster', mime_type: 'image/jpeg', file_extension: 'jpg', file_size: 18, url: `${f.remote}/media/asset-two`},
    },
    renditions: [{id: 'poster-one'}],
    tokenExpires: null,
  });
  const origFetch = videoReader.fetch;
  videoReader.fetch = async (url, init) => new URL(url).pathname === '/media/redirect-video'
    ? new Response('', {status: 302, headers: {Location: 'https://cdn.example/video.mp4'}})
    : origFetch(url, init);
  await runPull({local: f.local, reader: videoReader, tenant: 'site-a', options: {consent: true, files: true, cap: 10000}, output() {}});
  assert.ok(videoReader.expires - Date.now() > 200000);
  const poster = runtime.store.assets.find(a => a.remoteId === 'poster-one');
  assert.equal(poster.type, 'image');
  assert.equal(poster.downloaded, true);
  assert.ok(runtime.store.state.pull.report.some(row => /redirected \(HTTP 302\)/.test(row.reason)));
  const pickerHtml = (await f.request('/i/site-a/cloud/library-picker')).data;
  assert.match(pickerHtml, /Demo video/);
  assert.doesNotMatch(pickerHtml, /Poster/);
});

test('signed URLs with parentheses or apostrophes never leak secrets, AC//DC text stays intact, unsupported asset types report and skip, and 429 refreshes expired OAuth tokens', async t=>{
  const f = await fixture(t);
  await f.local('configure');
  let clock = 1000;
  let tokenCount = 0;
  const edgeReader = new CmpReader({
    ...f.readerOptions,
    now: () => clock,
    wait: async ms => { clock += ms; },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/oauth/token') {
        tokenCount++;
        return Response.json({access_token: `${access}-${tokenCount}`, refresh_token: rotated, expires_in: 60});
      }
      if (path === '/v3/folders' && init?.headers?.Authorization === `Bearer ${access}-1`) {
        return new Response('', {status: 429, headers: {'Retry-After': '45'}});
      }
      if (path === '/v3/folders') {
        assert.equal(init?.headers?.Authorization, `Bearer ${access}-2`, '429 retry past expiry must re-authenticate');
        return Response.json({data: [{id: 'f1', name: 'AC//DC Folder', parent_folder_id: null}], total_count: 1});
      }
      if (path === '/v3/assets') {
        return Response.json({data: [
          {id: 'art-1', type: 'article', title: 'Skipped article'},
          {id: 'bad-type', type: 'https://images.cmp.optimizely.com/type?sig=synthetic-type-secret', title: 'Weird type'},
          {id: 'img-1', type: 'image', title: 'AC//DC live', folder_id: 'f1', mime_type: 'image/jpeg', file_extension: 'jpg'},
        ], total_count: 3});
      }
      if (path === '/v3/images/img-1') {
        return Response.json({
          id: 'img-1', type: 'image', title: 'AC//DC live', folder_id: 'f1', mime_type: 'image/jpeg', file_extension: 'jpg',
          description: [
            `Markdown (https://images.cmp.optimizely.com/a/photo(1).jpg?sig=synthetic-paren-secret)**bold**`,
            `<a href='https://images.cmp.optimizely.com/a/o'connor.jpg?sig=synthetic-quote-secret'>x</a>`,
            `<img src='${f.remote}/media/asset-two'/>`,
            `[${'a'}](${f.remote}/media/asset-two)[${'b'}](https://images.cmp.optimizely.com/a/two.jpg?sig=synthetic-adj-secret)`,
            `ftp://u:synthetic-ftp-secret@files.example.com/a.zip wss://feed.example.com/s?token=synthetic-wss-secret`,
            `&quot;//my_bucket.s3.amazonaws.com/a.jpg?sig=synthetic-entity-secret&quot;`,
          ].join(' '),
          url: `${f.remote}/media/asset-two`,
        });
      }
      if (/\/fields$|\/renditions$/.test(path)) return Response.json({data: []});
      return localFetch(url, init);
    },
  });
  await runPull({local: f.local, reader: edgeReader, tenant: 'site-a', options: {consent: true, replace: true}, output() {}});
  const runtime = f.server.tenants.get('site-a');
  runtime.store.flush();
  const copied = runtime.store.assets.find(a => a.remoteId === 'img-1');
  assert.equal(copied.title, 'AC//DC live');
  assert.equal(copied.description.includes('**bold**'), true);
  assert.equal(copied.description.includes(`src='${f.base}/i/site-a/files/${copied.id}.jpg'/>`), true);
  assert.equal(runtime.store.folder(copied.folderId).name, 'AC//DC Folder');
  assert.ok(runtime.store.state.pull.report.some(row => /Unsupported remote asset type \(article\)/.test(row.reason)));
  assert.ok(runtime.store.state.pull.report.some(row => /Unsupported remote asset type \(unrecognized\)/.test(row.reason)));
  assert.equal(runtime.store.state.pull.count, 1);
  for (const file of allFiles(f.root)) {
    const content = readFileSync(file, 'utf8');
    for (const secret of ['synthetic-paren-secret', 'synthetic-quote-secret', 'synthetic-adj-secret', 'synthetic-ftp-secret', 'synthetic-wss-secret', 'synthetic-entity-secret', 'synthetic-type-secret']) {
      assert.equal(content.includes(secret), false, `${secret} leaked in ${file}`);
    }
  }

  for (const secretKey of ['SIGNATURE', 'TOKEN', 'API_KEY', 'apikey', 'authorization', 'authtoken', 'tokenId', 'X-AMZ-SIGNATURE', 'uploadSig']) {
    const secReader = new CmpReader({vault: f.vault, target: f.target, api: `${f.remote}/v3`, tokenUrl: `${f.remote}/oauth/token`, testRemote: true, interval: 0});
    assert.equal(secReader.registerDownload(`https://images.cmp.optimizely.com/f.jpg?${secretKey}=secret-val-123`), true);
    assert.equal(secReader.downloadSecrets.get(`https://images.cmp.optimizely.com/f.jpg?${secretKey}=secret-val-123`).length > 0, true, `${secretKey} must be tracked as secret`);
  }
  for (const safeKey of ['author', 'AUTHOR', 'keywords', 'monkey', 'design']) {
    const safeReader = new CmpReader({vault: f.vault, target: f.target, api: `${f.remote}/v3`, tokenUrl: `${f.remote}/oauth/token`, testRemote: true, interval: 0});
    assert.equal(safeReader.registerDownload(`https://images.cmp.optimizely.com/f.jpg?${safeKey}=harmless-value`), true);
    assert.equal(safeReader.downloadSecrets.get(`https://images.cmp.optimizely.com/f.jpg?${safeKey}=harmless-value`).length, 0, `${safeKey} must not false-trigger secret scan`);
  }
});
