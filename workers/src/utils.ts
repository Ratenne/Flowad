import { z } from 'zod';
// Avoid per-schema dynamic validator compilation on a cold edge isolate.
z.config({jitless:true});
export class Failure extends Error {
  context?:{courseId?:string;waypointOrders?:number[]};
  constructor(public code: string, public status: 400 | 401 | 403 | 405 | 409 | 413 | 422 | 429 | 502 | 503 = 400, public retryAfterSeconds?:number) { super(code); }
}
export const coordinate = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) });
export const now = () => Math.floor(Date.now() / 1000);
export const bytes = (s: string) => new TextEncoder().encode(s);
type Base64Bytes = Uint8Array & {toBase64?:(options?:{alphabet:'base64url';omitPadding:boolean})=>string};
export function b64(b: ArrayBuffer | Uint8Array): string {
  const data=(b instanceof Uint8Array?b:new Uint8Array(b)) as Base64Bytes;
  if(data.toBase64)return data.toBase64();
  let text='';
  for(let at=0;at<data.length;at+=32768)text+=String.fromCharCode(...data.subarray(at,at+32768));
  return btoa(text);
}
export function unb64(s: string): Uint8Array<ArrayBuffer> { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
export function url64(b: ArrayBuffer | Uint8Array): string {
  const data=(b instanceof Uint8Array?b:new Uint8Array(b)) as Base64Bytes;
  return data.toBase64?data.toBase64({alphabet:'base64url',omitPadding:true}):b64(data).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
export function from64(s: string) { return unb64(s.replace(/-/g, '+').replace(/_/g, '/')); }
export const nonce = () => url64(crypto.getRandomValues(new Uint8Array(32)));
export async function hash(s: string) { return url64(await crypto.subtle.digest('SHA-256', bytes(s))); }
// Optional immutable key caches only; no OAuth/session/vehicle state is cached.
// A fresh isolate or rotated binding always imports and validates the key again.
let hmacCache:{material:string;key:Promise<CryptoKey>}|undefined;
let aesCache:{material:string;key:Promise<CryptoKey>}|undefined;
export async function hmacKey(secret: string) {
  if(hmacCache?.material===secret)return hmacCache.key;
  let raw: Uint8Array<ArrayBuffer>;
  try { raw = unb64(secret); } catch { throw new Failure('NOT_CONFIGURED', 503); }
  if (raw.length < 32) throw new Failure('NOT_CONFIGURED', 503);
  const key=crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  hmacCache={material:secret,key};return key;
}
export async function encrypt(value: unknown, secret: string, aad: string) {
  const key = await aes(secret), iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytes(aad) }, key, bytes(JSON.stringify(value)));
  return `${b64(iv)}.${b64(data)}`;
}
export async function decrypt<T>(value: string, secret: string, aad: string): Promise<T> {
  const [iv, data] = value.split('.');
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: bytes(aad) }, await aes(secret), unb64(data)))) as T;
}
async function aes(secret: string) {
  if(aesCache?.material===secret)return aesCache.key;
  let raw: Uint8Array<ArrayBuffer>;
  try { raw = unb64(secret); } catch { throw new Failure('NOT_CONFIGURED', 503); }
  if (raw.length !== 32) throw new Failure('NOT_CONFIGURED', 503);
  const key=crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  aesCache={material:secret,key};return key;
}
export function distance(a: number, b: number, c: number, d: number) {
  const r = Math.PI / 180, v = Math.sin((c-a)*r/2)**2 + Math.cos(a*r)*Math.cos(c*r)*Math.sin((d-b)*r/2)**2;
  return 12742 * Math.atan2(Math.sqrt(v), Math.sqrt(Math.max(0, 1-v)));
}
export const round = (n: number, places = 0) => Math.round(n * 10**places) / 10**places;
export function httpsBase(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Failure('NOT_CONFIGURED', 503);
  return u.href.replace(/\/+$/, '');
}
// Timeout covers reading and parsing, not only response headers. Never retry commands or refresh tokens.
type UpstreamDiagnostics = {viaRender:boolean;renderRouting?:string;renderRequestId?:string;rayId?:string;cacheStatus?:string};
type UpstreamResponse = {status:number;data:unknown;retryAfterSeconds?:number;challenged?:boolean;diagnostics?:UpstreamDiagnostics};
export async function httpJson(url: string, init: RequestInit = {}, timeout = 10000, {stopAtRateLimit=false,captureDiagnostics=false,maxBytes=4_000_000}={}): Promise<UpstreamResponse> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...init, signal: init.signal?AbortSignal.any([controller.signal,init.signal]):controller.signal, redirect: 'manual' });
    const retryAfter=response.headers.get('Retry-After');
    const seconds=retryAfter&&/^\d+$/.test(retryAfter)?Number(retryAfter):retryAfter?Math.ceil((Date.parse(retryAfter)-Date.now())/1000):NaN;
    const result:UpstreamResponse={status:response.status,data:null};
    if(Number.isSafeInteger(seconds)&&seconds>0)result.retryAfterSeconds=seconds;
    if(response.status>=400||captureDiagnostics){
      const safeHeader=(name:string,format:RegExp)=>{
        const value=response.headers.get(name);
        return value&&format.test(value)?value:undefined;
      };
      result.diagnostics={
        viaRender:response.headers.get('x-render-origin-server')==='Render',
        renderRouting:safeHeader('x-render-routing',/^[a-z-]{1,40}$/),
        renderRequestId:safeHeader('rndr-id',/^[a-f0-9-]{8,40}$/i),
        rayId:safeHeader('cf-ray',/^[a-f0-9]{16}(?:-[A-Z]{3})?$/),
        cacheStatus:captureDiagnostics?safeHeader('cf-cache-status',/^[A-Z]{1,16}$/):undefined
      };
    }
    // A browser challenge is not an OSRM response or a request-rate allowance.
    // Do not parse, log, relay or attempt to solve its HTML/clearance tokens.
    if(response.headers.get('cf-mitigated')==='challenge')result.challenged=true;
    if(result.challenged||stopAtRateLimit&&result.status===429){
      await response.body?.cancel().catch(()=>undefined);
      return result;
    }
    if (Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel().catch(()=>undefined);
      throw new Failure('RESPONSE_TOO_LARGE');
    }
    const reader = response.body?.getReader(); let size = 0; const chunks: Uint8Array[] = [];
    if (reader) for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > maxBytes) { await reader.cancel(); throw new Failure('RESPONSE_TOO_LARGE'); } chunks.push(value); }
    // OSRM summary responses normally fit in one chunk. Avoid copying them.
    let raw:Uint8Array;
    if(chunks.length===1)raw=chunks[0];
    else {raw=new Uint8Array(size);let at=0;for(const chunk of chunks){raw.set(chunk,at);at+=chunk.length;}}
    try { result.data = JSON.parse(new TextDecoder().decode(raw)); } catch { /* Map HTTP status before invalid body. */ }
    return result;
  } catch (e) { if (e instanceof Failure) throw e; throw new Failure(controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'SERVICE_UNAVAILABLE'); }
  finally { clearTimeout(timer); }
}
