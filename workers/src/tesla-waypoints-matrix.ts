import {z} from 'zod';
import type {Env,TrialPlaceEvidence} from './types';
import {bytes,decrypt,encrypt,Failure,now,url64} from './utils';

export const matrixCase=z.enum(['T-01','T-02A','T-02B','T-02C','T-02D','T-03A','T-03B','T-04A','T-04B','T-04C','T-04D','T-05B','T-05C','T-05D','T-06C','T-06D','T-06E']);
export type MatrixCase=z.infer<typeof matrixCase>;
export const matrixCounts:Record<MatrixCase,number>={
 'T-01':1,'T-02A':2,'T-02B':2,'T-02C':3,'T-02D':3,'T-03A':2,'T-03B':1,
 'T-04A':2,'T-04B':2,'T-04C':2,'T-04D':2,'T-05B':3,'T-05C':3,'T-05D':3,'T-06C':1,'T-06D':1,'T-06E':1
};
export const gpsRestCase=(id:MatrixCase)=>id==='T-06C';
export const signedGPSCase=(id:MatrixCase):id is 'T-06D'|'T-06E'=>id==='T-06D'||id==='T-06E';
export const restCase=(id:MatrixCase)=>gpsRestCase(id)||id.startsWith('T-05');
export function matrixWire(id:MatrixCase,places:(TrialPlaceEvidence&{name?:string})[],timestampMs:number){
 if(places.length!==matrixCounts[id])throw new Failure('INVALID_REQUEST');
 if(gpsRestCase(id)||signedGPSCase(id)){
  const {latitude:lat,longitude:lon}=places[0].location;
  return {command:'navigation_gps_request',body:{lat,lon,order:0,...(signedGPSCase(id)?{test_case:id}:{})}} as const;
 }
 const coordinates=places.map(({location:{latitude,longitude}})=>[latitude,longitude].map(value=>
  value.toFixed(9).replace(/\.?0+$/u,'')).join(','));
 if(restCase(id)){
  const locations=places.map((place,index)=>id==='T-05C'?coordinates[index]:place.name);
  if(locations.some(label=>!label||label.includes('|')))throw new Failure('PLACE_NAMES_REQUIRED');
  const url=new URL('https://www.google.com/maps/dir/');
  url.search=new URLSearchParams({api:'1',destination:locations[2]!,
   waypoints:locations.slice(0,2).join('|'),travelmode:'driving'}).toString();
  if(id==='T-05D'){
   url.searchParams.set('destination_place_id',places[2].id);
   url.searchParams.set('waypoint_place_ids',places.slice(0,2).map(place=>place.id).join('|'));
  }
  if(url.href.length>2048)throw new Failure('MAP_URL_TOO_LONG');
  return {command:'navigation_request',body:{type:'share_ext_content_raw',value:{'android.intent.extra.TEXT':url.href},
   locale:'ko-KR',timestamp_ms:timestampMs}} as const;
 }
 const waypoints=id==='T-01'||id.startsWith('T-02')?places.map(place=>'refId:'+place.id).join(','):
  id.startsWith('T-03')?coordinates.map(point=>'refId:'+point).join(','):
  id==='T-04D'?coordinates.map(point=>'lat:'+point.replace(',',',lon:')).join(';'):
  coordinates.join(id==='T-04A'?';':id==='T-04C'?'|':',');
 return {command:'navigation_waypoints_request',body:{waypoints,test_case:id,
  ...(['T-02B','T-02D'].includes(id)?{trip_plan_options:{destination_start_soe:80,destination_arrival_soe:50}}:{})}} as const;
}

export async function matrixVehicleKey(env:Env,vin:string){
 const key=await crypto.subtle.importKey('raw',bytes(env.NAVIGATION_TICKET_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return url64(await crypto.subtle.sign('HMAC',key,bytes('waypoints-matrix:'+vin)));
}

export class MatrixRuns {
 constructor(private env:Env,private owner:string){}
 async create(id:string,vehicle:string,summary:unknown){
  await this.env.DB.prepare('INSERT INTO tesla_waypoints_runs(id,owner,vehicle_key,created_at,ciphertext) VALUES(?,?,?,?,?)')
   .bind(id,this.owner,vehicle,now(),await encrypt(summary,this.env.TOKEN_ENCRYPTION_KEY,id)).run();
 }
 async claim(id:string,summary:unknown){
  const result=await this.env.DB.prepare(`UPDATE tesla_waypoints_runs SET attempted=1,lock_until=?,ciphertext=?
   WHERE id=? AND owner=? AND attempted=0 AND NOT EXISTS (
     SELECT 1 FROM tesla_waypoints_runs AS active
     WHERE active.vehicle_key=tesla_waypoints_runs.vehicle_key AND active.lock_until>0 AND active.lock_until>?
   )`).bind(now()+120,await encrypt(summary,this.env.TOKEN_ENCRYPTION_KEY,id),id,this.owner,now()).run();
  if(result.meta.changes!==1)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
 }
 async save(id:string,summary:unknown,release:boolean){
  await this.env.DB.prepare(`UPDATE tesla_waypoints_runs SET ciphertext=?,lock_until=CASE WHEN ? THEN 0 ELSE lock_until END
   WHERE id=? AND owner=?`).bind(await encrypt(summary,this.env.TOKEN_ENCRYPTION_KEY,id),release?1:0,id,this.owner).run();
 }
 async read(id:string){
  const row=await this.env.DB.prepare('SELECT ciphertext FROM tesla_waypoints_runs WHERE id=? AND owner=?').bind(id,this.owner).first<{ciphertext:string}>();
  if(!row)throw new Failure('PLAN_EXPIRED');
  const saved=await decrypt<Record<string,unknown>>(row.ciphertext,this.env.TOKEN_ENCRYPTION_KEY,id);
  return {firmwareVersion:null,vehicleCommandProtocolRequired:null,...saved};
 }
}
