import {expect,it,vi} from 'vitest';
import {authenticated,call,config,external,json} from './helpers';
import {Sessions} from '../src/repository';
import type {Env,Session} from '../src/types';
import {now} from '../src/utils';

const route='navigation/waypoints-trial/';
const accessCode='test-only-waypoints-access-code-not-a-secret';
const flags:Partial<Env>={TESLA_CLIENT_ID:'fake-id',TESLA_CLIENT_SECRET:'fake-secret',
 TESLA_REDIRECT_URI:'https://flowad.test/api/tesla/callback',TESLA_WAYPOINTS_TRIAL_ENABLED:'true',
 TESLA_WAYPOINTS_TRIAL_ACCESS_CODE:accessCode,TESLA_MULTI_STOP_MODE:'enabled',TESLA_MULTI_STOP_SEND_ENABLED:'true',
 GOOGLE_PLACES_KEY:'test-key',ROAD_ROUTING_URL:'https://roads.test',GOOGLE_PLACE_MAPPING_ENABLED:'false'};
const ids=['mock_place_id_aaa','mock_place_id_bbb','mock_place_id_ccc'];
const coord={latitude:37.5,longitude:127.1};
const place=(id:string)=>({id,displayName:{text:'공개 장소 '+id.at(-1)},formattedAddress:'공개 주소',
 types:[id===ids[1]?'street_address':'tourist_attraction'],location:coord});
const road=()=>json({code:'Ok',waypoints:[{location:[coord.longitude,coord.latitude],distance:0}]});
const online=()=>json({response:{state:'online'}});
const accepted=()=>json({response:{result:true,reason:''}});
function setupUpstream(command:()=>Response|Promise<Response>=accepted){
 return external((url)=>{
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

it('validates Google identities, reuses Text Search details and road evidence, and blocks missing or duplicate IDs',async()=>{
 const fn=setupUpstream(),a=await session();
 expect(await a.trial('verify',{placeId:'bad,refId:injection'})).toEqual({error:'INVALID_REQUEST'});
 expect(fn).not.toHaveBeenCalled();
 expect(await a.trial('verify',{placeId:'mock_id_missing'})).toEqual({error:'GOOGLE_PLACE_NOT_FOUND'});
 expect(await a.trial('dry-run',{placeIds:[ids[0],ids[0]]})).toEqual({error:'INVALID_REQUEST'});
 expect(await a.trial('search',{query:'공개 장소'})).toMatchObject({places:[{id:ids[0]},{id:ids[1],types:['street_address']},{id:ids[2]}]});
 expect(await a.trial('dry-run',{placeIds:ids})).toMatchObject({status:'DRY_RUN_BLOCKED',verifiedCount:3,blockers:['ROAD_ACCESS_NOT_VERIFIED']});
 expect(await a.trial('dry-run',{placeIds:[ids[0],'mock_id_missing']})).toMatchObject({status:'DRY_RUN_BLOCKED',verifiedCount:1,canSend:false});
 for(let i=0;i<2;i++)expect(await a.trial('verify',{placeId:ids[1]})).toMatchObject({place:{id:ids[1],
  access:{location:coord,meters:0},roadAccess:'OSRM_DRIVING_ROAD_WITHIN_100M'}});
 expect(fn.mock.calls.map(([url])=>String(url))).toEqual([
  expect.stringContaining('/places/mock_id_missing'),expect.stringContaining('/places:searchText'),expect.stringContaining('/nearest/')
 ]);
 const status=await a.trial('status') as {savedPlaces:unknown[]};
 expect(status).toMatchObject({savedPlaces:[{id:ids[1]}]});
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
 ['reject',()=>json({response:{result:false,reason:'private TEST-VIN'}}),'REJECTED','COMMAND_REJECTED',200,'REDACTED'],
 ['unsigned',()=>json({error:'Tesla Vehicle Command Protocol required for TEST-VIN'},400),'API_ERROR','COMMAND_PROTOCOL_REQUIRED',400,'REDACTED'],
 ['unsupported proxy',()=>json({error:'invalid_command'},400),'API_ERROR','UNSUPPORTED_COMMAND',400,'invalid_command'],
 ['upstream 503',()=>json({},503),'RESULT_UNKNOWN','COMMAND_RESULT_UNKNOWN',503,null],
 ['ambiguous 200',()=>json({response:{}}),'RESULT_UNKNOWN','COMMAND_RESULT_UNKNOWN',200,null],
 ['network',()=>{throw Error('TEST-VIN');},'RESULT_UNKNOWN','COMMAND_RESULT_UNKNOWN',null,null]
] as const)('records %s, sanitizes diagnostics, and never falls back',async (_case,reply,apiStatus,error,httpStatus,reason)=>{
 const fn=setupUpstream(reply),a=await prepared({SAFE_UPSTREAM_DIAGNOSTICS:'true',TESLA_COMMAND_PROXY_URL:'https://proxy.test'});
 const log=vi.spyOn(console,'info').mockImplementation(()=>undefined);
 try{
  expect(await a.send()).toMatchObject({apiStatus,error,diagnostics:{httpStatus,reason,elapsedMs:expect.any(Number)},attemptedCommands:1});
  expect(await a.send()).toEqual({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
  expect(commandCalls(fn)).toHaveLength(1);
  expect(commandCalls(fn)[0][0]).toBe('https://proxy.test/api/1/vehicles/TEST-VIN/command/navigation_waypoints_request');
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/TEST-VIN|mock_place_id|test-access|공개 주소/);
 }finally{log.mockRestore();}
});
