import {z} from 'zod';
import {type WireFormat,wireFormat} from './waypoints-formats';
import type {Env} from './types';
import {bytes,Failure,from64,hash,httpJson,httpsBase,nonce,now,url64} from './utils';

export const signedWaypointsTransport='SIGNED_WAYPOINTS_PROXY';
export const proxyImplementationSchema=z.enum(['FLOWAD_CUSTOM','TESLA_HTTP_REFERENCE','TESLA_PYTHON_REFERENCE']);
export type ProxyImplementation=z.infer<typeof proxyImplementationSchema>;
export const pythonProfile=z.enum(['1.24.0','1.25.0']);
export type PythonProfile=z.infer<typeof pythonProfile>;
const protocols={'1.24.0':'6.3.0','1.25.0':'6.3.2'} as const;
const prefix=(implementation:ProxyImplementation,format:WireFormat,profile?:PythonProfile)=>
 (implementation==='TESLA_PYTHON_REFERENCE'?'/python/'+(profile??'1.24.0'):implementation==='TESLA_HTTP_REFERENCE'?'/reference':'')+
 (format==='PLACE_ID'?'':'/trial/'+format.toLowerCase());
const approvedBuild=(implementation:ProxyImplementation,format:WireFormat,profile:PythonProfile,build:string,identity:string)=>{
 if(implementation==='TESLA_PYTHON_REFERENCE')return build==='flowad-python-1'&&identity===pythonIdentity(profile);
 if(identity!==sdkCommit)return false;
 if(format!=='PLACE_ID')return build===(implementation==='TESLA_HTTP_REFERENCE'?'flowad-vcp-reference-format-1':'flowad-vcp-custom-format-1');
 return implementation==='TESLA_HTTP_REFERENCE'?build==='flowad-vcp-reference-1':['flowad-vcp-1','flowad-vcp-2'].includes(build);
};
const pythonIdentity=(profile:PythonProfile)=>['tesla-fleet-api',profile,protocols[profile],'7.36.2'].join('@');
const sdkCommit='281b3a70caaef258e2f7dfe0136a2a192b8cb017',command='navigation_waypoints_request';
const opaque=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const capabilitySchema=z.object({
 protocol:z.literal('flowad-waypoints-v1'),instance:opaque,build:z.string().max(80),sdkCommit:z.string().max(64),
 command:z.string().max(80),keyStatus:z.enum(['READY','PROXY_KEY_MISSING','PROXY_KEY_INVALID','PROXY_KEY_MISMATCH']),signature:opaque
});
export type ProxyState={proxySupport:string;proxyBuild?:string;sdkCommit?:string;sdkVersion?:PythonProfile;protocolVersion?:string;protobufVersion?:string};
type ReadyProxy=ProxyState&{instance:string;origin:string;key:CryptoKey;implementation:ProxyImplementation;routePrefix:string;format:WireFormat};
const errorCodes=['PROXY_AUTH_FAILED','PROXY_REPLAY','PROXY_RATE_LIMIT','PROXY_INVALID_REQUEST','PROXY_COMMAND_UNSUPPORTED',
 'PROXY_KEY_MISSING','PROXY_KEY_INVALID','PROXY_KEY_MISMATCH','VIRTUAL_KEY_REQUIRED','COMMAND_PROTOCOL_REQUIRED',
 'COMMAND_RESULT_UNKNOWN','COMMAND_TIMEOUT','COMMAND_REJECTED','REAUTH_REQUIRED','PERMISSION_DENIED','PAYMENT_REQUIRED','INCORRECT_REGION','TESLA_RATE_LIMIT'] as const;
const stage=z.enum(['PROXY','VCP_SESSION','TESLA_COMMAND']);
const count=z.number().int().min(0).max(100_000_000);
const enumCode=z.number().int().min(-2147483648).max(2147483647);
const domain=z.enum(['DOMAIN_INFOTAINMENT','DOMAIN_VEHICLE_SECURITY']);
const enumLabel=z.string().max(90).regex(/^(?:(?:DOMAIN|MESSAGEFAULT_ERROR|OPERATIONSTATUS)_[A-Z0-9_]+|-?[0-9]{1,10})$/);
const vcpSchema=z.object({
 proxyImplementation:proxyImplementationSchema,sdkCommit:z.literal(sdkCommit).nullable(),sdkName:z.enum(['vehicle-command','tesla-fleet-api']).optional(),
 sdkVersion:pythonProfile.optional(),protocolVersion:z.enum(['6.3.0','6.3.2']).optional(),protobufVersion:z.literal('7.36.2').optional(),
 waypointsFormat:wireFormat.optional(),commandFieldNumber:z.literal(90).optional(),commandDomain:domain.optional(),
 requestAuthMethod:z.literal('HMAC').optional(),requestFlags:count.optional(),encryptResponseRequested:z.boolean().optional(),
 tripPlanOptionsPresent:z.boolean().optional(),commandPayloadBytes:count.optional(),
 commandPayloadSha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),
 failureStage:stage.optional(),sessionEstablished:z.boolean().nullable(),sessionDomains:z.array(domain).max(2),
 authMethod:z.literal('HMAC'),sessionRequestCount:count,sessionRequestDomains:z.array(domain).max(2),
 signedActionRequestCount:z.number().int().min(0).max(1),teslaHttpStatus:z.number().int().min(100).max(599).nullable(),
 routableMessageBytes:count.nullable().optional(),responseReceived:z.boolean().nullable(),responseDomain:enumLabel.optional(),responseCorrelationMatched:z.boolean().nullable(),
 responsePayloadBytes:count.nullable(),decodedPayloadBytes:count.nullable(),responseAuthenticated:z.boolean().nullable(),
 responseEncrypted:z.boolean().nullable(),responseDecoded:z.boolean().nullable(),routableMessageStatusPresent:z.boolean().nullable(),
 routableMessageFault:enumLabel.optional(),routableMessageFaultCode:enumCode.nullable(),
 routableMessageOperationStatus:enumLabel.optional(),actionStatusPresent:z.boolean().nullable(),
 operationStatusFieldPresent:z.boolean().nullable(),operationStatus:enumLabel.optional(),operationStatusCode:enumCode.nullable(),
 resultReason:z.literal('REDACTED').optional(),unknownFieldCount:count.nullable(),
 unknownFieldNumbers:z.array(z.number().int().min(1).max(536_870_911)).max(128),unknownFieldBytes:count.nullable(),
 sdkReturnedError:z.boolean().nullable(),sdkErrorType:z.enum(['DEADLINE_EXCEEDED','KEY_NOT_PAIRED','NOMINAL','ROUTABLE_MESSAGE','COMMAND']).optional(),sdkErrorCode:z.enum(errorCodes).optional(),
 successDecision:z.enum(['EXPLICIT_ACTION_OK','ACTION_STATUS_DEFAULT_OK','EXPLICIT_ACTION_ERROR','UNKNOWN_ACTION_STATUS',
  'SDK_SUCCESS_WITHOUT_ACTION_STATUS','EMPTY_RESPONSE_PAYLOAD','RESPONSE_DECODE_FAILED','RESPONSE_AUTH_FAILED',
  'RESPONSE_REPLAY_REJECTED','ROUTABLE_MESSAGE_ERROR','RESPONSE_DIAGNOSTICS_UNAVAILABLE','FLEET_RESPONSE_DECODE_FAILED','EMPTY_ROUTABLE_RESPONSE']),
 vehicleExecutionConfirmed:z.literal(false)
});
export type VCPDiagnostics=z.infer<typeof vcpSchema>;
const replySchema=z.object({error:z.enum(errorCodes).optional(),
 failureStage:stage.optional(),
 teslaHttpStatus:z.number().int().min(100).max(599).optional(),signedCommandAttempted:z.boolean(),
 response:z.object({result:z.boolean()}).optional(),vcpDiagnostics:z.unknown().optional()});
export type WaypointsProxyReply=Omit<z.infer<typeof replySchema>,'vcpDiagnostics'>&{vcpDiagnostics?:VCPDiagnostics};
export function proxyConfigurationIssue(env:Env,implementation:ProxyImplementation='FLOWAD_CUSTOM',format:WireFormat='PLACE_ID'){
 if(format!=='PLACE_ID'&&implementation==='TESLA_PYTHON_REFERENCE')return 'PYTHON_PLACE_ID_ONLY';
 if(format!=='PLACE_ID'&&env.TESLA_WAYPOINTS_FORMATS_ENABLED!=='true')return 'WAYPOINTS_FORMATS_DISABLED';
 if(implementation==='TESLA_PYTHON_REFERENCE'&&env.TESLA_WAYPOINTS_PYTHON_ENABLED!=='true')return 'REFERENCE_PROXY_DISABLED';
 if(implementation==='TESLA_HTTP_REFERENCE'&&env.TESLA_WAYPOINTS_REFERENCE_ENABLED!=='true')return 'REFERENCE_PROXY_DISABLED';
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
export async function probeWaypointsProxy(env:Env,implementation:ProxyImplementation='FLOWAD_CUSTOM',format:WireFormat='PLACE_ID',profile:PythonProfile='1.24.0'):Promise<ReadyProxy>{
 const invalid=proxyConfigurationIssue(env,implementation,format);
 if(invalid)throw new Failure(invalid,503);
 const origin=httpsBase(env.TESLA_WAYPOINTS_PROXY_URL!),key=await crypto.subtle.importKey('raw',from64(env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET!),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
 const routePrefix=prefix(implementation,format,profile),path=routePrefix+'/capabilities',requestNonce=nonce();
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
 if(!approvedBuild(implementation,format,profile,c.build,c.sdkCommit))throw new Failure('PROXY_VERSION_UNVERIFIED',503);
 if(c.keyStatus!=='READY')throw new Failure(c.keyStatus,503);
 const sdk=implementation==='TESLA_PYTHON_REFERENCE'?
  {sdkVersion:profile,protocolVersion:protocols[profile],protobufVersion:'7.36.2'}:{sdkCommit:c.sdkCommit};
 return {proxySupport:'SUPPORTED',proxyBuild:c.build,...sdk,instance:c.instance,origin,key,implementation,routePrefix,format};
}
export async function waypointsProxyState(env:Env,implementation:ProxyImplementation='FLOWAD_CUSTOM',format:WireFormat='PLACE_ID',profile?:PythonProfile):Promise<ProxyState>{
 try{
  const {proxySupport,proxyBuild,sdkCommit,sdkVersion,protocolVersion,protobufVersion}=await probeWaypointsProxy(env,implementation,format,profile);
  return {proxySupport,proxyBuild,sdkCommit,sdkVersion,protocolVersion,protobufVersion};
 }catch(error){return {proxySupport:error instanceof Failure?error.code:'PROXY_UNAVAILABLE'};}
}
export async function postSignedWaypoints(proxy:ReadyProxy,vehiclePath:string,body:unknown,token:string,onReply?:(reply:WaypointsProxyReply)=>void){
 if(!/^\/api\/1\/vehicles\/[A-Za-z0-9_-]+$/.test(vehiclePath))throw new Failure('INVALID_DESTINATION');
 const path=proxy.routePrefix+vehiclePath+'/command/'+command,text=JSON.stringify(body);
 let response;
 try{response=await httpJson(proxy.origin+path,{method:'POST',headers:await signedHeaders(proxy.key,'POST',path,proxy.instance,text,'Bearer '+token,nonce()),body:text},26000,{maxBytes:6500});}
 catch(error){throw new Failure(error instanceof Failure&&error.code==='UPSTREAM_TIMEOUT'?'COMMAND_TIMEOUT':'COMMAND_RESULT_UNKNOWN');}
 const parsed=replySchema.safeParse(response.data);
 if(parsed.success){
  const diagnostics=vcpSchema.safeParse(parsed.data.vcpDiagnostics);
  const reply={...parsed.data,vcpDiagnostics:diagnostics.data?.proxyImplementation===proxy.implementation&&
   (proxy.sdkVersion?diagnostics.data.sdkVersion===proxy.sdkVersion&&diagnostics.data.protocolVersion===proxy.protocolVersion:
    diagnostics.data.sdkCommit===proxy.sdkCommit)?{...diagnostics.data,waypointsFormat:proxy.format}:undefined};
  onReply?.(reply);
  if(parsed.data.error)throw new Failure(parsed.data.error);
  if(response.status===200&&parsed.data.signedCommandAttempted&&parsed.data.response)return reply;
 }
 if(response.status===401||response.status===403)throw new Failure('PROXY_AUTH_FAILED');
 if(response.status===404||response.status===405)throw new Failure('PROXY_COMMAND_UNSUPPORTED');
 throw new Failure('COMMAND_RESULT_UNKNOWN');
}
