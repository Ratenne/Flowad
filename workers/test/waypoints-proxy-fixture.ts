import {bytes,from64,url64} from '../src/utils';
import {json} from './helpers';

export const proxyOrigin='https://waypoints-proxy.test';
export const proxyFlags={
 TESLA_WAYPOINTS_PROXY_ENABLED:'true',
 TESLA_WAYPOINTS_PROXY_URL:proxyOrigin,
 TESLA_WAYPOINTS_PROXY_AUTH_SECRET:'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
};
export async function proxyCapability(init?:RequestInit,overrides:Record<string,string>={}){
 const nonce=new Headers(init?.headers).get('X-Flowad-Nonce');
 const response={protocol:'flowad-waypoints-v1',instance:'A'.repeat(43),build:'flowad-vcp-1',
  sdkCommit:'281b3a70caaef258e2f7dfe0136a2a192b8cb017',command:'navigation_waypoints_request',keyStatus:'READY',...overrides};
 const {instance,build,sdkCommit,command,keyStatus}=response;
 const evidence=[overrides.matrix?'capability-v3':overrides.environment?'capability-v2':'capability-v1',nonce,instance,build,sdkCommit,command,keyStatus,
  ...(overrides.environment?[overrides.environment,overrides.keyFingerprint??'']:[]),...(overrides.matrix?[overrides.matrix]:[])].join('\n');
 const key=await crypto.subtle.importKey('raw',from64(proxyFlags.TESLA_WAYPOINTS_PROXY_AUTH_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return json({...response,signature:url64(await crypto.subtle.sign('HMAC',key,bytes(evidence)))});
}
