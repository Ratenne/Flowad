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

it('auto-selects KR_RELAY for Korean coordinates, resolves Juso addresses, and skips Google/Proxy',async()=>{
  const env=envConfig();
  const a=await authenticated({},env);
  const t=await makeTicket(env);
  let jusoCalls=0;
  const http=external(url=>{
    if(url===jusoAddressUrl){
      jusoCalls++;
      return jusoCalls===1?makeJusoResponse('서울특별시 중구 한강대로 405'):new Response('down',{status:503});
    }
    throw Error('Unexpected external call: '+url);
  });
  const res=await a.post('navigation/multi/preview',{ticket:t});
  expect(res.status).toBe(200);
  const data=await res.json() as {
    strategy:string;
    stops:Array<{order:number;roadAddress:string|null;addressSource:string;plannedMethod:string}>;
    relay:{currentOrder:number;sentOrders:number[];completedOrders:number[]};
  };
  expect(data.strategy).toBe('KR_RELAY');
  expect(data.relay).toEqual({currentOrder:0,sentOrders:[],completedOrders:[]});
  expect(data.stops).toHaveLength(2);
  expect(data.stops[0]).toMatchObject({order:1,roadAddress:'서울특별시 중구 한강대로 405',addressSource:'JUSO_MAP',plannedMethod:'C03_ADDRESS'});
  expect(data.stops[1]).toMatchObject({order:2,roadAddress:null,addressSource:'NONE',plannedMethod:'C01_GPS'});
  expect(http).toHaveBeenCalledTimes(2);
});

it('keeps WAYPOINTS for non-Korean coordinates or explicit WAYPOINTS override',async()=>{
  const env=envConfig();
  const a=await authenticated({},env);
  const overseasTicket=await makeTicket(env,[[35.6812,139.7671,'도쿄역'],[35.6586,139.7454,'도쿄타워']]);
  const http=external(()=>{throw Error('No Juso expected for WAYPOINTS');});
  const r1=await a.post('navigation/multi/preview',{ticket:overseasTicket});
  expect(await r1.json()).toMatchObject({strategy:'WAYPOINTS'});
  const krTicket=await makeTicket(env);
  const r2=await a.post('navigation/multi/preview',{ticket:krTicket,strategy:'WAYPOINTS'});
  expect(await r2.json()).toMatchObject({strategy:'WAYPOINTS'});
  expect(http).not.toHaveBeenCalled();
});

it('returns 409 VEHICLE_ASLEEP when offline and wakes vehicle when wakeIfAsleep is true',async()=>{
  vi.useFakeTimers();
  try{
    const env=envConfig({JUSO_MAP_API_KEY:undefined});
    const a=await authenticated({},env);
    const t=await makeTicket(env);
    const preview=await(await a.post('navigation/multi/preview',{ticket:t})).json() as {planId:string};
    let state='asleep';
    let wakeCalls=0;
    const gpsBodies:unknown[]=[];
    external((url,init)=>{
      if(url===AUDIENCE+'/api/1/vehicles/TEST-VIN')return json({response:{state}});
      if(url.endsWith('/wake_up')){wakeCalls++;state='online';return json({response:{state:'online'}});}
      if(url.includes('/vehicle_data?endpoints='))return json({response:{drive_state:{latitude:37.56,longitude:126.97,active_route_destination:null,active_route_latitude:null,active_route_longitude:null,shift_state:'P'}}});
      if(url.endsWith('/command/navigation_gps_request')){gpsBodies.push(JSON.parse(String(init?.body)));return json({response:{result:true}});}
      throw Error('Unexpected url: '+url);
    });
    const asleepRes=await a.post('navigation/relay/send',{planId:preview.planId,order:1});
    expect(asleepRes.status).toBe(409);
    expect(await asleepRes.json()).toMatchObject({ok:false,code:'VEHICLE_ASLEEP'});
    expect(wakeCalls).toBe(0);

    const wakePromise=a.post('navigation/relay/send',{planId:preview.planId,order:1,wakeIfAsleep:true});
    await vi.runAllTimersAsync();
    const wakeRes=await wakePromise;
    expect(wakeRes.status).toBe(200);
    expect(wakeCalls).toBe(1);
    expect(gpsBodies).toEqual([{lat:37.5546,lon:126.9716,order:0}]);
    expect(await wakeRes.json()).toMatchObject({order:1,method:'C01_GPS',routeVerified:false,nextOrder:2});
  }finally{vi.useRealTimers();}
});

it('verifies C03_ADDRESS route changes and falls back to C01_GPS on C03 failure',async()=>{
  vi.useFakeTimers();
  try{
    const env=envConfig();
    const a=await authenticated({},env);
    const t=await makeTicket(env);
    external(url=>{
      if(url===jusoAddressUrl)return makeJusoResponse('서울특별시 중구 한강대로 405');
      throw Error('Unexpected url during preview: '+url);
    });
    const preview=await(await a.post('navigation/multi/preview',{ticket:t})).json() as {planId:string};
    let driveCalls=0;
    let c03Mode:'ok-changed'|'ok-unchanged'|'fail'='ok-changed';
    const calls:Array<{url:string;body?:unknown}>=[];
    external((url,init)=>{
      calls.push({url,body:init?.body?JSON.parse(String(init.body)):undefined});
      if(url===AUDIENCE+'/api/1/vehicles/TEST-VIN')return json({response:{state:'online'}});
      if(url.includes('/vehicle_data?endpoints=')){
        driveCalls++;
        if(c03Mode==='ok-changed'&&driveCalls%2===0){
          return json({response:{drive_state:{latitude:37.56,longitude:126.97,active_route_destination:'서울역',active_route_latitude:37.5546,active_route_longitude:126.9716,shift_state:'P'}}});
        }
        return json({response:{drive_state:{latitude:37.56,longitude:126.97,active_route_destination:'기존 목적지',active_route_latitude:37.5,active_route_longitude:126.9,shift_state:'D'}}});
      }
      if(url.endsWith('/command/navigation_request')){
        if(c03Mode==='fail')return json({error:'server_error'},500);
        return json({response:{result:true}});
      }
      if(url.endsWith('/command/navigation_gps_request'))return json({response:{result:true}});
      throw Error('Unexpected url: '+url);
    });

    const p1=a.post('navigation/relay/send',{planId:preview.planId,order:1});
    await vi.runAllTimersAsync();
    const r1=await(await p1).json() as {method:string;routeVerified:boolean;warningCode?:string;nextOrder:number};
    expect(r1).toMatchObject({method:'C03_ADDRESS',routeVerified:true,nextOrder:2});
    expect(r1.warningCode).toBeUndefined();

    c03Mode='ok-unchanged';
    const p2=a.post('navigation/relay/send',{planId:preview.planId,order:2});
    await vi.runAllTimersAsync();
    const r2=await(await p2).json() as {method:string;routeVerified:boolean;warningCode?:string;nextOrder:number|null;relay:{completedOrders:number[];currentOrder:number}};
    expect(r2).toMatchObject({method:'C03_ADDRESS',routeVerified:false,warningCode:'ROUTE_NOT_CONFIRMED',nextOrder:null});
    expect(r2.relay.completedOrders).toContain(1);
    expect(r2.relay.currentOrder).toBe(2);

    c03Mode='fail';
    const p3=a.post('navigation/relay/send',{planId:preview.planId,order:1});
    await vi.runAllTimersAsync();
    const r3=await(await p3).json();
    expect(r3).toMatchObject({method:'C01_GPS',routeVerified:false,nextOrder:2});
    expect(calls.some(c=>c.url.endsWith('/command/navigation_gps_request')&&JSON.stringify(c.body)===JSON.stringify({lat:37.5546,lon:126.9716,order:0}))).toBe(true);
  }finally{vi.useRealTimers();}
});

it('returns lightweight drive state from GET /api/tesla/navigation/relay/status',async()=>{
  const env=envConfig();
  const a=await authenticated({},env);
  external(url=>{
    if(url.includes('/vehicle_data?endpoints=')){
      return json({response:{drive_state:{latitude:37.5546,longitude:126.9716,active_route_destination:'서울역',active_route_latitude:37.5546,active_route_longitude:126.9716,shift_state:'D'}}});
    }
    throw Error('Unexpected url: '+url);
  });
  const res=await call('/api/tesla/navigation/relay/status',undefined,{headers:a.headers,env});
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({latitude:37.5546,longitude:126.9716,activeRouteDestination:'서울역',activeRouteLatitude:37.5546,activeRouteLongitude:126.9716,shiftState:'D',locationGranted:true});
});
