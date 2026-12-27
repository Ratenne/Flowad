import {it,expect,vi} from 'vitest';
import {authenticated,call,config,external,json} from './helpers';
import {point,finish} from '../src/routing';
import {issue} from '../src/tickets';
import {jusoAddressUrl,resolveDetailedRoadAddress} from '../src/juso-address';
import {getActiveRelayByVin,upsertActiveRelay} from '../src/relay-store';
import {runScheduledRelayPoller} from '../src/relay-poller';
import {Sessions} from '../src/repository';
import {now} from '../src/utils';
import live from '../../deploy/tesla-waypoints-proxy/config/live.json';
const {oauthAudience:AUDIENCE}=live;

const baseOptions={
  TESLA_CLIENT_ID:'mock-id',
  TESLA_CLIENT_SECRET:'mock-secret',
  TESLA_REDIRECT_URI:'https://flowad.test/api/tesla/callback',
  TESLA_MULTI_STOP_MODE:'enabled',
  TESLA_MULTI_STOP_SEND_ENABLED:'true',
  JUSO_MAP_API_KEY:'mock-juso-key'
};
const envConfig=(extra={})=>config({...baseOptions,...extra});

function makeJusoResponse(roadAddr:string){
  const xml=`<?xml version="1.0" encoding="UTF-8"?><results><common><totalCount>1</totalCount><errorCode>0</errorCode></common><juso><roadAddr>${roadAddr}</roadAddr><roadAddrPart1>${roadAddr}</roadAddrPart1></juso></results>`;
  return new Response(`flowadJuso({'returnXml':'${xml.replaceAll("'","\\'")}'});`,{status:200,headers:{'Content-Type':'text/javascript; charset=UTF-8'}});
}

async function makeTicket(env=envConfig(),coords:Array<[number,number,string]>=[[37.5665,126.978,'서울 출발'],[37.5546,126.9716,'서울역'],[37.5587,126.7945,'김포공항']]){
  const points=coords.map(([lat,lon,name],i)=>point(i,i===0?'ORIGIN':i===coords.length-1?'DESTINATION':'SCENIC_WAYPOINT',name,lat,lon));
  const legs=points.slice(1).map((_,i)=>({fromOrder:i,toOrder:i+1,distanceKm:10,durationSeconds:900,geometry:null}));
  return issue('dyn-synthetic-relay',finish(points,{legs,status:'ROAD_ROUTED',provider:'TEST',geometryStatus:'NOT_AVAILABLE'},0,'UNAVAILABLE',[]),env.NAVIGATION_TICKET_SECRET);
}

it('sends directly without pre-flight vehicle or drive_state calls and maps 408 to VEHICLE_ASLEEP',async()=>{
  const env=envConfig({JUSO_MAP_API_KEY:undefined});
  const a=await authenticated({},env);
  const t=await makeTicket(env);
  const preview=await(await a.post('navigation/multi/preview',{ticket:t})).json() as {planId:string};
  let calls:string[]=[];
  let mode:'sleep'|'ok'='sleep';
  external(url=>{
    calls.push(url);
    if(url.endsWith('/command/navigation_gps_request')){
      return mode==='sleep'?json({error:'vehicle unavailable'},408):json({response:{result:true}});
    }
    throw Error('Unexpected extra billed call: '+url);
  });

  const r1=await a.post('navigation/relay/send',{planId:preview.planId,order:1});
  expect(r1.status).toBe(409);
  expect(await r1.json()).toMatchObject({ok:false,code:'VEHICLE_ASLEEP'});
  expect(calls).toHaveLength(1);

  mode='ok';calls=[];
  const r2=await a.post('navigation/relay/send',{planId:preview.planId,order:1});
  expect(r2.status).toBe(200);
  expect(await r2.json()).toMatchObject({order:1,method:'C01_GPS',routeVerified:false,nextOrder:2});
  expect(calls).toHaveLength(1);
});

it('wakes vehicle only when wakeIfAsleep is true',async()=>{
  vi.useFakeTimers();
  try{
    const env=envConfig({JUSO_MAP_API_KEY:undefined});
    const a=await authenticated({},env);
    const t=await makeTicket(env);
    const preview=await(await a.post('navigation/multi/preview',{ticket:t})).json() as {planId:string};
    let state='asleep';let wakeCalls=0;
    external(url=>{
      if(url.endsWith('/wake_up')){wakeCalls++;state='online';return json({response:{state:'online'}});}
      if(url===AUDIENCE+'/api/1/vehicles/TEST-VIN')return json({response:{state}});
      if(url.endsWith('/command/navigation_gps_request'))return json({response:{result:true}});
      throw Error('Unexpected url: '+url);
    });
    const p=a.post('navigation/relay/send',{planId:preview.planId,order:1,wakeIfAsleep:true});
    await vi.runAllTimersAsync();
    const res=await p;
    expect(res.status).toBe(200);
    expect(wakeCalls).toBe(1);
  }finally{vi.useRealTimers();}
});

it('checks drive_state after 4s only when verifyRoute is true and restores via relay/current',async()=>{
  vi.useFakeTimers();
  try{
    const env=envConfig();
    const a=await authenticated({},env);
    const t=await makeTicket(env);
    external(url=>{
      if(url===jusoAddressUrl)return makeJusoResponse('서울특별시 중구 한강대로 405');
      throw Error('Unexpected url: '+url);
    });
    const preview=await(await a.post('navigation/multi/preview',{ticket:t})).json() as {planId:string};
    let driveCalls=0;
    external(url=>{
      if(url.endsWith('/command/navigation_request'))return json({response:{result:true}});
      if(url.includes('/vehicle_data?endpoints=')){
        driveCalls++;
        return json({response:{drive_state:{latitude:37.55,longitude:126.97,active_route_destination:'서울역',active_route_latitude:37.5546,active_route_longitude:126.9716,shift_state:'P'}}});
      }
      throw Error('Unexpected url: '+url);
    });
    const r1=await a.post('navigation/relay/send',{planId:preview.planId,order:1});
    expect(r1.status).toBe(200);
    expect(driveCalls).toBe(0);

    const p2=a.post('navigation/relay/send',{planId:preview.planId,order:2,verifyRoute:true});
    await vi.runAllTimersAsync();
    const r2=await(await p2).json();
    expect(driveCalls).toBe(1);
    expect(r2).toMatchObject({method:'C03_ADDRESS',routeVerified:true,nextOrder:null});

    const current=await call('/api/tesla/navigation/relay/current',undefined,{headers:a.headers,env});
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({active:true,planId:preview.planId,relay:{currentOrder:2}});

    const oldStatus=await call('/api/tesla/navigation/relay/status',undefined,{headers:a.headers,env});
    expect(oldStatus.status).toBe(404);
  }finally{vi.useRealTimers();}
});

it('allows custom KR_RELAY courses with valid roadAddress even when ESTIMATED_NOT_ROAD_ROUTED, while rejecting missing roadAddress',async()=>{
  const env=envConfig({JUSO_MAP_API_KEY:undefined});
  const a=await authenticated({},env);

  const origin=point(0,'ORIGIN','출발',35.8714,128.6014);
  const stopWithAddr={...point(1,'DESTINATION','대구광역시 수성구 팔현길 88-23',35.86876,128.671923),roadAddress:'대구광역시 수성구 팔현길 88-23'};
  const estWithAddr=await issue('dyn-custom-offroad-ok',finish([origin,stopWithAddr],{legs:[{fromOrder:0,toOrder:1,distanceKm:6.5,durationSeconds:600,geometry:null}],status:'ESTIMATED_NOT_ROAD_ROUTED',provider:'GEOGRAPHIC_ESTIMATE',geometryStatus:'NOT_AVAILABLE'},0,'UNAVAILABLE',[]),env.NAVIGATION_TICKET_SECRET);

  const okPreviewRes=await a.post('navigation/multi/preview',{ticket:estWithAddr});
  expect(okPreviewRes.status).toBe(200);
  const okPreview=await okPreviewRes.json() as {planId:string;strategy:string;roadVerified:boolean;stops:Array<{plannedMethod:string;roadAddress:string}>};
  expect(okPreview).toMatchObject({strategy:'KR_RELAY',roadVerified:false});
  expect(okPreview.stops[0]).toMatchObject({plannedMethod:'C03_ADDRESS',roadAddress:'대구광역시 수성구 팔현길 88-23'});

  let sentUrl='';
  external(url=>{
    sentUrl=url;
    if(url.endsWith('/command/navigation_request'))return json({response:{result:true}});
    throw Error('Unexpected url: '+url);
  });
  const sendRes=await a.post('navigation/relay/send',{planId:okPreview.planId,order:1});
  expect(sendRes.status).toBe(200);
  expect(await sendRes.json()).toMatchObject({order:1,method:'C03_ADDRESS',roadAddress:'대구광역시 수성구 팔현길 88-23',nextOrder:null});
  expect(sentUrl).toContain('/command/navigation_request');

  const stopNoAddr=point(1,'DESTINATION','주소 없음',35.86876,128.671923);
  const estNoAddr=await issue('dyn-custom-offroad-missing',finish([origin,stopNoAddr],{legs:[{fromOrder:0,toOrder:1,distanceKm:6.5,durationSeconds:600,geometry:null}],status:'ESTIMATED_NOT_ROAD_ROUTED',provider:'GEOGRAPHIC_ESTIMATE',geometryStatus:'NOT_AVAILABLE'},0,'UNAVAILABLE',[]),env.NAVIGATION_TICKET_SECRET);
  const badPreviewRes=await a.post('navigation/multi/preview',{ticket:estNoAddr});
  expect(badPreviewRes.status).toBe(400);
  expect(await badPreviewRes.json()).toMatchObject({error:'ROAD_VERIFICATION_REQUIRED'});
});

async function hmacHex(secret:string,body:string){
  const enc=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const sig=new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(body)));
  return Array.from(sig,b=>b.toString(16).padStart(2,'0')).join('');
}

it('falls back to OSRM /nearest when Juso omits building number',async()=>{
  const env=envConfig({ROAD_ROUTING_URL:'https://osrm.test'});
  let jusoCalls=0;
  external(url=>{
    if(url===jusoAddressUrl){
      jusoCalls++;
      return jusoCalls===1
        ?makeJusoResponse('대구광역시 수성구 팔현길')
        :makeJusoResponse('대구광역시 수성구 팔현길 88-23');
    }
    if(url.startsWith('https://osrm.test/nearest/v1/driving/')){
      return json({code:'Ok',waypoints:[{location:[128.6719,35.8687]}]});
    }
    throw Error('Unexpected url: '+url);
  });
  const res=await resolveDetailedRoadAddress(env,35.86811,128.67111);
  expect(res).toEqual({roadAddress:'대구광역시 수성구 팔현길 88-23',addressSource:'JUSO_SNAPPED'});
  expect(jusoCalls).toBe(2);
});

it('persists active_relays in D1, restores after session plan loss, toggles auto and clears',async()=>{
  const env=envConfig({JUSO_MAP_API_KEY:undefined});
  const a=await authenticated({},env);
  const t=await makeTicket(env);
  const preview=await(await a.post('navigation/multi/preview',{ticket:t})).json() as {planId:string};
  external(url=>{
    if(url.endsWith('/command/navigation_gps_request'))return json({response:{result:true}});
    throw Error('Unexpected url: '+url);
  });
  const sendRes=await a.post('navigation/relay/send',{planId:preview.planId,order:1});
  expect(sendRes.status).toBe(200);

  // Drop in-session plan to simulate cookie/plan expiration.
  const lease=await new Sessions(env).open(a.id);
  delete lease.data.plan;
  await lease.save(true);

  const cur=await call('/api/tesla/navigation/relay/current',undefined,{headers:a.headers,env});
  expect(cur.status).toBe(200);
  expect(await cur.json()).toMatchObject({active:true,planId:preview.planId,autoRelayEnabled:true,relay:{currentOrder:1}});

  const toggle=await a.post('navigation/relay/toggle-auto',{enabled:false});
  expect(toggle.status).toBe(200);
  expect(await toggle.json()).toMatchObject({ok:true,autoRelayEnabled:false});

  const cleared=await a.post('navigation/relay/clear',{});
  expect(cleared.status).toBe(200);
  const afterClear=await call('/api/tesla/navigation/relay/current',undefined,{headers:a.headers,env});
  expect(await afterClear.json()).toMatchObject({active:false});
});

it('verifies HMAC, applies guards, detects 2-hit arrival within 250m and advances via C03',async()=>{
  const secret='telemetry-test-secret-0123456789';
  const env=envConfig({TELEMETRY_WEBHOOK_SECRET:secret,JUSO_MAP_API_KEY:undefined});
  const a=await authenticated({},env);
  const lease=await new Sessions(env).open(a.id);
  const sessionKey=lease.key;
  await lease.save(true);

  await upsertActiveRelay(env,{
    vin:'TEST-VIN',
    sessionKey,
    planId:crypto.randomUUID(),
    courseName:'테스트 코스',
    stops:[
      {order:1,kind:'SCENIC_WAYPOINT',name:'경유1',latitude:35.86876,longitude:128.67192,navigationText:'35.86876,128.67192',roadAddress:'대구광역시 수성구 팔현길 88-23'},
      {order:2,kind:'DESTINATION',name:'목적지',latitude:35.87500,longitude:128.68000,navigationText:'35.875,128.68',roadAddress:'대구광역시 수성구 달구벌대로 2500'}
    ],
    currentOrder:1,
    sentOrders:[1],
    completedOrders:[],
    autoRelayEnabled:true,
    status:'ACTIVE',
    lastResult:{order:1,method:'C03_ADDRESS',routeVerified:true},
    arrivalStreak:0,
    updatedAt:now()
  });

  const postTelemetry=async(payload:Record<string,unknown>,sigOverride?:string)=>{
    const raw=JSON.stringify(payload);
    const sig=sigOverride??await hmacHex(secret,raw);
    return call('/api/internal/tesla/telemetry',payload,{env,headers:{'X-Flowad-Telemetry-Signature':sig}});
  };

  // Invalid signature
  const badSig=await postTelemetry({vin:'TEST-VIN',lat:35.86876,lon:128.67192,accuracyMeters:5,gpsState:true,timestampMs:Date.now()},'0'.repeat(64));
  expect(badSig.status).toBe(401);

  // Guard: gpsState false
  const noGps=await postTelemetry({vin:'TEST-VIN',lat:35.86876,lon:128.67192,accuracyMeters:5,gpsState:false,timestampMs:Date.now()});
  expect(await noGps.json()).toMatchObject({action:'IGNORED',reason:'GPS_STATE_INACTIVE'});

  // Guard: accuracy > 20m
  const lowAcc=await postTelemetry({vin:'TEST-VIN',lat:35.86876,lon:128.67192,accuracyMeters:25,gpsState:true,timestampMs:Date.now()});
  expect(await lowAcc.json()).toMatchObject({action:'IGNORED',reason:'ACCURACY_TOO_LOW'});

  // Guard: stale > 60s
  const stale=await postTelemetry({vin:'TEST-VIN',lat:35.86876,lon:128.67192,accuracyMeters:5,gpsState:true,timestampMs:Date.now()-90_000});
  expect(await stale.json()).toMatchObject({action:'IGNORED',reason:'STALE_PACKET'});

  // Hit 1 inside 250m -> WAITING with streak=1
  const h1=await postTelemetry({vin:'TEST-VIN',lat:35.8688,lon:128.6719,accuracyMeters:5,gpsState:true,timestampMs:Date.now()});
  expect(await h1.json()).toMatchObject({action:'WAITING',arrivalStreak:1});

  // Hit 2 inside 250m -> advances to stop 2 via C03
  let shareCalls=0;
  external(url=>{
    if(url.endsWith('/command/navigation_request')){shareCalls++;return json({response:{result:true}});}
    throw Error('Unexpected url: '+url);
  });
  const h2=await postTelemetry({vin:'TEST-VIN',lat:35.8688,lon:128.6719,accuracyMeters:5,gpsState:true,timestampMs:Date.now()});
  expect(await h2.json()).toMatchObject({action:'ADVANCED',order:2,method:'C03_ADDRESS',nextOrder:null});
  expect(shareCalls).toBe(1);

  const saved=await getActiveRelayByVin(env,'TEST-VIN');
  expect(saved).toMatchObject({currentOrder:2,sentOrders:[1,2],completedOrders:[1],arrivalStreak:0});
});

async function seedPollerRelay(env:ReturnType<typeof envConfig>,overrides:Partial<{updatedAt:number;consecutiveErrors:number;nextPollAt:number;currentOrder:number;arrivalStreak:number}>={}){
  const a=await authenticated({},env);
  const lease=await new Sessions(env).open(a.id);
  const sessionKey=lease.key;
  await lease.save(true);
  await upsertActiveRelay(env,{
    vin:'TEST-VIN',
    sessionKey,
    planId:crypto.randomUUID(),
    courseName:'폴러 테스트 코스',
    stops:[
      {order:1,kind:'SCENIC_WAYPOINT',name:'경유1',latitude:35.86876,longitude:128.67192,navigationText:'35.86876,128.67192',roadAddress:'대구광역시 수성구 팔현길 88-23'},
      {order:2,kind:'DESTINATION',name:'목적지',latitude:35.875,longitude:128.68,navigationText:'35.875,128.68',roadAddress:'대구광역시 수성구 달구벌대로 2500'}
    ],
    currentOrder:overrides.currentOrder??1,
    sentOrders:[1],
    completedOrders:[],
    autoRelayEnabled:true,
    status:'ACTIVE',
    lastResult:{order:1,method:'C03_ADDRESS',routeVerified:true},
    arrivalStreak:overrides.arrivalStreak??0,
    nextPollAt:overrides.nextPollAt??0,
    consecutiveErrors:overrides.consecutiveErrors??0,
    updatedAt:overrides.updatedAt??now()
  });
}

it('skips scheduled poller when TELEMETRY_HOSTNAME is set (Option B priority)',async()=>{
  const env=envConfig({TELEMETRY_HOSTNAME:'telemetry.ravirgo.com'});
  await seedPollerRelay(env);
  const fn=external(()=>{throw Error('Should not call Tesla API');});
  const res=await runScheduledRelayPoller(env,Date.now());
  expect(res).toMatchObject({skipped:true,processed:0});
  expect(fn).not.toHaveBeenCalled();
});

it('schedules adaptive polling intervals (>10km: 3m, 2~10km: 1m, <=2km: 25s 2nd check)',async()=>{
  const env=envConfig({JUSO_MAP_API_KEY:undefined});
  const nowMs=Date.now();
  await seedPollerRelay(env,{nextPollAt:nowMs-1000});

  // >10km (10 miles ~ 16.09km) -> 3 min
  external(url=>{
    if(url.includes('/vehicle_data?endpoints=')){
      return json({response:{drive_state:{latitude:35.7,longitude:128.5,active_route_miles_to_arrival:10,gps_as_of:Math.floor(nowMs/1000)}}});
    }
    throw Error('Unexpected url: '+url);
  });
  await runScheduledRelayPoller(env,nowMs);
  let saved=await getActiveRelayByVin(env,'TEST-VIN');
  expect(saved?.nextPollAt).toBe(nowMs+180_000);
  expect(saved?.consecutiveErrors).toBe(0);

  // 2~10km (3 miles ~ 4.83km) -> 1 min
  await upsertActiveRelay(env,{...saved!,nextPollAt:nowMs-1000});
  external(url=>{
    if(url.includes('/vehicle_data?endpoints=')){
      return json({response:{drive_state:{latitude:35.83,longitude:128.64,active_route_miles_to_arrival:3,gps_as_of:Math.floor(nowMs/1000)}}});
    }
    throw Error('Unexpected url: '+url);
  });
  await runScheduledRelayPoller(env,nowMs);
  saved=await getActiveRelayByVin(env,'TEST-VIN');
  expect(saved?.nextPollAt).toBe(nowMs+60_000);

  // <=2km (0.1 mile ~ 0.16km) -> waits 25s, runs 2nd check, prefers native WGS and advances
  await upsertActiveRelay(env,{...saved!,nextPollAt:nowMs-1000,arrivalStreak:0});
  const sleepCalls:number[]=[];
  let driveCalls=0;
  let shareCalls=0;
  external(url=>{
    if(url.includes('/vehicle_data?endpoints=')){
      driveCalls++;
      return json({response:{drive_state:{
        latitude:35.7,longitude:128.5,
        native_location_supported:1,native_type:'wgs',
        native_latitude:35.8688,native_longitude:128.6719,
        active_route_miles_to_arrival:0.1,
        gps_as_of:Math.floor(Date.now()/1000)
      }}});
    }
    if(url.endsWith('/command/navigation_request')){
      shareCalls++;
      return json({response:{result:true}});
    }
    throw Error('Unexpected url: '+url);
  });
  await runScheduledRelayPoller(env,nowMs,{sleep:async ms=>{sleepCalls.push(ms);}});
  expect(sleepCalls).toEqual([25_000]);
  expect(driveCalls).toBe(2);
  expect(shareCalls).toBe(1);
  saved=await getActiveRelayByVin(env,'TEST-VIN');
  expect(saved).toMatchObject({currentOrder:2,sentOrders:[1,2],completedOrders:[1],consecutiveErrors:0});
});

it('backs off 3 min on sleep/error, disables after 10 consecutive errors or 6h timeout',async()=>{
  const env=envConfig({JUSO_MAP_API_KEY:undefined});
  const nowMs=Date.now();
  await seedPollerRelay(env,{nextPollAt:nowMs-1000,consecutiveErrors:0});

  external(()=>json({error:'vehicle unavailable'},408));
  await runScheduledRelayPoller(env,nowMs);
  let saved=await getActiveRelayByVin(env,'TEST-VIN');
  expect(saved?.consecutiveErrors).toBe(1);
  expect(saved?.nextPollAt).toBe(nowMs+180_000);

  // 10 consecutive errors -> disable auto_relay_enabled
  await upsertActiveRelay(env,{...saved!,nextPollAt:nowMs-1000,consecutiveErrors:10});
  await runScheduledRelayPoller(env,nowMs);
  saved=await getActiveRelayByVin(env,'TEST-VIN');
  expect(saved?.autoRelayEnabled).toBe(false);

  // 6h timeout -> disable auto_relay_enabled
  await upsertActiveRelay(env,{...saved!,autoRelayEnabled:true,nextPollAt:nowMs-1000,consecutiveErrors:0,updatedAt:Math.floor((nowMs-7*60*60*1000)/1000)});
  await runScheduledRelayPoller(env,nowMs);
  saved=await getActiveRelayByVin(env,'TEST-VIN');
  expect(saved?.autoRelayEnabled).toBe(false);
});
