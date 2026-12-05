import {z} from 'zod';
import type {Env} from './types';
import {bytes,Failure,from64,hash,httpJson,httpsBase,nonce,now,url64} from './utils';

export const signedWaypointsTransport='SIGNED_WAYPOINTS_PROXY';
const build='flowad-vcp-1',sdkCommit='281b3a70caaef258e2f7dfe0136a2a192b8cb017',command='navigation_waypoints_request';
const opaque=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const capabilitySchema=z.object({
 protocol:z.literal('flowad-waypoints-v1'),instance:opaque,build:z.string().max(80),sdkCommit:z.string().max(64),
 command:z.string().max(80),keyStatus:z.enum(['READY','PROXY_KEY_MISSING','PROXY_KEY_INVALID','PROXY_KEY_MISMATCH']),signature:opaque
});
export type ProxyState={proxySupport:string;proxyBuild?:string};
type ReadyProxy=ProxyState&{instance:string;origin:string;key:CryptoKey};
const errorCodes=['PROXY_AUTH_FAILED','PROXY_REPLAY','PROXY_RATE_LIMIT','PROXY_INVALID_REQUEST','PROXY_COMMAND_UNSUPPORTED',
 'PROXY_KEY_MISSING','PROXY_KEY_INVALID','PROXY_KEY_MISMATCH','VIRTUAL_KEY_REQUIRED','COMMAND_PROTOCOL_REQUIRED',
 'COMMAND_RESULT_UNKNOWN','COMMAND_TIMEOUT','COMMAND_REJECTED','REAUTH_REQUIRED','PERMISSION_DENIED','PAYMENT_REQUIRED','INCORRECT_REGION','TESLA_RATE_LIMIT'] as const;
const replySchema=z.object({error:z.enum(errorCodes).optional(),
 failureStage:z.enum(['PROXY','VCP_SESSION','TESLA_COMMAND']).optional(),
 teslaHttpStatus:z.number().int().min(100).max(599).optional(),signedCommandAttempted:z.boolean(),
 response:z.object({result:z.boolean()}).optional()});
export type WaypointsProxyReply=z.infer<typeof replySchema>;
export function proxyConfigurationIssue(env:Env){
 if(env.TESLA_WAYPOINTS_PROXY_ENABLED!=='true'||!env.TESLA_WAYPOINTS_PROXY_URL||!env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET)return 'PROXY_NOT_CONFIGURED';
 try{
  if(new URL(httpsBase(env.TESLA_WAYPOINTS_PROXY_URL)).pathname!=='/'||
     !opaque.safeParse(env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET).success||
     from64(env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET).length!==32)return 'PROXY_NOT_CONFIGURED';
 }catch{return 'PROXY_NOT_CONFIGURED';}
}
async function signedHeaders(key:CryptoKey,method:string,path:string,instance:string,body:string,authorization:string,requestNonce:string){
 const timestamp=String(now());
 const material=['v1',method,path,timestamp,requestNonce,instance,await hash(body),await hash(authorization)].join('\n');
 const signature=url64(await crypto.subtle.sign('HMAC',key,bytes(material)));
 return {'X-Flowad-Time':timestamp,'X-Flowad-Nonce':requestNonce,'X-Flowad-Instance':instance,'X-Flowad-Signature':signature,
  ...(authorization?{Authorization:authorization,'Content-Type':'application/json'}:{})};
}
export async function probeWaypointsProxy(env:Env):Promise<ReadyProxy>{
 const invalid=proxyConfigurationIssue(env);
 if(invalid)throw new Failure(invalid,503);
 const origin=httpsBase(env.TESLA_WAYPOINTS_PROXY_URL!),key=await crypto.subtle.importKey('raw',from64(env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET!),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
 const path='/capabilities',requestNonce=nonce();
 let request;
 try{request=await httpJson(origin+path,{headers:await signedHeaders(key,'GET',path,'','','',requestNonce)},6500,{maxBytes:3000});}
 catch{throw new Failure('PROXY_UNAVAILABLE',503);}
 if(request.status===401||request.status===403)throw new Failure('PROXY_AUTH_FAILED',403);
 if(request.status===404||request.status===405)throw new Failure('PROXY_COMMAND_UNSUPPORTED',503);
 if(request.status!==200)throw new Failure('PROXY_UNAVAILABLE',503);
 const parsed=capabilitySchema.safeParse(request.data);
 if(!parsed.success)throw new Failure('PROXY_VERSION_UNVERIFIED',503);
 const c=parsed.data;
 const proof=['capability-v1',requestNonce,c.instance,c.build,c.sdkCommit,c.command,c.keyStatus].join('\n');
 if(!await crypto.subtle.verify('HMAC',key,from64(c.signature),bytes(proof)))throw new Failure('PROXY_AUTH_FAILED',403);
 if(c.command!==command)throw new Failure('PROXY_COMMAND_UNSUPPORTED',503);
 if(c.build!==build||c.sdkCommit!==sdkCommit)throw new Failure('PROXY_VERSION_UNVERIFIED',503);
 if(c.keyStatus!=='READY')throw new Failure(c.keyStatus,503);
 return {proxySupport:'SUPPORTED',proxyBuild:c.build,instance:c.instance,origin,key};
}
export async function waypointsProxyState(env:Env):Promise<ProxyState>{
 try{
  const {proxySupport,proxyBuild}=await probeWaypointsProxy(env);
  return {proxySupport,proxyBuild};
 }catch(error){return {proxySupport:error instanceof Failure?error.code:'PROXY_UNAVAILABLE'};}
}
export async function postSignedWaypoints(proxy:ReadyProxy,vehiclePath:string,body:unknown,token:string,onReply?:(reply:WaypointsProxyReply)=>void){
 if(!/^\/api\/1\/vehicles\/[A-Za-z0-9_-]+$/.test(vehiclePath))throw new Failure('INVALID_DESTINATION');
 const path=vehiclePath+'/command/'+command,text=JSON.stringify(body);
 let response;
 try{response=await httpJson(proxy.origin+path,{method:'POST',headers:await signedHeaders(proxy.key,'POST',path,proxy.instance,text,'Bearer '+token,nonce()),body:text},26000,{maxBytes:4000});}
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
