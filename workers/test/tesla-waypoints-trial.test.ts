import {expect,it,vi} from 'vitest';
import {authenticated,call,config,external,json} from './helpers';
import {Sessions} from '../src/repository';
import type {Env,Session} from '../src/types';
import {now} from '../src/utils';
import {proxyCapability,proxyFlags,proxyOrigin} from './waypoints-proxy-fixture';

const route='navigation/waypoints-trial/';
const accessCode='test-only-waypoints-access-code-not-a-secret';
const flags:Partial<Env>={...proxyFlags,TESLA_CLIENT_ID:'fake-id',TESLA_CLIENT_SECRET:'fake-secret',
 TESLA_REDIRECT_URI:'https://flowad.test/api/tesla/callback',TESLA_WAYPOINTS_TRIAL_ENABLED:'true',
 TESLA_WAYPOINTS_TRIAL_ACCESS_CODE:accessCode,TESLA_MULTI_STOP_MODE:'enabled',TESLA_MULTI_STOP_SEND_ENABLED:'true',
 GOOGLE_PLACES_KEY:'test-key',ROAD_ROUTING_URL:'https://roads.test',GOOGLE_PLACE_MAPPING_ENABLED:'false'};
const ids=['mock_place_id_aaa','mock_place_id_bbb','mock_place_id_ccc'];
const coord={latitude:37.5,longitude:127.1};
const place=(id:string)=>({id,displayName:{text:'공개 장소 '+id.at(-1)},formattedAddress:'공개 주소',
 types:[id===ids[1]?'street_address':'tourist_attraction'],location:coord});
const road=()=>json({code:'Ok',waypoints:[{location:[coord.longitude,coord.latitude],distance:0}]});
const online=()=>json({response:{state:'online'}});
const accepted=()=>json({signedCommandAttempted:true,teslaHttpStatus:200,response:{result:true}});
function setupUpstream(command:()=>Response|Promise<Response>=accepted){
 return external((url,init)=>{
  if(url===proxyOrigin+'/capabilities')return proxyCapability(init);
  if(url.includes('/command/'))return command();
  if(url.includes('/nearest/'))return road();
  if(url.includes('/places:searchText'))return json({places:ids.map(place)});
  if(url.includes('/v1/places/')){
   const id=new URL(url).pathname.split('/').at(-1)!;
   return ids.includes(id)?json(place(id)):json({},404);
  }
  if(url.includes('/vehicles/'))return online();
  throw Error('unexpected upstream');
 });
}
async function session(overrides:Partial<Env>={},data:Partial<Session>={}){
 const a=await authenticated({vehicleNames:{car:'시험 차량'},...data},config({...flags,...overrides}));
 return {...a,trial:async(action:string,input:Record<string,unknown>={})=>await(await a.post(route+action,{accessCode,...input})).json()};
}
async function prepared(overrides:Partial<Env>={},data:Partial<Session>={}){
 const a=await session(overrides,data);
 for(const placeId of ids)expect(await a.trial('verify',{placeId})).toMatchObject({place:{placeIdValidation:'VERIFIED'}});
 const p=await a.trial('dry-run',{placeIds:[...ids].reverse()}) as {planId:string;dryRun:{approval:string}};
 const approval={planId:p.planId,approval:p.dryRun.approval,parked:true,acceptRouteReplacement:true};
 return {...a,p,approval,send:()=>a.trial('send',approval)};
}
const commandCalls=(fn:ReturnType<typeof setupUpstream>)=>fn.mock.calls.filter(([url])=>String(url).includes('/command/'));

it('retires every GPS test route and keeps the new routes gated by HTTPS, CSRF, permissions and tester access',async()=>{
 const fn=setupUpstream(),a=await session({TESLA_GPS_TRIAL_ENABLED:'true'});
 for(const action of ['status','prepare','send','report','stop','reset'])
  expect((await a.post('navigation/gps-trial/'+action,{})).status).toBe(404);
 const off=await session({TESLA_WAYPOINTS_TRIAL_ENABLED:'false'});
 expect(await off.trial('status')).toEqual({error:'WAYPOINTS_TRIAL_DISABLED'});
 const denied=await session({},{commands:false});
 expect(await denied.trial('status')).toEqual({error:'COMMAND_PERMISSION_REQUIRED'});
 expect(await a.trial('status',{accessCode:'wrong'})).toEqual({error:'WAYPOINTS_TRIAL_ACCESS_DENIED'});
 expect((await call('/api/tesla/'+route+'status',{accessCode},{env:a.env,headers:{Cookie:a.headers.Cookie}})).status).toBe(403);
 expect((await call('/api/tesla/'+route+'status',{accessCode},{env:a.env,headers:a.headers,url:'http://flowad.test'})).status).toBe(403);
 expect(fn).not.toHaveBeenCalled();
});

it('validates Google identities, reuses Text Search results without road evidence, and blocks missing or duplicate IDs',async()=>{
 const fn=setupUpstream(),a=await session();
 expect(await a.trial('verify',{placeId:'bad,refId:injection'})).toEqual({error:'INVALID_REQUEST'});
 expect(fn).not.toHaveBeenCalled();
 expect(await a.trial('verify',{placeId:'mock_id_missing'})).toEqual({error:'GOOGLE_PLACE_NOT_FOUND'});
 expect(await a.trial('dry-run',{placeIds:[ids[0],ids[0]]})).toEqual({error:'INVALID_REQUEST'});
 expect(await a.trial('search',{query:'공개 장소'})).toMatchObject({places:[{id:ids[0]},{id:ids[1],types:['street_address']},{id:ids[2]}]});
 expect(await a.trial('dry-run',{placeIds:[ids[0],'mock_id_missing']})).toMatchObject({status:'DRY_RUN_BLOCKED',verifiedCount:1,canSend:false});
 for(let i=0;i<2;i++)expect(await a.trial('verify',{placeId:ids[1]})).toMatchObject({place:{id:ids[1],
  placeIdValidation:'VERIFIED',roadAccessStatus:'NOT_VERIFIED'}});
 expect(fn.mock.calls.map(([url])=>String(url))).toEqual([
  expect.stringContaining('/places/mock_id_missing'),expect.stringContaining('/places:searchText')
 ]);
 const status=await a.trial('status') as {savedPlaces:unknown[]};
 expect(status.savedPlaces).toEqual(expect.arrayContaining([
  expect.objectContaining({id:ids[1],placeIdValidation:'VERIFIED',roadAccessStatus:'NOT_VERIFIED'})
 ]));
 expect(status.savedPlaces[0]).not.toHaveProperty('address');
 expect(status.savedPlaces[0]).not.toHaveProperty('name');
});

it('previews one ordered command with zero Tesla calls, requires approval, then sends exactly that command once',async()=>{
 const fn=setupUpstream(),a=await prepared();
 const body={waypoints:[...ids].reverse().map(id=>'refId:'+id).join(',')};
 expect(a.p).toMatchObject({vehicleName:'시험 차량',apiStatus:'NOT_SENT',attemptedCommands:0,verifiedCount:3,dryRun:{status:'DRY_RUN_VALIDATED',body,plannedCommandCount:1}});
 expect(fn.mock.calls.every(([url])=>!String(url).includes('/vehicles/'))).toBe(true);
 expect(await a.trial('send',{...a.approval,approval:'wrong'})).toMatchObject({error:'WAYPOINTS_TRIAL_APPROVAL_REQUIRED'});
 expect(await a.trial('send',{...a.approval,parked:false})).toMatchObject({error:'INVALID_REQUEST'});
 expect(commandCalls(fn)).toHaveLength(0);
 expect(await a.send()).toMatchObject({apiStatus:'ACCEPTED',attemptedCommands:1,diagnostics:{httpStatus:200,result:true},vehicleConfirmation:'VEHICLE_NOT_CONFIRMED'});
 expect(await a.send()).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(commandCalls(fn)).toEqual([[expect.stringMatching(/\/vehicles\/TEST-VIN\/command\/navigation_waypoints_request$/),
  expect.objectContaining({method:'POST',body:JSON.stringify(body),redirect:'manual'})]]);
 expect(await a.trial('reset',{planId:a.p.planId,reviewed:false})).toEqual({error:'WAYPOINTS_TRIAL_REVIEW_REQUIRED'});
 const observation={scenario:'ADDRESS',behaviors:['START_REQUIRED','ROUTE_REPLACED'],observedCount:3,
  observedOrder:'C, B, A',startActions:1,addActions:0,totalActions:1,softwareVersion:'test',memo:'메모'};
 expect(await a.trial('report',{planId:a.p.planId,observation})).toMatchObject({apiStatus:'ACCEPTED',vehicleConfirmation:'USER_REPORTED',observation,pending:false});
 expect(await a.trial('reset',{planId:a.p.planId,reviewed:false})).toMatchObject({plan:null,
  attempts:[{planId:a.p.planId,apiStatus:'ACCEPTED'}]});
 expect(commandCalls(fn)).toHaveLength(1);
});

it.each([
 ['PROXY_NOT_CONFIGURED',undefined],
 ['PROXY_UNAVAILABLE',()=>json({},503)],
 ['PROXY_AUTH_FAILED',()=>json({},403)],
 ['PROXY_COMMAND_UNSUPPORTED',()=>json({},404)],
 ['PROXY_VERSION_UNVERIFIED',(init?:RequestInit)=>proxyCapability(init,{build:'unapproved-build'})],
 ['PROXY_KEY_MISSING',(init?:RequestInit)=>proxyCapability(init,{keyStatus:'PROXY_KEY_MISSING'})]
] as const)('blocks approved sends with %s and keeps the verified itinerary',async(code,reply)=>{
 const fn=external((url,init)=>{
  if(url===proxyOrigin+'/capabilities'&&reply)return reply(init);
  if(url.includes('/v1/places/'))return json(place(new URL(url).pathname.split('/').at(-1)!));
  throw Error('unexpected upstream');
 });
 const a=await prepared(reply?{}:{TESLA_WAYPOINTS_PROXY_ENABLED:undefined});
 expect(a.p).toMatchObject({canSend:false,verifiedCount:3,commandCount:1,schemaValidated:true,
  attemptedCommands:0,transport:'SIGNED_WAYPOINTS_PROXY',proxySupport:code,blockers:[code]});
 expect(await a.send()).toEqual({error:code});
 expect(commandCalls(fn)).toHaveLength(0);
});

it('blocks parallel sends with the D1 lease and checks the attempt before calling Tesla',async()=>{
 let enter!:()=>void,release!:()=>void;
 const entered=new Promise<void>(resolve=>{enter=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});
 const fn=setupUpstream(async()=>{enter();await wait;return accepted();});
 const a=await prepared(),first=a.send();
 try{await entered;expect(await a.send()).toEqual({error:'SESSION_BUSY'});}finally{release();}
 expect(await first).toMatchObject({apiStatus:'ACCEPTED'});
 expect(await a.send()).toEqual({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(commandCalls(fn)).toHaveLength(1);
});

it.each(['expired','changed','dry-only'])('blocks sending an %s plan without accessing Tesla',async kind=>{
 const fn=setupUpstream(),a=await prepared(kind==='dry-only'?{TESLA_MULTI_STOP_SEND_ENABLED:'false'}:{},{vehicles:{car:'TEST-VIN',other:'OTHER-VIN'}});
 if(kind==='changed')expect((await a.post('select',{id:'other'})).status).toBe(204);
 if(kind==='expired'){
  const lease=await new Sessions(a.env).open(a.id);lease.data.plan!.expires=now()-1;await lease.save(true);
 }
 expect(await a.send()).toEqual({error:kind==='dry-only'?'MULTI_STOP_SEND_DISABLED':'PLAN_EXPIRED'});
 expect(fn.mock.calls.every(([url])=>!String(url).includes('/vehicles/'))).toBe(true);
});

it.each([
 ['reject',()=>json({signedCommandAttempted:true,teslaHttpStatus:200,response:{result:false,reason:'private TEST-VIN'}}),'REJECTED','COMMAND_REJECTED',200,null],
 ['protocol',()=>json({signedCommandAttempted:true,teslaHttpStatus:403,error:'COMMAND_PROTOCOL_REQUIRED'},403),'API_ERROR','COMMAND_PROTOCOL_REQUIRED',403,'COMMAND_PROTOCOL_REQUIRED'],
 ['permission',()=>json({signedCommandAttempted:false,teslaHttpStatus:403,error:'PERMISSION_DENIED'},403),'API_ERROR','PERMISSION_DENIED',403,'PERMISSION_DENIED'],
 ['virtual key',()=>json({signedCommandAttempted:false,error:'VIRTUAL_KEY_REQUIRED',failureStage:'VCP_SESSION'},403),'API_ERROR','VIRTUAL_KEY_REQUIRED',null,'VIRTUAL_KEY_REQUIRED'],
 ['proxy authentication',()=>json({signedCommandAttempted:false,error:'PROXY_AUTH_FAILED'},403),'API_ERROR','PROXY_AUTH_FAILED',null,'PROXY_AUTH_FAILED'],
 ['upstream 503',()=>json({signedCommandAttempted:true,teslaHttpStatus:503,error:'COMMAND_RESULT_UNKNOWN'},503),'RESULT_UNKNOWN','COMMAND_RESULT_UNKNOWN',503,'COMMAND_RESULT_UNKNOWN'],
 ['ambiguous 200',()=>json({signedCommandAttempted:true,teslaHttpStatus:200}),'RESULT_UNKNOWN','COMMAND_RESULT_UNKNOWN',200,null],
 ['network',()=>{throw Error('TEST-VIN');},'RESULT_UNKNOWN','COMMAND_RESULT_UNKNOWN',null,null]
] as const)('records %s, sanitizes diagnostics, and never falls back',async (_case,reply,apiStatus,error,httpStatus,reason)=>{
 const fn=setupUpstream(reply),a=await prepared({SAFE_UPSTREAM_DIAGNOSTICS:'true',TESLA_COMMAND_PROXY_URL:'https://proxy.test'});
 const log=vi.spyOn(console,'info').mockImplementation(()=>undefined);
 try{
  expect(await a.send()).toMatchObject({apiStatus,error,diagnostics:{httpStatus,reason,elapsedMs:expect.any(Number)},attemptedCommands:1});
  expect(await a.send()).toEqual({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
  expect(commandCalls(fn)).toHaveLength(1);
  expect(commandCalls(fn)[0][0]).toBe(proxyOrigin+'/api/1/vehicles/TEST-VIN/command/navigation_waypoints_request');
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/TEST-VIN|mock_place_id|test-access|공개 주소/);
 }finally{log.mockRestore();}
});

const realPlaces=[
 {id:'ChIJ-YkwTeuifDURjYmxWXJ0g9w',displayName:{text:'세종문화회관'},location:{latitude:37.5725254,longitude:126.9756429}},
 {id:'ChIJ8xRYr29FezUR3AtFqx2pIlw',displayName:{text:'동대문디자인플라자'},location:{latitude:37.5665256,longitude:127.0092236}},
 {id:'mock_third_place_id',displayName:{text:'시험 장소'},location:{latitude:37.51,longitude:127.1}}
];
const realIds=realPlaces.slice(0,2).map(p=>p.id);
const snaps=[
 {location:[126.975622,37.572986],distance:51.199293402},
 {location:[127.008466,37.566882],distance:77.747985386}
];
const routed=()=>json({code:'Ok',waypoints:snaps,routes:[{legs:[{distance:4467.8,duration:383.4}]}]});
function routeFixture(routeResponse:(url:string)=>Response,nearestResponse=()=>json({detail:'Not Found'},404)){
 return external((url,init)=>{
  if(url===proxyOrigin+'/capabilities')return proxyCapability(init);
  if(url.includes('/v1/places/'))return json(realPlaces.find(p=>p.id===new URL(url).pathname.split('/').at(-1)));
  if(url.includes('/nearest/'))return nearestResponse();
  if(url.includes('/route/'))return routeResponse(url);
  if(url.includes('/command/'))return accepted();
  if(url.includes('/vehicles/'))return online();
  throw Error('unexpected upstream');
 });
}
async function verifyIds(a:Awaited<ReturnType<typeof session>>,ids=realIds){
 for(const placeId of ids)expect(await a.trial('verify',{placeId})).toMatchObject({place:{id:placeId,placeIdValidation:'VERIFIED'}});
}

it('produces the exact two-place Dry Run without calling either production road endpoint',async()=>{
 const fn=routeFixture(()=>{throw Error('unexpected route');},()=>{throw Error('unexpected nearest');});
 const a=await session();await verifyIds(a);
 const dry=await a.trial('dry-run',{placeIds:realIds});
 expect(dry).toMatchObject({strategy:'WAYPOINTS',command:'navigation_waypoints_request',stopCount:2,commandCount:1,
  schemaValidated:true,fulfillsSingleRequestGoal:true,canSend:true,attemptedCommands:0,
  wireRequests:[{command:'navigation_waypoints_request',body:{waypoints:'refId:ChIJ-YkwTeuifDURjYmxWXJ0g9w,refId:ChIJ8xRYr29FezUR3AtFqx2pIlw'}}]
 });
 expect(fn.mock.calls.map(([url])=>String(url))).toEqual([expect.stringContaining('/places/'),expect.stringContaining('/places/'),proxyOrigin+'/capabilities']);
 expect(commandCalls(fn)).toHaveLength(0);
});

it('retains nearest and route fallback in the optional road check',async()=>{
 const fn=routeFixture(url=>{
  expect(new URL(url).pathname).toBe('/route/v1/driving/126.9756429,37.5725254;127.0092236,37.5665256');
  expect(new URL(url).searchParams.get('radiuses')).toBe('100;100');
  return routed();
 });
 const a=await session();await verifyIds(a);
 expect(await a.trial('road-check',{placeIds:realIds})).toMatchObject({
  roadResults:realPlaces.slice(0,2).map((p,i)=>({id:p.id,location:p.location,roadAccessStatus:'VERIFIED',
   roadAccess:'OSRM_ROUTE_DRIVING_ROAD_WITHIN_100M',access:{method:'ROUTE',meters:snaps[i].distance}}))
 });
 expect(fn.mock.calls.map(([url])=>String(url))).toEqual([
  expect.stringContaining('/places/'),expect.stringContaining('/places/'),expect.stringContaining('/nearest/'),expect.stringContaining('/route/')
 ]);
 expect(commandCalls(fn)).toHaveLength(0);
});

it('reports an over-100m snap without hiding the other verified road result',async()=>{
 const fn=routeFixture(()=>json({code:'Ok',waypoints:[snaps[0],{location:[127.007,37.566882],distance:201}],routes:[{legs:[{distance:4500,duration:380}]}]}));
 const a=await session();await verifyIds(a);
 expect(await a.trial('road-check',{placeIds:realIds})).toMatchObject({
  roadResults:[{roadAccessStatus:'VERIFIED'},{roadAccess:'ROAD_ACCESS_SNAP_TOO_FAR',roadAccessStatus:'FAILED'}]});
 expect(await a.trial('dry-run',{placeIds:realIds})).toMatchObject({canSend:true,attemptedCommands:0});
 expect(commandCalls(fn)).toHaveLength(0);
});

it('keeps remaining road results verifiable after an indexed route NoSegment',async()=>{
 const fn=routeFixture(url=>new URL(url).pathname.includes('127.1,37.51')?
  json({code:'NoSegment',message:'Could not find a matching segment for coordinate 2'},400):routed());
 const a=await session(),ids=realPlaces.map(p=>p.id);await verifyIds(a,ids);
 expect(await a.trial('road-check',{placeIds:ids})).toMatchObject({
  roadResults:[{roadAccessStatus:'VERIFIED'},{roadAccessStatus:'VERIFIED'},{roadAccess:'ROAD_ACCESS_NO_SEGMENT',roadAccessStatus:'FAILED'}]});
 expect(fn.mock.calls.filter(([url])=>String(url).includes('/route/'))).toHaveLength(2);
});

it.each(['nearest outage','route outage','route missing','disconnected route'])(
 'allows the approved single command independently of the optional road result: %s',async kind=>{
 const fn=routeFixture(()=>kind==='disconnected route'?json({code:'NoRoute'},400):json({},kind==='route missing'?404:503),
  ()=>kind==='nearest outage'?json({},503):json({},404));
 const a=await session();await verifyIds(a);
 const checked=await a.trial('road-check',{placeIds:realIds});
 expect(checked).toMatchObject({roadResults:realIds.map(id=>({id,placeIdValidation:'VERIFIED',roadAccessStatus:'NOT_VERIFIED'}))});
 const callCount=fn.mock.calls.length;
 const dry=await a.trial('dry-run',{placeIds:realIds}) as {planId:string;dryRun:{approval:string}};
 expect(dry).toMatchObject({canSend:true,attemptedCommands:0});
 expect(fn.mock.calls).toHaveLength(callCount+1);
 const approval={planId:dry.planId,approval:dry.dryRun.approval,parked:true,acceptRouteReplacement:true};
 expect(await a.trial('send',{...approval,acceptRouteReplacement:false})).toEqual({error:'INVALID_REQUEST'});
 expect(commandCalls(fn)).toHaveLength(0);
 expect(await a.trial('send',approval)).toMatchObject({apiStatus:'ACCEPTED',attemptedCommands:1});
 expect(fn.mock.calls).toHaveLength(callCount+4);
 expect(commandCalls(fn)).toHaveLength(1);
});

it('retains a confirmed missing road when a later optional check sees an outage',async()=>{
 let outage=false;
 const fn=routeFixture(()=>routed(),()=>outage?json({},503):json({code:'NoSegment'},400));
 const a=await session();await verifyIds(a);
 await a.trial('road-check',{placeIds:realIds});
 outage=true;
 expect(await a.trial('road-check',{placeIds:realIds})).toMatchObject({
  roadResults:[{roadAccess:'ROAD_ACCESS_NO_SEGMENT'},{roadAccess:'ROAD_ACCESS_NO_SEGMENT'}]});
 expect(commandCalls(fn)).toHaveLength(0);
});

it('rejects approval when Google identity coordinates change after Dry Run',async()=>{
 let changed=false;
 const fn=external(url=>{
  const id=new URL(url).pathname.split('/').at(-1);
  const p=realPlaces.find(p=>p.id===id);
  return json(changed&&id===realIds[0]?{...p,location:{latitude:37.58,longitude:127}}:p);
 });
 const a=await session();await verifyIds(a);
 const dry=await a.trial('dry-run',{placeIds:realIds}) as {planId:string;dryRun:{approval:string}};
 changed=true;
 await a.trial('verify',{placeId:realIds[0],refreshDetails:true});
 expect(await a.trial('send',{planId:dry.planId,approval:dry.dryRun.approval,parked:true,acceptRouteReplacement:true})).toEqual({error:'DRY_RUN_REQUIRED'});
 expect(fn.mock.calls).toHaveLength(4);
 expect(commandCalls(fn)).toHaveLength(0);
});

it('isolates a disconnected batch by checking pairs without failing connected places',async()=>{
 const fn=routeFixture(url=>url.includes('127.1,37.51')?json({code:'NoRoute'},400):routed());
 const a=await session(),ids=realPlaces.map(p=>p.id);await verifyIds(a,ids);
 expect(await a.trial('road-check',{placeIds:ids})).toMatchObject({
  roadResults:[{roadAccessStatus:'VERIFIED'},{roadAccessStatus:'VERIFIED'},{roadAccess:'ROAD_ACCESS_CONNECTION_UNCONFIRMED'}]});
 expect(fn.mock.calls.filter(([url])=>String(url).includes('/route/'))).toHaveLength(3);
});

it('does not verify an Ok response with no routes',async()=>{
 routeFixture(()=>json({code:'Ok',waypoints:snaps,routes:[]}));
 const a=await session();await verifyIds(a);
 expect(await a.trial('road-check',{placeIds:realIds})).toMatchObject({
  roadResults:realIds.map(id=>({id,roadAccess:'OSRM_INVALID_ROAD_RESPONSE',roadAccessStatus:'NOT_VERIFIED'}))});
});

it('uses the same WAYPOINTS approval flow on the regular surface with the trial disabled',async()=>{
 const fn=routeFixture(()=>{throw Error('unexpected road call');},()=>{throw Error('unexpected nearest call');});
 const a=await session({TESLA_WAYPOINTS_TRIAL_ENABLED:'false',TESLA_WAYPOINTS_TRIAL_ACCESS_CODE:undefined,ROAD_ROUTING_URL:undefined});
 const route='navigation/waypoints/';
 const post=async(action:string,body:unknown={})=>await(await a.post(route+action,body)).json();
 expect(await(await call('/api/tesla/status',undefined,{headers:a.headers,env:a.env})).json())
  .toMatchObject({waypointsAvailable:true,navigation:'WAYPOINTS'});
 expect(await a.trial('status')).toEqual({error:'WAYPOINTS_TRIAL_DISABLED'});
 expect((await call('/api/tesla/'+route+'verify',{placeId:realIds[0]},{env:a.env,headers:{Cookie:a.headers.Cookie}})).status).toBe(403);
 for(const placeId of realIds)expect(await post('verify',{placeId})).toMatchObject({place:{placeIdValidation:'VERIFIED'}});
 const dry=await post('dry-run',{placeIds:realIds}) as {planId:string;dryRun:{approval:string}};
 expect(dry).toMatchObject({mode:'WAYPOINTS',canSend:true,attemptedCommands:0,commandCount:1,
  wireRequests:[{command:'navigation_waypoints_request',body:{waypoints:realIds.map(id=>'refId:'+id).join(',')}}]});
 expect(fn.mock.calls.map(([url])=>String(url))).toEqual([expect.stringContaining('/places/'),expect.stringContaining('/places/'),proxyOrigin+'/capabilities']);
 const approve={planId:dry.planId,approval:dry.dryRun.approval,parked:true,acceptRouteReplacement:true};
 expect(await post('send',{...approve,parked:false})).toEqual({error:'INVALID_REQUEST'});
 expect(commandCalls(fn)).toHaveLength(0);
 expect(await post('send',approve)).toMatchObject({apiStatus:'ACCEPTED',vehicleConfirmation:'VEHICLE_NOT_CONFIRMED'});
 expect(commandCalls(fn)).toEqual([[expect.stringContaining('/command/navigation_waypoints_request'),
  expect.objectContaining({body:JSON.stringify({waypoints:realIds.map(id=>'refId:'+id).join(',')})})]]);
});

it('cannot use a trial plan ID or approval from the regular surface',async()=>{
 const fn=setupUpstream(),a=await prepared();
 expect(await(await a.post('navigation/waypoints/send',a.approval)).json()).toEqual({error:'PLAN_EXPIRED'});
 expect(commandCalls(fn)).toHaveLength(0);
});

it('binds each comparison approval to one implementation and retains both sanitized attempts',async()=>{
 const custom='FLOWAD_CUSTOM',reference='TESLA_HTTP_REFERENCE';
 const baseline={navigation:'NO_ACTIVE_ROUTE',firmware:'2026.44.1'};
 const vcp=(implementation:string)=>({
  proxyImplementation:implementation,sdkCommit:'281b3a70caaef258e2f7dfe0136a2a192b8cb017',
  sessionEstablished:true,sessionDomains:['DOMAIN_INFOTAINMENT'],sessionRequestDomains:['DOMAIN_INFOTAINMENT'],authMethod:'HMAC',
  sessionRequestCount:1,signedActionRequestCount:1,teslaHttpStatus:200,responseReceived:true,responseDomain:'DOMAIN_INFOTAINMENT',
  responseCorrelationMatched:true,responsePayloadBytes:2,decodedPayloadBytes:2,responseAuthenticated:true,responseEncrypted:true,
  responseDecoded:true,routableMessageStatusPresent:false,routableMessageFaultCode:null,actionStatusPresent:true,
  operationStatusFieldPresent:false,operationStatus:'OPERATIONSTATUS_OK',operationStatusCode:0,resultReason:'REDACTED',
  unknownFieldCount:0,unknownFieldNumbers:[],unknownFieldBytes:0,sdkReturnedError:false,
  successDecision:'ACTION_STATUS_DEFAULT_OK',vehicleExecutionConfirmed:false,raw:'sensitive-fixture'
 });
 const upstream=external((url,init)=>{
  if(url===proxyOrigin+'/capabilities')return proxyCapability(init,{build:'flowad-vcp-2'});
  if(url===proxyOrigin+'/reference/capabilities')return proxyCapability(init,{build:'flowad-vcp-reference-1'});
  if(url.includes('/command/'))return json({signedCommandAttempted:true,teslaHttpStatus:200,response:{result:true},
   vcpDiagnostics:vcp(url.includes('/reference/')?reference:custom)});
  if(url.includes('/v1/places/'))return json(place(new URL(url).pathname.split('/').at(-1)!));
  if(url.includes('/vehicles/'))return json({response:{state:'online',drive_state:{shift_state:'P'}}});
  throw Error('unexpected upstream');
 });
 const a=await session({TESLA_WAYPOINTS_REFERENCE_ENABLED:'true'});
 for(const placeId of ids)await a.trial('verify',{placeId});
 const dry=(proxyImplementation:string,comparisonId?:string,placeIds=ids)=>
  a.trial('dry-run',{proxyImplementation,placeIds,comparisonId,baseline}) as Promise<{
   planId:string;comparisonId:string;dryRun:{approval:string;body:unknown}
  }>;
 const send=(p:Awaited<ReturnType<typeof dry>>,proxyImplementation:string)=>
  a.trial('send',{planId:p.planId,approval:p.dryRun.approval,proxyImplementation,parked:true,acceptRouteReplacement:true});
 const rejected=await dry(custom);
 expect(await send(rejected,reference)).toEqual({error:'WAYPOINTS_TRIAL_APPROVAL_REQUIRED'});
 expect(await a.trial('capability',{proxyImplementation:reference})).toMatchObject({proxyBuild:'flowad-vcp-reference-1'});
 expect(await send(rejected,custom)).toEqual({error:'WAYPOINTS_TRIAL_APPROVAL_REQUIRED'});
 expect(commandCalls(upstream)).toHaveLength(0);
 const first=await dry(custom);
 const result=await send(first,custom);
 expect(result).toMatchObject({apiStatus:'ACCEPTED',parking:'VEHICLE_REPORTED_P',vcpDiagnostics:vcpWithoutRaw(vcp(custom)),
  vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED'});
 expect(JSON.stringify(result)).not.toContain('sensitive-fixture');
 expect(await a.trial('reset',{planId:first.planId,reviewed:false})).toEqual({error:'WAYPOINTS_TRIAL_REVIEW_REQUIRED'});
 await a.trial('reset',{planId:first.planId,reviewed:true});
 expect(await dry(reference,first.comparisonId,[...ids].reverse())).toEqual({error:'WAYPOINTS_COMPARISON_MISMATCH'});
 const second=await dry(reference,first.comparisonId);
 expect(second.dryRun.body).toEqual(first.dryRun.body);
 expect(await send(second,reference)).toMatchObject({apiStatus:'ACCEPTED',vcpDiagnostics:{proxyImplementation:reference}});
 const commands=commandCalls(upstream);
 expect(commands.map(([url])=>new URL(String(url)).pathname)).toEqual([expect.stringMatching(/^\/api/),expect.stringMatching(/^\/reference\/api/)]);
 expect(commands[0][1]?.body).toBe(commands[1][1]?.body);
 const history=await a.trial('status') as {attempts:unknown[]};
 expect(history).toMatchObject({attempts:[
  {planId:second.planId,comparisonId:first.comparisonId,proxyImplementation:reference},
  {planId:first.planId,comparisonId:first.comparisonId,proxyImplementation:custom}
 ]});
 expect(JSON.stringify(history.attempts)).not.toMatch(/approval|sensitive-fixture|Bearer|mock_place_id/);
 expect(await a.post('navigation/waypoints/dry-run',{proxyImplementation:reference,placeIds:ids}).then(r=>r.json()))
  .toEqual({error:'REFERENCE_PROXY_DISABLED'});
});
function vcpWithoutRaw<T extends {raw:string}>(record:T){
 const safe:Partial<T>={...record};
 delete safe.raw;
 return safe;
}

it('blocks a reported non-P gear before sending either signed command',async()=>{
 setupUpstream();
 const a=await prepared();
 const fn=external((url,init)=>{
  if(url===proxyOrigin+'/capabilities')return proxyCapability(init);
  if(url.includes('/command/'))throw Error('must not send');
  return json({response:{state:'online',drive_state:{shift_state:'D'}}});
 });
 expect(await a.send()).toMatchObject({error:'VEHICLE_NOT_PARKED',attemptedCommands:0});
 expect(commandCalls(fn)).toHaveLength(0);
});

it('validates Go formats, preserves UTF-8 wire bytes, and rejects raw modes for Python and regular navigation',async()=>{
 const a=await session({TESLA_WAYPOINTS_FORMATS_ENABLED:'true',TESLA_WAYPOINTS_PYTHON_ENABLED:'true',
  TESLA_WAYPOINTS_REFERENCE_ENABLED:'true'});
 const upstream=external((url,init)=>{
  if(url.endsWith('/capabilities'))return proxyCapability(init,{build:url.includes('/reference/')?'flowad-vcp-reference-format-1':'flowad-vcp-custom-format-1'});
  if(url.includes('/command/'))return accepted();
  return online();
 });
 const examples=[
  {input:{format:'RAW_COORDINATES',coordinates:[['+35.877416','128.627487'],['35.876314','128.597074']],
   wireOverride:'+35.877416, 128.627487;35.876314,128.597074'},expected:'+35.877416, 128.627487;35.876314,128.597074'},
  {input:{format:'RAW_ADDRESS',addresses:[' 대구광역시 동구 동대구로 550','대구광역시 중구, 국채보상로 670 "동문" ']},
   expected:' 대구광역시 동구 동대구로 550,대구광역시 중구, 국채보상로 670 "동문" '},
  {input:{format:'RAW_WAYPOINTS',waypoints:'  sample:좌표|문자열\\path  '},expected:'  sample:좌표|문자열\\path  '}
 ];
 for(const {input,expected} of examples){
  const proxyImplementation=input.format==='RAW_ADDRESS'?'TESLA_HTTP_REFERENCE':'FLOWAD_CUSTOM';
  const dry=await a.trial('dry-run',{experiment:input,proxyImplementation}) as {
   planId:string;dryRun:{approval:string;body:unknown};attemptedCommands:number
  };
  expect(dry).toMatchObject({waypointsFormat:input.format,experimentalFormat:true,attemptedCommands:0,
   dryRun:{body:{waypoints:expected}}});
  const sent=await a.trial('send',{planId:dry.planId,approval:dry.dryRun.approval,proxyImplementation,parked:true,acceptRouteReplacement:true});
  expect(sent).toMatchObject({apiStatus:'ACCEPTED',waypointsFormat:input.format});
  expect(commandCalls(upstream).at(-1)?.[1]?.body).toBe(JSON.stringify({waypoints:expected}));
  await a.trial('reset',{planId:dry.planId,reviewed:true});
 }
 expect(commandCalls(upstream)).toHaveLength(3);
 expect(upstream.mock.calls.every(([url])=>!String(url).includes('places.googleapis.com'))).toBe(true);
 expect(await a.trial('dry-run',{proxyImplementation:'TESLA_PYTHON_REFERENCE',experiment:examples[2].input}))
  .toEqual({error:'PYTHON_PLACE_ID_ONLY'});
 expect(await a.post('navigation/waypoints/dry-run',{experiment:examples[2].input}).then(r=>r.json()))
  .toEqual({error:'REFERENCE_PROXY_DISABLED'});
 expect(await a.trial('dry-run',{experiment:{...examples[0].input,coordinates:[['91','127'],['35','128']]}}))
  .toEqual({error:'WAYPOINTS_COORDINATES_OUT_OF_RANGE'});
 expect(await a.trial('dry-run',{experiment:{format:'RAW_WAYPOINTS',waypoints:'a\u0000b'}}))
  .toEqual({error:'INVALID_REQUEST'});
});

it('binds verified Place IDs and Python protocol profile to the approval',async()=>{
 const a=await session({TESLA_WAYPOINTS_PYTHON_ENABLED:'true'});
 const upstream=external((url,init)=>{
  if(url.includes('/python/')&&url.endsWith('/capabilities')){
   const version=url.includes('/1.25.0/')?'1.25.0':'1.24.0';
   return proxyCapability(init,{build:'flowad-python-1',sdkCommit:'tesla-fleet-api@'+version+'@'+
    (version==='1.25.0'?'6.3.2':'6.3.0')+'@7.36.2'});
  }
  if(url.includes('/command/'))return accepted();
  if(url.includes('/v1/places/'))return json(place(new URL(url).pathname.split('/').at(-1)!));
  return online();
 });
 const proxyImplementation='TESLA_PYTHON_REFERENCE';
 expect(await a.trial('dry-run',{placeIds:ids,proxyImplementation})).toMatchObject({status:'DRY_RUN_BLOCKED'});
 for(const placeId of ids)await a.trial('verify',{placeId});
 const dry=await a.trial('dry-run',{placeIds:ids,proxyImplementation,pythonProfile:'1.24.0'}) as {
  planId:string;dryRun:{approval:string}
 };
 expect(dry).toMatchObject({sdkVersion:'1.24.0',protocolVersion:'6.3.0',protobufVersion:'7.36.2',attemptedCommands:0});
 const send={planId:dry.planId,approval:dry.dryRun.approval,proxyImplementation,parked:true,acceptRouteReplacement:true};
 expect(await a.trial('send',{...send,pythonProfile:'1.25.0'})).toEqual({error:'WAYPOINTS_TRIAL_APPROVAL_REQUIRED'});
 expect(commandCalls(upstream)).toHaveLength(0);
 expect(await a.trial('send',{...send,pythonProfile:'1.24.0'})).toMatchObject({apiStatus:'ACCEPTED'});
 expect(String(commandCalls(upstream)[0][0])).toContain('/python/1.24.0/api/1/vehicles/');
});

it('repeats in one comparison across Go wire formats and both Python profiles, retaining every result',async()=>{
 const a=await session({TESLA_WAYPOINTS_REFERENCE_ENABLED:'true',TESLA_WAYPOINTS_FORMATS_ENABLED:'true',TESLA_WAYPOINTS_PYTHON_ENABLED:'true'});
 const upstream=external((url,init)=>{
  if(url.includes('/python/')&&url.endsWith('/capabilities')){
   const sdk=url.includes('/1.25.0/')?'1.25.0':'1.24.0';
   return proxyCapability(init,{build:'flowad-python-1',sdkCommit:'tesla-fleet-api@'+sdk+'@'+(sdk==='1.25.0'?'6.3.2':'6.3.0')+'@7.36.2'});
  }
  if(url.endsWith('/capabilities')){
   const implementation=url.includes('/reference/')?'reference':'custom';
   const build=url.includes('/trial/')?'flowad-vcp-'+implementation+'-format-1':
    implementation==='reference'?'flowad-vcp-reference-1':'flowad-vcp-2';
   return proxyCapability(init,{build});
  }
  if(url.includes('/command/'))return accepted();
  if(url.includes('/v1/places/'))return json(place(new URL(url).pathname.split('/').at(-1)!));
  return online();
 });
 const googleCalls=()=>upstream.mock.calls.filter(([url])=>String(url).includes('/v1/places/')).length;
 for(const placeId of ids)await a.trial('verify',{placeId});
 const consent={parked:true,acceptRouteReplacement:true};
 const custom='FLOWAD_CUSTOM',reference='TESLA_HTTP_REFERENCE',python='TESLA_PYTHON_REFERENCE';
 const baseline={navigation:'ACTIVE_ROUTE',firmware:'2026.44.25'};
 const dry=await a.trial('dry-run',{placeIds:ids,proxyImplementation:custom,baseline}) as {
  planId:string;comparisonId:string;dryRun:{approval:string}
 };
 type Result={planId:string;attempt:{attemptId:string}};
 const first=await a.trial('send',{...consent,planId:dry.planId,approval:dry.dryRun.approval}) as Result;
 expect(first).toMatchObject({apiStatus:'ACCEPTED',inFlight:false,awaitingObservation:true,attempt:{
  planId:dry.planId,comparisonId:dry.comparisonId,requestedAt:expect.any(String),sentAt:expect.any(String)
 }});
 expect(first.attempt.attemptId).not.toBe(first.planId);
 const repeat={...consent,baseline,comparisonId:dry.comparisonId,placeIds:ids,proxyImplementation:custom,
  previousAttemptId:first.attempt.attemptId,requestId:crypto.randomUUID()};
 expect(await a.trial('repeat',repeat)).toEqual({error:'WAYPOINTS_DUPLICATE_ACK_REQUIRED'});
 const second=await a.trial('repeat',{...repeat,acknowledgeDuplicate:true}) as Result;
 expect(second).toMatchObject({apiStatus:'ACCEPTED',attempt:{comparisonId:dry.comparisonId,attemptedCommands:1}});
 expect(second.planId).not.toBe(first.planId);
 expect(second.attempt.attemptId).not.toBe(first.attempt.attemptId);
 expect(await a.trial('repeat',{...repeat,previousAttemptId:second.attempt.attemptId,acknowledgeDuplicate:true}))
  .toEqual({error:'WAYPOINTS_ATTEMPT_CHANGED'});
 expect(await a.trial('send',{...consent,planId:second.planId,approval:dry.dryRun.approval}))
  .toEqual({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(googleCalls()).toBe(3);
 const lease=await new Sessions(a.env).open(a.id);
 lease.data.trialPlaces!.find(p=>p.id===ids[0])!.expires=now()-1;
 await lease.save(true);
 const observation={scenario:'ACTIVE_ROUTE',behaviors:['NO_CHANGE'],observedCount:null,observedOrder:'',
  startActions:0,addActions:0,totalActions:0,softwareVersion:'2026.44.25',memo:'시험 메모'};
 expect(await a.trial('report',{planId:second.planId,observation})).toMatchObject({observation,awaitingObservation:false});
 let previous=second;
 const runs=[
  {proxyImplementation:reference,placeIds:ids},
  {proxyImplementation:python,pythonProfile:'1.24.0',placeIds:ids},
  {proxyImplementation:python,pythonProfile:'1.25.0',placeIds:ids},
  {proxyImplementation:custom,experiment:{format:'RAW_COORDINATES',coordinates:[['37.5','127.1'],['35','128']]}},
  {proxyImplementation:reference,experiment:{format:'RAW_ADDRESS',addresses:['공개 주소 A','공개 주소 B']}},
  {proxyImplementation:reference,experiment:{format:'RAW_WAYPOINTS',waypoints:'공개 A,공개 B'}}
 ];
 for(const [i,selection] of runs.entries()){
  previous=await a.trial('repeat',{...consent,...selection,baseline,comparisonId:dry.comparisonId,
   previousAttemptId:previous.attempt.attemptId,requestId:crypto.randomUUID(),...(i?{acknowledgeDuplicate:true}:{})}) as Result;
  expect(previous).toMatchObject({apiStatus:'ACCEPTED',attempt:{comparisonId:dry.comparisonId,
   proxyImplementation:selection.proxyImplementation,...(selection.pythonProfile?{sdkVersion:selection.pythonProfile}:{})}});
 }
 expect(googleCalls()).toBe(4);
 expect(commandCalls(upstream)).toHaveLength(8);
 expect(commandCalls(upstream)[3][0]).toContain('/python/1.24.0/');
 expect(commandCalls(upstream)[4][0]).toContain('/python/1.25.0/');
 const history=await a.trial('status') as {attempts:{attemptId:string;comparisonId:string}[]};
 expect(history.attempts).toHaveLength(8);
 expect(new Set(history.attempts.map(p=>p.attemptId)).size).toBe(8);
 expect(history.attempts.every(p=>p.comparisonId===dry.comparisonId)).toBe(true);
 expect(await a.trial('attempt-detail',{attemptId:second.attempt.attemptId})).toMatchObject({
  requestBody:{waypoints:ids.map(id=>'refId:'+id).join(',')},observation
 });
 expect(await a.trial('attempt-detail',{attemptId:previous.attempt.attemptId})).toMatchObject({
  requestBody:{waypoints:'공개 A,공개 B'}
 });
});

it('blocks concurrent repeats and asks for explicit review after an unknown outcome',async()=>{
 let signal!:()=>void,release!:()=>void,calls=0;
 const entered=new Promise<void>(resolve=>{signal=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});
 const upstream=setupUpstream(async()=>{
  if(++calls===1)return json({signedCommandAttempted:true,teslaHttpStatus:503},503);
  signal();await wait;return accepted();
 });
 const a=await prepared();
 const first=await a.send() as {attempt:{attemptId:string}};
 expect(first).toMatchObject({apiStatus:'RESULT_UNKNOWN',inFlight:false,awaitingObservation:true});
 const input={placeIds:ids,previousAttemptId:first.attempt.attemptId,requestId:crypto.randomUUID(),
  parked:true,acceptRouteReplacement:true};
 expect(await a.trial('repeat',input)).toEqual({error:'WAYPOINTS_DUPLICATE_ACK_REQUIRED'});
 const second=a.trial('repeat',{...input,acknowledgeDuplicate:true});
 try{
  await entered;
  expect(await a.trial('repeat',{...input,acknowledgeDuplicate:true,requestId:crypto.randomUUID()})).toEqual({error:'SESSION_BUSY'});
 }finally{release();}
 expect(await second).toMatchObject({apiStatus:'ACCEPTED',attemptedCommands:1});
 expect(commandCalls(upstream)).toHaveLength(2);
});

it('rechecks the proxy, online state and key after failed attempts without automatically sending',async()=>{
 setupUpstream();
 const a=await prepared();
 let proxyDown=false,asleep=true,keyMissing=true;
 const upstream=external((url,init)=>{
  if(url===proxyOrigin+'/capabilities')return proxyDown?json({},503):proxyCapability(init,{keyStatus:keyMissing?'PROXY_KEY_MISSING':'READY'});
  if(url.includes('/command/'))return accepted();
  return asleep?json({response:{state:'asleep'}}):online();
 });
 keyMissing=false;
 let latest=await a.send() as {attempt:{attemptId:string}};
 expect(latest).toMatchObject({error:'OFFLINE_OR_ASLEEP',attemptedCommands:0});
 const repeat=()=>a.trial('repeat',{placeIds:ids,previousAttemptId:latest.attempt.attemptId,
  requestId:crypto.randomUUID(),parked:true,acceptRouteReplacement:true}) as Promise<typeof latest>;
 asleep=false;proxyDown=true;
 latest=await repeat();
 expect(latest).toMatchObject({error:'PROXY_UNAVAILABLE',attemptedCommands:0});
 proxyDown=false;keyMissing=true;
 latest=await repeat();
 expect(latest).toMatchObject({error:'PROXY_KEY_MISSING',attemptedCommands:0});
 expect(commandCalls(upstream)).toHaveLength(0);
 keyMissing=false;
 expect(await repeat()).toMatchObject({apiStatus:'ACCEPTED',attemptedCommands:1});
 expect(commandCalls(upstream)).toHaveLength(1);
});

it.each(['NOT_SENT','SENDING'] as const)('recovers interrupted repeat state %s without a vehicle call',async state=>{
 const upstream=setupUpstream();
 const a=await prepared();
 const lease=await new Sessions(a.env).open(a.id);
 const plan=lease.data.plan!;
 const attemptId=crypto.randomUUID(),requestId=crypto.randomUUID();
 plan.status=state;plan.pending=state==='SENDING';plan.attempted=state==='SENDING'?1:0;
 Object.assign(plan.waypointsTrial!,{attemptId,requestId});
 await lease.save(true);
 expect(await a.trial('status')).toMatchObject({plan:{inFlight:false,apiStatus:state==='SENDING'?'RESULT_UNKNOWN':'API_ERROR',
  attempt:{attemptId}},attempts:[{attemptId}]});
 expect(commandCalls(upstream)).toHaveLength(0);
});
