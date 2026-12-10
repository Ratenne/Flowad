import {expect,it,vi} from 'vitest';
import {authenticated,call,config,external,json} from './helpers';
import {Sessions} from '../src/repository';
import {finish,point} from '../src/routing';
import {issue} from '../src/tickets';
import {liveTesla} from '../src/tesla-config';
const AUDIENCE=liveTesla.oauthAudience;
import {now} from '../src/utils';
import type {Env,GpsTrialReport,Session} from '../src/types';

const route='navigation/gps-trial/';
const flags={TESLA_CLIENT_ID:'fake-id',TESLA_CLIENT_SECRET:'fake-secret',TESLA_REDIRECT_URI:'https://flowad.test/api/tesla/callback',
 TESLA_GPS_TRIAL_ENABLED:'true',TESLA_MULTI_STOP_MODE:'enabled',TESLA_MULTI_STOP_SEND_ENABLED:'true'};
const points=[point(0,'ORIGIN','출발',35,128),point(1,'SCENIC_WAYPOINT','A',35.1,128.1),
 point(2,'DESTINATION','B',35.2,128.2),point(3,'RETURN','복귀',35,128)];
async function proof(env:Env){
 const legs=points.slice(1).map((_,i)=>({fromOrder:i,toOrder:i+1,distanceKm:1,durationSeconds:60,geometry:null}));
 return issue('dyn-test-gps',finish(points,{legs,status:'ROAD_ROUTED',provider:'TEST',geometryStatus:'NOT_AVAILABLE'},0,'UNAVAILABLE',[]),env.NAVIGATION_TICKET_SECRET);
}
async function prepared(extra:Partial<Session>={},env=config(flags)){
 const a=await authenticated({vehicleNames:{car:'테스트 차량'},...extra},env),ticket=await proof(env);
 const response=await a.post(route+'prepare',{ticket,courseName:'테스트 코스'});
 expect(response.status).toBe(200);
 const plan=await response.json() as {planId:string};
 return {...a,ticket,plan,send:(visitOrder:number,gpsOrder:number)=>a.post(route+'send',{planId:plan.planId,visitOrder,gpsOrder,parked:true,acceptRouteReplacement:true}),
  report:(visitOrder:number,report:GpsTrialReport)=>a.post(route+'report',{planId:plan.planId,visitOrder,report})};
}
const accepted=()=>json({response:{result:true,reason:''}});
const online=()=>json({response:{state:'online'}});
function isCommand(url:string){return url.endsWith('/command/navigation_gps_request');}

it('validates an owned HTTPS/CSRF session, enable flags, and signed road proof with no upstream calls',async()=>{
 const fn=external(()=>{throw Error('unexpected upstream');});
 const off=await authenticated({},config({...flags,TESLA_GPS_TRIAL_ENABLED:'false'}));
 expect(await(await off.post(route+'prepare',{})).json()).toMatchObject({error:'GPS_TRIAL_DISABLED'});
 const denied=await authenticated({commands:false},config(flags));
 expect(await(await denied.post(route+'prepare',{})).json()).toMatchObject({error:'COMMAND_PERMISSION_REQUIRED'});
 const env=config(flags),a=await authenticated({},env);
 expect((await call('/api/tesla/'+route+'prepare',{}, {env,headers:{Cookie:a.headers.Cookie}})).status).toBe(403);
 expect(await(await a.post(route+'prepare',{ticket:'forged.ticket',courseName:'forged'})).json()).toMatchObject({error:'INVALID_TICKET'});
 expect(fn).not.toHaveBeenCalled();
});

it('requires report between each explicit command, uses all three numeric orders, and includes return but no origin',async()=>{
 const a=await prepared();
 expect(a.plan).toMatchObject({courseName:'테스트 코스',vehicleName:'테스트 차량',next:{visitOrder:1,body:{lat:35.1,lon:128.1,order:0}},
  stops:points.slice(1).map(p=>({visitOrder:p.order,kind:p.type,name:p.name}))});
 const wire:unknown[]=[];
 const fetch=external((url,init)=>{
  if(isCommand(url)){
   expect(url).toBe(AUDIENCE+'/api/1/vehicles/TEST-VIN/command/navigation_gps_request');
   wire.push(JSON.parse(String(init?.body)));return accepted();
  }
  expect(url).toBe(AUDIENCE+'/api/1/vehicles/TEST-VIN');return online();
 });
 expect(await(await a.post('navigation/preview',{})).json()).toMatchObject({error:'GPS_TRIAL_IN_PROGRESS'});
 expect(await(await a.post('navigation/multi/preview',{})).json()).toMatchObject({error:'GPS_TRIAL_IN_PROGRESS'});
 expect(await(await a.post('navigation/send',{...a.plan,order:1,replaceDestination:true})).json()).toMatchObject({error:'WRONG_NAVIGATION_MODE'});
 expect(await(await a.send(2,2)).json()).toMatchObject({error:'GPS_TRIAL_STEP_BLOCKED'});
 expect(await(await a.send(1,3)).json()).toMatchObject({error:'INVALID_REQUEST'});
 expect(await(await a.post(route+'send',{planId:a.plan.planId,visitOrder:1,gpsOrder:0,parked:false,acceptRouteReplacement:true})).json()).toMatchObject({error:'INVALID_REQUEST'});
 const first=await(await a.send(1,0)).json();
 expect(first).toMatchObject({phase:'REVIEW',next:null,entries:[{visitOrder:1,gpsOrder:0,command:'navigation_gps_request',httpStatus:200,
  acceptance:'ACCEPTED',result:true,reason:'',activeDestination:'NOT_CHECKED',elapsedMs:expect.any(Number),sentAt:expect.any(Number)}]});
 expect(await(await a.send(2,2)).json()).toMatchObject({error:'GPS_TRIAL_STEP_BLOCKED'});
 expect(await(await a.report(1,'STOP_ADDED')).json()).toMatchObject({error:'GPS_TRIAL_OBSERVATION_REQUIRED'});
 expect(fetch).toHaveBeenCalledTimes(2);
 expect(await(await a.report(1,'GUIDANCE_STARTED')).json()).toMatchObject({next:{visitOrder:2,body:{order:2}}});
 expect(fetch).toHaveBeenCalledTimes(2);
 expect(await(await a.send(2,1)).json()).toMatchObject({phase:'REVIEW',next:null});
 expect(await(await a.report(2,'STOP_ADDED')).json()).toMatchObject({next:{visitOrder:3,body:{order:2}}});
 expect(await(await a.send(3,2)).json()).toMatchObject({phase:'REVIEW',next:null});
 expect(await(await a.report(3,'STOP_ADDED')).json()).toMatchObject({phase:'COMPLETED',canSend:false});
 expect(wire).toEqual([{lat:35.1,lon:128.1,order:0},{lat:35.2,lon:128.2,order:1},{lat:35,lon:128,order:2}]);
 expect(fetch).toHaveBeenCalledTimes(6);
});

it.each(['DESTINATION_REPLACED','PLACE_ONLY','ARROW_REQUIRED','NO_CHANGE','ERROR'] as const)('halts the run after %s',async report=>{
 const a=await prepared();
 const fn=external(url=>isCommand(url)?accepted():online());
 await a.send(1,0);await a.report(1,'GUIDANCE_STARTED');await a.send(2,2);
 const stopped=await(await a.report(2,report)).json();
 expect(stopped).toMatchObject({phase:'STOPPED',next:null,entries:[{report:'GUIDANCE_STARTED'},{report}]});
 expect(await(await a.send(3,2)).json()).toMatchObject({error:'GPS_TRIAL_STEP_BLOCKED'});
 expect(await(await a.post(route+'reset',{planId:a.plan.planId})).json()).toEqual({trial:null});
 expect(fn).toHaveBeenCalledTimes(4);
});

it.each(['drop','ambiguous-200','rejected','upstream-unavailable'] as const)('records %s safely and blocks progress and replay',async mode=>{
 const a=await prepared();
 const fn=external(url=>{
  if(!isCommand(url))return online();
  if(mode==='drop')throw Error('connection dropped');
  if(mode==='ambiguous-200')return json({response:{}});
  if(mode==='rejected')return json({response:{result:false,reason:'TEST-VIN and private coordinates'}});
  return json({error:'temporary'},503);
 });
 const first=await(await a.send(1,0)).json();
 expect(first).toMatchObject({phase:'REVIEW',next:null,entries:[{
  acceptance:mode==='rejected'?'REJECTED':'UNKNOWN',httpStatus:mode==='drop'?null:mode==='upstream-unavailable'?503:200
 }]});
 expect(JSON.stringify(first)).not.toContain('TEST-VIN');
 if(mode==='rejected')expect(first).toMatchObject({entries:[{result:false,reason:'REDACTED'}]});
 expect(await(await a.report(1,'GUIDANCE_STARTED')).json()).toMatchObject({error:'GPS_TRIAL_OBSERVATION_REQUIRED'});
 expect(await(await a.send(1,0)).json()).toMatchObject({error:'GPS_TRIAL_STEP_BLOCKED'});
 expect(await(await a.post(route+'reset',{planId:a.plan.planId})).json()).toMatchObject({error:'GPS_TRIAL_STOP_REQUIRED'});
 expect(await(await a.post(route+'stop',{planId:a.plan.planId})).json()).toMatchObject({phase:'STOPPED'});
 expect(fn).toHaveBeenCalledTimes(2);
});

it('persists the in-flight attempt and blocks concurrent and repeated submission',async()=>{
 const a=await prepared();
 let entered!:()=>void,release!:()=>void;
 const commandEntered=new Promise<void>(resolve=>{entered=resolve;});
 const waitForRelease=new Promise<void>(resolve=>{release=resolve;});
 const fn=external(async url=>{
  if(!isCommand(url))return online();
  entered();await waitForRelease;return accepted();
 });
 const first=a.send(1,0);
 try{
  await commandEntered;
  expect(await(await a.send(1,1)).json()).toMatchObject({error:'SESSION_BUSY'});
 }finally{release();}
 expect(await(await first).json()).toMatchObject({phase:'REVIEW'});
 expect(await(await a.send(1,1)).json()).toMatchObject({error:'GPS_TRIAL_STEP_BLOCKED'});
 expect(fn).toHaveBeenCalledTimes(2);
});

it('keeps timeout uncertain and logs only safe command and observation fields',async()=>{
 const a=await prepared({},config({...flags,SAFE_UPSTREAM_DIAGNOSTICS:'true'}));
 const log=vi.spyOn(console,'info').mockImplementation(()=>undefined);
 vi.useFakeTimers();
 try{
  let entered!:()=>void;
  const commandEntered=new Promise<void>(resolve=>{entered=resolve;});
  const fn=external((url,init)=>{
   if(!isCommand(url))return online();
   return new Promise((_resolve,reject)=>{
    init?.signal?.addEventListener('abort',()=>reject(Error('mock timeout')));
    entered();
   });
  });
  const sending=a.send(1,2);
  await commandEntered;
  await vi.advanceTimersByTimeAsync(11_000);
  expect(await(await sending).json()).toMatchObject({entries:[{acceptance:'UNKNOWN',error:'COMMAND_TIMEOUT',httpStatus:null}]});
  expect(await(await a.report(1,'ERROR')).json()).toMatchObject({phase:'STOPPED'});
  const command=log.mock.calls.map(([raw])=>JSON.parse(String(raw))).find(event=>event.event==='tesla_gps_trial_command');
  expect(command).toMatchObject({testSessionId:a.plan.planId,visitOrder:1,gpsOrder:2,command:'navigation_gps_request',error:'COMMAND_TIMEOUT'});
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/TEST-VIN|TEST-ACCESS|35\.1|128\.1/);
  expect(fn).toHaveBeenCalledTimes(2);
 }finally{
  vi.useRealTimers();
  log.mockRestore();
 }
});

it.each(['expiry','vehicle','session'] as const)('blocks a stale context without vehicle calls (%s)',async kind=>{
 const a=await prepared({vehicles:{car:'TEST-VIN',other:'OTHER-VIN'}});
 const lease=await new Sessions(a.env).open(a.id);
 if(kind==='expiry')lease.data.plan!.expires=now()-1;
 if(kind==='vehicle')lease.data.selected='other';
 if(kind==='session')await lease.remove();
 else await lease.save(true);
 const fn=external(()=>{throw Error('unexpected upstream');});
 expect(await(await a.send(1,0)).json()).toMatchObject({error:kind==='session'?'NOT_CONNECTED':'PLAN_EXPIRED'});
 expect(fn).not.toHaveBeenCalled();
});

it('uses an explicitly requested existing vehicle read as corroboration without unlocking the next visit',async()=>{
 const a=await prepared();vi.useFakeTimers({toFake:['Date']});
 try{
  const at=Date.now();
  const fn=external(url=>{
   if(isCommand(url))return accepted();
   if(url.endsWith('location_data')){
    const after=Date.now()>at+1000;
    return json({response:{drive_state:{latitude:35,longitude:128,timestamp:Date.now(),active_route_latitude:after?35.1:36,active_route_longitude:128.1}}});
   }
   return online();
  });
  await a.post('location');vi.setSystemTime(at+1000);
  await a.send(1,0);vi.setSystemTime(at+2000);
  await a.post('location');
  expect(await(await a.post(route+'status')).json()).toMatchObject({trial:{phase:'REVIEW',canSend:false,entries:[{activeDestination:'CONFIRMED'}]}});
  expect(await(await a.send(2,2)).json()).toMatchObject({error:'GPS_TRIAL_STEP_BLOCKED'});
  expect(fn).toHaveBeenCalledTimes(6);
 }finally{vi.useRealTimers();}
});
