// Independent implementation from public CMP REST documentation. No vendor code or captures.
import {setTimeout as sleep} from 'node:timers/promises';

export const API = 'https://api.cmp.optimizely.com/v3';
export const TOKEN = 'https://accounts.cmp.optimizely.com/o/oauth2/v1/token';
export class PullError extends Error {
  constructor(message, code = 'remote') { super(message); this.code = code; }
}
const assetPath = /^\/(?:images|videos|raw-files|renditions)\/[A-Za-z0-9_-]{1,200}$/;
const extrasPath = /^\/assets\/[A-Za-z0-9_-]{1,200}\/(?:fields|renditions)$/;
const isSecretParam = name =>
  /(?:signature|token|secret|credential|password|passwd|authorization|apikey|accesskey|authkey|jwt|hmac)/i.test(name) ||
  /(?:^|[_.-])(?:sig|key|auth)(?:$|[_.-])/i.test(name) ||
  /(?:[a-z0-9](?:Sig|Key|Auth)|^(?:sig|key|auth)[A-Z0-9])/.test(name);

/** The only outbound boundary. Redirects are refused; binary GETs never carry OAuth. */
export class CmpReader {
  constructor({vault, target, fetchImpl = fetch, api = API, tokenUrl = TOKEN, testRemote = false,
    interval = 1000, timeout = 10000, wait = sleep, now = Date.now} = {}) {
    if (api !== API || tokenUrl !== TOKEN) {
      if (!testRemote || [api, tokenUrl].some(value => { const u = new URL(value); return u.protocol !== 'http:' || u.hostname !== '127.0.0.1'; })) throw new PullError('Remote address is not allowed');
    }
    if (!Number.isFinite(interval) || interval < 0 || !Number.isFinite(timeout) || timeout <= 0) throw new PullError('Invalid request limits');
    Object.assign(this, {vault, target, fetch:fetchImpl, api, tokenUrl, testRemote, interval, timeout, wait, now});
    this.secrets = new Set(); this.sortedSecrets = []; this.oauthSecretBytes = [];
    this.downloads = new Set(); this.downloadSecrets = new Map(); this.next = 0;
  }
  remember(value) {
    if (typeof value !== 'string' || !value) return;
    this.rememberOauth(value);
  }
  rememberOauth(value) {
    if (typeof value !== 'string' || !value) return;
    this.oauthSet ??= new Set();
    for (const item of [value, encodeURIComponent(value), Buffer.from(value).toString('base64')]) {
      this.oauthSet.add(item);
      this.secrets.add(item);
    }
    this.sortedSecrets = [...this.secrets].sort((a,b) => b.length - a.length);
    this.oauthSecretBytes = [...this.oauthSet].map(item => Buffer.from(item));
  }
  scrub(value) {
    if (typeof value !== 'string') return value;
    for (const secret of this.sortedSecrets) value = value.split(secret).join('***');
    return value;
  }
  allow(method, url, body, kind) {
    if (kind === 'token') {
      const keys = Object.keys(body ?? {}).sort().join(',');
      return method === 'POST' && url === this.tokenUrl && body?.grant_type === 'refresh_token' && keys === 'client_id,client_secret,grant_type,refresh_token' && Object.values(body).every(value=>typeof value==='string' && value.length>0);
    }
    if (method !== 'GET' || body !== undefined) return false;
    if (kind === 'file') {
      try { return this.downloads.has(new URL(url).href); } catch { return false; }
    }
    if (kind !== 'api' || !url.startsWith(this.api + '/')) return false;
    const u = new URL(url); const path = u.pathname.slice(new URL(this.api).pathname.length);
    if (u.hash || u.username || u.password) return false;
    if (path === '/assets' || path === '/folders') return [...u.searchParams].every(([key,value]) => ['offset','page_size'].includes(key) && /^\d+$/.test(value));
    return !u.search && (assetPath.test(path) || extrasPath.test(path));
  }
  async request(method, url, body, kind, consume = response => response.json()) {
    if (!this.allow(method, url, body, kind)) throw new PullError('Request blocked by the remote read allowlist', 'allowlist');
    for (let attempt = 0; attempt < 3; attempt++) {
      while (this.next > this.now()) await this.wait(Math.min(60000,this.next-this.now()));
      if (kind === 'api' && this.expires !== undefined && this.now() >= this.expires) {
        await this.authenticate();
        while (this.next > this.now()) await this.wait(Math.min(60000,this.next-this.now()));
      }
      this.next = this.now() + this.interval;
      const controller = new AbortController();
      let stallTimer = setTimeout(() => controller.abort(new Error('Remote stall timeout')), this.timeout);
      const resetStall = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => controller.abort(new Error('Remote stall timeout')), this.timeout); };
      const pauseStall = () => { clearTimeout(stallTimer); stallTimer = null; };
      try {
        const response = await this.fetch(url, {method, redirect:'manual', signal:kind === 'file' ? controller.signal : AbortSignal.timeout(this.timeout),
          headers:kind === 'token' ? {'Content-Type':'application/json'} : kind === 'api' ? {Authorization:`Bearer ${this.access}`,Accept:'application/json'} : {},
          ...(body === undefined ? {} : {body:JSON.stringify(body)})});
        resetStall();
        if (response.status === 429) {
          const retry = response.headers.get('retry-after');
          const delay = /^\d+(?:\.\d+)?$/.test(retry ?? '') ? Number(retry)*1000 : Date.parse(retry)-this.now();
          await response.body?.cancel();
          if (attempt === 2) throw new PullError('Remote is rate limited (HTTP 429); resume later');
          this.next = Math.max(this.next, this.now() + (Number.isFinite(delay) ? Math.max(0,delay) : 1000)); continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          const detail = {401:'Credentials were refused',403:'Access is forbidden'}[response.status] ?? 'Remote read failed';
          const error = new PullError(`${detail} (HTTP ${response.status}); last good copy retained`);
          error.httpStatus = response.status; throw error;
        }
        return await consume(response, {resetStall, pauseStall});
      } catch (error) {
        if (error instanceof PullError) throw error;
        throw new PullError('Remote unreachable, timed out, or returned invalid data; last good copy retained. Resume the pull.');
      } finally { clearTimeout(stallTimer); }
    }
  }
  async authenticate() {
    let saved;
    try { saved = await this.vault.read(this.target); } catch { throw new PullError('Cannot read the developer’s Windows credential entry'); }
    if (!saved?.client_id || !saved.client_secret || !saved.refresh_token) throw new PullError('Windows credential entry is incomplete');
    Object.values(saved).forEach(value => this.rememberOauth(value));
    this.rememberOauth(Buffer.from(`${saved.client_id}:${saved.client_secret}`).toString('base64'));
    const token = await this.request('POST', this.tokenUrl, {...saved, grant_type:'refresh_token'}, 'token');
    if (typeof token.access_token !== 'string' || typeof token.refresh_token !== 'string' || !token.access_token || !token.refresh_token) throw new PullError('Invalid OAuth response');
    this.rememberOauth(token.access_token); this.rememberOauth(token.refresh_token);
    // Persist the rotated single-use refresh token before attempting any data read, retrying once on transient vault lock.
    let stored = false;
    for (let attempt = 0; attempt < 2 && !stored; attempt++) {
      try { await this.vault.write(this.target, {...saved, refresh_token:token.refresh_token}); stored = true; }
      catch { if (attempt === 0) await this.wait(50); }
    }
    if (!stored) throw new PullError('Cannot save the rotated refresh token in Windows Credential Manager; pull stopped');
    const rawTtl = token.expires_in;
    const ttl = rawTtl == null || rawTtl === '' ? 300 : Number(rawTtl);
    this.access = token.access_token; this.expires = this.now() + Math.max(1, (Number.isFinite(ttl) && ttl > 0 ? ttl : 300) - 30)*1000;
  }
  async get(path) {
    if (!this.access || this.now() >= this.expires) await this.authenticate();
    return this.request('GET', this.api + path, undefined, 'api');
  }
  registerDownload(value) {
    let u; try { u = new URL(value); } catch { return false; }
    if (u.username || u.password || u.hash) return false;
    // Only CMP-owned media hosts; arbitrary remote metadata cannot turn this into an SSRF client.
    const allowed = u.protocol === 'https:' && /^(?:images|videos|files|assets|downloads)\d*\.cmp\.optimizely\.com$/.test(u.hostname) && !u.port;
    if (!allowed && !(this.testRemote && u.protocol === 'http:' && u.hostname === '127.0.0.1')) return false;
    const perUrlBytes = [];
    if (u.search) {
      for (const [key, param] of u.searchParams) {
        if (isSecretParam(key) && param.length >= 6) {
          for (const variant of [param, encodeURIComponent(param), Buffer.from(param).toString('base64')]) {
            perUrlBytes.push(Buffer.from(variant));
          }
        }
      }
    }
    this.downloadSecrets.set(u.href, perUrlBytes);
    this.downloads.add(u.href); return true;
  }
  async file(url, limit, chunk) {
    let href;
    try { href = new URL(url).href; } catch { throw new PullError('Download is not on the read allowlist'); }
    if (!this.downloads.has(href)) throw new PullError('Download is not on the read allowlist');
    return this.request('GET', href, undefined, 'file', async (response, {resetStall, pauseStall}) => {
      if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); return null; }
      let size = 0; let tail = Buffer.alloc(0);
      const secretBytes = [...this.oauthSecretBytes, ...(this.downloadSecrets.get(href) ?? [])];
      const overlap = Math.max(0,...secretBytes.map(value=>value.length-1));
      for await (const bytes of response.body) {
        resetStall();
        size += bytes.length;
        if (size > limit) { return null; }
        const combined = Buffer.concat([tail,bytes]);
        if (secretBytes.some(secret=>combined.includes(secret))) throw new PullError('Remote file contains a credential value; pull stopped');
        const emitLen = Math.max(0, combined.length - overlap);
        if (emitLen > 0) {
          pauseStall();
          await chunk(combined.subarray(0, emitLen));
          resetStall();
        }
        tail = Buffer.from(combined.subarray(emitLen));
      }
      if (tail.length > 0) {
        pauseStall();
        await chunk(tail);
        resetStall();
      }
      return size;
    });
  }
}
