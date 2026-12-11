import {z} from 'zod';
import {Failure} from './utils';

export const waypointImplementation=z.enum(['custom','tesla-http','maps2tesla']);
export const pythonProfile=z.enum(['1.24.0','1.25.0']);
export const vcpTrialCase=z.enum(['CASE_1_LANDMARK_SINGLE','CASE_2_WITH_TRIP_PLAN','CASE_3_COORDINATE_REFID']);
export type VcpTrialCase=z.infer<typeof vcpTrialCase>;
export const coordinateRefIds=['37.554599,126.971647','37.460191,126.440696'] as const;
export const waypointPoint=z.object({kind:z.enum(['place','coordinates','address','raw']),value:z.string().min(1).max(4096)}).strict();
export type WaypointImplementation=z.infer<typeof waypointImplementation>;
export type PythonProfile=z.infer<typeof pythonProfile>;
export type WaypointPoint=z.infer<typeof waypointPoint>;

const decimal=/^[+-]?(?:\d{1,3}(?:\.\d+)?|\.\d+)$/;
const plain=(value:string)=>value.trim().length>0&&!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)&&new TextEncoder().encode(value).length<=4096;

export function waypointBody(points:WaypointPoint[],implementation:WaypointImplementation,profile?:PythonProfile){
 const kind=points[0]?.kind;
 if(!kind||points.length>16||points.some(point=>point.kind!==kind)||
    implementation==='maps2tesla'&&kind!=='place'||profile&&implementation!=='maps2tesla')throw new Failure('UNSUPPORTED_INPUT',422);
 if(kind==='place'){
  if(points.some(({value})=>!/^[A-Za-z0-9_-]{10,512}$/.test(value.trim())))throw new Failure('UNSUPPORTED_INPUT',422);
  return {waypoints:points.map(({value})=>'refId:'+value.trim()).join(',')};
 }
 if(kind==='raw'&&points.length!==1)throw new Failure('UNSUPPORTED_INPUT',422);
 if(points.some(({value})=>!plain(value)))throw new Failure('INVALID_REQUEST');
 const values=points.map(({value})=>{
  if(kind!=='coordinates')return value;
  const [lat,lon,...rest]=value.trim().split(/ *, */);
  if(!lat||!lon||rest.length||[lat,lon].some(v=>v.length>24||!decimal.test(v))||Math.abs(Number(lat))>90||Math.abs(Number(lon))>180)
   throw new Failure('WAYPOINTS_COORDINATES_OUT_OF_RANGE');
  return lat+','+lon;
 });
 const waypoints=values.join(',');
 if(!plain(waypoints))throw new Failure('INVALID_REQUEST');
 return {waypoints,format:kind==='coordinates'?'RAW_COORDINATES':kind==='address'?'RAW_ADDRESS':'RAW_WAYPOINTS'} as const;
}
