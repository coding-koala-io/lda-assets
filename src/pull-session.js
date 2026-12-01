import {createHash, randomBytes} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, readdirSync, promises as fsp} from 'node:fs';
import {join, resolve, dirname} from 'node:path';
import {Store, validateStoreState} from './store.js';
import {PullError} from './pull-remote.js';
import {assertPullGraphAddress} from './graph-sync.js';

export const SOURCE = 'Optimizely DAM (CMP)';
export const FILE_KEY = /^[a-f0-9]{32}\.[a-z0-9]{1,12}$/;
export const notice = client => `This copies ${client}'s content from ${SOURCE} to this computer. Only continue if your contract with the site owner allows you to keep a copy of its content on your computer. Delete it when the work ends.`;
export const fingerprint = store => createHash('sha256').update(JSON.stringify({revision:store.state.localRevision ?? 0,assets:store.assets,folders:store.state.folders,usages:store.state.usages})).digest('hex');

const atomic = (file, value) => {
  mkdirSync(dirname(file), {recursive:true});
  const tmp = file + '.tmp';
  try { writeFileSync(tmp, JSON.stringify(value)); renameSync(tmp,file); }
  finally { rmSync(tmp,{force:true}); }
};
const atomicAsync = async (file, value) => {
  await fsp.mkdir(dirname(file), {recursive:true});
  const tmp = file + '.tmp';
  try { await fsp.writeFile(tmp, typeof value === 'string' ? value : JSON.stringify(value)); await fsp.rename(tmp,file); }
  finally { await fsp.rm(tmp,{force:true}); }
};

/** Single append-only NDJSON log: each delta commits folders/assets/done/offsets together on one newline-terminated line. */
function loadStageLog(dir) {
  const logFile = join(dir,'checkpoint.ndjson');
  if (!existsSync(logFile)) return null;
  const raw = readFileSync(logFile,'utf8');
  const lastNewline = raw.lastIndexOf('\n');
  if (lastNewline < 0) return null;
  // Truncate any torn trailing bytes left by an abrupt process crash mid-append.
  if (lastNewline < raw.length - 1) writeFileSync(logFile, raw.slice(0, lastNewline + 1));
  const lines = raw.slice(0, lastNewline).split('\n').filter(Boolean);
  if (!lines.length) return null;
  const first = JSON.parse(lines[0]);
  if (!first?.header?.base || !first.header.signature) throw new PullError('Invalid checkpoint');
  const stage = {
    base:first.header.base, signature:first.header.signature,
    folders:[], assets:[], done:[], report:[], links:{},
    bytes:0, offset:0, folderOffset:0, foldersDone:false,
  };
  for (let i = 1; i < lines.length; i++) {
    const entry = JSON.parse(lines[i]);
    if (entry.checkpoint) {
      stage.folders = [...(entry.checkpoint.folders ?? [])];
      stage.assets = [...(entry.checkpoint.assets ?? [])];
      stage.done = [...(entry.checkpoint.done ?? [])];
      stage.report = [...(entry.checkpoint.report ?? [])];
      stage.links = {...(entry.checkpoint.links ?? {})};
      stage.bytes = Number(entry.checkpoint.bytes ?? 0);
      stage.offset = Number(entry.checkpoint.offset ?? 0);
      stage.folderOffset = Number(entry.checkpoint.folderOffset ?? 0);
      stage.foldersDone = Boolean(entry.checkpoint.foldersDone);
      continue;
    }
    const d = entry.delta ?? {};
    for (const folder of d.folders ?? []) stage.folders.push(folder);
    for (const asset of d.assets ?? []) stage.assets.push(asset);
    for (const id of d.done ?? []) stage.done.push(id);
    for (const row of d.report ?? []) stage.report.push(row);
    if (d.links) Object.assign(stage.links, d.links);
    if (Number.isFinite(d.bytes)) stage.bytes = d.bytes;
    if (Number.isInteger(d.offset)) stage.offset = d.offset;
    if (Number.isInteger(d.folderOffset)) stage.folderOffset = d.folderOffset;
    if (typeof d.foldersDone === 'boolean') stage.foldersDone = d.foldersDone;
  }
  return stage;
}

function resolveLinks(value, prefix, links) {
  if (!prefix) return value;
  const pattern = new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}/pull-link/([a-f0-9]{64})`,'g');
  const walk = node => {
    if (typeof node === 'string') return node.replace(pattern,(_,id)=>links[id] ?? `${prefix}/files/unavailable`);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key,item])=>[key,walk(item)]));
    return node;
  };
  return walk(value);
}

/** Local service owns staging and the atomic metadata switch. It never holds remote credentials. */
export class PullSession {
  constructor(runtime, config) { this.runtime = runtime; this.config = config; this.dir = join(runtime.store.dataDir,'pull-stage'); this.audit = join(runtime.store.dataDir,'pull-history.json'); }
  nowIso() { return this.config.requestTime ? this.config.requestTime() : new Date().toISOString(); }
  guard() {
    if (this.config.host !== '127.0.0.1' || this.config.allowRemoteApi || this.config.publicBaseUrl || this.config.publicHostnames) throw new PullError('Pull requires HOST=127.0.0.1, remote API disabled, and no public addresses');
    if (this.config.pullBindAddress?.() !== '127.0.0.1') throw new PullError('Pull requires a listener bound to 127.0.0.1');
    if (this.runtime.store.dataDir === ':memory:') throw new PullError('Pull requires a persistent local data folder');
    const graph = this.runtime.tenant.graph?.gatewayAddress;
    if (graph) {
      try { assertPullGraphAddress(graph); } catch { throw new PullError('A pulled site can link only to Local Graph at 127.0.0.1'); }
    }
  }
  status() {
    const {tenant,store} = this.runtime;
    return {remote:tenant.pull ?? null,notice:notice(tenant.name),provenance:store.state.pull ?? null,
      hasLocalChanges:store.state.pull ? fingerprint(store) !== store.state.pull.fingerprint : Boolean(store.assets.length || store.state.folders.length > 1 || store.state.usages.length),
      active:Boolean(this.active && this.active.expires > Date.now()),history:this.history()};
  }
  history() { return existsSync(this.audit) ? JSON.parse(readFileSync(this.audit,'utf8')) : []; }
  record(result, count = 0) {
    atomic(this.audit, [...this.history(),{source:SOURCE,at:this.nowIso(),count,result}]);
  }
  cleanStage() {
    const target = resolve(this.dir);
    if (dirname(target) !== resolve(this.runtime.store.dataDir)) throw new PullError('Unsafe staging path');
    rmSync(target,{recursive:true,force:true}); this.stage = null; this.reportKeys = null;
  }
  begin({consent = false, replace = false, resume = false, files = false, cap = 0} = {}) {
    this.guard();
    if (!this.runtime.tenant.pull) throw new PullError('no remote set');
    if (this.active && this.active.expires > Date.now()) throw new PullError('A pull is already running for this site');
    if (files && (!Number.isSafeInteger(cap) || cap < 1 || cap > 1024*1024*1024)) throw new PullError('Choose a total file size cap from 1 byte to 1 GiB');
    const status = this.status();
    if (!status.provenance && !consent) throw new PullError('Confirm “I’m allowed” after reading the first-pull notice', 'consent');
    if (status.hasLocalChanges && !replace) throw new PullError('Local changes exist. Choose “replace local” or “cancel”.', 'local-edits');
    const base = fingerprint(this.runtime.store); const signature = JSON.stringify({remote:this.runtime.tenant.pull,files,cap});
    this.stage = resume ? loadStageLog(this.dir) : null;
    if (this.stage && (this.stage.base !== base || this.stage.signature !== signature)) throw new PullError('Resume no longer matches the local copy or pull options. Start a new pull.');
    if (!this.stage) {
      this.cleanStage();
      this.stage = {base,signature,folders:[],assets:[],done:[],report:[],links:{},bytes:0,offset:0,folderOffset:0,foldersDone:false};
      mkdirSync(this.dir,{recursive:true});
      writeFileSync(join(this.dir,'checkpoint.ndjson'), JSON.stringify({header:{base,signature}}) + '\n');
    }
    this.reportKeys = new Set(this.stage.report.map(row=>`${row.address}\0${row.reason}`));
    this.active = {id:randomBytes(24).toString('hex'),expires:Date.now()+30000};
    this.record('started',this.stage.done.length);
    const clientCheckpoint = {base,signature,done:this.stage.done,bytes:this.stage.bytes,offset:this.stage.offset,folderOffset:this.stage.folderOffset,foldersDone:this.stage.foldersDone,folders:this.stage.folders,assets:[],report:[],links:this.stage.links};
    return {session:this.active.id,checkpoint:clientCheckpoint,remote:this.runtime.tenant.pull};
  }
  check(session) {
    this.guard();
    if (!this.active || this.active.id !== session || this.active.expires < Date.now()) throw new PullError('Pull session expired; resume the pull');
    this.active.expires = Date.now()+30000;
  }
  heartbeat(session) { this.check(session); return {ok:true}; }
  async save(session, payload = {}) {
    this.check(session);
    if (payload.delta) {
      const d = payload.delta;
      if (d.base !== this.stage.base || d.signature !== this.stage.signature) throw new PullError('Invalid checkpoint');
      this.reportKeys ??= new Set(this.stage.report.map(row=>`${row.address}\0${row.reason}`));
      const newReport = [];
      for (const row of d.report ?? []) {
        const key = `${row.address}\0${row.reason}`;
        if (!this.reportKeys.has(key)) { this.reportKeys.add(key); newReport.push(row); }
      }
      const record = {
        ...(d.folders?.length ? {folders:d.folders} : {}),
        ...(d.assets?.length ? {assets:d.assets} : {}),
        ...(d.done?.length ? {done:d.done} : {}),
        ...(newReport.length ? {report:newReport} : {}),
        ...(d.links && Object.keys(d.links).length ? {links:d.links} : {}),
        ...(Number.isFinite(d.bytes) ? {bytes:d.bytes} : {}),
        ...(Number.isInteger(d.offset) ? {offset:d.offset} : {}),
        ...(Number.isInteger(d.folderOffset) ? {folderOffset:d.folderOffset} : {}),
        ...(typeof d.foldersDone === 'boolean' ? {foldersDone:d.foldersDone} : {}),
      };
      // Single atomic OS append before mutating in-memory state: disk and memory cannot drift.
      await fsp.mkdir(this.dir,{recursive:true});
      await fsp.appendFile(join(this.dir,'checkpoint.ndjson'), JSON.stringify({delta:record}) + '\n');
      for (const folder of record.folders ?? []) this.stage.folders.push(folder);
      for (const asset of record.assets ?? []) this.stage.assets.push(asset);
      for (const id of record.done ?? []) this.stage.done.push(id);
      for (const row of newReport) this.stage.report.push(row);
      if (record.links) Object.assign(this.stage.links,record.links);
      if (record.bytes !== undefined) this.stage.bytes = record.bytes;
      if (record.offset !== undefined) this.stage.offset = record.offset;
      if (record.folderOffset !== undefined) this.stage.folderOffset = record.folderOffset;
      if (record.foldersDone !== undefined) this.stage.foldersDone = record.foldersDone;
      return {ok:true};
    }
    const checkpoint = payload.checkpoint ?? payload;
    if (!checkpoint || checkpoint.base !== this.stage.base || checkpoint.signature !== this.stage.signature || !Array.isArray(checkpoint.assets) || !Array.isArray(checkpoint.folders) || !Array.isArray(checkpoint.report)) throw new PullError('Invalid checkpoint');
    const content = JSON.stringify({header:{base:this.stage.base,signature:this.stage.signature}}) + '\n' + JSON.stringify({checkpoint}) + '\n';
    await atomicAsync(join(this.dir,'checkpoint.ndjson'), content);
    this.stage = {...checkpoint,links:checkpoint.links ?? {}};
    this.reportKeys = new Set(this.stage.report.map(row=>`${row.address}\0${row.reason}`));
    return {ok:true};
  }
  async chunk(session, key, data, reset = false) {
    this.check(session);
    if (!FILE_KEY.test(key)) throw new PullError('Invalid file identity');
    if (typeof data !== 'string' || data.length > 900000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new PullError('Invalid file chunk');
    const bytes = Buffer.from(data,'base64'); const dir = join(this.dir,'files'); const file = join(dir,key);
    await fsp.mkdir(dir,{recursive:true});
    if (reset) await fsp.writeFile(file,Buffer.alloc(0));
    const cap = JSON.parse(this.stage.signature).cap;
    const currentSize = await fsp.stat(file).then(stat=>stat.size,error=>{if(error.code==='ENOENT')return 0;throw error;});
    if (!cap || currentSize + bytes.length > cap) throw new PullError('File size cap exceeded');
    await fsp.appendFile(file,bytes); return {ok:true};
  }
  async commit(session, {prefix = ''} = {}) {
    this.check(session);
    if (this.runtime.busy) throw new PullError('Instance storage maintenance in progress');
    const store = this.runtime.store;
    const ensureUnchanged = () => {
      if (fingerprint(store) !== this.stage.base) throw new PullError('Local changes occurred during the pull. Last good copy retained; cancel or start again.', 'local-edits');
    };
    ensureUnchanged();
    const links = this.stage.links ?? {};
    const finishedAssets = resolveLinks(this.stage.assets, prefix, links);
    const finishedFolders = resolveLinks(this.stage.folders, prefix, links);
    const finishedReport = this.stage.report
      .filter(row=>row.reason!=='File or link is unavailable locally' || !links[row.link])
      .map(({link: _link,...row})=>row);
    const candidate = new Store({dataDir:':memory:'});
    candidate.state.assets = finishedAssets;
    candidate.state.folders.push(...finishedFolders.map(folder => ({...folder,parentId:folder.parentId ?? candidate.rootId})));
    const next = {...store.state,assets:candidate.assets,folders:candidate.state.folders,usages:[],
      pendingDeletes:[...new Set([...store.state.pendingDeletes,...store.assets.map(a=>a.id)])],
      syncedIds:[],pullProjected:Boolean(store.state.pullProjected),lastSync:null};
    try { validateStoreState(next); } catch (error) { throw new PullError(`Cannot load staged library: ${error.message}`); }
    this.runtime.busy = true;
    const moved = [];
    try {
      try {
        await fsp.mkdir(join(store.dataDir,'files'),{recursive:true});
        for (const asset of next.assets.filter(a=>a.downloaded)) {
          const key = `${asset.id}.${asset.ext}`;
          const staged = join(this.dir,'files',key);
          const published = join(store.dataDir,'files',key);
          const pubExists = await fsp.stat(published).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
          const stageExists = await fsp.stat(staged).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
          if (pubExists) {
            // A process can stop after moving a new binary but before switching metadata.
            if (store.assets.some(old=>old.id===asset.id) || stageExists) throw new PullError('File identity conflict');
            await fsp.rename(published,staged);
          }
          const stagedStat = await fsp.stat(staged).catch(()=>null);
          if (!stagedStat || stagedStat.size !== asset.fileSize) throw new PullError('Staged file is incomplete');
          await fsp.rename(staged,published); moved.push(key);
        }
        ensureUnchanged();
        // Cancel any pending flush timer before the atomic metadata swap so an older snapshot cannot overwrite it.
        clearTimeout(store.timer);
        next.pull = {source:SOURCE,at:this.nowIso(),count:this.stage.done.length,result:'success',report:finishedReport};
        next.pull.fingerprint = fingerprint({assets:next.assets,state:next});
        atomic(join(store.dataDir,'assets.json'),next);
        store.state = next; store.dirty = false;
      } catch (error) {
        for (const key of moved) await fsp.rename(join(store.dataDir,'files',key),join(this.dir,'files',key)).catch(()=>{});
        throw error;
      }
      this.active = null;
      const keep = new Set(next.assets.map(a=>`${a.id}.${a.ext}`));
      try {
        for (const key of await fsp.readdir(join(store.dataDir,'files'))) if (FILE_KEY.test(key) && !keep.has(key)) await fsp.rm(join(store.dataDir,'files',key),{force:true});
        this.cleanStage(); this.record('success',next.pull.count);
      } catch { store.logger.error('Pull succeeded; old client files or staging could not be removed. Use Delete pulled data when work ends.'); }
      return next.pull;
    } finally { this.runtime.busy = false; }
  }
  fail(session) { this.check(session); this.active = null; this.record('failed',this.stage.done.length); return {ok:true}; }
  async removeGraphProjection({skipGraph = false} = {}) {
    if (skipGraph || !this.runtime.tenant.graph?.gatewayAddress) return;
    if (!this.runtime.store.state.pullProjected) return;
    const result = await this.runtime.sync.sync({removeAll:true});
    if (result.error) {
      const detail = result.status === 401 || result.status === 403
        ? `Local Graph rejected the configured credentials (HTTP ${result.status}). Save the updated secret in Graph link first, or use Skip Local Graph cleanup if that Graph tenant was reset.`
        : `Cannot remove copied documents from Local Graph. Start that local tool and retry, or run npm run pull -- delete ${this.runtime.tenant.id} --skip-graph after clearing that Graph tenant.`;
      throw new PullError(detail);
    }
  }
  async deleteData({skipGraph = false} = {}) {
    if (this.runtime.store.dataDir === ':memory:') throw new PullError('Pull requires a persistent local data folder');
    if (this.active && this.active.expires > Date.now()) throw new PullError('A pull is running; cancel it before deleting');
    const store = this.runtime.store;
    if (!store.state.pull) {
      this.cleanStage(); rmSync(this.audit,{force:true});
      const files = join(store.dataDir,'files');
      const keep = new Set(store.assets.map(asset=>`${asset.id}.${asset.ext}`));
      if (existsSync(files)) for (const key of readdirSync(files)) if (FILE_KEY.test(key) && !keep.has(key)) rmSync(join(files,key),{force:true});
      return {ok:true,message:'no remote content'};
    }
    this.runtime.busy = true;
    try {
      await this.removeGraphProjection({skipGraph});
      const target = resolve(store.dataDir,'files');
      if (dirname(target) !== resolve(store.dataDir)) throw new PullError('Unsafe file path');
      rmSync(target,{recursive:true,force:true}); this.cleanStage(); rmSync(this.audit,{force:true});
      this.runtime.log.clear();
      const next = new Store({dataDir:':memory:'}).state;
      atomic(join(store.dataDir,'assets.json'),next); clearTimeout(store.timer); store.state = next; store.dirty = false;
      this.active = null; return {ok:true,message:'no remote content'};
    } finally { this.runtime.busy = false; }
  }
}
