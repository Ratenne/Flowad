import {it,expect,vi} from 'vitest';
import {authenticated,call,config,external,json} from './helpers';
import {point,finish} from '../src/routing';
import {issue} from '../src/tickets';
import {jusoAddressUrl} from '../src/juso-address';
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
