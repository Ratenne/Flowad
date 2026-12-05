import type {Context,Hono} from 'hono';
import {z} from 'zod';
import type {Lease} from './repository';
import {configured,TeslaClient} from './tesla-client';
import {commandAcceptance,destinationBeforeSend,gpsNavigationCommand,maxNavigationStops,observesDestinationTransition,verifiedNavigationItinerary} from './tesla-navigation';
import type {Bindings,Env,GpsTrialEntry,Plan,Session} from './types';
import {Failure,now} from './utils';

type C=Context<Bindings>;
type TrialPlan=Plan & {gpsTrial:NonNullable<Plan['gpsTrial']>};
const id=z.object({planId:z.uuid()}).strict();
const visit=z.number().int().min(1).max(maxNavigationStops);
const sendInput=id.extend({visitOrder:visit,gpsOrder:z.union([z.literal(0),z.literal(1),z.literal(2)]),parked:z.literal(true),acceptRouteReplacement:z.literal(true)});
const reportInput=id.extend({visitOrder:visit,report:z.enum(['GUIDANCE_STARTED','STOP_ADDED','DESTINATION_REPLACED','PLACE_ONLY','ARROW_REQUIRED','NO_CHANGE','ERROR'])});
const vehicleInfo=z.object({response:z.object({state:z.string(),granular_access:z.object({hide_private:z.boolean().optional()}).optional()})});
const previewInput=z.object({ticket:z.string().min(1).max(65536),courseName:z.string().trim().min(1).max(300)}).strict();
const unknownErrors=new Set(['COMMAND_TIMEOUT','COMMAND_RESULT_UNKNOWN']);

export function gpsTrialEnabled(env:Env){
 return env.TESLA_GPS_TRIAL_ENABLED==='true'&&env.TESLA_MULTI_STOP_MODE==='enabled'&&env.TESLA_MULTI_STOP_SEND_ENABLED==='true'&&configured(env);
}
export function gpsTrialPlan(plan:Plan|undefined):plan is TrialPlan{
 return plan?.mode==='GPS_TRIAL'&&!!plan.gpsTrial;
}
export function requireNoGpsTrial(session:Session){
 if(gpsTrialPlan(session.plan)&&session.plan.pending)throw new Failure('GPS_TRIAL_IN_PROGRESS',409);
}
function ownsVehicle(s:Session,p:Plan){
 return !!s.tokens&&s.selected===p.vehicle&&Object.hasOwn(s.vehicles,p.vehicle);
}
function trialView(p:TrialPlan,s:Session,env:Env){
 const t=p.gpsTrial,expired=p.expires<=now(),visitOrder=t.entries.length+1;
 const canSend=t.phase==='READY'&&!expired&&gpsTrialEnabled(env)&&ownsVehicle(s,p)&&!!s.commands;
 const current=canSend?gpsNavigationCommand(p.stops[visitOrder-1],visitOrder===1?0:2):undefined;
 return {planId:p.id,mode:p.mode,courseId:t.courseId,courseName:t.courseName,vehicleName:t.vehicleName,phase:t.phase,expired,
  expiresAt:p.expires,canSend,vehicleReady:ownsVehicle(s,p)&&!!s.commands,
  stops:p.stops.map(({order,kind,name})=>({visitOrder:order,kind,name})),
  next:current?{visitOrder,...current}:null,entries:t.entries};
}
export function observeGpsTrialDestination(s:Session,env:Env,at:number){
 const p=s.plan;
 if(!gpsTrialPlan(p)||!p.pending||p.gpsTrial.entries.length!==1||p.status!=='API_ACCEPTED')return;
 const first=p.gpsTrial.entries[0];
 if(first.activeDestination==='CONFIRMED')return;
 const observed=observesDestinationTransition(p,s.activeDestination,at)?'CONFIRMED':'UNCONFIRMED';
 if(first.activeDestination===observed)return;
 first.activeDestination=observed;
 if(env.SAFE_UPSTREAM_DIAGNOSTICS==='true')
  console.info(JSON.stringify({event:'tesla_gps_trial_destination',testSessionId:p.id,visitOrder:first.visitOrder,activeDestination:observed}));
}
export function mountTeslaGpsTrial(tesla:Hono<Bindings>,lease:(c:C)=>Lease,selected:(s:Session)=>string,label:(s:Session,vehicle:string)=>string){
 const route='/navigation/gps-trial';
 const read=async<T extends z.ZodType>(c:C,schema:T):Promise<z.infer<T>>=>{
  const parsed=schema.safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)throw new Failure('INVALID_REQUEST');
  return parsed.data;
 };
 function find(s:Session,planId:string){
  if(!gpsTrialPlan(s.plan)||s.plan.id!==planId)throw new Failure('GPS_TRIAL_NOT_FOUND');
  return s.plan;
 }
 function authorize(c:C,s:Session){
  if(!gpsTrialEnabled(c.env))throw new Failure('GPS_TRIAL_DISABLED',403);
  const vehicle=selected(s);
  if(!s.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED',403);
  return vehicle;
 }
 tesla.post(route+'/status',c=>{
  const s=lease(c).data;
  return c.json({trial:gpsTrialPlan(s.plan)?trialView(s.plan,s,c.env):null});
 });
 tesla.post(route+'/prepare',async c=>{
  const s=lease(c).data,vehicle=authorize(c,s);
  if(gpsTrialPlan(s.plan))throw new Failure('GPS_TRIAL_IN_PROGRESS',409);
  if(s.plan?.pending)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  const input=await read(c,previewInput),trusted=await verifiedNavigationItinerary(input.ticket,c.env);
  const p:TrialPlan={id:crypto.randomUUID(),mode:'GPS_TRIAL',vehicle,expires:trusted.expiresAt,
   stops:trusted.stops.map(({order,kind,name,latitude,longitude,navigationText})=>({order,kind,name,latitude,longitude,navigationText})),
   attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:true,roadVerified:true,
   gpsTrial:{courseId:trusted.courseId,courseName:input.courseName,vehicleName:label(s,vehicle),phase:'READY',entries:[]}};
  s.plan=p;
  return c.json(trialView(p,s,c.env));
 });
 tesla.post(route+'/send',async c=>{
  const l=lease(c),s=l.data,input=await read(c,sendInput),p=find(s,input.planId),t=p.gpsTrial;
  if(p.vehicle!==authorize(c,s)||p.expires<=now())throw new Failure('PLAN_EXPIRED');
  if(t.phase!=='READY'||input.visitOrder!==t.entries.length+1)throw new Failure('GPS_TRIAL_STEP_BLOCKED',409);
  const stop=p.stops[input.visitOrder-1],wire=gpsNavigationCommand(stop,input.gpsOrder);
  const client=new TeslaClient(c.env,l),base='/api/1/vehicles/'+encodeURIComponent(s.vehicles[p.vehicle]);
  await client.access();
  if(!s.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED',403);
  const vehicle=vehicleInfo.safeParse(await client.get(base));
  if(!vehicle.success||vehicle.data.response.state!=='online')throw new Failure('OFFLINE_OR_ASLEEP');
  if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
  const entry:GpsTrialEntry={visitOrder:input.visitOrder,gpsOrder:wire.body.order,command:wire.command,sentAt:Date.now(),
   httpStatus:null,result:null,reason:null,elapsedMs:null,acceptance:'UNKNOWN',error:'COMMAND_RESULT_UNKNOWN',activeDestination:'NOT_CHECKED'};
  if(input.visitOrder===1&&s.locationGranted&&!vehicle.data.response.granular_access?.hide_private)
   p.destinationBeforeSend=destinationBeforeSend(s.activeDestination,p.vehicle,stop,entry.sentAt);
  t.entries.push(entry);t.phase='REVIEW';p.attempted=input.visitOrder;p.status='SENDING';
  // Capture the attempt before the POST. A dropped Worker response leaves REVIEW.
  await l.save();
  const started=Date.now();
  try{
   if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
   const raw=await client.command(base+'/command/'+wire.command,wire.body,diagnostics=>Object.assign(entry,diagnostics));
   entry.acceptance=commandAcceptance(raw);
   if(entry.acceptance==='REJECTED')entry.error='COMMAND_REJECTED';
   if(entry.acceptance==='ACCEPTED'){delete entry.error;p.acceptedAt=Date.now();}
  }catch(e){
   entry.error=e instanceof Failure?e.code:'COMMAND_RESULT_UNKNOWN';
   if(!unknownErrors.has(entry.error))entry.acceptance='REJECTED';
  }finally{
   entry.elapsedMs=Math.max(0,Date.now()-started);
   p.status=entry.acceptance==='ACCEPTED'?'API_ACCEPTED':'API_FAILED';
  }
  if(c.env.SAFE_UPSTREAM_DIAGNOSTICS==='true')
   console.info(JSON.stringify({event:'tesla_gps_trial_command',testSessionId:p.id,...entry}));
  return c.json(trialView(p,s,c.env));
 });
 tesla.post(route+'/report',async c=>{
  const s=lease(c).data,input=await read(c,reportInput),p=find(s,input.planId),t=p.gpsTrial;
  const entry=t.entries.at(-1);
  if(t.phase!=='REVIEW'||!entry||entry.visitOrder!==input.visitOrder)throw new Failure('GPS_TRIAL_STEP_BLOCKED',409);
  const positive=input.report==='GUIDANCE_STARTED'||input.report==='STOP_ADDED';
  if(positive&&(!ownsVehicle(s,p)||entry.acceptance!=='ACCEPTED'||input.report!==(input.visitOrder===1?'GUIDANCE_STARTED':'STOP_ADDED')))
   throw new Failure('GPS_TRIAL_OBSERVATION_REQUIRED');
  entry.report=input.report;entry.reportedAt=Date.now();
  t.phase=positive?(t.entries.length===p.stops.length?'COMPLETED':'READY'):'STOPPED';
  if(t.phase!=='READY')p.pending=false;
  if(c.env.SAFE_UPSTREAM_DIAGNOSTICS==='true')
   console.info(JSON.stringify({event:'tesla_gps_trial_observation',testSessionId:p.id,visitOrder:entry.visitOrder,report:entry.report,reportedAt:entry.reportedAt}));
  return c.json(trialView(p,s,c.env));
 });
 tesla.post(route+'/stop',async c=>{
  const s=lease(c).data,input=await read(c,id),p=find(s,input.planId);
  if(p.gpsTrial.phase!=='COMPLETED')p.gpsTrial.phase='STOPPED';
  p.pending=false;
  return c.json(trialView(p,s,c.env));
 });
 tesla.post(route+'/reset',async c=>{
  const s=lease(c).data,input=await read(c,id),p=find(s,input.planId);
  if(p.pending)throw new Failure('GPS_TRIAL_STOP_REQUIRED',409);
  delete s.plan;
  return c.json({trial:null});
 });
}
