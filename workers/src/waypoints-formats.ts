import {z} from 'zod';
import {Failure} from './utils';

export const wireFormat=z.enum(['PLACE_ID','RAW_COORDINATES','RAW_ADDRESS','RAW_WAYPOINTS']);
export type WireFormat=z.infer<typeof wireFormat>;
const text=z.string().min(1).max(4096).refine(s=>s.trim().length>0&&
 !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s)&&new TextEncoder().encode(s).length<=4096);
const decimal=z.string().max(24).regex(/^[+-]?(?:\d{1,3}(?:\.\d+)?|\.\d+)$/);
export const experimentSchema=z.discriminatedUnion('format',[
 z.object({format:z.literal('RAW_COORDINATES'),coordinates:z.array(z.tuple([decimal,decimal])).min(2).max(16),
  wireOverride:text.optional()}),
 z.object({format:z.literal('RAW_ADDRESS'),addresses:z.array(text.max(512)).min(2).max(16)}),
 z.object({format:z.literal('RAW_WAYPOINTS'),waypoints:text})
]);
export type Experiment=z.infer<typeof experimentSchema>;

export function experimentWire(input:Experiment){
 let waypoints:string;
 let count:number|null;
 if(input.format==='RAW_COORDINATES'){
  if(input.coordinates.some(([lat,lon])=>Math.abs(Number(lat))>90||Math.abs(Number(lon))>180))
   throw new Failure('WAYPOINTS_COORDINATES_OUT_OF_RANGE');
  const ordered=input.coordinates.flat();
  waypoints=input.wireOverride??ordered.join(',');
  const tokens=waypoints.split(/ *[,;|:] */);
  if(tokens.length!==ordered.length||tokens.some((token,i)=>token!==ordered[i]))
   throw new Failure('WAYPOINTS_COORDINATE_OVERRIDE_MISMATCH');
  count=input.coordinates.length;
 }else if(input.format==='RAW_ADDRESS'){
  waypoints=input.addresses.join(',');
  count=input.addresses.length;
 }else{
  waypoints=input.waypoints;
  count=null;
 }
 if(!text.safeParse(waypoints).success)throw new Failure('INVALID_REQUEST');
 return {wire:{command:'navigation_waypoints_request',body:{waypoints}},count};
}
