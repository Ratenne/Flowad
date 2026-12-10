import live from '../../deploy/tesla-waypoints-proxy/config/live.json';
import simulator from '../../deploy/tesla-waypoints-proxy/config/simulator.json';
import type {Env} from './types';
import {Failure,httpsBase} from './utils';

export type TeslaConfiguration=Omit<typeof live,'environment'|'commandProxyOrigin'|'waypointsProxyOrigin'|'oauthRedirectUri'|'expectedPublicKeyFingerprint'> & {
 environment:'LIVE'|'SIMULATOR';commandProxyOrigin:string|null;waypointsProxyOrigin:string|null;oauthRedirectUri:string|null;expectedPublicKeyFingerprint:string|null
};
export const liveTesla:TeslaConfiguration={...live,environment:'LIVE'};

export function liveTeslaConfiguration(env:Env):TeslaConfiguration {
 return {...liveTesla,oauthRedirectUri:env.TESLA_REDIRECT_URI||liveTesla.oauthRedirectUri,
  commandProxyOrigin:env.TESLA_COMMAND_PROXY_URL||liveTesla.commandProxyOrigin,
  waypointsProxyOrigin:env.TESLA_WAYPOINTS_PROXY_URL||liveTesla.waypointsProxyOrigin};
}

function simulatorOrigin(value:string,allowed:readonly string[]){
 let url:URL;
 try{url=new URL(value);}catch{throw new Failure('SIMULATOR_NOT_CONFIGURED',503);}
 if(url.origin!==value||!allowed.includes(value)||/(?:^|\.)tesla\.(?:com|cn)\.?$/i.test(url.hostname)||
    (url.protocol!=='https:'&&!simulator.allowedUpstreamOrigins.includes(value)))throw new Failure('SIMULATOR_NOT_CONFIGURED',503);
 return value;
}

export function simulatorTeslaConfiguration(env:Env):TeslaConfiguration {
 const fingerprint=env.TESLA_SIMULATOR_PUBLIC_KEY_SHA256??simulator.expectedPublicKeyFingerprint;
 if(fingerprint&&!/^[a-f0-9]{64}$/i.test(fingerprint))throw new Failure('SIMULATOR_NOT_CONFIGURED',503);
 const allowed=[...simulator.allowedUpstreamOrigins,...(env.TESLA_SIMULATOR_ALLOWED_ORIGINS??'').split(',').map(v=>v.trim()).filter(Boolean)];
 const fleet=simulatorOrigin(env.TESLA_SIMULATOR_FLEET_ORIGIN||simulator.fleetApiOrigin,allowed);
 const proxy=simulatorOrigin(env.TESLA_SIMULATOR_PROXY_ORIGIN||simulator.waypointsProxyOrigin,allowed);
 if(fleet===proxy||[env.TESLA_COMMAND_PROXY_URL,env.TESLA_WAYPOINTS_PROXY_URL].some(value=>{
  if(!value)return false;
  try{return [fleet,proxy].includes(new URL(value).origin);}catch{return false;}
 }))
  throw new Failure('SIMULATOR_NOT_CONFIGURED',503);
 return {...simulator,environment:'SIMULATOR',expectedPublicKeyFingerprint:fingerprint?.toLowerCase()??null,fleetApiOrigin:fleet,waypointsProxyOrigin:proxy,
  oauthAuthorizationUrl:fleet+new URL(simulator.oauthAuthorizationUrl).pathname,oauthTokenUrl:fleet+new URL(simulator.oauthTokenUrl).pathname,
  allowedUpstreamOrigins:[fleet,proxy]};
}

export function teslaUpstream(config:TeslaConfiguration,value:string){
 const origin=new URL(value).origin;
 if(config.environment==='SIMULATOR'){
  simulatorOrigin(origin,config.allowedUpstreamOrigins);
 }else if(!config.allowTeslaUpstream||!config.allowedUpstreamOrigins.includes(origin)&&
    ![config.commandProxyOrigin,config.waypointsProxyOrigin].some(value=>{
     if(!value)return false;
     try{return new URL(httpsBase(value)).origin===origin;}catch{return false;}
    })){
  throw new Failure('NOT_CONFIGURED',503);
 }
 return value;
}

export const virtualVin=/^SXMFLWAD00000000[12]$/;
export const virtualAccess=/^sim-access-[A-Za-z0-9_-]{43}$/;
export const virtualRefresh=/^sim-refresh-[A-Za-z0-9_-]{43}$/;
