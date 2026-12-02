import {providerReady} from './navigation-readiness';
import {osrmRequest} from './road-provider';
import anchorsData from '../../backend/src/main/resources/anchors.json';
import type { Env, Leg, Point, Route } from './types';
import { coordinate, distance, Failure, httpsBase, round } from './utils';
const anchors: Record<string, {capturedAt: string; anchors: {label: string; coordinate: number[]; snap_distance_m: number}[]}> = anchorsData;
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw new Failure('INVALID_PROVIDER_RESPONSE');return value as Record<string,unknown>;}
function number(value:unknown):number{if(typeof value!=='number'||!Number.isFinite(value))throw new Failure('INVALID_PROVIDER_RESPONSE');return value;}
function xy(value:unknown):[number,number]{if(!Array.isArray(value)||value.length!==2)throw new Failure('INVALID_PROVIDER_RESPONSE');const lon=number(value[0]),lat=number(value[1]);if(Math.abs(lon)>180||Math.abs(lat)>90)throw new Failure('INVALID_PROVIDER_RESPONSE');return value as [number,number];}
export function point(order: number, type: string, name: string, latitude: number, longitude: number): Point {
  coordinate.parse({latitude,longitude});
  return { order, type, name, latitude, longitude, source: 'USER_INPUT', verification: 'NOT_VERIFIED', originalSnapDistanceMeters: null };
}
export async function road(points: Point[], env: Env, includeGeometry=env.FREE_PLAN_MODE!=='true',signal?:AbortSignal): Promise<Pick<Route,'legs'|'status'|'provider'|'geometryStatus'>> {
  if (!env.ROAD_ROUTING_URL) {
    const legs = points.slice(1).map((b,i) => {const a=points[i], km=distance(a.latitude,a.longitude,b.latitude,b.longitude)*1.18;return {fromOrder:i,toOrder:i+1,distanceKm:round(km,2),durationSeconds:Math.ceil(km/55*3600),geometry:null};});
    return { legs, status:'ESTIMATED_NOT_ROAD_ROUTED',provider:'mock-straight-line',geometryStatus:'NOT_AVAILABLE' };
  }
  const coords = points.map(p=>`${p.longitude},${p.latitude}`).join(';');
  const response=await requestRoad(points,env,includeGeometry,coords,signal);
  const routed=roadResponse(points,response,includeGeometry);providerReady(env.ROAD_ROUTING_URL);return routed;
}
async function requestRoad(points:Point[],env:Env,includeGeometry:boolean,coords=points.map(p=>`${p.longitude},${p.latitude}`).join(';'),signal?:AbortSignal,{overview='false',timeout=25000,maxBytes}:{overview?:string;timeout?:number;maxBytes?:number}={}){
  if(!env.ROAD_ROUTING_URL)throw new Failure('ROAD_ROUTE_REQUIRED');
  let response;
  const started=performance.now();
  try {const u=new URL(env.ROAD_ROUTING_URL),base=u.protocol==='http:'&&['localhost','127.0.0.1'].includes(u.hostname)?u.origin:httpsBase(env.ROAD_ROUTING_URL); response = await osrmRequest(env,`${base}/route/v1/driving/${coords}?steps=${includeGeometry}&geometries=geojson&overview=${overview}&generate_hints=false&radiuses=${points.map(()=>100).join(';')}`,{signal},timeout,maxBytes); }
  catch(e) {
    if(e instanceof Failure&&['ROAD_PROVIDER_RATE_LIMIT','ROAD_VERIFICATION_BUSY'].includes(e.code))throw e;
    if(e instanceof Failure&&e.code==='RESPONSE_TOO_LARGE')throw new Failure('INCOMPLETE_ROUTE',503);
    const timeout=e instanceof Failure&&e.code==='UPSTREAM_TIMEOUT'||signal?.reason?.name==='TimeoutError';
    console.warn(JSON.stringify({event:'osrm_route_failure',reason:timeout?'timeout':'connection_failure',elapsedMs:Math.round(performance.now()-started),coordinateCount:points.length}));
    throw new Failure(timeout?'ROAD_PROVIDER_TIMEOUT':'PROVIDER_UNAVAILABLE',503,20);
  }
  if(response.status!==200){
    const diagnostics=env.SAFE_UPSTREAM_DIAGNOSTICS==='true'?{retryAfterSeconds:response.retryAfterSeconds,challenged:response.challenged,...response.diagnostics}:undefined;
    console.warn(JSON.stringify({event:'osrm_route_failure',httpStatus:response.status,elapsedMs:Math.round(performance.now()-started),coordinateCount:points.length,...diagnostics}));
  }else if(env.SAFE_UPSTREAM_DIAGNOSTICS==='true'){
    console.log(JSON.stringify({event:'osrm_route_success',httpStatus:200,elapsedMs:Math.round(performance.now()-started)}));
  }
  return response;
}
export function roadResponse(points:Point[],response:{status:number;data:unknown;challenged?:boolean;retryAfterSeconds?:number},includeGeometry:boolean):Pick<Route,'legs'|'status'|'provider'|'geometryStatus'> {
  if(response.challenged)throw new Failure('ROAD_PROVIDER_CHALLENGE',503);
  if(response.status===429)throw new Failure('ROAD_PROVIDER_RATE_LIMIT',503,response.retryAfterSeconds??30);
  if(response.status===403)throw new Failure('PROVIDER_PERMISSION_DENIED',503);
  if(response.status===400){
    const data=object(response.data),code=data.code;
    const error=new Failure(code==='NoSegment'?'WAYPOINT_TOO_FAR_FROM_ROAD':code==='NoRoute'?'NO_ROAD_ROUTE':'INVALID_PROVIDER_RESPONSE');
    const match=typeof data.message==='string'?data.message.match(/coordinate (\d+)\b/):null;
    if(code==='NoSegment'&&match&&Number(match[1])<points.length)error.context={waypointOrders:[Number(match[1])]};
    throw error;
  }
  if(response.status!==200)throw new Failure('PROVIDER_UNAVAILABLE',503);
  // Validate the provider stream's parsed objects in one pass. Avoid cloning every
  // tuple through nested schemas before constructing the public leg geometry.
  const root=object(response.data);if(root.code!=='Ok')throw new Failure('NO_ROAD_ROUTE');
  if(!Array.isArray(root.routes)||!root.routes.length||!Array.isArray(root.waypoints))throw new Failure('INVALID_PROVIDER_RESPONSE');
  const raw=object(root.routes[0]).legs;
  if(!Array.isArray(raw)||root.waypoints.length!==points.length||raw.length!==points.length-1)throw new Failure('INCOMPLETE_ROUTE');
  root.waypoints.forEach((value,i)=>{const w=object(value),location=xy(w.location),snap=number(w.distance);if(snap<0||snap>100||distance(location[1],location[0],points[i].latitude,points[i].longitude)>.101){const error=new Failure('WAYPOINT_TOO_FAR_FROM_ROAD');error.context={waypointOrders:[i]};throw error;}});
  const legs: Leg[]=raw.map((value,i)=>{
    const l=object(value),meters=number(l.distance),seconds=number(l.duration);
    if(meters<=0||seconds<=0||seconds>2147483647)throw new Failure('INVALID_PROVIDER_RESPONSE');
    if(!includeGeometry)return {fromOrder:i,toOrder:i+1,distanceKm:meters/1000,durationSeconds:Math.ceil(seconds),geometry:null};
    if(!Array.isArray(l.steps))throw new Failure('INVALID_PROVIDER_RESPONSE');
    const geometry:{latitude:number;longitude:number}[]=[];
    for(const step of l.steps){const coordinates=object(object(step).geometry).coordinates;if(!Array.isArray(coordinates))throw new Failure('INVALID_PROVIDER_RESPONSE');for(const value of coordinates){const c=xy(value);geometry.push({latitude:c[1],longitude:c[0]});if(geometry.length>20000)throw new Failure('INCOMPLETE_ROUTE');}}
    if(geometry.length<2 || geometry.length>20000)throw new Failure('INCOMPLETE_ROUTE');
    const first=geometry[0],last=geometry.at(-1)!;
    if(distance(first.latitude,first.longitude,points[i].latitude,points[i].longitude)>.15||distance(last.latitude,last.longitude,points[i+1].latitude,points[i+1].longitude)>.15)throw new Failure('INCOMPLETE_ROUTE');
    return {fromOrder:i,toOrder:i+1,distanceKm:meters/1000,durationSeconds:Math.ceil(seconds),geometry};
  });
  return {legs,status:'ROAD_ROUTED',provider:'OSRM / OpenStreetMap',geometryStatus:includeGeometry?'PROVIDER_GEOMETRY':'NOT_REQUESTED_FREE_PLAN'};
}
export async function route(id: string, lat: number, lng: number, returnLat: number, returnLng: number, stops: number, env: Env): Promise<Route> {
  const {points,warnings}=routePoints(id,lat,lng,returnLat,returnLng);
  return finish(points,await road(points,env),stops*60,'HIGHLIGHT_ONLY',warnings);
}
export function routePoints(id:string,lat:number,lng:number,returnLat:number,returnLng:number) {
  const course=anchors[id]; if(!course)throw new Failure('WAYPOINTS_UNAVAILABLE');
  const points=[point(0,'ORIGIN','출발지',lat,lng)],warnings:string[]=[];
  for(const a of course.anchors){const far=a.snap_distance_m>500;if(far)warnings.push('과거 도로 스냅 거리가 500m를 넘는 경유지가 있어 진입이 불확실합니다.');points.push({...point(points.length,'SCENIC_WAYPOINT',a.label,a.coordinate[1],a.coordinate[0]),source:`OSRM/OSM 스냅 (${course.capturedAt})`,verification:far?'HISTORICAL_SNAP_FAR_ACCESS_UNCERTAIN':'HISTORICAL_SNAP_ACCESS_UNVERIFIED',originalSnapDistanceMeters:a.snap_distance_m});}
  points.push(point(points.length,'RETURN','복귀 지점',returnLat,returnLng));
  for(let i=1;i<points.length;i++)if(distance(points[i-1].latitude,points[i-1].longitude,points[i].latitude,points[i].longitude)<.001)throw new Failure('DUPLICATE_ADJACENT_POINTS');
  warnings.push('경유지와 출발·복귀 지점의 현재 진입 가능 여부는 확인되지 않았습니다.');
  return {points,warnings};
}
export async function verifyCourse(id:string,lat:number,lng:number,returnLat:number,returnLng:number,stopSeconds:number,env:Env):Promise<Route>{
  const {points,warnings}=routePoints(id,lat,lng,returnLat,returnLng);
  const response=await requestRoad(points,env,false),result=roadResponse(points,response,false);
  if(env.ROAD_ROUTING_URL)providerReady(env.ROAD_ROUTING_URL);
  // roadResponse already validates every location, radius, leg count and value.
  const waypoints=(response.data as {waypoints:{location:[number,number]}[]}).waypoints;
  const snapped=points.map((p,i)=>({...p,latitude:waypoints[i].location[1],longitude:waypoints[i].location[0],source:'OSRM / OpenStreetMap',verification:'PROVIDER_SNAP_ACCESS_UNVERIFIED'}));
  warnings.push('도로 연결 검증은 현재 통행·진입 가능성과 안전을 보장하지 않습니다.');
  return finish(snapped,result,stopSeconds,'HIGHLIGHT_ONLY',warnings);
}
export function finish(points: Point[], result: Awaited<ReturnType<typeof road>>, stopSeconds: number, terrainStatus: string, warnings: string[]): Route {
  const drivingSeconds=result.legs.reduce((s,l)=>s+l.durationSeconds,0);
  if(drivingSeconds+stopSeconds>2147483647)throw new Failure('INVALID_PROVIDER_RESPONSE');
  if(result.geometryStatus==='NOT_REQUESTED_FREE_PLAN')warnings.push('거리·시간은 실제 도로 제공자 응답이며 지도 미리보기용 도로선은 별도로 불러옵니다.');
  return {...result,points,distanceKm:round(result.legs.reduce((s,l)=>s+l.distanceKm,0),1),drivingSeconds,stopSeconds,totalSeconds:drivingSeconds+stopSeconds,terrainStatus,warnings,generatedAt:new Date().toISOString()};
}
const maxPreviewCoordinates=12000;
const sameCoordinate=(a:[number,number],b:[number,number])=>a[0]===b[0]&&a[1]===b[1];
function snappedWaypoints(data:Record<string,unknown>){
 return (data.waypoints as unknown[]).map(value=>xy(object(value).location));
}
// OSRM simplifies each leg independently and preserves its snapped endpoints.
// If the earliest and latest ordered matches differ, the overview cannot
// identify the actual boundary. Use OSRM's explicit leg steps in that case.
function overviewBoundaries(line:[number,number][],snaps:[number,number][]){
 const end=line.length-1,last=snaps.length-1;
 if(!sameCoordinate(line[0],snaps[0])||!sameCoordinate(line[end],snaps[last]))return null;
 const indices=[0];
 for(let i=1,at=1;i<last;i++,at++){
  while(at<end&&!sameCoordinate(line[at],snaps[i]))at++;
  if(at===end)return null;
  indices.push(at);
 }
 for(let i=last-1,at=end-1;i>0;i--,at--){
  while(at>indices[i]&&!sameCoordinate(line[at],snaps[i]))at--;
  if(at!==indices[i])return null;
 }
 return [...indices,end];
}
export async function roadSimplified(points:Point[],env:Env,signal?:AbortSignal):Promise<Awaited<ReturnType<typeof road>>>{
 const deadline=signal?AbortSignal.any([signal,AbortSignal.timeout(8000)]):AbortSignal.timeout(8000);
 const previewLimits={timeout:8000,maxBytes:1_000_000};
 const response=await requestRoad(points,env,false,undefined,deadline,{...previewLimits,overview:'simplified'});
 const summary=roadResponse(points,response,false);
 const root=object(response.data),raw=object((root.routes as unknown[])[0]);
 const geometry=object(raw.geometry);
 if(geometry.type!=='LineString'||!Array.isArray(geometry.coordinates)||geometry.coordinates.length<2||geometry.coordinates.length+summary.legs.length-1>maxPreviewCoordinates)throw new Failure('INCOMPLETE_ROUTE');
 const line=geometry.coordinates.map(xy),indices=overviewBoundaries(line,snappedWaypoints(root));
 const collapsedLeg=indices?.slice(1).some((to,i)=>{
  const from=indices[i],start=line[from];
  return sameCoordinate(start,line[to])&&line.slice(from+1,to).every(p=>sameCoordinate(start,p));
 });
 if(!indices||collapsedLeg){
  if(deadline.aborted)throw new Failure('ROAD_PROVIDER_TIMEOUT',503,20);
  const detailed=await requestRoad(points,env,true,undefined,deadline,previewLimits);
  const result=roadResponse(points,detailed,true),snaps=snappedWaypoints(object(detailed.data));
  let count=0;
  for(const [i,leg] of result.legs.entries()){
   const vertices=leg.geometry!,first=vertices[0],last=vertices.at(-1)!;
   count+=vertices.length;
   if(count>maxPreviewCoordinates||!sameCoordinate([first.longitude,first.latitude],snaps[i])||!sameCoordinate([last.longitude,last.latitude],snaps[i+1]))throw new Failure('INCOMPLETE_ROUTE');
   if(!vertices.some(p=>p.longitude!==first.longitude||p.latitude!==first.latitude))throw new Failure('INCOMPLETE_ROUTE');
  }
  return result;
 }
 const legs=summary.legs.map((leg,i)=>({...leg,geometry:line.slice(indices[i],indices[i+1]+1).map(([longitude,latitude])=>({latitude,longitude}))}));
 return {...summary,legs,geometryStatus:'PROVIDER_SIMPLIFIED'};
}
export async function destination(name: string, lat: number, lng: number, originLat: number, originLng: number, env: Env) {
  const points=[point(0,'ORIGIN','도로 검증 출발 기준점',originLat,originLng),point(1,'DESTINATION',name,lat,lng)];
  const response=await requestRoad(points,env,true),result=roadResponse(points,response,true);
  providerReady(env.ROAD_ROUTING_URL!);
  const snaps=snappedWaypoints(object(response.data));
  const verified=points.map((p,i)=>({...p,latitude:snaps[i][1],longitude:snaps[i][0],source:'OSRM / OpenStreetMap',verification:'PROVIDER_SNAP_ACCESS_UNVERIFIED'}));
  return finish(verified,result,0,'UNAVAILABLE',['OSM 도로 연결 검증이며 현재 통행 가능 여부는 미확인입니다.','차량에서 목적지와 경로 안내 상태를 확인하세요.']);
}
