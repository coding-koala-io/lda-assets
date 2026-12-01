import {parseArgs} from 'node:util';
import {createInterface} from 'node:readline/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {CmpReader, PullError} from './pull-remote.js';
import {windowsVault} from './pull-vault.js';
import {copyAssets} from './pull-import.js';

export async function localClient(address, tenant, fetchImpl = fetch) {
  const url = new URL(address);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new PullError('Use a local server at http://127.0.0.1:PORT');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant)) throw new PullError('Choose a valid instance ID');
  const base = url.origin;
  const request = async (path, options = {}, timeoutMs = 15000, action = '') => {
    try { return await fetchImpl(base+path,{...options,redirect:'error',signal:AbortSignal.timeout(timeoutMs)}); }
    catch (error) {
      if (error?.name === 'TimeoutError' && (action === 'commit' || action === 'delete')) {
        const timeoutErr = new PullError(`Local ${action} timed out while finishing; run npm run pull -- status ${tenant} before retrying`, 'local-timeout');
        throw timeoutErr;
      }
      throw new PullError('Local Assets is unavailable at 127.0.0.1; start it first');
    }
  };
  const response = await request('/'); const page = await response.text();
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(page)?.[1];
  if (!response.ok || !csrf) throw new PullError('Cannot open the local admin session');
  const invoke = async (action, data = {}) => {
    const status = action === 'status';
    const timeoutMs = action === 'commit' || action === 'delete' ? 120000 : 15000;
    const response = await request(`/tenants/${tenant}/pull/${action}`,status ? {} : {method:'POST',headers:{'Content-Type':'application/json',Origin:base},body:JSON.stringify({csrf,...data})},timeoutMs,action);
    let value; try { value = await response.json(); } catch { throw new PullError('Invalid local pull response'); }
    if (!response.ok) throw new PullError(value.message ?? 'Local pull action failed',value.code);
    return value;
  };
  invoke.base = base; return invoke;
}

export async function runPull({local, reader, tenant, options = {}, confirm = async()=>false, output = console.log}) {
  const status = await local('status');
  if (!status.remote) throw new PullError('no remote set');
  if (!status.provenance) {
    output(status.notice);
    if (!options.consent && !await confirm("Type I'm allowed to continue: ","I'm allowed")) return {result:'cancelled'};
    options.consent = true;
  }
  if (status.hasLocalChanges && !options.replace) {
    if (!await confirm('Local changes exist. Type replace local to replace them, or cancel: ','replace local')) return {result:'cancelled'};
    options.replace = true;
  }
  const started = await local('begin',{options});
  const session = started.session;
  let heartError;
  const timer = setInterval(()=>local('heartbeat',{session}).catch(()=>{heartError = new PullError('Local pull session lost; resume the pull');}),10000);
  const checked = async (action,data) => { if (heartError) throw heartError; return local(action,data); };
  try {
    const result = await copyAssets({reader,local:checked,session,checkpoint:started.checkpoint,tenant,base:local.base,files:options.files,cap:options.cap});
    output(`Copied ${result.count} assets into Local Assets. ${result.report.length} unresolved links; see the pull report in the dashboard.`);
    return result;
  } catch (error) {
    if (error?.code !== 'local-timeout') await local('fail',{session}).catch(()=>{});
    if (error instanceof PullError) throw error;
    throw new PullError('Pull failed; last good copy retained. Resume the pull.');
  } finally { clearInterval(timer); }
}

export async function main(args = process.argv.slice(2)) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{server:{type:'string',default:'http://127.0.0.1:8083'},allowed:{type:'boolean'},'replace-local':{type:'boolean'},resume:{type:'boolean'},files:{type:'boolean'},'max-bytes':{type:'string'},'skip-graph':{type:'boolean'}}});
  const [action,tenant] = positionals;
  if (!['configure','run','delete','status'].includes(action) || !tenant || positionals.length !== 2) throw new PullError('Usage: npm run pull -- configure|run|status|delete INSTANCE [--server http://127.0.0.1:8083] [--files --max-bytes N] [--resume] [--allowed] [--replace-local] [--skip-graph]');
  const local = await localClient(values.server,tenant);
  if (action === 'configure') {
    await local('status'); // Binding guard before credential prompts.
    await windowsVault.setup(`LDA/Assets/${tenant}`);
    await local('configure'); console.log('Remote set to Optimizely DAM (CMP). Credentials: *** (Windows Credential Manager).'); return;
  }
  if (action === 'status') { console.log(JSON.stringify(await local('status'),null,2)); return; }
  if (action === 'delete') { await local('delete',{skipGraph:values['skip-graph']===true}); console.log('no remote content'); return; }
  const status = await local('status');
  const reader = new CmpReader({vault:windowsVault,target:status.remote?.credentialTarget});
  const options = {consent:values.allowed,replace:values['replace-local'],resume:values.resume,files:values.files,cap:values['max-bytes']===undefined?0:Number(values['max-bytes'])};
  const confirm = async (prompt,expected) => {
    if (!process.stdin.isTTY) throw new PullError('Confirmation required. Use --allowed after reading the notice, and --replace-local only to replace local changes.');
    const line = createInterface({input:process.stdin,output:process.stdout});
    try { return await line.question(prompt) === expected; } finally { line.close(); }
  };
  const result = await runPull({local,reader,tenant,options,confirm});
  if (result.result === 'cancelled') console.log('Cancelled; local copy unchanged.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error=>{
  // Unknown exceptions can carry URLs or credentials. Only our static messages reach stderr.
  console.error(error instanceof PullError ? error.message : 'Pull command failed'); process.exitCode = 1;
});
