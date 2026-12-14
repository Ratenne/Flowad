import live from '../../deploy/tesla-waypoints-proxy/config/live.json';
import simulator from '../../deploy/tesla-waypoints-proxy/config/simulator.json';
import type {PythonProfile,WaypointImplementation} from './waypoints-formats';
import type {Env} from './types';
import {Failure,httpsBase} from './utils';

export type TeslaConfiguration=Omit<typeof live,'environment'|'commandProxyOrigin'|'waypointsProxyOrigin'|'oauthRedirectUri'|'expectedPublicKeyFingerprint'> & {
 environment:'LIVE'|'SIMULATOR';commandProxyOrigin:string|null;waypointsProxyOrigin:string|null;oauthRedirectUri:string|null;expectedPublicKeyFingerprint:string|null;proxyPathPrefix?:string;extendedCapability?:boolean;vcpTrialCapability?:boolean;matrixCapability?:boolean;gpsMatrixCapability?:boolean;gateway?:{origin:string;secret:string};gatewayProxyPath?:string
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
 const conflictsWithLive=(host:string)=>[env.TESLA_COMMAND_PROXY_URL,env.TESLA_WAYPOINTS_PROXY_URL,env.TESLA_WAYPOINTS_REFERENCE_URL,env.TESLA_WAYPOINTS_PYTHON_URL,env.FRONTEND_URL].some(value=>{
  if(!value)return false;
  try{return new URL(value).origin===host;}catch{return false;}
 });
 const gatewayOrigin=env.TESLA_SIMULATOR_GATEWAY_ORIGIN;
 if(gatewayOrigin){
  const origin=simulatorOrigin(gatewayOrigin,allowed);
  const secret=env.TESLA_SIMULATOR_GATEWAY_SECRET;
  if(!origin.startsWith('https://')||!secret||!/^[A-Za-z0-9_-]{43}$/.test(secret)||conflictsWithLive(origin)||
    [env.TESLA_SIMULATOR_FLEET_ORIGIN,env.TESLA_SIMULATOR_PROXY_ORIGIN,env.TESLA_SIMULATOR_REFERENCE_ORIGIN,env.TESLA_SIMULATOR_PYTHON_ORIGIN].some(Boolean))
   throw new Failure('SIMULATOR_NOT_CONFIGURED',503);
  const fleet=origin+'/fleet';
  return {...simulator,environment:'SIMULATOR',gateway:{origin,secret},gatewayProxyPath:'/custom',
   expectedPublicKeyFingerprint:fingerprint?.toLowerCase()??null,fleetApiOrigin:fleet,waypointsProxyOrigin:origin,
   oauthAuthorizationUrl:fleet+new URL(simulator.oauthAuthorizationUrl).pathname,oauthTokenUrl:fleet+new URL(simulator.oauthTokenUrl).pathname,
   allowedUpstreamOrigins:[origin],fleetRequestTimeoutMs:65000};
 }
 const fleet=simulatorOrigin(env.TESLA_SIMULATOR_FLEET_ORIGIN||simulator.fleetApiOrigin,allowed);
 const proxy=simulatorOrigin(env.TESLA_SIMULATOR_PROXY_ORIGIN||simulator.waypointsProxyOrigin,allowed);
 if(fleet===proxy||conflictsWithLive(fleet)||conflictsWithLive(proxy))
  throw new Failure('SIMULATOR_NOT_CONFIGURED',503);
 return {...simulator,environment:'SIMULATOR',expectedPublicKeyFingerprint:fingerprint?.toLowerCase()??null,fleetApiOrigin:fleet,waypointsProxyOrigin:proxy,
  oauthAuthorizationUrl:fleet+new URL(simulator.oauthAuthorizationUrl).pathname,oauthTokenUrl:fleet+new URL(simulator.oauthTokenUrl).pathname,
  allowedUpstreamOrigins:[fleet,proxy]};
}

export function teslaRequestHeaders(config:TeslaConfiguration,init:RequestInit){
 if(!config.gateway)return init;
 const headers=new Headers(init.headers);
 headers.set('X-Flowad-Simulator-Gateway',config.gateway.secret);
 return {...init,headers};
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

export function waypointProxyVariant(env:Env,base:TeslaConfiguration,implementation:WaypointImplementation,profile:PythonProfile|undefined,extended:boolean):TeslaConfiguration{
 const sim=base.environment==='SIMULATOR',python=implementation==='maps2tesla';
 if(implementation==='custom'){
  if(extended&&!sim&&env.TESLA_WAYPOINTS_EXTENDED_ENABLED!=='true')throw new Failure('UNSUPPORTED',422);
  return {...base,extendedCapability:extended};
 }
 if(!sim&&env.TESLA_WAYPOINTS_EXTENDED_ENABLED!=='true')throw new Failure('UNSUPPORTED',422);
 const origin=sim?(python?env.TESLA_SIMULATOR_PYTHON_ORIGIN:env.TESLA_SIMULATOR_REFERENCE_ORIGIN):
  (python?env.TESLA_WAYPOINTS_PYTHON_URL:env.TESLA_WAYPOINTS_REFERENCE_URL);
 if(!base.gateway&&(!origin||origin===base.waypointsProxyOrigin))throw new Failure('UNSUPPORTED',422);
 const config=base.gateway?{...base,gatewayProxyPath:python?'/maps2tesla':'/reference'}:
  sim?simulatorTeslaConfiguration({...env,TESLA_SIMULATOR_PROXY_ORIGIN:origin}):{...base,waypointsProxyOrigin:origin!};
 const selected=profile??'1.25.0';
 return {...config,expectedProxyBuild:python?base.expectedPythonBuild:base.expectedReferenceBuild,
  expectedSdkCommit:python?base.pythonSDKVersions[selected]:base.expectedSdkCommit,
  proxyPathPrefix:python?'/python/'+selected:'',extendedCapability:true};
}
