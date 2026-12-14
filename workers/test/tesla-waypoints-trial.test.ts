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

it.each([
 ['CASE_1_LANDMARK_SINGLE',[ids[0]],{waypoints:'refId:'+ids[0]}],
 ['CASE_2_WITH_TRIP_PLAN',ids.slice(0,2),{waypoints:'refId:'+ids[0]+',refId:'+ids[1],
  trip_plan_options:{destination_start_soe:80,destination_arrival_soe:50}}],
 ['CASE_3_COORDINATE_REFID',[],{waypoints:'refId:37.554599,126.971647,refId:37.460191,126.440696',format:'COORDINATE_REFIDS'}]
] as const)('previews and sends exactly the approved payload for %s through Go and Python',async(vcpCase,placeIds,body)=>{
 const python='https://waypoints-python.test';
 for(const implementation of ['custom','maps2tesla']){
  const usePython=implementation==='maps2tesla',origin=usePython?python+'/python/1.25.0':proxyOrigin;
  const fn=external((url,init)=>{
   if(url===origin+'/capabilities/vcp-trial')return proxyCapability(init,{environment:'LIVE',...(usePython?
    {build:'flowad-vcp-maps2tesla-1',sdkCommit:'1.25.0@6.3.2@7.36.2'}:{})});
   if(url.includes('/v1/places/'))return json(place(new URL(url).pathname.split('/').at(-1)!));
   if(url.startsWith(origin+'/api/1/vehicles/')&&url.endsWith('/command/navigation_waypoints_request'))return accepted();
   expect(url).toMatch(/tesla\.com\/api\/1\/vehicles\/TEST-VIN$/);
   return online();
  });
  const a=await session(usePython?{TESLA_WAYPOINTS_EXTENDED_ENABLED:'true',TESLA_WAYPOINTS_PYTHON_URL:python}:{});
  const draft={vcpCase,placeIds,implementation};
  expect(await (await a.post('navigation/waypoints/dry-run',draft)).json()).toEqual({error:'INVALID_REQUEST'});
  if(placeIds.length)expect(await a.trial('dry-run',draft)).toMatchObject({canSend:false,blockers:['GOOGLE_PLACE_IDS_REQUIRED']});
  for(const placeId of placeIds)await a.trial('verify',{placeId});
  const p=await a.trial('dry-run',draft) as {planId:string;dryRun:{approval:string}};
  expect(p).toMatchObject({vcpCase,canSend:true,attemptedCommands:0,dryRun:{body,plannedCommandCount:1}});
  expect(await a.trial('status')).toMatchObject({plan:{vcpCase,dryRun:{body}}});
  expect(commandCalls(fn)).toHaveLength(0);
  expect(await a.trial('send',{planId:p.planId,approval:p.dryRun.approval,parked:true,acceptRouteReplacement:true})).toMatchObject({
   vcpCase,apiStatus:'ACCEPTED',vehicleConfirmation:'VEHICLE_NOT_CONFIRMED',diagnostics:{httpStatus:200}});
  expect(commandCalls(fn)).toEqual([[origin+'/api/1/vehicles/TEST-VIN/command/navigation_waypoints_request',
   expect.objectContaining({method:'POST',body:JSON.stringify(body)})]]);
 }
});

it('blocks case approval if the deployed proxy lacks the VCP trial capability',async()=>{
 const a=await session();
 const fn=external(()=>json({},404));
 expect(await a.trial('dry-run',{vcpCase:'CASE_3_COORDINATE_REFID'})).toMatchObject({
  canSend:false,apiStatus:'NOT_SENT',blockers:['PROXY_COMMAND_UNSUPPORTED']});
 expect(commandCalls(fn)).toHaveLength(0);
});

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
 expect(await a.trial('reset',{planId:a.p.planId,reviewed:false})).toEqual({plan:null});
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

it('previews and sends direct inputs through the selected authenticated LIVE proxy, with diagnostics',async()=>{
 const direct=[{kind:'coordinates',value:'37.5000, 127.10'},{kind:'coordinates',value:'37.51,127.2'}];
 const disabled=await session();
 expect(await disabled.trial('dry-run',{points:direct})).toEqual({error:'UNSUPPORTED'});
 const reference='https://waypoints-reference.test',python='https://waypoints-python.test';
 const a=await session({TESLA_WAYPOINTS_EXTENDED_ENABLED:'true',TESLA_WAYPOINTS_REFERENCE_URL:reference,TESLA_WAYPOINTS_PYTHON_URL:python});
 const expected={waypoints:'37.5000,127.10,37.51,127.2',format:'RAW_COORDINATES'};
 const trace={sessionRequests:2,signedActions:1,authMethod:'HMAC',commandBytes:46,responseBytes:28};
 const upstream=external((url,init)=>{
  if(url===reference+'/capabilities/extended')return proxyCapability(init,{environment:'LIVE',build:'flowad-vcp-reference-1'});
  if(url===reference+'/api/1/vehicles/TEST-VIN/command/navigation_waypoints_request'){
   expect(JSON.parse(String(init?.body))).toEqual(expected);
   return json({signedCommandAttempted:true,teslaHttpStatus:200,response:{result:true},vcpDiagnostics:trace});
  }
  expect(url).toMatch(/tesla\.com\/api\/1\/vehicles\/TEST-VIN$/);
  return online();
 });
 const prefix='navigation/waypoints/';
 expect(await (await a.post(prefix+'dry-run',{points:direct,implementation:'maps2tesla',pythonProfile:'1.24.0'})).json()).toEqual({error:'UNSUPPORTED_INPUT'});
 const preview=await (await a.post(prefix+'dry-run',{points:direct,implementation:'tesla-http'})).json() as {planId:string;dryRun:{approval:string}};
 expect(preview).toMatchObject({dryRun:{body:expected},implementation:'tesla-http',canSend:true});
 expect(upstream.mock.calls.every(([url])=>String(url).endsWith('/capabilities/extended'))).toBe(true);
 const result=await (await a.post(prefix+'send',{planId:preview.planId,approval:preview.dryRun.approval,parked:true,acceptRouteReplacement:true})).json();
 expect(result).toMatchObject({apiStatus:'ACCEPTED',diagnostics:{vcpDiagnostics:trace}});
 expect(commandCalls(upstream)).toHaveLength(1);
});

it.each([
 ['PROXY_CAPABILITY_SCHEMA_INVALID',()=>json({protocol:'flowad-waypoints-v1'})],
 ['PROXY_BUILD_MISMATCH',(init?:RequestInit)=>proxyCapability(init,{build:'flowad-vcp-2'})],
 ['PROXY_SDK_COMMIT_MISMATCH',(init?:RequestInit)=>proxyCapability(init,{sdkCommit:'b'.repeat(40)})],
] as const)('preserves the public blocker and reports %s on the legacy Place ID route',async(diagnostic,reply)=>{
 const upstream=external((url,init)=>{
  if(url===proxyOrigin+'/capabilities')return reply(init);
  if(url.includes('/v1/places/'))return json(place(new URL(url).pathname.split('/').at(-1)!));
  throw Error('unexpected upstream');
 });
 const a=await prepared({TESLA_WAYPOINTS_EXTENDED_ENABLED:'true'});
 expect(a.p).toMatchObject({canSend:false,proxySupport:'PROXY_VERSION_UNVERIFIED',blockers:['PROXY_VERSION_UNVERIFIED'],
  proxyVersionDiagnostic:diagnostic,apiStatus:'NOT_SENT',attemptedCommands:0});
 expect(upstream.mock.calls.map(([url])=>String(url)).filter(url=>url.includes('/capabilities'))).toEqual([proxyOrigin+'/capabilities']);
 expect(commandCalls(upstream)).toHaveLength(0);
});

it('accepts a valid legacy Capability for Custom Place IDs with the extended flag enabled',async()=>{
 const upstream=setupUpstream();
 const a=await prepared({TESLA_WAYPOINTS_EXTENDED_ENABLED:'true'});
 expect(a.p).toMatchObject({canSend:true,proxySupport:'SUPPORTED',attemptedCommands:0});
 expect(a.p).not.toHaveProperty('proxyVersionDiagnostic');
 expect(upstream.mock.calls.map(([url])=>String(url)).filter(url=>url.includes('/capabilities'))).toEqual([proxyOrigin+'/capabilities']);
 expect(commandCalls(upstream)).toHaveLength(0);
});

const matrixReply={signedCommandAttempted:true,teslaHttpStatus:200,response:{result:true},vcpDiagnostics:{
 sessionRequests:1,signedActions:1,responseBytes:50,decoded:{decodeStatus:'DECODED',responseAuth:'VERIFIED',actionStatus:0}
}};
function matrixUpstream(command:()=>Response|Promise<Response>=()=>json(matrixReply),metadata=()=>json({response:{vehicle_info:{
 'TEST-VIN':{firmware_version:'2026.38.3',vehicle_command_protocol_required:true}
}}})){
 return external((url,init)=>{
  if(url.endsWith('/capabilities/waypoints-matrix'))return proxyCapability(init,{environment:'LIVE',matrix:'waypoints-matrix-v1'});
  if(url.endsWith('/capabilities/gps-matrix'))return proxyCapability(init,{environment:'LIVE',matrix:'gps-matrix-v1',command:'navigation_gps_request'});
  if(url.endsWith('/preview/waypoints-matrix')){
   expect(new Headers(init?.headers).get('Authorization')).toBeNull();
   expect(init?.method).toBe('POST');
   return json({actionHex:'1203d20500',actionBytes:5});
  }
  if(url.endsWith('/vehicles/fleet_status')){
   expect(init?.method).toBe('POST');
   expect(JSON.parse(String(init?.body))).toEqual({vins:['TEST-VIN']});
   return metadata();
  }
  if(url.includes('/command/')||url.endsWith('/trial/signed-gps'))return command();
  if(url.includes('/v1/places/'))return json(place(new URL(url).pathname.split('/').at(-1)!));
  if(url.endsWith('/vehicles/TEST-VIN'))return online();
  throw Error('unexpected upstream');
 });
}
async function prepareMatrix(testCase:string,placeIds:string[],send=false){
 const a=await session(send?{TESLA_WAYPOINTS_MATRIX_SEND_ENABLED:'true'}:{});
 for(const placeId of placeIds)await a.trial('verify',{placeId});
 const p=await a.trial('dry-run',{testCase,placeIds}) as {planId:string;dryRun:{approval:string;body:{value:Record<string,string>}}};
 const approve={planId:p.planId,approval:p.dryRun.approval,parked:true,acceptRouteReplacement:true};
 return {...a,p,approve};
}
it.each([
 ['T-01',1,'refId:mock_place_id_aaa',false],
 ['T-02A',2,'refId:mock_place_id_aaa,refId:mock_place_id_bbb',false],
 ['T-02B',2,'refId:mock_place_id_aaa,refId:mock_place_id_bbb',true],
 ['T-02C',3,'refId:mock_place_id_aaa,refId:mock_place_id_bbb,refId:mock_place_id_ccc',false],
 ['T-02D',3,'refId:mock_place_id_aaa,refId:mock_place_id_bbb,refId:mock_place_id_ccc',true],
 ['T-03A',2,'refId:37.5,127.1,refId:37.5,127.1',false],
 ['T-03B',1,'refId:37.5,127.1',false],
 ['T-04A',2,'37.5,127.1;37.5,127.1',false],
 ['T-04B',2,'37.5,127.1,37.5,127.1',false],
 ['T-04C',2,'37.5,127.1|37.5,127.1',false],
 ['T-04D',2,'lat:37.5,lon:127.1;lat:37.5,lon:127.1',false],
] as const)('authenticates and previews %s without dispatching a command',async(testCase,count,waypoints,options)=>{
 const fn=matrixUpstream();
 const a=await prepareMatrix(testCase,ids.slice(0,count));
 const body={test_case:testCase,waypoints,...(options?{trip_plan_options:{destination_start_soe:80,destination_arrival_soe:50}}:{})};
 expect(a.p).toMatchObject({testCase,mode:'WAYPOINTS_MATRIX',canSend:false,finalStatus:'DRY_RUN_PASSED',attemptedCommands:0,dryRun:{body,unsignedAction:{actionBytes:5}}});
 expect(a.p).toMatchObject({firmwareVersion:'2026.38.3',vehicleCommandProtocolRequired:true});
 expect(fn.mock.calls.filter(([url])=>String(url).endsWith('/vehicles/fleet_status'))).toHaveLength(1);
 const previews=fn.mock.calls.filter(([url])=>String(url).endsWith('/preview/waypoints-matrix'));
 expect(previews).toHaveLength(1);
 expect(JSON.parse(String(previews[0][1]?.body))).toEqual(body);
 expect(await a.trial('send',a.approve)).toMatchObject({error:'WAYPOINTS_MATRIX_SEND_DISABLED'});
 expect(commandCalls(fn)).toHaveLength(0);
});
it.each(['T-05B','T-05C','T-05D'])('generates the %s Directions URL in route order',async testCase=>{
 const fn=matrixUpstream();
 const a=await prepareMatrix(testCase,ids,true);
 const text=a.p.dryRun.body.value['android.intent.extra.TEXT'];
 const url=new URL(text);
 expect(url.origin+url.pathname).toBe('https://www.google.com/maps/dir/');
 expect(url.searchParams.get('api')).toBe('1');
 expect(url.searchParams.get('waypoints')).toBe(testCase==='T-05C'?'37.5,127.1|37.5,127.1':'공개 장소 a|공개 장소 b');
 expect(url.searchParams.get('destination')).toBe(testCase==='T-05C'?'37.5,127.1':'공개 장소 c');
 expect(url.searchParams.get('waypoint_place_ids')).toBe(testCase==='T-05D'?ids.slice(0,2).join('|'):null);
 expect(url.searchParams.get('destination_place_id')).toBe(testCase==='T-05D'?ids[2]:null);
 expect(text).toMatch(/%7C/);
 expect(commandCalls(fn)).toHaveLength(0);
 expect(await a.trial('send',a.approve)).toMatchObject({apiStatus:'ACCEPTED',commandDispatch:'WORKER_TO_FLEET',finalStatus:'COMMAND_ACCEPTED_UI_UNVERIFIED'});
 expect(commandCalls(fn)).toEqual([[expect.stringMatching(/^https:\/\/fleet-api\.prd\.na\.vn\.cloud\.tesla\.com\/.*\/navigation_request$/),
  expect.objectContaining({method:'POST',body:JSON.stringify(a.p.dryRun.body)})]]);
});

it('requires an approval, serializes attempts across sessions and saves the result without credentials',async()=>{
 let resolveCommand!: (response:Response)=>void;
 let reached!:()=>void;
 const reachedCommand=new Promise<void>(resolve=>{reached=resolve;});
 const pendingCommand=new Promise<Response>(resolve=>{resolveCommand=resolve;});
 const fn=matrixUpstream(()=>{reached();return pendingCommand;});
 const first=await prepareMatrix('T-02C',ids,true);
 const second=await prepareMatrix('T-02D',ids,true);
 expect(await first.trial('report',{planId:first.p.planId,observation:{scenario:'OTHER',behaviors:['NO_CHANGE'],observedCount:0,
  observedOrder:'',startActions:0,addActions:0,totalActions:0,softwareVersion:'',memo:''}})).toMatchObject({error:'INVALID_REQUEST'});
 expect(await first.trial('send',{...first.approve,parked:false})).toMatchObject({error:'INVALID_REQUEST'});
 expect(await first.trial('send',{...first.approve,approval:'mismatch'})).toMatchObject({error:'WAYPOINTS_TRIAL_APPROVAL_REQUIRED'});
 const sending=first.trial('send',first.approve);
 await reachedCommand;
 try{
  expect(await second.trial('send',second.approve)).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND',attemptedCommands:0});
 }finally{resolveCommand(json(matrixReply));}
 expect(await sending).toMatchObject({attemptedCommands:1,acceptedCommands:1,finalStatus:'COMMAND_ACCEPTED_UI_UNVERIFIED'});
 expect(await first.trial('send',first.approve)).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(commandCalls(fn)).toHaveLength(1);
 const reported=await first.trial('report',{planId:first.p.planId,observation:{scenario:'OTHER',behaviors:['FULL_NATIVE_ROUTE'],
  observedCount:3,observedOrder:'A, B, C',orderMatches:true,startActions:1,addActions:0,totalActions:1,softwareVersion:'fixture',memo:''}});
 expect(reported).toMatchObject({finalStatus:'MULTI_WAYPOINTS_SUCCESS'});
 await first.trial('reset',{planId:first.p.planId,reviewed:true});
 const exported=await first.trial('result',{planId:first.p.planId});
 expect(exported).toMatchObject({testRunId:first.p.planId,testCase:'T-02C',requestedOrder:ids,finalStatus:'MULTI_WAYPOINTS_SUCCESS',
  firmwareVersion:'2026.38.3',vehicleCommandProtocolRequired:true});
 expect(JSON.stringify(exported)).not.toMatch(/test-access|test-refresh|TEST-VIN|approval|accessCode/);
 expect(await second.trial('result',{planId:first.p.planId})).toMatchObject({error:'PLAN_EXPIRED'});
 const row=await first.env.DB.prepare('SELECT attempted,ciphertext,vehicle_key FROM tesla_waypoints_runs WHERE id=?')
  .bind(first.p.planId).first<{attempted:number;ciphertext:string;vehicle_key:string}>();
 expect(row?.attempted).toBe(1);
 expect(row?.ciphertext).not.toContain(ids[0]);
 expect(row?.vehicle_key).not.toContain('TEST-VIN');
});

it.each([
 [json({response:{vehicle_info:{'TEST-VIN':{vehicle_command_protocol_required:false}}}}),false],
 [json({},403),null]
])('preserves false or marks unavailable Fleet vehicle metadata unknown',async(metadata,required)=>{
 const fn=matrixUpstream(undefined,()=>metadata);
 const a=await prepareMatrix('T-01',ids.slice(0,1),true);
 expect(await a.trial('result',{planId:a.p.planId})).toMatchObject({firmwareVersion:null,vehicleCommandProtocolRequired:required});
 expect(commandCalls(fn)).toHaveLength(0);
});

it('keeps a sent command with missing ActionStatus unknown and does not retry',async()=>{
 const fn=matrixUpstream(()=>json({...matrixReply,vcpDiagnostics:{...matrixReply.vcpDiagnostics,decoded:{
  decodeStatus:'MISSING_ACTION_STATUS',responseAuth:'VERIFIED'}}}));
 const a=await prepareMatrix('T-01',ids.slice(0,1),true);
 expect(await a.trial('send',a.approve)).toMatchObject({attemptedCommands:1,acceptedCommands:0,apiStatus:'RESULT_UNKNOWN',pending:true});
 expect(await a.trial('send',a.approve)).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(commandCalls(fn)).toHaveLength(1);
});

const gpsFleetStatus=(required:boolean|null)=>json({response:{vehicle_info:{'TEST-VIN':{vehicle_command_protocol_required:required}}}});
const gpsDispatch=(fn:ReturnType<typeof matrixUpstream>)=>fn.mock.calls.filter(([url])=>
 String(url).endsWith('/command/navigation_gps_request')||String(url).endsWith('/trial/signed-gps'));

it.each([true,null])('blocks T-06C when Fleet VCP requirement is %s',async required=>{
 const fn=matrixUpstream(undefined,()=>gpsFleetStatus(required));
 const a=await prepareMatrix('T-06C',ids.slice(0,1),true);
 const error=required?'COMMAND_PROTOCOL_REQUIRED':'VCP_REQUIREMENT_UNKNOWN';
 expect(a.p).toMatchObject({canSend:false,blockers:[error],command:'navigation_gps_request'});
 expect(await a.trial('send',a.approve)).toMatchObject({error});
 expect(gpsDispatch(fn)).toHaveLength(0);
});

it('rechecks unsigned GPS eligibility before claiming the run',async()=>{
 let calls=0;
 const fn=matrixUpstream(undefined,()=>gpsFleetStatus(++calls>1));
 const a=await prepareMatrix('T-06C',ids.slice(0,1),true);
 expect(a.p).toMatchObject({canSend:true});
 expect(await a.trial('send',a.approve)).toMatchObject({error:'COMMAND_PROTOCOL_REQUIRED',attemptedCommands:0});
 expect(gpsDispatch(fn)).toHaveLength(0);
});

it.each([
 ['T-06C',false,'/command/navigation_gps_request','FLEET_REST'],
 ['T-06D',true,'/trial/signed-gps','SIGNED_GPS_PROXY'],
] as const)('sends %s to the approved transport once with the same GPS coordinates',async(testCase,required,suffix,transport)=>{
 const fn=matrixUpstream(undefined,()=>gpsFleetStatus(required));
 const a=await prepareMatrix(testCase,ids.slice(0,1),true);
 const body={lat:37.5,lon:127.1,order:0,...(required?{test_case:testCase}:{})};
 expect(a.p).toMatchObject({canSend:true,command:'navigation_gps_request',transport,attemptedCommands:0,dryRun:{body}});
 expect(gpsDispatch(fn)).toHaveLength(0);
 expect(await a.trial('send',a.approve)).toMatchObject({apiStatus:'ACCEPTED',attemptedCommands:1,transport});
 expect(await a.trial('send',a.approve)).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(gpsDispatch(fn)).toHaveLength(1);
 expect(String(gpsDispatch(fn)[0][0])).toBe((required?proxyOrigin:'https://fleet-api.prd.na.vn.cloud.tesla.com')+'/api/1/vehicles/TEST-VIN'+suffix);
 expect(JSON.parse(String(gpsDispatch(fn)[0][1]?.body))).toEqual(body);
});

it('signs one approved T-06E coordinate through its dedicated endpoint on a VCP-required vehicle',async()=>{
 const fn=matrixUpstream(undefined,()=>gpsFleetStatus(true));
 const a=await prepareMatrix('T-06E',ids.slice(0,1),true);
 const payload={lat:37.5,lon:127.1,order:0,test_case:'T-06E'};
 expect(a.p).toMatchObject({canSend:true,command:'navigation_gps_request',transport:'SIGNED_GPS_PROXY',
  vehicleCommandProtocolRequired:true,dryRun:{body:payload,unsignedAction:{actionBytes:5}}});
 await a.trial('verify',{placeId:ids[1]});
 expect(await a.trial('dry-run',{testCase:'T-06E',placeIds:ids.slice(0,2)})).toMatchObject({error:'INVALID_REQUEST'});
 expect(await a.trial('send',a.approve)).toMatchObject({error:'INVALID_REQUEST'});
 expect(await a.trial('navigation_gps_request',{...a.approve,approval:'invalid'})).toMatchObject({error:'WAYPOINTS_TRIAL_APPROVAL_REQUIRED'});
 expect(gpsDispatch(fn)).toHaveLength(0);
 expect(await a.trial('navigation_gps_request',a.approve)).toMatchObject({apiStatus:'ACCEPTED',attemptedCommands:1});
 expect(await a.trial('navigation_gps_request',a.approve)).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(gpsDispatch(fn)).toHaveLength(1);
 expect(String(gpsDispatch(fn)[0][0])).toBe(proxyOrigin+'/api/1/vehicles/TEST-VIN/trial/signed-gps');
 expect(JSON.parse(String(gpsDispatch(fn)[0][1]?.body))).toEqual(payload);
});

it('requires a new Dry Run for a T-06E plan prepared before signing was enabled',async()=>{
 const fn=matrixUpstream(undefined,()=>gpsFleetStatus(true));
 const a=await prepareMatrix('T-06E',ids.slice(0,1),true);
 const lease=await new Sessions(a.env).open(a.id);
 const trial=lease.data.plan!.waypointsTrial!;
 trial.proxyState={proxySupport:'REST_REQUEST_VALIDATED'};
 delete trial.matrix!.action;
 await lease.save(true);
 expect(await a.trial('status')).toMatchObject({plan:{canSend:false,blockers:['DRY_RUN_REQUIRED']}});
 expect(await a.trial('navigation_gps_request',a.approve)).toMatchObject({error:'DRY_RUN_REQUIRED'});
 expect(gpsDispatch(fn)).toHaveLength(0);
});

it('does not repeat T-06E when the signed response has no ActionStatus',async()=>{
 const fn=matrixUpstream(()=>json({...matrixReply,vcpDiagnostics:{...matrixReply.vcpDiagnostics,decoded:{
  decodeStatus:'MISSING_ACTION_STATUS',responseAuth:'VERIFIED'}}}),()=>gpsFleetStatus(true));
 const a=await prepareMatrix('T-06E',ids.slice(0,1),true);
 expect(await a.trial('navigation_gps_request',a.approve)).toMatchObject({attemptedCommands:1,acceptedCommands:0,apiStatus:'RESULT_UNKNOWN',pending:true});
 expect(await a.trial('navigation_gps_request',a.approve)).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
 expect(gpsDispatch(fn)).toHaveLength(1);
});

it('requires the additive matrix capability and rejects matrix cases on the operational route',async()=>{
 const fn=external((_url,init)=>proxyCapability(init,{environment:'LIVE'}));
 const a=await session({TESLA_WAYPOINTS_MATRIX_SEND_ENABLED:'true'},{trialPlaces:ids.map(id=>({id,location:coord,expires:now()+300}))});
 const input={testCase:'T-02D',placeIds:ids};
 expect(await (await a.post('navigation/waypoints/dry-run',input)).json()).toMatchObject({error:'INVALID_REQUEST'});
 expect(await a.trial('dry-run',input)).toMatchObject({schemaValidated:false,finalStatus:'DRY_RUN_FAILED',canSend:false,blockers:['PROXY_COMMAND_UNSUPPORTED']});
 expect(commandCalls(fn)).toHaveLength(0);
});
