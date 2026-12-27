import { z } from 'zod';
import type { Env, Session, WaypointsCommandDiagnostics } from './types';
import {postSignedWaypoints,probeWaypointsProxy} from './tesla-waypoints-proxy';
import type { Lease } from './repository';
import { Failure, httpJson, httpsBase, now } from './utils';
import {liveTeslaConfiguration,teslaRequestHeaders,teslaUpstream,virtualAccess,virtualRefresh,virtualVin,type TeslaConfiguration} from './tesla-config';
const tokens=z.object({access_token:z.string().min(1),refresh_token:z.string().min(1),expires_in:z.number().int().positive(),scope:z.string().optional()});
export type TokenResponse=z.infer<typeof tokens>;
export interface CommandDiagnostics {httpStatus:number;result:boolean|null;reason:string|null}
export interface DriveStateReading {
  latitude: number | null;
  longitude: number | null;
  nativeLocationSupported?: number | null;
  nativeType?: string | null;
  nativeLatitude?: number | null;
  nativeLongitude?: number | null;
  gpsAsOf?: number | null;
  activeRouteDestination: string | null;
  activeRouteLatitude: number | null;
  activeRouteLongitude: number | null;
  activeRouteMilesToArrival?: number | null;
  shiftState: string | null;
}
const safeReasons=new Set(['','vehicle unavailable','vehicle offline','vehicle asleep','not supported','invalid_command','not authorized','timeout','could_not_parse','not_implemented']);
const commandDiagnosticPayload=z.object({
 response:z.object({result:z.unknown().optional(),reason:z.unknown().optional()}).nullish(),error:z.unknown().optional()
});
function commandDiagnostics(httpStatus:number,data:unknown):CommandDiagnostics{
 const parsed=commandDiagnosticPayload.safeParse(data);
 const result=parsed.data?.response?.result,reason=parsed.data?.response?.reason??parsed.data?.error;
 return {httpStatus,result:typeof result==='boolean'?result:null,
  reason:reason==null?null:typeof reason==='string'&&safeReasons.has(reason)?reason:'REDACTED'};
}
export function configured(e: Env) {return !!(e.TESLA_CLIENT_ID&&e.TESLA_CLIENT_SECRET&&liveTeslaConfiguration(e).oauthRedirectUri);}
export function acceptTokens(s: Session, raw: unknown): TokenResponse {
  const parsed=tokens.safeParse(raw);if(!parsed.success)throw new Failure('TOKEN_RESPONSE_INVALID');
  const t=parsed.data;s.tokens={access:t.access_token,refresh:t.refresh_token,expires:now()+t.expires_in};return t;
}
export function hasScope(t: TokenResponse, scope: string){return t.scope===undefined||t.scope.split(/\s+/).includes(scope);}
export class TeslaClient {
  constructor(private env: Env, private lease: Pick<Lease,'data'|'save'>, private config:TeslaConfiguration=liveTeslaConfiguration(env)) {}
  async token(fields: Record<string,string>) {
    const simulator=this.config.environment==='SIMULATOR',refresh=fields.grant_type==='refresh_token';
    if(refresh&&virtualRefresh.test(fields.refresh_token??'')!==simulator)throw new Failure('REAUTH_REQUIRED');
    const data=await this.request(this.config.oauthTokenUrl,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams(fields).toString()},false,undefined,refresh,true);
    if(simulator){
      const parsed=tokens.safeParse(data);
      if(!parsed.success||!virtualAccess.test(parsed.data.access_token)||!virtualRefresh.test(parsed.data.refresh_token))
        throw new Failure('TOKEN_RESPONSE_INVALID');
    }
    return data;
  }
  async access() {
    const s=this.lease.data;
    if(!s.tokens)throw new Failure('NOT_CONNECTED');
    const simulator=this.config.environment==='SIMULATOR';
    if(virtualAccess.test(s.tokens.access)!==simulator||virtualRefresh.test(s.tokens.refresh)!==simulator)
      throw new Failure('REAUTH_REQUIRED');
    if(now()>=s.tokens.expires-30){
      const previous=s.tokens;
      const refresh=previous.refresh;
      // Tesla allows recovery with the most recently used refresh token for up to 24 hours.
      // Persist the first attempt under the session lease before sending the exchange.
      const attemptedAt=previous.refreshAttemptAt??now();
      if(now()-attemptedAt>=23*60*60){
        delete s.tokens;s.vehicles={};delete s.vehicleNames;delete s.selected;
        await this.lease.save();throw new Failure('REAUTH_REQUIRED');
      }
      if(previous.refreshRetryAt&&previous.refreshRetryAt>now())
        throw new Failure('SERVICE_UNAVAILABLE',503,previous.refreshRetryAt-now());
      s.tokens={...previous,refreshAttemptAt:attemptedAt};await this.lease.save();
      const invalidate=async()=>{
        s.vehicles={};delete s.vehicleNames;delete s.selected;delete s.tokens;
        await this.lease.save();throw new Failure('REAUTH_REQUIRED');
      };
      let result:TokenResponse|undefined;
      for(let attempt=0;attempt<3;attempt++){
        try {
          result=acceptTokens(s,await this.token({grant_type:'refresh_token',client_id:this.env.TESLA_CLIENT_ID??'',refresh_token:refresh}));
          break;
        } catch(error) {
          if(error instanceof Failure&&error.code==='REAUTH_REQUIRED')await invalidate();
          const failure=error instanceof Failure?error:new Failure('SERVICE_UNAVAILABLE',503);
          const rateLimited=failure.code==='TOKEN_RATE_LIMITED';
          const delay=rateLimited?(failure.retryAfterSeconds??60)*1000:250*2**attempt+Math.floor(Math.random()*100);
          const retryable=rateLimited||['SERVICE_UNAVAILABLE','TOKEN_RESPONSE_INVALID','RESPONSE_TOO_LARGE'].includes(failure.code);
          // Persist cooldown even if a later request arrives on a different isolate.
          const retryAt=rateLimited?now()+Math.ceil(delay/1000):undefined;
          s.tokens={...previous,refreshAttemptAt:attemptedAt,refreshRetryAt:retryAt};
          await this.lease.save();
          if(!retryable||attempt===2||(rateLimited&&delay>2000))
            throw new Failure('SERVICE_UNAVAILABLE',503,rateLimited?Math.ceil(delay/1000):undefined);
          await new Promise(resolve=>setTimeout(resolve,delay));
        }
      }
      if(!result)throw new Failure('SERVICE_UNAVAILABLE',503);
      if(result.scope!==undefined){
        s.locationGranted=hasScope(result,'vehicle_location');
        s.commands=hasScope(result,'vehicle_cmds');
      }
      // Persist the rotated token before returning it; never retry a failed D1 write here.
      await this.lease.save();
    }
    return s.tokens!.access;
  }
  async get(path: string) {
    this.checkVehiclePath(path);
    return this.request(this.config.fleetApiOrigin+path,{headers:{Authorization:`Bearer ${await this.access()}`}});
  }
  async command(path: string, body: unknown, observe?:(data:CommandDiagnostics)=>void) {
    if(!/^\/api\/1\/vehicles\/[^/]+\/command\/navigation_gps_request$/.test(path))throw new Failure('UNSUPPORTED_COMMAND');
    return this.sendNavigation(path,body,observe);
  }
  private async sendDirectCommand(path: string, body: unknown) {
    if (this.config.environment === 'LIVE' && !this.config.allowRealVehicleCommands) throw new Failure('COMMAND_PERMISSION_REQUIRED');
    this.checkVehiclePath(path);
    const token = await this.access();
    if (!this.lease.data.commands) throw new Failure('COMMAND_PERMISSION_REQUIRED');
    const url = teslaUpstream(this.config, this.config.fleetApiOrigin + path);
    const init = teslaRequestHeaders(this.config, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const r = await httpJson(url, init, this.config.fleetRequestTimeoutMs);
    const dataObj = r.data && typeof r.data === 'object' ? r.data as { error?: unknown; response?: { result?: unknown; reason?: unknown } | null } : null;
    const reasonText = typeof dataObj?.error === 'string'
      ? dataObj.error.toLowerCase()
      : typeof dataObj?.response?.reason === 'string'
        ? dataObj.response.reason.toLowerCase()
        : '';
    if (r.status === 408 || ['vehicle unavailable', 'vehicle asleep', 'vehicle offline'].some(s => reasonText.includes(s))) {
      throw new Failure('VEHICLE_ASLEEP', 409);
    }
    if (r.status === 401) {
      delete this.lease.data.tokens;
      this.lease.data.vehicles = {};
      delete this.lease.data.vehicleNames;
      delete this.lease.data.selected;
      throw new Failure('REAUTH_REQUIRED');
    }
    if (r.status === 403) throw new Failure('PERMISSION_DENIED');
    if (r.status === 402) throw new Failure('PAYMENT_REQUIRED');
    if (r.status === 421) throw new Failure('INCORRECT_REGION');
    if (r.status === 400 && reasonText === 'invalid_command') throw new Failure('UNSUPPORTED_COMMAND');
    if (r.status === 400 && reasonText.startsWith('tesla vehicle command protocol required')) throw new Failure('COMMAND_PROTOCOL_REQUIRED');
    if (r.status === 429 || r.status >= 500) throw new Failure('COMMAND_RESULT_UNKNOWN');
    if (r.status < 200 || r.status >= 300 || r.data === null) throw new Failure('REQUEST_FAILED');
    return r.data;
  }
  async sendShareAddress(vin: string, address: string, locale = 'ko-KR') {
    const path = `/api/1/vehicles/${encodeURIComponent(vin)}/command/navigation_request`;
    const body = {
      type: 'share_ext_content_raw',
      locale,
      timestamp_ms: Date.now(),
      value: { 'android.intent.extra.TEXT': address }
    };
    return this.sendDirectCommand(path, body);
  }
  async sendGpsDestination(vin: string, lat: number, lon: number, order: 0 | 1 | 2 = 0) {
    const valid = z.object({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
      order: z.union([z.literal(0), z.literal(1), z.literal(2)])
    }).safeParse({ lat, lon, order });
    if (!valid.success) throw new Failure('INVALID_DESTINATION');
    const path = `/api/1/vehicles/${encodeURIComponent(vin)}/command/navigation_gps_request`;
    return this.sendDirectCommand(path, valid.data);
  }
  async getDriveState(vin: string): Promise<DriveStateReading> {
    const base = `/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data?endpoints=`;
    let raw: unknown;
    if (this.lease.data.locationGranted) {
      try {
        raw = await this.get(base + 'location_data%3Bdrive_state');
      } catch (e) {
        if (e instanceof Failure && e.code === 'PERMISSION_DENIED') raw = await this.get(base + 'drive_state');
        else throw e;
      }
    } else {
      raw = await this.get(base + 'drive_state');
    }
    const ds = (raw as { response?: { drive_state?: Record<string, unknown> } } | null)?.response?.drive_state;
    const asNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const asStr = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
    return {
      latitude: asNum(ds?.latitude),
      longitude: asNum(ds?.longitude),
      nativeLocationSupported: asNum(ds?.native_location_supported),
      nativeType: asStr(ds?.native_type),
      nativeLatitude: asNum(ds?.native_latitude),
      nativeLongitude: asNum(ds?.native_longitude),
      gpsAsOf: asNum(ds?.gps_as_of),
      activeRouteDestination: asStr(ds?.active_route_destination),
      activeRouteLatitude: asNum(ds?.active_route_latitude),
      activeRouteLongitude: asNum(ds?.active_route_longitude),
      activeRouteMilesToArrival: asNum(ds?.active_route_miles_to_arrival),
      shiftState: asStr(ds?.shift_state)
    };
  }
  async wakeVehicle(vin: string) {
    const path = `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`;
    this.checkVehiclePath(path);
    const token = await this.access();
    return this.request(this.config.fleetApiOrigin + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });
  }
  async configureFleetTelemetry(vin: string): Promise<{ skipped?: boolean; data?: unknown }> {
    const hostname = this.env.TELEMETRY_HOSTNAME?.trim();
    if (!hostname) return { skipped: true };
    const port = Number(this.env.TELEMETRY_PORT || 443);
    const ca = this.env.TELEMETRY_CA_CERT?.trim();
    const token = await this.access();
    const path = '/api/1/vehicles/fleet_telemetry_config';
    const body = {
      vins: [vin],
      config: {
        hostname,
        port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 443,
        ...(ca ? { ca } : {}),
        fields: {
          Location: { interval_seconds: 10, minimum_delta: 50 },
          GpsState: { interval_seconds: 10 },
          GpsAccuracyMeters: { interval_seconds: 10 }
        },
        alert_types: []
      }
    };
    const data = await this.request(this.config.fleetApiOrigin + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { data };
  }
  async deleteFleetTelemetry(vin: string): Promise<{ skipped?: boolean; data?: unknown }> {
    if (!this.env.TELEMETRY_HOSTNAME?.trim()) return { skipped: true };
    const path = `/api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`;
    this.checkVehiclePath(path);
    const token = await this.access();
    const data = await this.request(this.config.fleetApiOrigin + path, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    return { data };
  }
  async waypointsCommand(path:string,body:unknown,proxy:Awaited<ReturnType<typeof probeWaypointsProxy>>,
    diagnostics:WaypointsCommandDiagnostics,beforeSend?:()=>Promise<void>){
    this.checkVehiclePath(path);
    if(proxy.config.environment!==this.config.environment)throw new Failure('PROXY_ENVIRONMENT_MISMATCH');
    const token=await this.access();
    if(!this.lease.data.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED');
    await beforeSend?.();
    const started=Date.now();
    try{
      return await postSignedWaypoints(proxy,path,body,token,reply=>{
        diagnostics.httpStatus=reply.teslaHttpStatus??null;
        diagnostics.result=reply.response?.result??null;
        diagnostics.reason=reply.error??null;
        diagnostics.signedCommandAttempted=reply.signedCommandAttempted;
        if(reply.vcpDiagnostics)diagnostics.vcpDiagnostics=reply.vcpDiagnostics;
        diagnostics.failureStage=reply.failureStage;
      });
    }finally{diagnostics.elapsedMs=Date.now()-started;}
  }
  private async sendNavigation(path:string,body:unknown,observe?:(data:CommandDiagnostics)=>void){
    if(this.config.environment==='LIVE'&&!this.config.allowRealVehicleCommands)throw new Failure('COMMAND_PERMISSION_REQUIRED');
    const base=this.config.commandProxyOrigin?httpsBase(this.config.commandProxyOrigin):this.config.fleetApiOrigin;
    if(new URL(base).pathname!=='/')throw new Failure('NOT_CONFIGURED',503);
    this.checkVehiclePath(path);
    const token=await this.access();
    if(!this.lease.data.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED');
    return this.request(base+path,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)},true,observe);
  }
  private checkVehiclePath(path:string){
    const vin=/^\/api\/1\/vehicles\/([^/]+)/.exec(path)?.[1];
    if(vin&&virtualVin.test(decodeURIComponent(vin))!==(this.config.environment==='SIMULATOR'))throw new Failure('INVALID_DESTINATION');
  }
  private async request(url: string, init: RequestInit, command=false, observe?:(data:CommandDiagnostics)=>void, refreshExchange=false,tokenExchange=false): Promise<unknown> {
    try {
      const r=await httpJson(teslaUpstream(this.config,url),teslaRequestHeaders(this.config,init),tokenExchange?this.config.tokenRequestTimeoutMs:this.config.fleetRequestTimeoutMs),status=r.status,path=new URL(url).pathname;
      if(observe)observe(commandDiagnostics(status,r.data));
      if(this.env.SAFE_UPSTREAM_DIAGNOSTICS==='true'){
        // Status-only audit. Never log URL (VIN), query, body, code or tokens.
        const name=path.split('/').at(-1)??'',navigation=['navigation_waypoints_request','navigation_gps_request','navigation_request'].includes(name)?name:'navigation_command';
        const operation=path.endsWith('/token')?'oauth_token':path==='/api/1/vehicles'?'vehicles':path.endsWith('/vehicle_data_cached')?'reading':path.endsWith('/vehicle_data')?'location':path.endsWith('/wake_up')?'wake_up':command?navigation:'vehicle_info';
        console.info(JSON.stringify({event:'tesla_upstream_http',operation,httpStatus:status}));
      }
      if(status===401||refreshExchange&&status===400&&(r.data as {error?:string}|null)?.error==='invalid_grant'){delete this.lease.data.tokens;this.lease.data.vehicles={};delete this.lease.data.vehicleNames;delete this.lease.data.selected;throw new Failure('REAUTH_REQUIRED');}
      if(command&&status===400&&r.data&&typeof r.data==='object'){
        const error=(r.data as {error?:unknown}).error;
        if(error==='invalid_command')throw new Failure('UNSUPPORTED_COMMAND');
        if(typeof error==='string'&&error.startsWith('Tesla Vehicle Command Protocol required'))throw new Failure('COMMAND_PROTOCOL_REQUIRED');
      }
      if(status===403)throw new Failure('PERMISSION_DENIED');
      if(status===404)throw new Failure('NO_DATA');
      if(status===412)throw new Failure(path.endsWith('/vehicle_data_cached')?'NO_DATA':'PRECONDITION_FAILED');
      if(status===402)throw new Failure('PAYMENT_REQUIRED');
      if(status===421)throw new Failure('INCORRECT_REGION');
      if(refreshExchange&&status===429)throw new Failure('TOKEN_RATE_LIMITED',429,r.retryAfterSeconds??60);
      if(status===408||status===429||status>=500)throw new Failure(command?'COMMAND_RESULT_UNKNOWN':'SERVICE_UNAVAILABLE');
      if(status<200||status>=300)throw new Failure('REQUEST_FAILED');
      if(r.data===null)throw new Failure(command?'COMMAND_RESULT_UNKNOWN':'SERVICE_UNAVAILABLE');
      return r.data;
    } catch(e) {if(e instanceof Failure){if(e.code==='UPSTREAM_TIMEOUT')throw new Failure(command?'COMMAND_TIMEOUT':'SERVICE_UNAVAILABLE');if(command&&['SERVICE_UNAVAILABLE','RESPONSE_TOO_LARGE'].includes(e.code))throw new Failure('COMMAND_RESULT_UNKNOWN');throw e;}throw new Failure(command?'COMMAND_RESULT_UNKNOWN':'SERVICE_UNAVAILABLE');}
  }
}
