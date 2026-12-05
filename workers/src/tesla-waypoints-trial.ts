import type {Context,Hono} from 'hono';
import {z} from 'zod';
import {lookupTrialPlace,placeId,searchTrialPlaces} from './google-places';
import {checkTrialRoads,preserveRoadFailure,roadReviewAllowed} from './waypoints-road-access';
import type {Lease} from './repository';
import {configured,TeslaClient} from './tesla-client';
import {commandAcceptance,maxNavigationStops,waypointNavigationCommand} from './tesla-navigation';
import type {Bindings,Env,Plan,Session,TrialPlaceEvidence,WaypointsTrial} from './types';
import {bytes,Failure,hash,now} from './utils';

export const waypointsTrialActions=['status','search','verify','dry-run','send','report','reset'];
const route='/navigation/waypoints-trial/';
const command='navigation_waypoints_request';
const planInput=z.object({planId:z.uuid()});
const placeIds=z.array(placeId).min(2).max(maxNavigationStops)
 .refine(ids=>new Set(ids).size===ids.length);
const actions=z.number().int().min(0).max(200);
const observation=z.object({
 scenario:z.enum(['TWO_NO_ROUTE','THREE_NO_ROUTE','ACTIVE_ROUTE','REVERSED_ORDER','ADDRESS','OTHER']),
 behaviors:z.array(z.enum(['AUTO_GUIDANCE','START_REQUIRED','REGISTRATION_REQUIRED','PARTIAL_WAYPOINTS','FINAL_ONLY',
  'PLACE_ONLY','ROUTE_REPLACED','STOPS_ADDED','NO_CHANGE','OTHER_ERROR'])).min(1).max(10),
 observedCount:z.number().int().min(0).max(50).nullable(),
 observedOrder:z.string().trim().max(2000),
 startActions:actions,addActions:actions,totalActions:actions,
 softwareVersion:z.string().trim().max(80),memo:z.string().trim().max(3000)
}).strict().refine(o=>o.totalActions>=o.startActions+o.addActions);
export type TrialObservation=z.infer<typeof observation> & {source:'USER_REPORTED'; recordedAt:string};
type C=Context<Bindings>;
type TrialPlan=Plan & {waypointsTrial:WaypointsTrial};

export function waypointsTrialEnabled(env:Env){
 const length=env.TESLA_WAYPOINTS_TRIAL_ACCESS_CODE?.length??0;
 return env.TESLA_WAYPOINTS_TRIAL_ENABLED==='true'&&length>=32&&length<=256&&configured(env);
}
function liveEnabled(env:Env){
 return env.TESLA_MULTI_STOP_MODE==='enabled'&&env.TESLA_MULTI_STOP_SEND_ENABLED==='true';
}
async function requireTester(env:Env,accessCode:string){
 if(!waypointsTrialEnabled(env))throw new Failure('WAYPOINTS_TRIAL_DISABLED',403);
 const key=await crypto.subtle.importKey('raw',bytes(env.TESLA_WAYPOINTS_TRIAL_ACCESS_CODE!),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
 const challenge=bytes('flowad-waypoints-trial');
 const submittedKey=await crypto.subtle.importKey('raw',bytes(accessCode),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 if(!await crypto.subtle.verify('HMAC',key,await crypto.subtle.sign('HMAC',submittedKey,challenge),challenge))
  throw new Failure('WAYPOINTS_TRIAL_ACCESS_DENIED',403);
}
const freshPlaces=(s:Session)=>(s.trialPlaces??[]).filter(place=>place.expires>now());
function savePlace(s:Session,{id,location,expires,access,roadIssue,nearestUnsupported}:TrialPlaceEvidence){
 // Store only the ID, bounded coordinates and OSRM evidence in D1.
 s.trialPlaces=[{id,location,expires,access,roadIssue,nearestUnsupported},...freshPlaces(s).filter(previous=>previous.id!==id)].slice(0,50);
}
function placeView<T extends TrialPlaceEvidence>(place:T){
 const roadAccess=place.access?.method==='ROUTE'?'OSRM_ROUTE_DRIVING_ROAD_WITHIN_100M':
  place.access?'OSRM_DRIVING_ROAD_WITHIN_100M':place.roadIssue??'NOT_VERIFIED';
 return {...place,placeIdValidation:'VERIFIED',roadAccess,roadAccessStatus:place.access?'VERIFIED':
  ['ROAD_ACCESS_NO_SEGMENT','ROAD_ACCESS_SNAP_TOO_FAR'].includes(roadAccess)?'BLOCKED':'NOT_VERIFIED'};
}
function roadPolicy(places:(TrialPlaceEvidence|undefined)[]){
 const manualReviewRequired=places.some(place=>!place?.access&&roadReviewAllowed(place?.roadIssue));
 const roadBlocked=places.some(place=>!place?.access&&!roadReviewAllowed(place?.roadIssue));
 return {manualReviewRequired,roadBlocked};
}
function evidenceHash(places:(TrialPlaceEvidence|undefined)[]){
 return hash(JSON.stringify(places.map(p=>p?[p.id,p.location.latitude,p.location.longitude,p.access??p.roadIssue??null]:null)));
}
async function assessRoads(env:Env,s:Session,places:TrialPlaceEvidence[]){
 const previous=places.map(p=>({...p}));
 await checkTrialRoads(places,env,freshPlaces(s).some(p=>p.nearestUnsupported));
 places.forEach((p,i)=>{preserveRoadFailure(previous[i],p);savePlace(s,p);});
}
function apiStatus(p:TrialPlan){
 if(p.status==='SENDING'||(p.attempted&&['COMMAND_TIMEOUT','COMMAND_RESULT_UNKNOWN','SESSION_BUSY'].includes(p.error??'')))return 'RESULT_UNKNOWN';
 if(p.status==='API_ACCEPTED')return 'ACCEPTED';
 if(p.error==='COMMAND_REJECTED')return 'REJECTED';
 return p.error?'API_ERROR':'NOT_SENT';
}
function view(p:TrialPlan,s:Session,env:Env){
 const trial=p.waypointsTrial,places=freshPlaces(s);
 const selectedPlaces=trial.placeIds.map(id=>places.find(place=>place.id===id));
 const currentVerifiedCount=selectedPlaces.filter(Boolean).length;
 const {manualReviewRequired,roadBlocked}=roadPolicy(selectedPlaces);
 const blockers=[
  ...(!liveEnabled(env)?['MULTI_STOP_SEND_DISABLED']:[]),
  ...(p.expires<=now()?['PLAN_EXPIRED']:[]),
  ...(p.status!=='NOT_SENT'||trial.observation?['DUPLICATE_OR_UNCONFIRMED_COMMAND']:[]),
  ...(roadBlocked?['ROAD_ACCESS_NOT_VERIFIED']:[]),
  ...(!trial.dryRunApproval||!trial.roadEvidenceHash?['DRY_RUN_REQUIRED']:[])
 ];
 const wire=waypointNavigationCommand(trial.placeIds);
 return {planId:p.id,strategy:'WAYPOINTS',command,vehicleName:trial.vehicleName,
  stopCount:trial.placeIds.length,commandCount:1,schemaValidated:true,wireRequests:[wire],fulfillsSingleRequestGoal:true,
  manualReviewRequired,canSendWithManualReview:manualReviewRequired&&blockers.length===0,
  roadResults:selectedPlaces.flatMap(place=>place?[placeView(place)]:[]),roadAccessConfirmation:trial.roadAccessConfirmation,
  requestedOrder:trial.placeIds,placeCount:trial.placeIds.length,verifiedCount:trial.placeIds.length,currentVerifiedCount,
  dryRun:trial.dryRunApproval?{status:'DRY_RUN_VALIDATED',schemaValidated:true,plannedCommandCount:1,
   ...wire,approval:trial.dryRunApproval}:null,
  expiresAt:p.expires,canSend:blockers.length===0&&!manualReviewRequired,
  blockers:[...blockers,...(manualReviewRequired?['ROAD_ACCESS_USER_REVIEW_REQUIRED']:[])],pending:p.pending,apiStatus:apiStatus(p),
  attemptedCommands:p.attempted,diagnostics:trial.diagnostics,error:p.error,
  failureStage:p.error?(p.attempted?'TESLA_COMMAND':'VEHICLE_PREFLIGHT'):undefined,
  vehicleConfirmation:trial.observation?'USER_REPORTED':'VEHICLE_NOT_CONFIRMED',observation:trial.observation,
  transport:env.TESLA_COMMAND_PROXY_URL?'EXISTING_PROXY':'EXISTING_FLEET_REST'};
}
function audit(p:TrialPlan,s:Session,env:Env){
 if(env.SAFE_UPSTREAM_DIAGNOSTICS!=='true')return;
 const result=view(p,s,env);
 console.info(JSON.stringify({event:'tesla_waypoints_trial',planId:p.id,strategy:result.strategy,command,
  attemptedCommands:p.attempted,placeCount:result.placeCount,verifiedCount:result.verifiedCount,
  schemaValidated:!!result.dryRun,manualReviewRequired:result.manualReviewRequired,roadAccessConfirmation:result.roadAccessConfirmation,apiStatus:result.apiStatus,error:p.error,failureStage:result.failureStage,...result.diagnostics,
  transport:result.transport,vehicleConfirmation:result.vehicleConfirmation}));
}
export function mountWaypointsTrial(tesla:Hono<Bindings>,lease:(c:C)=>Lease,selected:(s:Session)=>string,label:(s:Session,id:string)=>string){
 function operation<T extends z.ZodRawShape>(action:string,shape:T,handler:(c:C,l:Lease,vehicle:string,input:z.output<z.ZodObject<T>>)=>Promise<unknown>){
  tesla.post(route+action,async c=>{
   const raw=await c.req.json();
   const {accessCode}=z.object({accessCode:z.string().min(1).max(256)}).parse(raw);
   await requireTester(c.env,accessCode);
   const l=lease(c),vehicle=selected(l.data);
   if(!l.data.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED',403);
   const input=z.object(shape).parse(raw);
   return c.json(await handler(c,l,vehicle,input));
  });
 }
 function find(s:Session,id:string,vehicle:string):TrialPlan{
  const p=s.plan;
  if(p?.mode!=='WAYPOINTS_TRIAL'||!p.waypointsTrial||p.id!==id||p.vehicle!==vehicle)throw new Failure('PLAN_EXPIRED');
  return p as TrialPlan;
 }
 operation('status',{},async(c,{data:s},vehicle)=>({
  vehicleName:label(s,vehicle),savedPlaces:freshPlaces(s).map(placeView),liveEnabled:liveEnabled(c.env),
  plan:s.plan?.mode==='WAYPOINTS_TRIAL'&&s.plan.vehicle===vehicle?view(s.plan as TrialPlan,s,c.env):null
 }));
 operation('search',{query:z.string().trim().min(2).max(150)},async(c,{data:s},_vehicle,{query})=>{
  const places=await searchTrialPlaces(query,c.env);
  for(const place of places)if(!freshPlaces(s).some(previous=>previous.id===place.id))savePlace(s,place);
  return {places:places.map(placeView)};
 });
 operation('verify',{placeId,refreshDetails:z.boolean().optional()},async(c,{data:s},_vehicle,input)=>{
  const saved=freshPlaces(s).find(p=>p.id===input.placeId);
  const place=saved&&!input.refreshDetails?saved:await lookupTrialPlace(input.placeId,c.env).catch(error=>{
   if(error instanceof Failure&&['GOOGLE_PLACE_NOT_FOUND','GOOGLE_PLACE_NOT_USABLE'].includes(error.code))
    s.trialPlaces=freshPlaces(s).filter(previous=>previous.id!==input.placeId);
   throw error;
  });
  if(saved?.location.latitude===place.location.latitude&&saved.location.longitude===place.location.longitude){
   place.access=saved.access;
   place.roadIssue=saved.roadIssue;
   place.nearestUnsupported=saved.nearestUnsupported;
  }
  if(!place.access)await assessRoads(c.env,s,[place]);
  else savePlace(s,place);
  return {place:placeView(place)};
 });
 operation('dry-run',{placeIds},async(c,{data:s},vehicle,input)=>{
  if(s.plan?.pending)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  if(s.plan?.mode==='WAYPOINTS_TRIAL'&&(s.plan.status!=='NOT_SENT'||s.plan.waypointsTrial?.observation))throw new Failure('WAYPOINTS_TRIAL_RESET_REQUIRED',409);
  const places=freshPlaces(s),matches=input.placeIds.map(id=>places.find(place=>place.id===id));
  const verified=matches.filter((place):place is TrialPlaceEvidence=>!!place);
  const verifiedCount=verified.length;
  const allVerified=verifiedCount===input.placeIds.length;
  if(allVerified)await assessRoads(c.env,s,verified);
  const {roadBlocked}=roadPolicy(matches);
  const blockers=!allVerified?['GOOGLE_PLACE_IDS_REQUIRED']:roadBlocked?['ROAD_ACCESS_NOT_VERIFIED']:[];
  const id=crypto.randomUUID();
  if(blockers.length){
   if(s.plan?.mode==='WAYPOINTS_TRIAL')delete s.plan;
   const result={status:'DRY_RUN_BLOCKED',testPlanId:id,strategy:'WAYPOINTS',command,placeCount:input.placeIds.length,
    verifiedCount,attemptedCommands:0,stopCount:input.placeIds.length,commandCount:0,schemaValidated:false,
    wireRequests:[],fulfillsSingleRequestGoal:false,apiStatus:'NOT_SENT',canSend:false,blockers,
    roadResults:verified.map(placeView),
    failureStage:verifiedCount!==input.placeIds.length?'GOOGLE_PLACE_VALIDATION':'ROAD_ACCESS_VALIDATION'};
   if(c.env.SAFE_UPSTREAM_DIAGNOSTICS==='true')console.info(JSON.stringify({event:'tesla_waypoints_trial',
    testPlanId:id,command,stopCount:result.stopCount,verifiedCount,failureStage:result.failureStage,blockers}));
   return result;
  }
  const wire=waypointNavigationCommand(input.placeIds),roadEvidenceHash=await evidenceHash(matches);
  const p:TrialPlan={id,mode:'WAYPOINTS_TRIAL',vehicle,expires:Math.min(now()+300,...matches.map(p=>p!.expires)),
   stops:[],attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:false,
   waypointsTrial:{placeIds:input.placeIds,vehicleName:label(s,vehicle),roadEvidenceHash,dryRunApproval:await hash(JSON.stringify([id,vehicle,wire,roadEvidenceHash]))}};
  s.plan=p;
  audit(p,s,c.env);
  return view(p,s,c.env);
 });
 operation('send',{...planInput.shape,approval:z.string().min(1).max(100),parked:z.literal(true),acceptRouteReplacement:z.literal(true),confirmUnverifiedRoadAccess:z.boolean().optional()},async(c,l,vehicle,input)=>{
  const s=l.data,p=find(s,input.planId,vehicle),t=p.waypointsTrial;
  if(!liveEnabled(c.env))throw new Failure('MULTI_STOP_SEND_DISABLED',403);
  if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
  if(p.status!=='NOT_SENT'||p.pending||t.observation)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  const places=freshPlaces(s),matches=t.placeIds.map(id=>places.find(place=>place.id===id));
  if(matches.some(place=>!place))throw new Failure('GOOGLE_PLACE_IDS_REQUIRED');
  const {manualReviewRequired,roadBlocked}=roadPolicy(matches);
  if(roadBlocked)throw new Failure('ROAD_ACCESS_NOT_VERIFIED');
  if(!t.roadEvidenceHash||t.roadEvidenceHash!==await evidenceHash(matches))throw new Failure('DRY_RUN_REQUIRED',409);
  if(t.dryRunApproval!==input.approval)throw new Failure('WAYPOINTS_TRIAL_APPROVAL_REQUIRED',403);
  if(manualReviewRequired&&!input.confirmUnverifiedRoadAccess)throw new Failure('ROAD_ACCESS_USER_REVIEW_REQUIRED',403);
  const client=new TeslaClient(c.env,l),path='/api/1/vehicles/'+encodeURIComponent(s.vehicles[vehicle]);
  let sentAt:number|undefined;
  const diagnostics:NonNullable<WaypointsTrial['diagnostics']>={httpStatus:null,result:null,reason:null,elapsedMs:null};
  t.diagnostics=diagnostics;
  try{
   const state=z.object({response:z.object({state:z.string()})}).safeParse(await client.get(path));
   if(!state.success)throw new Failure('INVALID_RESPONSE');
   if(state.data.response.state!=='online')throw new Failure('OFFLINE_OR_ASLEEP');
   const result=await client.waypointsTrialCommand(path,t.placeIds,data=>Object.assign(diagnostics,data),async()=>{
    if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
    if(s.selected!==vehicle||!Object.hasOwn(s.vehicles,vehicle))throw new Failure('NO_VEHICLE_SELECTED');
    if(manualReviewRequired)t.roadAccessConfirmation='USER_REPORTED';
    p.status='SENDING';p.attempted=1;p.pending=true;p.error='COMMAND_RESULT_UNKNOWN';
    await l.save();
    sentAt=Date.now();
   });
   const acceptance=commandAcceptance(result);
   if(acceptance==='UNKNOWN')throw new Failure('COMMAND_RESULT_UNKNOWN');
   if(acceptance==='REJECTED')throw new Failure('COMMAND_REJECTED');
   p.status='API_ACCEPTED';delete p.error;
  }catch(e){
   p.status='API_FAILED';p.error=e instanceof Failure?e.code:'COMMAND_RESULT_UNKNOWN';
   p.pending=p.attempted===1&&['COMMAND_TIMEOUT','COMMAND_RESULT_UNKNOWN','SESSION_BUSY'].includes(p.error);
  }finally{
   diagnostics.elapsedMs=sentAt===undefined?null:Date.now()-sentAt;
   audit(p,s,c.env);
  }
  return view(p,s,c.env);
 });
 operation('report',{...planInput.shape,observation},async(c,{data:s},vehicle,input)=>{
  const p=find(s,input.planId,vehicle);
  p.waypointsTrial.observation={...input.observation,source:'USER_REPORTED',recordedAt:new Date().toISOString()};
  p.pending=false;
  audit(p,s,c.env);
  return view(p,s,c.env);
 });
 operation('reset',{...planInput.shape,reviewed:z.boolean()},async(_c,{data:s},vehicle,input)=>{
  const p=find(s,input.planId,vehicle);
  if(p.pending&&!input.reviewed)throw new Failure('WAYPOINTS_TRIAL_REVIEW_REQUIRED',409);
  delete s.plan;
  return {plan:null};
 });
}
