import {createHash, randomBytes} from 'node:crypto';
import {PullError} from './pull-remote.js';
import {reportKey} from './pull-session.js';
const localId = (kind, value) => createHash('sha256').update(`${kind}:${value}`).digest('hex').slice(0,32);
const remoteId = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new PullError('Invalid remote identity');
  return value;
};
const list = payload => {
  if (!Array.isArray(payload?.data)) throw new PullError('Invalid remote list response');
  return payload.data;
};
const unwrap = payload => payload?.data && !Array.isArray(payload.data) ? payload.data : payload;

/** Checkpoint only incremental sanitized items. Signed URLs and OAuth stay in this process. */
export async function copyAssets({reader, local, session, checkpoint, tenant, base, files = false, cap = 0}) {
  const stage = checkpoint; stage.links ??= {}; stage.folders ??= [];
  const folderIds = new Set(stage.folders.map(folder=>folder.id));
  const doneSet = new Set(stage.done ?? []);
  const reportKeys = new Set((stage.report ?? []).map(reportKey));
  let pendingReport = [];
  let pendingLinks = {};
  const prefix = `${base}/i/${tenant}`;
  const linkId = url => createHash('sha256').update(url).digest('hex');
  const links = {
    has:url=>Object.hasOwn(stage.links,linkId(url)),
    get:url=>stage.links[linkId(url)],
    set:(url,value)=>{ const key = linkId(url); stage.links[key] = value; pendingLinks[key] = value; },
  };
  const reportEntry = (address, reason, extra = {}) => {
    const row = {address, reason, ...extra};
    const dedupe = reportKey(row);
    if (!reportKeys.has(dedupe)) { reportKeys.add(dedupe); pendingReport.push(row); }
  };
  const report = (url, reason) => {
    const rawUrl = typeof url === 'string' ? url : String(url ?? '');
    let address = 'unrecognized address';
    try { const u = new URL(rawUrl.startsWith('//')?'https:'+rawUrl:rawUrl); address = reader.scrub(u.origin + u.pathname); } catch { /* no untrusted error output */ }
    reportEntry(address, reason, {link:linkId(rawUrl)});
  };
  const safeTypeLabel = value => typeof value === 'string' && /^[a-z0-9_.-]{1,40}$/i.test(value)
    ? reader.scrub(value)
    : (value == null ? 'unknown' : 'unrecognized');
  const urlStartPattern = /[a-z][a-z0-9+.-]*:\/\/|(?<![a-z0-9:])\/\/[a-z0-9_]/gi;
  const replaceRemoteUrls = (text, onUrl) => {
    let out = ''; let cursor = 0;
    urlStartPattern.lastIndex = 0;
    for (;;) {
      const match = urlStartPattern.exec(text);
      if (!match || match.index < cursor) break;
      const start = match.index;
      out += text.slice(cursor, start);
      const prev = start > 0 ? text[start - 1] : '';
      let end = start + match[0].length;
      let parenDepth = 0; let bracketDepth = 0;
      while (end < text.length) {
        const ch = text[end];
        if (/[\s<>"\\`]/.test(ch)) break;
        if (ch === '&' && /^&(?:quot|apos|lt|gt);/i.test(text.slice(end, end + 6))) break;
        if (ch === '(') { parenDepth++; end++; continue; }
        if (ch === ')') { if (parenDepth > 0) { parenDepth--; end++; continue; } break; }
        if (ch === '[') { bracketDepth++; end++; continue; }
        if (ch === ']') { if (bracketDepth > 0) { bracketDepth--; end++; continue; } break; }
        if (ch === "'") {
          const tail = text.slice(end + 1, end + 18);
          const wordApostrophe = /[a-z0-9]/i.test(text[end - 1]) && /^[a-z0-9]/i.test(tail) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(tail);
          if (!wordApostrophe) break;
        }
        end++;
      }
      let trimEnd = end;
      while (trimEnd > start + match[0].length) {
        const candidate = text.slice(start, trimEnd);
        if (links.has(candidate)) break;
        if (/^[.,;:!?]$/.test(text[trimEnd - 1])) { trimEnd--; continue; }
        break;
      }
      const url = text.slice(start, trimEnd);
      out += onUrl(url) + text.slice(trimEnd, end);
      cursor = end;
      urlStartPattern.lastIndex = end;
    }
    return cursor === 0 ? text : out + text.slice(cursor);
  };
  const sanitize = value => {
    if (typeof value === 'string') return reader.scrub(replaceRemoteUrls(value, url => {
      if (url.startsWith(`${prefix}/`)) return url;
      if (links.has(url)) return links.get(url);
      report(url,'File or link is unavailable locally');
      return `${prefix}/pull-link/${linkId(url)}`;
    }));
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key,item])=>[reader.scrub(key),/^(?:authorization|client_secret|access_token|refresh_token|password|secret)$/i.test(key)?'***':sanitize(item)]));
    return value;
  };
  const flushDelta = async (extra = {}) => {
    const delta = {base:stage.base,signature:stage.signature,bytes:stage.bytes,offset:stage.offset,folderOffset:stage.folderOffset ?? 0,foldersDone:Boolean(stage.foldersDone),...extra};
    if (pendingReport.length) { delta.report = pendingReport; pendingReport = []; }
    if (Object.keys(pendingLinks).length) { delta.links = pendingLinks; pendingLinks = {}; }
    await local('save',{session,delta});
  };
  const optionalGet = async (path, fallback, label) => {
    try { return await reader.get(path); }
    catch (error) {
      if (![403,404].includes(error.httpStatus)) throw error;
      reportEntry(reader.scrub(path), `${label} unavailable (HTTP ${error.httpStatus})`);
      return fallback;
    }
  };
  if (!stage.foldersDone) {
    let offset = stage.folderOffset ?? 0;
    for (;;) {
      const payload = await reader.get(`/folders?offset=${offset}&page_size=100`); const rows = list(payload);
      const addedFolders = [];
      for (const row of rows) {
        const id = remoteId(row.id); const mappedId = localId('folder',id);
        if (folderIds.has(mappedId)) throw new PullError('Remote folders changed during pagination; start a new pull');
        folderIds.add(mappedId);
        addedFolders.push({id:mappedId,remoteId:reader.scrub(id),name:reader.scrub(String(row.name ?? row.title ?? id)),
          parentId:row.parent_folder_id || row.parent_id ? localId('folder',remoteId(row.parent_folder_id || row.parent_id)) : null,metadata:sanitize(row)});
      }
      offset += rows.length; stage.folderOffset = offset;
      const total = payload.total_count;
      const more = Number.isSafeInteger(total) ? offset < total : Boolean(payload.pagination?.next) || rows.length === 100;
      if (more && !rows.length) throw new PullError('Remote folder pagination is incomplete');
      stage.folders.push(...addedFolders);
      if (!more) {
        for (const folder of stage.folders) {
          if (folder.parentId && !folderIds.has(folder.parentId)) throw new PullError('A folder refers to an inaccessible parent folder');
        }
      }
      stage.foldersDone = !more;
      await flushDelta({folders:addedFolders});
      if (!more) break;
    }
  }
  for (const folder of stage.folders) {
    if (folder.parentId && !folderIds.has(folder.parentId)) throw new PullError('A folder refers to an inaccessible parent folder');
  }
  async function convert(raw, parent = null) {
    const rid = remoteId(raw.id); const id = randomBytes(16).toString('hex');
    const rawExt = typeof raw.file_extension === 'string' ? raw.file_extension : '';
    const ext = /^[a-z0-9]{1,12}$/i.test(rawExt) ? rawExt.toLowerCase() : 'bin';
    const rawMime = typeof raw.mime_type === 'string' ? raw.mime_type : '';
    const mime = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(rawMime) ? rawMime : 'application/octet-stream';
    const inferredMimeType = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : null;
    const type = raw.type ?? (parent ? (inferredMimeType ?? parent.type) : null);
    if (!['image','video','raw_file'].includes(type)) {
      reportEntry(reader.scrub(`${parent ? 'rendition' : 'asset'}:${rid}`), `Unsupported remote ${parent ? 'rendition' : 'asset'} type (${safeTypeLabel(type)})`);
      return null;
    }
    const res = raw.image_resolution ?? raw.video_resolution ?? raw.resolution;
    const width = Number.isFinite(res?.width) ? res.width : Number.isFinite(raw.width) ? raw.width : undefined;
    const height = Number.isFinite(res?.height) ? res.height : Number.isFinite(raw.height) ? raw.height : undefined;
    const rawTags = Array.isArray(raw.tags) ? raw.tags : [];
    const asset = {id,ext,mimeType:mime,type,title:String(raw.title ?? rid),description:String(raw.description ?? ''),altText:String(raw.alt_text ?? ''),
      folderId:parent?.folderId ?? (raw.folder_id ? localId('folder',remoteId(raw.folder_id)) : null),
      tags:rawTags.map(tag=>typeof tag === 'string'?tag:String(tag?.name ?? '')).filter(Boolean),
      createdAt:raw.created_at ?? null,modifiedAt:raw.modified_at ?? null,fileSize:Number(raw.file_size ?? 0),
      ...(width !== undefined ? {width} : {}),
      ...(height !== undefined ? {height} : {}),
      remoteId:rid,...(parent ? {parentAssetId:parent.id,isRendition:true} : {}),downloaded:false};
    const rawPrimary = raw.url ?? (raw.content?.type === 'url' ? raw.content.value : null);
    const primary = typeof rawPrimary === 'string' && rawPrimary ? rawPrimary : null;
    const address = `${prefix}/files/${id}.${ext}`;
    if (files && primary) {
      if (!reader.registerDownload(primary)) report(primary,'Download host is not allowed');
      else if (asset.fileSize > cap - stage.bytes) report(primary,'Total file size cap reached');
      else {
        const key = `${id}.${ext}`;
        await local('chunk',{session,key,data:'',reset:true});
        const hash = createHash('sha256');
        let inaccessible = false;
        let buffered = Buffer.alloc(0);
        const flushChunk = async () => {
          if (!buffered.length) return;
          for (let start=0; start<buffered.length; start+=512*1024) await local('chunk',{session,key,data:buffered.subarray(start,start+512*1024).toString('base64')});
          buffered = Buffer.alloc(0);
        };
        const size = await reader.file(primary, cap-stage.bytes, async bytes => {
          hash.update(bytes);
          buffered = buffered.length ? Buffer.concat([buffered, bytes]) : Buffer.from(bytes);
          if (buffered.length >= 512*1024) await flushChunk();
        }).then(async total => {
          if (total !== null) await flushChunk();
          return total;
        }).catch(async error=>{
          await local('chunk',{session,key,data:'',reset:true}).catch(()=>{});
          if (error.httpStatus >= 300 && error.httpStatus < 400) {
            report(primary,`File download redirected (HTTP ${error.httpStatus})`); inaccessible = true; return null;
          }
          if (![403,404].includes(error.httpStatus)) throw error;
          report(primary,`File download unavailable (HTTP ${error.httpStatus})`); inaccessible = true; return null;
        });
        if (size !== null) {
          asset.fileSize = size; asset.etag = '"'+hash.digest('hex')+'"'; asset.downloaded = true; stage.bytes += size;
        } else {
          await local('chunk',{session,key,data:'',reset:true});
          if (!inaccessible) report(primary,'Total file size cap reached');
        }
      }
    } else if (primary) report(primary,'Files were not requested');
    if (!primary) reportEntry(reader.scrub(`asset:${rid}`),'No supported file URL was returned');
    // Known primary URL remains local even for metadata-only copies (local file route returns 404).
    if (primary) links.set(primary,address);
    asset.metadata = sanitize(raw);
    return sanitize(asset);
  }
  for (;;) {
    const payload = await reader.get(`/assets?offset=${stage.offset}&page_size=100`); const rows = list(payload);
    for (const row of rows) {
      const rid = remoteId(row.id); const doneId = localId('asset',rid);
      if (doneSet.has(doneId)) throw new PullError('Remote assets changed during pagination; start a new pull');
      const path = {image:'images',video:'videos',raw_file:'raw-files'}[row.type];
      if (!path) {
        reportEntry(reader.scrub(`asset:${rid}`), `Unsupported remote asset type (${safeTypeLabel(row.type)})`);
        doneSet.add(doneId); stage.offset++;
        await flushDelta({done:[doneId]});
        continue;
      }
      const detail = unwrap(await reader.get(`/${path}/${rid}`));
      const merged = {...row,...detail};
      const fields = await optionalGet(`/assets/${rid}/fields`, {data:[]}, 'Custom fields');
      const renditions = list(await optionalGet(`/assets/${rid}/renditions`, {data:[]}, 'Renditions'));
      const addedFolders = [];
      const asset = await convert(merged);
      if (!asset) {
        doneSet.add(doneId); stage.offset++;
        await flushDelta({done:[doneId]});
        continue;
      }
      if (!asset.folderId) asset.folderId = localId('folder','unfiled');
      if (!folderIds.has(asset.folderId)) {
        if (merged.folder_id) throw new PullError('An asset refers to an inaccessible folder');
        folderIds.add(asset.folderId);
        addedFolders.push({id:asset.folderId,name:'Unfiled',parentId:null});
      }
      asset.fields = sanitize(fields);
      const versions = [];
      for (const rendition of renditions) {
        const renditionDetail = await optionalGet(`/renditions/${remoteId(rendition.id)}`, null, 'Rendition');
        if (renditionDetail) {
          const converted = await convert({...rendition,...unwrap(renditionDetail)},asset);
          if (converted) versions.push(converted);
        }
      }
      asset.renditionIds = versions.map(a=>a.id); asset.renditions = versions.map(a=>({id:a.id,remoteId:a.remoteId}));
      doneSet.add(doneId); stage.offset++;
      await flushDelta({folders:addedFolders,assets:[asset,...versions],done:[doneId]});
    }
    const total = payload.total_count;
    const more = Number.isSafeInteger(total) ? stage.offset < total : Boolean(payload.pagination?.next) || rows.length === 100;
    if (more && !rows.length) throw new PullError('Remote asset pagination is incomplete');
    if (!more) break;
  }
  if (pendingReport.length || Object.keys(pendingLinks).length) await flushDelta();
  return local('commit',{session,prefix});
}
