import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';

const origin='http://127.0.0.1:8787';
const endpoint=origin+'/flowad/api/tesla-simulator/';
const file=process.argv[2]??'.tesla-simulator-local/settings.env';
const code=readFileSync(file,'utf8').split('\n').find(line=>line.startsWith('TESLA_SIMULATOR_ACCESS_CODE='))?.split('=')[1];
assert.ok(code,'Generate local simulator credentials first');
async function request(path,body,cookie,requestOrigin=origin){
 const headers={...(cookie?{Cookie:cookie}:{}),...(body?{Origin:requestOrigin,'Content-Type':'application/json'}:{})};
 const response=await fetch(endpoint+path,{headers,method:body?'POST':'GET',body:body&&JSON.stringify(body),redirect:'manual',signal:AbortSignal.timeout(45000)});
 return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
}
async function checked(path,body,cookie){
 const response=await request(path,body,cookie);
 assert.equal(response.status,200,path+' '+(response.data.error??''));
 return response.data;
}
async function connect(){
 const authorization=await request('connect',{code});
 assert.equal(authorization.status,200,JSON.stringify(authorization.data));
 assert.match(authorization.cookie,/^flowad-tesla-simulator=/);
 assert.ok(!JSON.stringify(authorization.data).includes('sim-access-'));
 return authorization.cookie;
}
function step(path,expected,cookie,body){return request(path,body,cookie).then(result=>assert.equal(result.status,expected,result.data.error));}
let ready;
for(let retry=0;retry<30;retry++){
 try{ready=await checked('status');break;}catch(error){if(retry===29)throw error;await new Promise(resolve=>setTimeout(resolve,1000));}
}
assert.equal(ready.environment,'SIMULATOR');
assert.deepEqual(ready.implementations,{custom:true,'tesla-http':true,maps2tesla:true});
for(const path of ['/flowad/tesla-simulator/','/flowad/tesla-simulator/simulator.js','/flowad/tesla-simulator/simulator.css']){
 const asset=await fetch(origin+path);
 assert.equal(asset.status,200,path);
 assert.match(await asset.text(),/Simulator|simulator|--floor/);
}
await step('connect',403,undefined,{code:'invalid-test-code'});
await step('vehicles',401,'__Host-flowad=live-cookie');
assert.equal((await request('connect',{code},undefined,'https://example.invalid')).status,403);

const first=await connect();
const {response:vehicles}=await checked('vehicles',undefined,first);
assert.equal(vehicles.length,2);
const vin=vehicles[0].vin,vinY=vehicles[1].vin;
const place=value=>({kind:'place',value});
const points=['FlowadFixturePalace','FlowadFixtureNamsan'].map(place);
const command={vin,implementation:'custom',points};
const body={...command,requestId:randomUUID()};
const send=(cookie,extra={})=>checked('send',{...command,requestId:randomUUID(),...extra},cookie);
const controls=(cookie,extra)=>checked('controls',{vin,...extra},cookie);
const read=cookie=>checked('vehicle?vin='+vin,undefined,cookie);
assert.equal((await checked('preview',command,first)).request.waypoints,'refId:FlowadFixturePalace,refId:FlowadFixtureNamsan');
await step('send',400,first,{...body,vin:'5YJ3E1EA7KF000000'});
await step('send',400,first,{...body,environment:'LIVE'});
await step('send',400,first,{...body,planId:'live-plan',token:'live-token'});
const initial=await checked('send',body,first);
assert.equal(initial.run.status,'ACCEPTED',JSON.stringify(initial.run));
assert.equal(initial.run.vehicle.trace.hmacVerified,true);
assert.equal(initial.run.vehicle.trace.attempts,1);
const duplicate=await checked('send',body,first);
assert.equal(duplicate.reused,true);
assert.equal(duplicate.run.commandId,initial.run.commandId);
await step('send',409,first,{...body,points:[...points].reverse()});
const repeated=await send(first);
assert.notEqual(repeated.run.planId,initial.run.planId);
assert.notEqual(repeated.run.commandId,initial.run.commandId);
assert.equal(repeated.run.vehicle.commandCount,2);
const reversed=[...points].reverse();
for(const implementation of Object.keys(ready.implementations)){
 const {run}=await send(first,{implementation,points:reversed});
 assert.equal(run.status,'ACCEPTED',JSON.stringify(run));
 assert.equal(run.vehicle.trace.hmacVerified,true);
 assert.equal(run.vehicle.trace.protobuf,'NavigationWaypointsRequest');
 assert.ok(run.vehicle.trace.handshakes>=1);
 assert.equal(run.vehicle.trace.attempts,1);
 assert.deepEqual(run.vehicle.waypoints,reversed.map(({value})=>'refId:'+value));
 assert.equal(run.vehicle.destination,'refId:FlowadFixturePalace');
 console.log(implementation,JSON.stringify({handshakes:run.vehicle.trace.handshakes,attempts:run.vehicle.trace.attempts,
  protobuf:run.vehicle.trace.protobuf,hmac:run.vehicle.trace.hmacVerified,elapsedMs:run.stages.response.elapsedMs}));
 const max=Array.from({length:16},(_,index)=>place('FlowadFixture'+String(index).padStart(2,'0')));
 for(const list of [[points[0]],max]){
  const {run:edge}=await send(first,{implementation,points:list});
  assert.equal(edge.status,'ACCEPTED',JSON.stringify(edge));
  assert.deepEqual(edge.vehicle.waypoints,list.map(p=>'refId:'+p.value));
 }
 assert.equal(run.proxy.vcpDiagnostics.authMethod,'HMAC');
 assert.equal(run.proxy.vcpDiagnostics.signedActions,1);
 assert.ok(run.proxy.vcpDiagnostics.responseBytes>0);
 const cases=[
  [['37.5,127.0','37.51,127.05'],'coordinates','37.5,127.0,37.51,127.05'],
  [['서울특별시 중구 세종대로 110','서울특별시 종로구 사직로 161'],'address','서울특별시 중구 세종대로 110,서울특별시 종로구 사직로 161'],
  [['  opaque|direct,fixture  '],'raw','  opaque|direct,fixture  ']
 ];
 for(const [values,kind,wire] of cases){
  const direct=values.map(value=>({kind,value}));
  if(implementation==='maps2tesla'){
   const unsupported=await request('preview',{...command,implementation,points:direct},first);
   assert.equal(unsupported.data.error,'UNSUPPORTED_INPUT');
  }else{
   const {run:result}=await send(first,{implementation,points:direct});
   assert.equal(result.status,'ACCEPTED',JSON.stringify(result));
   assert.equal(result.vehicle.navigationWire,wire);
   if(kind==='coordinates')assert.deepEqual(result.vehicle.waypoints,values);
   assert.equal(result.proxy.vcpDiagnostics.signedActions,1);
  }
 }
 const mixed=await request('preview',{...command,implementation,points:[points[0],{kind:'raw',value:'example'}]},first);
 assert.equal(mixed.data.error,'UNSUPPORTED_INPUT');
}
const older=(await send(first,{implementation:'maps2tesla',pythonProfile:'1.24.0'})).run;
assert.equal(older.status,'ACCEPTED',JSON.stringify(older));
assert.equal(older.pythonProfile,'1.24.0');
assert.equal(older.proxy.vcpDiagnostics.authMethod,'HMAC');
await step('preview',400,first,{...command,points:[]});
await step('preview',400,first,{...command,points:Array(17).fill(points[0])});
assert.equal((await send(first,{transport:'rest'})).run.status,'COMMAND_PROTOCOL_REQUIRED');
const rest=await send(first,{vin:vinY,transport:'rest'});
assert.equal(rest.run.status,'ACCEPTED');
assert.equal(rest.run.vehicle.trace.hmacVerified,false);

const second=await connect();
assert.equal((await read(second)).vehicle.commandCount,0);
assert.equal((await checked('history',undefined,second)).history.length,0);
for(const [state,expected] of [['offline','VEHICLE_OFFLINE'],['asleep','VEHICLE_ASLEEP']]){
 await controls(second,{state});
 assert.equal((await send(second)).run.status,expected);
}
await controls(second,{state:'online'});
for(const [proxyFault,expected] of [
 ['bad-proxy-hmac','PROXY_AUTH_FAILED'],['proxy-replay','PROXY_REPLAY'],['sdk-version','PROXY_VERSION_UNVERIFIED'],['environment','PROXY_ENVIRONMENT_MISMATCH']
]){
 assert.equal((await send(second,{proxyFault})).run.status,expected);
}
for(const [scenario,expected,fault] of [
 ['403','PERMISSION_DENIED'],['429','TESLA_RATE_LIMIT'],['500','COMMAND_RESULT_UNKNOWN'],['503','COMMAND_REJECTED'],
 ['bad-vcp-hmac','COMMAND_RESULT_UNKNOWN','MESSAGEFAULT_ERROR_INVALID_SIGNATURE'],['bad-protobuf','COMMAND_REJECTED','MESSAGEFAULT_ERROR_INVALID_COMMAND']
]){
 await controls(second,{scenario});
 const {run}=await send(second);
 assert.equal(run.status,expected,JSON.stringify(run));
 assert.equal(run.vehicle.commandCount,0);
 if(fault)assert.equal(run.vehicle.trace.error,fault);
}
await controls(second,{scenario:'normal',paired:false});
assert.equal((await send(second)).run.status,'VIRTUAL_KEY_REQUIRED');
await controls(second,{paired:true});
const timeoutSession=await connect();
await controls(timeoutSession,{scenario:'timeout'});
const timeout=await send(timeoutSession);
assert.equal(timeout.run.status,'COMMAND_TIMEOUT',JSON.stringify(timeout.run));
assert.equal(timeout.run.vehicle.commandCount,0);
await controls(timeoutSession,{scenario:'lost-response'});
const lostBody={...command,requestId:randomUUID()};
const lost=(await checked('send',lostBody,timeoutSession)).run;
assert.ok(['COMMAND_RESULT_UNKNOWN','COMMAND_TIMEOUT'].includes(lost.status),JSON.stringify(lost));
assert.equal(lost.vehicle.commandCount,1);
assert.equal((await checked('send',lostBody,timeoutSession)).reused,true);
assert.equal((await read(timeoutSession)).vehicle.commandCount,1);
await controls(timeoutSession,{reset:true});
assert.equal((await checked('history',undefined,timeoutSession)).history.length,0);
assert.equal((await checked('send',lostBody,timeoutSession)).reused,true);
assert.equal((await read(timeoutSession)).vehicle.commandCount,0);

const tokenSession=timeoutSession;
for(const scenario of ['token-expired','refresh-transient']){
 await controls(tokenSession,{scenario});
 const {run}=await send(tokenSession);
 assert.equal(run.status,'ACCEPTED',JSON.stringify(run));
}
await controls(tokenSession,{scenario:'401'});
const expired=await send(tokenSession);
assert.equal(expired.run.status,'REAUTH_REQUIRED');
const rejectedSession=await connect();
await controls(rejectedSession,{scenario:'refresh-rejected'});
assert.equal((await send(rejectedSession)).run.status,'REAUTH_REQUIRED');
console.log('PASS: assets, virtual authorization, three signed SDK paths, REST, order and limits, isolation, repeat, refresh and fault scenarios');
