import {z} from 'zod';
import type {Env} from './types';
import {bytes,Failure,from64,hash,httpJson,httpsBase,nonce,now,url64} from './utils';

import {liveTeslaConfiguration,teslaRequestHeaders,teslaUpstream,virtualAccess,virtualVin,type TeslaConfiguration} from './tesla-config';

export const signedWaypointsTransport='SIGNED_WAYPOINTS_PROXY';
export const signedGpsTransport='SIGNED_GPS_PROXY';
const command='navigation_waypoints_request';
const gpsCommand='navigation_gps_request';
const opaque=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const capabilitySchema=z.object({
 protocol:z.literal('flowad-waypoints-v1'),instance:opaque,build:z.string().max(80),sdkCommit:z.string().max(64),
 command:z.string().max(80),keyStatus:z.enum(['READY','PROXY_KEY_MISSING','PROXY_KEY_INVALID','PROXY_KEY_MISMATCH']),environment:z.enum(['LIVE','SIMULATOR']).optional(),keyFingerprint:z.string().regex(/^[a-f0-9]{64}$/).optional(),matrix:z.enum(['waypoints-matrix-v1','gps-matrix-v1']).optional(),signature:opaque
});
export type ProxyVersionDiagnostic='PROXY_CAPABILITY_SCHEMA_INVALID'|'PROXY_BUILD_MISMATCH'|'PROXY_SDK_COMMIT_MISMATCH';
export type ProxyState={proxySupport:string;proxyBuild?:string;proxySdkCommit?:string;proxyVersionDiagnostic?:ProxyVersionDiagnostic};
class ProxyVersionFailure extends Failure {
 constructor(readonly diagnostic:ProxyVersionDiagnostic){super('PROXY_VERSION_UNVERIFIED',503);}
}
type ReadyProxy=ProxyState&{instance:string;origin:string;key:CryptoKey;config:TeslaConfiguration};
const errorCodes=['UNSUPPORTED','PROXY_AUTH_FAILED','PROXY_REPLAY','PROXY_RATE_LIMIT','PROXY_INVALID_REQUEST','PROXY_COMMAND_UNSUPPORTED',
 'PROXY_KEY_MISSING','PROXY_KEY_INVALID','PROXY_KEY_MISMATCH','VIRTUAL_KEY_REQUIRED','COMMAND_PROTOCOL_REQUIRED',
 'COMMAND_RESULT_UNKNOWN','COMMAND_TIMEOUT','COMMAND_REJECTED','REAUTH_REQUIRED','PERMISSION_DENIED','PAYMENT_REQUIRED','INCORRECT_REGION','TESLA_RATE_LIMIT'] as const;
const vcpDiagnostics=z.object({sessionRequests:z.number().int().nonnegative(),signedActions:z.number().int().nonnegative(),
 authMethod:z.literal('HMAC').optional(),requestFlags:z.number().int().nonnegative().optional(),commandBytes:z.number().int().nonnegative().optional(),
 responseBytes:z.number().int().nonnegative(),responseFault:z.number().int().nonnegative().optional(),
 decoded:z.object({decodeStatus:z.enum(['NOT_AVAILABLE','FAILED','MISSING_ACTION_STATUS','DECODED']),
  responseAuth:z.enum(['UNKNOWN','VERIFIED','UNVERIFIED_PLAINTEXT']),actionStatus:z.number().int().optional(),
  envelopeOperationStatus:z.number().int().optional(),envelopeFault:z.number().int().optional()}).optional()});
export type VCPDiagnostics=z.infer<typeof vcpDiagnostics>;
const replySchema=z.object({error:z.enum(errorCodes).optional(),
 failureStage:z.enum(['PROXY','VCP_SESSION','TESLA_COMMAND']).optional(),
 teslaHttpStatus:z.number().int().min(100).max(599).optional(),signedCommandAttempted:z.boolean(),
 vcpDiagnostics:vcpDiagnostics.optional(),response:z.object({result:z.boolean()}).optional()});
export type WaypointsProxyReply=z.infer<typeof replySchema>;
function proxySecret(env:Env,config:TeslaConfiguration){
 return config.environment==='SIMULATOR'?env.TESLA_SIMULATOR_PROXY_SECRET:env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET;
}
export function proxyConfigurationIssue(env:Env,config=liveTeslaConfiguration(env)){
 const secret=proxySecret(env,config);
 if((config.environment==='LIVE'?env.TESLA_WAYPOINTS_PROXY_ENABLED:env.TESLA_SIMULATOR_ENABLED)!=='true'||!config.waypointsProxyOrigin||!secret||
    (config.environment==='SIMULATOR'&&secret===env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET))return 'PROXY_NOT_CONFIGURED';
 try{
  if(new URL(teslaUpstream(config,config.environment==='LIVE'?httpsBase(config.waypointsProxyOrigin):config.waypointsProxyOrigin)).pathname!=='/'||
     !opaque.safeParse(secret).success||
     from64(secret).length!==32)return 'PROXY_NOT_CONFIGURED';
 }catch{return 'PROXY_NOT_CONFIGURED';}
}
async function signedHeaders(key:CryptoKey,method:string,path:string,instance:string,body:string,authorization:string,requestNonce:string){
 const timestamp=String(now());
 const material=['v1',method,path,timestamp,requestNonce,instance,await hash(body),await hash(authorization)].join('\n');
 const signature=url64(await crypto.subtle.sign('HMAC',key,bytes(material)));
 return {'X-Flowad-Time':timestamp,'X-Flowad-Nonce':requestNonce,'X-Flowad-Instance':instance,'X-Flowad-Signature':signature,
  ...(authorization?{Authorization:authorization}:{}),...(method==='POST'?{'Content-Type':'application/json'}:{})};
}
export async function probeWaypointsProxy(env:Env,config=liveTeslaConfiguration(env),fault='normal'):Promise<ReadyProxy>{
 const invalid=proxyConfigurationIssue(env,config);
 if(invalid)throw new Failure(invalid,503);
 const origin=new URL(config.waypointsProxyOrigin!).origin,key=await crypto.subtle.importKey('raw',from64(proxySecret(env,config)!),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
 if(fault!=='normal'&&config.environment!=='SIMULATOR')throw new Failure('PROXY_NOT_CONFIGURED',503);
 const capability=['sdk-version','environment'].includes(fault)?fault:config.gpsMatrixCapability?'gps-matrix':config.matrixCapability?'waypoints-matrix':config.vcpTrialCapability?'vcp-trial':config.extendedCapability?'extended':'';
 const path=(config.proxyPathPrefix??'')+'/capabilities'+(capability?'/'+capability:''),requestNonce=nonce();
 let request;
 try{
  const headers=await signedHeaders(key,'GET',path,'','','',requestNonce);
  if(fault==='bad-proxy-hmac')headers['X-Flowad-Signature']='A'.repeat(43);
  const probe=()=>httpJson(origin+(config.gatewayProxyPath??'')+path,teslaRequestHeaders(config,{headers}),config.capabilityTimeoutMs,{maxBytes:3000});
  request=await probe();
  if(fault==='proxy-replay'&&request.status===200)request=await probe();
 }catch{throw new Failure('PROXY_UNAVAILABLE',503);}
 if(request.status===401||request.status===403){
  if(z.object({error:z.literal('PROXY_REPLAY')}).safeParse(request.data).success)throw new Failure('PROXY_REPLAY',403);
  throw new Failure('PROXY_AUTH_FAILED',403);
 }
 if(request.status===404||request.status===405)throw new Failure('PROXY_COMMAND_UNSUPPORTED',503);
 if(request.status!==200)throw new Failure('PROXY_UNAVAILABLE',503);
 const parsed=capabilitySchema.safeParse(request.data);
 if(!parsed.success)throw new ProxyVersionFailure('PROXY_CAPABILITY_SCHEMA_INVALID');
 const c=parsed.data;
 if(config.matrixCapability&&c.matrix!==(config.gpsMatrixCapability?'gps-matrix-v1':'waypoints-matrix-v1'))throw new Failure('PROXY_COMMAND_UNSUPPORTED',503);
 const proof=[c.matrix?'capability-v3':c.environment?'capability-v2':'capability-v1',requestNonce,c.instance,c.build,c.sdkCommit,c.command,c.keyStatus,...(c.environment?[c.environment,c.keyFingerprint??'']:[]),...(c.matrix?[c.matrix]:[])].join('\n');
 if(!await crypto.subtle.verify('HMAC',key,from64(c.signature),bytes(proof)))throw new Failure('PROXY_AUTH_FAILED',403);
 if(c.command!==(config.gpsMatrixCapability?gpsCommand:command))throw new Failure('PROXY_COMMAND_UNSUPPORTED',503);
 if((config.extendedCapability&&!c.environment)||(c.environment??'LIVE')!==config.environment)throw new Failure('PROXY_ENVIRONMENT_MISMATCH',503);
 if(c.build!==config.expectedProxyBuild)throw new ProxyVersionFailure('PROXY_BUILD_MISMATCH');
 if(c.sdkCommit!==config.expectedSdkCommit)throw new ProxyVersionFailure('PROXY_SDK_COMMIT_MISMATCH');
 if(config.expectedPublicKeyFingerprint&&c.keyFingerprint!==config.expectedPublicKeyFingerprint)throw new Failure('PROXY_KEY_MISMATCH',503);
 if(c.keyStatus!=='READY')throw new Failure(c.keyStatus,503);
 return {proxySupport:'SUPPORTED',proxyBuild:c.build,proxySdkCommit:c.sdkCommit,instance:c.instance,origin,key,config};
}
export async function previewMatrixWaypoints(proxy:ReadyProxy,body:unknown){
 const path='/preview/waypoints-matrix',text=JSON.stringify(body);
 const headers=await signedHeaders(proxy.key,'POST',path,proxy.instance,text,'',nonce());
 const reply=await httpJson(proxy.origin+path,{method:'POST',headers,body:text},proxy.config.capabilityTimeoutMs,{maxBytes:10000});
 const parsed=z.object({actionHex:z.string().regex(/^(?:[0-9a-f]{2})+$/).max(9000),actionBytes:z.number().int().positive()}).safeParse(reply.data);
 if(reply.status!==200||!parsed.success||parsed.data.actionHex.length!==2*parsed.data.actionBytes)throw new Failure('PROXY_PREVIEW_FAILED',503);
 return parsed.data;
}
export async function waypointsProxyState(env:Env,config=liveTeslaConfiguration(env),ready?:(proxy:ReadyProxy)=>Promise<void>):Promise<ProxyState>{
 try{
  const proxy=await probeWaypointsProxy(env,config);
  await ready?.(proxy);
  return {proxySupport:proxy.proxySupport,proxyBuild:proxy.proxyBuild,...(config.matrixCapability?{proxySdkCommit:proxy.proxySdkCommit}:{})};
 }catch(error){
  if(error instanceof ProxyVersionFailure)return {proxySupport:error.code,proxyVersionDiagnostic:error.diagnostic};
  return {proxySupport:error instanceof Failure?error.code:'PROXY_UNAVAILABLE'};
 }
}
export async function postSignedWaypoints(proxy:ReadyProxy,vehiclePath:string,body:unknown,token:string,onReply?:(reply:WaypointsProxyReply)=>void){
 if(!/^\/api\/1\/vehicles\/[A-Za-z0-9_-]+$/.test(vehiclePath))throw new Failure('INVALID_DESTINATION');
 const simulator=proxy.config.environment==='SIMULATOR';
 if(virtualVin.test(vehiclePath.split('/').at(-1)!)!==simulator||virtualAccess.test(token)!==simulator||
    (!simulator&&!proxy.config.allowRealVehicleCommands))throw new Failure('INVALID_DESTINATION');
 const path=(proxy.config.proxyPathPrefix??'')+vehiclePath+(proxy.config.gpsMatrixCapability?'/trial/signed-gps':'/command/'+command),text=JSON.stringify(body);
 let response;
 try{response=await httpJson(proxy.origin+(proxy.config.gatewayProxyPath??'')+path,teslaRequestHeaders(proxy.config,{method:'POST',headers:await signedHeaders(proxy.key,'POST',path,proxy.instance,text,'Bearer '+token,nonce()),body:text}),proxy.config.commandTimeoutMs,{maxBytes:4000});}
 catch(error){throw new Failure(error instanceof Failure&&error.code==='UPSTREAM_TIMEOUT'?'COMMAND_TIMEOUT':'COMMAND_RESULT_UNKNOWN');}
 const parsed=replySchema.safeParse(response.data);
 if(parsed.success){
  onReply?.(parsed.data);
  if(parsed.data.error)throw new Failure(parsed.data.error);
  if(response.status===200&&parsed.data.signedCommandAttempted&&parsed.data.response)return parsed.data;
 }
 if(response.status===401||response.status===403)throw new Failure('PROXY_AUTH_FAILED');
 if(response.status===404||response.status===405)throw new Failure('PROXY_COMMAND_UNSUPPORTED');
 throw new Failure('COMMAND_RESULT_UNKNOWN');
}
