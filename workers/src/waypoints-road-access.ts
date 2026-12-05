import {z} from 'zod';
import {osrmRequest} from './road-provider';
import type {Coordinate,Env,TrialPlaceEvidence,TrialRoadIssue} from './types';
import {coordinate,distance,Failure,httpsBase} from './utils';

const radius=100;
const snapSchema=z.object({location:z.tuple([z.number().min(-180).max(180),z.number().min(-90).max(90)]),distance:z.number().nonnegative()});
const waypointsSchema=z.object({code:z.literal('Ok'),waypoints:z.array(snapSchema)});
const routeSchema=z.object({routes:z.array(z.object({
 legs:z.array(z.object({distance:z.number().positive(),duration:z.number().positive()}))
})).min(1)});
type Snap=z.infer<typeof snapSchema>;

function providerBase(raw:string){
 const u=new URL(raw);
 return u.protocol==='http:'&&['localhost','127.0.0.1'].includes(u.hostname)?u.origin:httpsBase(raw);
}
function accessIssue(place:TrialPlaceEvidence,issue:TrialRoadIssue){
 place.roadIssue=issue;
 delete place.access;
}
function setSnap(place:TrialPlaceEvidence,snap:Snap,method:'NEAREST'|'ROUTE'){
 const location=coordinate.parse({longitude:snap.location[0],latitude:snap.location[1]});
 const meters=distance(place.location.latitude,place.location.longitude,location.latitude,location.longitude)*1000;
 // OSRM returns one waypoint per input in input order. Check proximity and
 // agreement with the reported distance, allowing for projection and rounding.
 if(snap.distance>radius||meters>radius){accessIssue(place,'ROAD_ACCESS_SNAP_TOO_FAR');return;}
 if(Math.abs(meters-snap.distance)>5){accessIssue(place,'OSRM_INVALID_ROAD_RESPONSE');return;}
 place.access={location,meters:snap.distance,method};
 delete place.roadIssue;
}
const xy=(p:Coordinate)=>p.longitude+','+p.latitude;
const errorCode=z.object({code:z.string(),message:z.string().optional()});
function unavailable(error:unknown):TrialRoadIssue{
 return error instanceof Failure&&error.code==='ROAD_PROVIDER_RATE_LIMIT'?'ROAD_PROVIDER_RATE_LIMIT':'ROAD_ACCESS_UNAVAILABLE';
}
async function nearest(place:TrialPlaceEvidence,env:Env,base:string,signal:AbortSignal){
 try{
  const res=await osrmRequest(env,`${base}/nearest/v1/driving/${xy(place.location)}?number=1&radiuses=${radius}&generate_hints=false`,{signal},5000,16000);
  const error=errorCode.safeParse(res.data).data;
  if((res.status===404&&!error)||([400,404].includes(res.status)&&error?.code==='InvalidService')){
   place.nearestUnsupported=true;
   accessIssue(place,'OSRM_NEAREST_UNSUPPORTED');
  }else if((res.status===400||res.status===200)&&error?.code==='NoSegment')accessIssue(place,'ROAD_ACCESS_NO_SEGMENT');
  else if(res.status!==200)accessIssue(place,res.status===429?'ROAD_PROVIDER_RATE_LIMIT':'ROAD_ACCESS_UNAVAILABLE');
  else{
   const parsed=waypointsSchema.safeParse(res.data);
   if(parsed.success&&parsed.data.waypoints.length===1)setSnap(place,parsed.data.waypoints[0],'NEAREST');
   else accessIssue(place,'OSRM_INVALID_ROAD_RESPONSE');
  }
 }catch(error){accessIssue(place,unavailable(error));}
}
async function route(places:TrialPlaceEvidence[],env:Env,base:string,signal:AbortSignal,split=true):Promise<void>{
 const unchecked=places.filter(p=>!p.access);
 if(!unchecked.length)return;
 if(places.length<2||new Set(places.map(p=>xy(p.location))).size<2)return;
 try{
  signal.throwIfAborted();
  const radiuses=places.map(()=>radius).join(';');
  const url=`${base}/route/v1/driving/${places.map(p=>xy(p.location)).join(';')}?overview=false&steps=false&alternatives=false&radiuses=${radiuses}&generate_hints=false`;
  const res=await osrmRequest(env,url,{signal},5000,32000);
  const error=errorCode.safeParse(res.data).data;
  if((res.status===400||res.status===200)&&error&&(error.code==='NoSegment'||error.code==='NoRoute')){
   // NoSegment names an individual input when the provider can identify it.
   // NoRoute describes the itinerary, so it cannot prove any input inaccessible.
   const index=error.code==='NoSegment'?Number(error.message?.match(/coordinate (\d+)\b/i)?.[1]):NaN;
   if(Number.isInteger(index)&&places[index]&&!places[index].access){
    accessIssue(places[index],'ROAD_ACCESS_NO_SEGMENT');
    const remaining=places.filter((_,i)=>i!==index);
    if(remaining.length===1&&!remaining[0].access)accessIssue(remaining[0],'ROAD_ACCESS_CONNECTION_UNCONFIRMED');
    else await route(remaining,env,base,signal,split);
    return;
   }
   unchecked.forEach(place=>accessIssue(place,'ROAD_ACCESS_CONNECTION_UNCONFIRMED'));
   if(split&&places.length>2){
    for(let i=1;i<places.length&&!signal.aborted;i++)await route(places.slice(i-1,i+1),env,base,signal,false);
   }
   return;
  }
  if(res.status!==200){
   unchecked.forEach(place=>accessIssue(place,res.status===404?'OSRM_ROUTE_UNSUPPORTED':res.status===429?'ROAD_PROVIDER_RATE_LIMIT':'ROAD_ACCESS_UNAVAILABLE'));
   return;
  }
  const snaps=waypointsSchema.safeParse(res.data),routes=routeSchema.safeParse(res.data);
  if(!snaps.success||snaps.data.waypoints.length!==places.length||!routes.success||
     !routes.data.routes.some(r=>r.legs.length===places.length-1)){
   unchecked.forEach(place=>accessIssue(place,'OSRM_INVALID_ROAD_RESPONSE'));
   return;
  }
  for(const [i,place] of places.entries())if(!place.access)setSnap(place,snaps.data.waypoints[i],'ROUTE');
 }catch(error){unchecked.forEach(place=>accessIssue(place,unavailable(error)));}
}

export async function checkTrialRoads(places:TrialPlaceEvidence[],env:Env,nearestUnsupported=false){
 const pending=places.filter(p=>!p.access);
 if(!pending.length)return;
 let base:string;
 try{
  if(!env.ROAD_ROUTING_URL)throw new Failure('ROAD_ROUTE_REQUIRED');
  base=providerBase(env.ROAD_ROUTING_URL);
 }catch{
  pending.forEach(p=>accessIssue(p,'ROAD_ROUTE_REQUIRED'));
  return;
 }
 const signal=AbortSignal.timeout(30000);
 const batchFallback=nearestUnsupported;
 if(!nearestUnsupported){
  await nearest(pending[0],env,base,signal);
  nearestUnsupported=pending[0].nearestUnsupported===true;
  if(!nearestUnsupported){
   await Promise.all(pending.slice(1).map(p=>nearest(p,env,base,signal)));
   nearestUnsupported=pending.some(p=>p.nearestUnsupported);
  }
 }
 if(nearestUnsupported){
  for(const p of pending.filter(p=>!p.access&&(batchFallback||!p.roadIssue||p.roadIssue==='OSRM_NEAREST_UNSUPPORTED'||p.nearestUnsupported))){
   p.nearestUnsupported=true;
   accessIssue(p,'OSRM_NEAREST_UNSUPPORTED');
  }
  const candidates=places.filter(p=>p.access||p.roadIssue==='OSRM_NEAREST_UNSUPPORTED');
  await route(candidates,env,base,signal);
 }
}

// Retain a confirmed road failure in the optional result if a later check
// cannot reach OSRM or cannot interpret its reply.
export function preserveRoadFailure(previous:TrialPlaceEvidence,place:TrialPlaceEvidence){
 const definite=previous.roadIssue==='ROAD_ACCESS_NO_SEGMENT'||previous.roadIssue==='ROAD_ACCESS_SNAP_TOO_FAR';
 const unavailable=place.roadIssue==='ROAD_ACCESS_UNAVAILABLE'||place.roadIssue==='OSRM_NEAREST_UNSUPPORTED'||
  place.roadIssue==='OSRM_ROUTE_UNSUPPORTED'||place.roadIssue==='OSRM_INVALID_ROAD_RESPONSE'||place.roadIssue==='ROAD_PROVIDER_RATE_LIMIT';
 if(!place.access&&definite&&unavailable)place.roadIssue=previous.roadIssue;
}
