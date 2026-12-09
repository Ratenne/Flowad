import {probeWaypointsProxy,proxyConfigurationIssue,signedWaypointsTransport,waypointsProxyState,proxyImplementationSchema,pythonProfile,type ProxyImplementation, type ProxyState} from './tesla-waypoints-proxy';
import {experimentSchema,experimentWire,wireFormat} from './waypoints-formats';
import type {Context,Hono} from 'hono';
import {z} from 'zod';
import {lookupTrialPlace,placeId,searchTrialPlaces} from './google-places';
import {checkTrialRoads,preserveRoadFailure} from './waypoints-road-access';
import type {Lease} from './repository';
import {AUDIENCE,configured,TeslaClient} from './tesla-client';
import {commandAcceptance,maxNavigationStops,waypointNavigationCommand} from './tesla-navigation';
import type {Bindings,Env,Plan,Session,TrialPlaceEvidence,WaypointsTrial} from './types';
import {bytes,Failure,hash,now} from './utils';

export const waypointsActions=['status','search','verify','road-check','dry-run','send','report','reset'];
const command='navigation_waypoints_request';
const baselineSchema=z.object({
 navigation:z.enum(['NO_ACTIVE_ROUTE','ACTIVE_ROUTE','UNKNOWN']),
 firmware:z.string().trim().regex(/^(?:[0-9]{4}(?:\.[0-9]{1,4}){1,4})?$/)
});
export type Comparison={id:string;inputHash:string;baseline:z.infer<typeof baselineSchema>;locationGranted:boolean};
const formatOf=(trial:WaypointsTrial)=>trial.experiment?.format??'PLACE_ID';
const wireOf=(trial:WaypointsTrial)=>trial.experiment?experimentWire(trial.experiment):
 {wire:waypointNavigationCommand(trial.placeIds),count:trial.placeIds.length};
const implementationOf=(trial:WaypointsTrial):ProxyImplementation=>trial.implementation??'FLOWAD_CUSTOM';
const planInput=z.object({planId:z.uuid()});
const placeIds=z.array(placeId).min(2).max(maxNavigationStops)
 .refine(ids=>new Set(ids).size===ids.length);
const selectionInput=z.object({placeIds:placeIds.optional(),experiment:experimentSchema.optional(),
 proxyImplementation:proxyImplementationSchema.optional(),pythonProfile:pythonProfile.optional(),
 sameStops:z.literal(true).optional(),comparisonId:z.uuid().optional(),baseline:baselineSchema.optional()});
const consentInput=z.object({parked:z.literal(true),acceptRouteReplacement:z.literal(true),checkParked:z.boolean().optional()});
type Selection=z.output<typeof selectionInput>;
type Consent=z.output<typeof consentInput>;
const driveState=z.object({shift_state:z.string().nullable().optional()});
const actions=z.number().int().min(0).max(200);
const observation=z.object({
 scenario:z.enum(['TWO_NO_ROUTE','THREE_NO_ROUTE','ACTIVE_ROUTE','REVERSED_ORDER','ADDRESS','OTHER']),
 behaviors:z.array(z.enum(['AUTO_GUIDANCE','START_REQUIRED','REGISTRATION_REQUIRED','PARTIAL_WAYPOINTS','FINAL_ONLY',
  'PLACE_ONLY','ROUTE_REPLACED','STOPS_ADDED','NO_CHANGE','OTHER_ERROR'])).min(1).max(10),
 observedCount:z.number().int().min(0).max(50).nullable(),
 observedOrder:z.string().trim().max(2000),
 orderMatch:z.enum(['MATCHED','DIFFERENT','UNKNOWN']).optional(),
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
export function waypointsEnabled(env:Env){
 return configured(env)&&['dry-run','enabled'].includes(env.TESLA_MULTI_STOP_MODE??'');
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
  ['ROAD_ACCESS_NO_SEGMENT','ROAD_ACCESS_SNAP_TOO_FAR'].includes(roadAccess)?'FAILED':'NOT_VERIFIED'};
}
function placeEvidenceHash(places:(TrialPlaceEvidence|undefined)[]){
 return hash(JSON.stringify(places.map(p=>p?[p.id,p.location.latitude,p.location.longitude]:null)));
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
function duplicateRisk(attempt:Pick<ArchivedAttempt['summary'],'apiStatus'|'observation'>){
 return attempt.apiStatus==='RESULT_UNKNOWN'?'UNKNOWN_RESULT':
  attempt.apiStatus==='ACCEPTED'&&!attempt.observation?'UNCONFIRMED_ACCEPTANCE':null;
}
function view(p:TrialPlan,s:Session,env:Env){
 const trial=p.waypointsTrial,places=freshPlaces(s);
 const selectedPlaces=trial.placeIds.map(id=>places.find(place=>place.id===id));
 const currentVerifiedCount=selectedPlaces.filter(Boolean).length;
 const issue=proxyConfigurationIssue(env,implementationOf(trial),formatOf(trial));
 const proxy=trial.proxyState??{proxySupport:issue??'PROXY_VERSION_UNVERIFIED'};
 const blockers=[
  ...(!liveEnabled(env)?['MULTI_STOP_SEND_DISABLED']:[]),
  ...(p.expires<=now()?['PLAN_EXPIRED']:[]),
  ...(p.status!=='NOT_SENT'||trial.observation?['DUPLICATE_OR_UNCONFIRMED_COMMAND']:[]),
  ...(currentVerifiedCount!==trial.placeIds.length?['GOOGLE_PLACE_IDS_REQUIRED']:[]),
  ...(!trial.dryRunApproval||!trial.placeEvidenceHash?['DRY_RUN_REQUIRED']:[]),
  ...(proxy.proxySupport==='SUPPORTED'?[]:[proxy.proxySupport]),
  ...(issue&&issue!==proxy.proxySupport?[issue]:[])
 ];
 const {wire,count}=wireOf(trial);
 return {planId:p.id,mode:p.mode,proxyImplementation:implementationOf(trial),
  comparisonId:trial.comparison?.id,baseline:trial.comparison?.baseline,parking:trial.parkedEvidence,
  waypointsFormat:formatOf(trial),experimentalFormat:!!trial.experiment,experiment:trial.experiment,pythonProfile:trial.pythonProfile,
  vcpDiagnostics:trial.vcpDiagnostics??null,
  ...(p.mode==='WAYPOINTS_TRIAL'&&(p.attempted||p.status!=='NOT_SENT')?{attempt:attemptSummary(p)}:{}),strategy:'WAYPOINTS',command,vehicleName:trial.vehicleName,
  stopCount:count,commandCount:1,schemaValidated:true,wireRequests:[wire],fulfillsSingleRequestGoal:true,
  roadResults:selectedPlaces.flatMap(place=>place?[placeView(place)]:[]),
  requestedOrder:trial.placeIds,placeCount:count,verifiedCount:trial.placeIds.length,currentVerifiedCount,
  dryRun:trial.dryRunApproval?{status:'DRY_RUN_VALIDATED',schemaValidated:true,plannedCommandCount:1,
   ...wire,...(p.status==='NOT_SENT'&&!trial.observation?{approval:trial.dryRunApproval}:{})}:null,
  expiresAt:p.expires,canSend:blockers.length===0,blockers,pending:p.pending,inFlight:p.status==='SENDING',awaitingObservation:p.status!=='SENDING'&&!trial.observation&&!!duplicateRisk({apiStatus:apiStatus(p),observation:null}),apiStatus:apiStatus(p),
  attemptedCommands:p.attempted,acceptedCommands:p.status==='API_ACCEPTED'?1:0,diagnostics:trial.diagnostics,error:p.error,
  commandStatus:p.status==='API_ACCEPTED'?'COMMAND_API_ACCEPTED':p.attempted?(p.pending?'COMMAND_RESULT_UNKNOWN':'COMMAND_REJECTED'):'COMMAND_NOT_SENT',
  vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
  failureStage:trial.diagnostics?.failureStage??(p.error?(p.attempted?'TESLA_COMMAND':'VEHICLE_PREFLIGHT'):undefined),
  vehicleConfirmation:trial.observation?'USER_REPORTED':'VEHICLE_NOT_CONFIRMED',observation:trial.observation,
  transport:signedWaypointsTransport,...proxy,vehicleSupport:'NOT_VERIFIED'};
}
function attemptSummary(p:TrialPlan){
 const t=p.waypointsTrial,o=t.observation;
 return {attemptId:t.attemptId??p.id,planId:p.id,requestedAt:t.requestedAt,sentAt:t.sentAt,
  attemptedCommands:p.attempted,acceptedCommands:p.status==='API_ACCEPTED'?1:0,
  vehicleNavigationStatus:o?'USER_REPORTED':'VEHICLE_NAVIGATION_NOT_CONFIRMED',
  comparisonId:t.comparison?.id,proxyImplementation:implementationOf(t),
  sdkCommit:t.proxyState?.sdkCommit,sdkVersion:t.proxyState?.sdkVersion??t.pythonProfile,protocolVersion:t.proxyState?.protocolVersion,
  waypointsFormat:formatOf(t),proxyBuild:t.proxyState?.proxyBuild,
  fleetRegion:new URL(AUDIENCE).hostname,baseline:t.comparison?.baseline,
  expectedCount:wireOf(t).count,parking:t.parkedEvidence,apiStatus:apiStatus(p),error:p.error,
  diagnostics:t.diagnostics,vcpDiagnostics:t.vcpDiagnostics??null,
  observation:o?{source:o.source,recordedAt:o.recordedAt,behaviors:o.behaviors,observedCount:o.observedCount,
   orderMatch:o.orderMatch,totalActions:o.totalActions,
   softwareVersion:baselineSchema.shape.firmware.safeParse(o.softwareVersion).data}:null};
}
export type ArchivedAttempt={vehicle:string;requestId?:string;requestBody?:{waypoints:string};observation?:TrialObservation;placeIds:string[];experiment?:WaypointsTrial['experiment'];comparison?:Comparison;summary:ReturnType<typeof attemptSummary>};
function storeAttempt(s:Session,p:TrialPlan){
 if(p.mode!=='WAYPOINTS_TRIAL'||(!p.attempted&&p.status==='NOT_SENT'))return;
 s.waypointsAttempts=[{vehicle:p.vehicle,requestId:p.waypointsTrial.requestId,observation:p.waypointsTrial.observation,requestBody:wireOf(p.waypointsTrial).wire.body,placeIds:p.waypointsTrial.placeIds,experiment:p.waypointsTrial.experiment,comparison:p.waypointsTrial.comparison,summary:attemptSummary(p)},
  ...(s.waypointsAttempts??[]).filter(a=>(a.summary.planId??a.summary.attemptId)!==p.id)];
}
function audit(p:TrialPlan,s:Session,env:Env){
 if(env.SAFE_UPSTREAM_DIAGNOSTICS!=='true')return;
 const result=view(p,s,env);
 console.info(JSON.stringify({event:'tesla_waypoints_trial',planId:p.id,mode:p.mode,strategy:result.strategy,command,
  attemptedCommands:p.attempted,placeCount:result.placeCount,verifiedCount:result.verifiedCount,
  schemaValidated:!!result.dryRun,apiStatus:result.apiStatus,error:p.error,failureStage:result.failureStage,...result.diagnostics,
  transport:result.transport,proxySupport:result.proxySupport,proxyBuild:result.proxyBuild,plannedCommands:result.commandCount,
  acceptedCommands:p.status==='API_ACCEPTED'?1:0,vehicleConfirmation:result.vehicleConfirmation}));
}
export function mountWaypoints(tesla:Hono<Bindings>,lease:(c:C)=>Lease,selected:(s:Session)=>string,label:(s:Session,id:string)=>string,mode:'WAYPOINTS'|'WAYPOINTS_TRIAL'){
 const trial=mode==='WAYPOINTS_TRIAL', route=trial?'/navigation/waypoints-trial/':'/navigation/waypoints/';
 function operation<T extends z.ZodRawShape>(action:string,shape:T,handler:(c:C,l:Lease,vehicle:string,input:z.output<z.ZodObject<T>>)=>Promise<unknown>){
  tesla.post(route+action,async c=>{
   const raw=await c.req.json();
   if(trial){
    const {accessCode}=z.object({accessCode:z.string().min(1).max(256)}).parse(raw);
    await requireTester(c.env,accessCode);
   }else if(!waypointsEnabled(c.env))throw new Failure('WAYPOINTS_DISABLED',403);
   const l=lease(c),vehicle=selected(l.data);
   if(!l.data.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED',403);
   const input=z.object(shape).parse(raw);
   return c.json(await handler(c,l,vehicle,input));
  });
 }
 function find(s:Session,id:string,vehicle:string):TrialPlan{
  const p=s.plan;
  if(p?.mode!==mode||!p.waypointsTrial||p.id!==id||p.vehicle!==vehicle)throw new Failure('PLAN_EXPIRED');
  return p as TrialPlan;
 }
 // Each handler owns the D1 lease. A persisted SENDING record seen by a
 // subsequent handler is a recovered request, not a concurrent active send.
 function recoverTrial(s:Session){
  const p=s.plan;
  if(p?.mode!=='WAYPOINTS_TRIAL'||!p.waypointsTrial)return;
  const sent=p.status==='SENDING';
  if(!sent&&!(p.status==='NOT_SENT'&&p.waypointsTrial.requestId))return;
  p.status='API_FAILED';p.pending=sent;p.error=sent?'COMMAND_RESULT_UNKNOWN':'WAYPOINTS_PRECHECK_INTERRUPTED';
  storeAttempt(s,p as TrialPlan);
 }
 if(trial)operation('attempt-detail',{attemptId:z.uuid()},async(_c,{data:s},vehicle,input)=>{
  const row=s.waypointsAttempts?.find(a=>a.vehicle===vehicle&&a.summary.attemptId===input.attemptId);
  if(!row)throw new Failure('PLAN_EXPIRED');
  return {attempt:row.summary,requestBody:row.requestBody??wireOf({placeIds:row.placeIds,experiment:row.experiment,vehicleName:''}).wire.body,observation:row.observation};
 });
 if(trial)operation('invalidate',planInput.shape,async(_c,{data:s},vehicle,input)=>{
  const p=find(s,input.planId,vehicle);
  if(p.status==='NOT_SENT'&&!p.pending)delete p.waypointsTrial.dryRunApproval;
  return {invalidated:p.status==='NOT_SENT'&&!p.pending};
 });
 if(trial)operation('capability',{proxyImplementation:proxyImplementationSchema,pythonProfile:pythonProfile.optional(),
  format:wireFormat.optional()},async(c,{data:s},vehicle,input)=>{
  const p=s.plan;
  if(p?.mode===mode&&p.vehicle===vehicle&&p.status==='NOT_SENT'&&p.waypointsTrial&&
   (implementationOf(p.waypointsTrial)!==input.proxyImplementation||p.waypointsTrial.pythonProfile!==input.pythonProfile||
    formatOf(p.waypointsTrial)!==(input.format??'PLACE_ID')))delete p.waypointsTrial.dryRunApproval;
  return waypointsProxyState(c.env,input.proxyImplementation,input.format,input.pythonProfile);
 });
 operation('status',{},async(c,{data:s},vehicle)=>{
  if(trial)recoverTrial(s);
  const history=trial?(s.waypointsAttempts??[]).filter(a=>a.vehicle===vehicle):[];
  const previous=s.waypointsResetFor===vehicle?undefined:history.find(a=>a.comparison);
  return {vehicleName:label(s,vehicle),savedPlaces:freshPlaces(s).map(placeView),liveEnabled:liveEnabled(c.env),
   plan:s.plan?.mode===mode&&s.plan.vehicle===vehicle?view(s.plan as TrialPlan,s,c.env):null,
   ...(trial?{referenceEnabled:c.env.TESLA_WAYPOINTS_REFERENCE_ENABLED==='true',formatsEnabled:c.env.TESLA_WAYPOINTS_FORMATS_ENABLED==='true',
    pythonEnabled:c.env.TESLA_WAYPOINTS_PYTHON_ENABLED==='true',attempts:history.map(a=>a.summary),repeatEnabled:liveEnabled(c.env),duplicateRisk:history[0]?duplicateRisk(history[0].summary):null,
    resume:previous?.comparison?{comparisonId:previous.comparison.id,baseline:previous.comparison.baseline,proxyImplementation:previous.summary.proxyImplementation,pythonProfile:previous.summary.sdkVersion,requestedOrder:history.find(a=>a.comparison?.id===previous.comparison?.id&&a.placeIds.length)?.placeIds??previous.placeIds,experiment:previous.experiment}:null}:{})};
 });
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
  savePlace(s,place);
  return {place:placeView(place)};
 });
 operation('road-check',{placeIds},async(c,{data:s},_vehicle,input)=>{
  const places=freshPlaces(s),matches=input.placeIds.map(id=>places.find(place=>place.id===id));
  const verified=matches.filter((place):place is TrialPlaceEvidence=>!!place);
  if(verified.length!==input.placeIds.length)throw new Failure('GOOGLE_PLACE_IDS_REQUIRED');
  await assessRoads(c.env,s,verified);
  return {roadResults:verified.map(placeView)};
 });
 async function prepare(c:C,s:Session,vehicle:string,input:Selection,repeated=false){
  const implementation=trial?input.proxyImplementation??'FLOWAD_CUSTOM':'FLOWAD_CUSTOM';
  const {experiment}=input,format=experiment?.format??'PLACE_ID';
  if(!trial&&(input.proxyImplementation&&input.proxyImplementation!=='FLOWAD_CUSTOM'||input.comparisonId||experiment||input.pythonProfile))
   throw new Failure('REFERENCE_PROXY_DISABLED',403);
  if(!!experiment===!!input.placeIds||input.pythonProfile&&implementation!=='TESLA_PYTHON_REFERENCE')throw new Failure('INVALID_REQUEST');
  const profile=implementation==='TESLA_PYTHON_REFERENCE'?input.pythonProfile??'1.24.0':undefined;
  const issue=proxyConfigurationIssue(c.env,implementation,format);
  if(issue==='REFERENCE_PROXY_DISABLED'||issue==='WAYPOINTS_FORMATS_DISABLED'||issue==='PYTHON_PLACE_ID_ONLY')throw new Failure(issue,403);
  const ids=input.placeIds??[];
  if(!repeated&&s.plan?.pending)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  if(!repeated&&s.plan?.mode===mode&&(s.plan.status!=='NOT_SENT'||s.plan.waypointsTrial?.observation))throw new Failure('WAYPOINTS_TRIAL_RESET_REQUIRED',409);
  const places=freshPlaces(s);
  if(repeated){
   const missing=ids.filter(id=>!places.some(place=>place.id===id));
   // Reuse valid evidence. Provider quota and per-call timeout still apply to
   // expired/changed IDs. The session lease is verified before any send.
   for(const start of Array.from({length:Math.ceil(missing.length/4)},(_,i)=>i*4)){
    const renewed=await Promise.allSettled(missing.slice(start,start+4).map(id=>lookupTrialPlace(id,c.env)));
    for(const result of renewed){
     if(result.status==='rejected')throw result.reason;
     savePlace(s,result.value);
     places.push(result.value);
    }
   }
  }
  const matches=ids.map(id=>places.find(place=>place.id===id));
  const verified=matches.filter((place):place is TrialPlaceEvidence=>!!place);
  const verifiedCount=verified.length;
  // OSRM checks run only on the optional road-check endpoint.
  const blockers=verifiedCount!==ids.length?['GOOGLE_PLACE_IDS_REQUIRED']:[];
  const id=crypto.randomUUID();
  if(blockers.length){
   if(s.plan?.mode===mode)delete s.plan;
   const result={status:'DRY_RUN_BLOCKED',testPlanId:id,strategy:'WAYPOINTS',command,placeCount:ids.length,
    verifiedCount,attemptedCommands:0,stopCount:ids.length,commandCount:0,schemaValidated:false,
    wireRequests:[],fulfillsSingleRequestGoal:false,apiStatus:'NOT_SENT',canSend:false,blockers,
    roadResults:verified.map(placeView),
    failureStage:'GOOGLE_PLACE_VALIDATION'};
   if(c.env.SAFE_UPSTREAM_DIAGNOSTICS==='true')console.info(JSON.stringify({event:'tesla_waypoints_trial',
    testPlanId:id,mode,command,stopCount:result.stopCount,verifiedCount,failureStage:result.failureStage,blockers}));
   return {blocked:result};
  }
  const {wire,count}=wireOf({placeIds:ids,experiment,vehicleName:''}),evidence=await placeEvidenceHash(matches);
  const baseline=input.baseline??{navigation:'UNKNOWN',firmware:''};
  const inputHash=await hash(JSON.stringify([vehicle,wire,evidence,baseline,!!s.locationGranted]));
  const history=input.comparisonId?(s.waypointsAttempts??[]).filter(a=>a.vehicle===vehicle&&a.comparison?.id===input.comparisonId):[];
  const previous=history[0]?.comparison;
  const sameFormat=history.find(a=>(a.summary.waypointsFormat??'PLACE_ID')===format);
  if(input.comparisonId&&(!previous||(!repeated&&(JSON.stringify(previous.baseline)!==JSON.stringify(baseline)||
    previous.locationGranted!==!!s.locationGranted||(sameFormat?sameFormat.comparison?.inputHash!==inputHash:
     !input.sameStops||history.some(a=>count!==null&&a.summary.expectedCount!==null&&a.summary.expectedCount!==count))))))
   throw new Failure('WAYPOINTS_COMPARISON_MISMATCH',409);
  const comparison=trial&&(repeated||input.baseline||input.proxyImplementation||experiment)?
   {id:previous?.id??crypto.randomUUID(),inputHash,baseline,locationGranted:!!s.locationGranted}:undefined;
  const proxyState=repeated?undefined:await waypointsProxyState(c.env,implementation,format,profile);
  const p:TrialPlan={id,mode,vehicle,expires:Math.min(now()+300,...matches.map(p=>p!.expires)),
   stops:[],attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:false,
   waypointsTrial:{placeIds:ids,experiment,pythonProfile:profile,vehicleName:label(s,vehicle),placeEvidenceHash:evidence,proxyState,implementation,comparison}};
  if(proxyState)p.waypointsTrial.dryRunApproval=await approvalFor(p,proxyState);
  return {plan:p};
 }
 function approvalFor(p:TrialPlan,proxy:ProxyState){
  const t=p.waypointsTrial;
  return hash(JSON.stringify([p.id,p.vehicle,wireOf(t).wire,t.placeEvidenceHash,implementationOf(t),formatOf(t),t.pythonProfile,
   proxy.sdkCommit??proxy.sdkVersion,proxy.protocolVersion,proxy.protobufVersion,t.comparison?.id]));
 }
 operation('dry-run',selectionInput.shape,async(c,{data:s},vehicle,input)=>{
  const prepared=await prepare(c,s,vehicle,input);
  if(!prepared.plan)return prepared.blocked;
  const p=prepared.plan;
  s.plan=p;
  if(trial)delete s.waypointsResetFor;
  audit(p,s,c.env);
  return view(p,s,c.env);
 });
 operation('send',{...planInput.shape,...consentInput.shape,approval:z.string().min(1).max(100),pythonProfile:pythonProfile.optional(),proxyImplementation:proxyImplementationSchema.optional()},async(c,l,vehicle,input)=>{
  const s=l.data,p=find(s,input.planId,vehicle),t=p.waypointsTrial;
  if(!liveEnabled(c.env))throw new Failure('MULTI_STOP_SEND_DISABLED',403);
  if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
  if(p.status!=='NOT_SENT'||p.pending||t.observation)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  const places=freshPlaces(s),matches=t.placeIds.map(id=>places.find(place=>place.id===id));
  if(matches.some(place=>!place))throw new Failure('GOOGLE_PLACE_IDS_REQUIRED');
  if(!t.placeEvidenceHash||t.placeEvidenceHash!==await placeEvidenceHash(matches))throw new Failure('DRY_RUN_REQUIRED',409);
  const implementation=implementationOf(t);
  if((input.proxyImplementation??'FLOWAD_CUSTOM')!==implementation||input.pythonProfile!==t.pythonProfile)throw new Failure('WAYPOINTS_TRIAL_APPROVAL_REQUIRED',403);
  if(t.dryRunApproval!==input.approval)throw new Failure('WAYPOINTS_TRIAL_APPROVAL_REQUIRED',403);
  if(t.proxyState?.proxySupport!=='SUPPORTED')throw new Failure(t.proxyState?.proxySupport??'DRY_RUN_REQUIRED');
  if(trial)requireAttemptSpace(s);
  const proxy=await probeWaypointsProxy(c.env,implementation,formatOf(t),t.pythonProfile);
  if(t.proxyState.sdkCommit&&t.proxyState.sdkCommit!==proxy.sdkCommit)throw new Failure('DRY_RUN_REQUIRED',409);
  if(t.proxyState.sdkVersion!==proxy.sdkVersion||t.proxyState.protocolVersion!==proxy.protocolVersion||
    t.proxyState.protobufVersion!==proxy.protobufVersion)throw new Failure('DRY_RUN_REQUIRED',409);
  return dispatch(c,l,p,input,proxy);
 });
 if(trial)operation('repeat',{...selectionInput.shape,...consentInput.shape,previousAttemptId:z.uuid(),requestId:z.uuid(),
  acknowledgeDuplicate:z.literal(true).optional()},async(c,l,vehicle,input)=>{
  const s=l.data;
  if(!liveEnabled(c.env))throw new Failure('MULTI_STOP_SEND_DISABLED',403);
  recoverTrial(s);
  if(s.plan?.pending&&(s.plan.mode!==mode||s.plan.vehicle!==vehicle))throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  if(s.plan?.mode===mode&&s.plan.status!=='NOT_SENT'&&s.plan.waypointsTrial)storeAttempt(s,s.plan as TrialPlan);
  const history=s.waypointsAttempts??[],last=history.find(a=>a.vehicle===vehicle);
  if(s.waypointsResetFor===vehicle||last?.summary.attemptId!==input.previousAttemptId||history.some(a=>a.requestId===input.requestId))
   throw new Failure('WAYPOINTS_ATTEMPT_CHANGED',409);
  if(s.plan?.mode===mode&&s.plan.status==='NOT_SENT')throw new Failure('WAYPOINTS_ATTEMPT_CHANGED',409);
  if(duplicateRisk(last.summary)&&!input.acknowledgeDuplicate)throw new Failure('WAYPOINTS_DUPLICATE_ACK_REQUIRED',409);
  requireAttemptSpace(s);
  const prepared=await prepare(c,s,vehicle,input,true);
  if(!prepared.plan)return prepared.blocked;
  const p=prepared.plan;
  p.waypointsTrial.requestId=input.requestId;
  markRequested(p);
  s.plan=p;
  delete s.waypointsResetFor;
  try{
   const proxy=await probeWaypointsProxy(c.env,implementationOf(p.waypointsTrial),formatOf(p.waypointsTrial),p.waypointsTrial.pythonProfile);
   p.waypointsTrial.dryRunApproval=await approvalFor(p,proxy);
   return await dispatch(c,l,p,input,proxy);
  }catch(error){
   if(p.status!=='NOT_SENT')throw error;
   p.status='API_FAILED';p.error=error instanceof Failure?error.code:'PROXY_UNAVAILABLE';
   p.waypointsTrial.diagnostics={httpStatus:null,result:null,reason:null,elapsedMs:null,failureStage:'PROXY'};
   storeAttempt(s,p);
   audit(p,s,c.env);
   return view(p,s,c.env);
  }
 });
 function requireAttemptSpace(s:Session){
  // Leave room in the encrypted D1 row for the new request and diagnostics.
  if(new TextEncoder().encode(JSON.stringify(s)).length>1_300_000)throw new Failure('WAYPOINTS_ATTEMPT_STORAGE_LIMIT',409);
 }
 function markRequested(p:TrialPlan){
  if(!trial)return;
  p.waypointsTrial.attemptId??=crypto.randomUUID();
  p.waypointsTrial.requestedAt??=new Date().toISOString();
 }
 async function dispatch(c:C,l:Lease,p:TrialPlan,input:Consent,proxy:Awaited<ReturnType<typeof probeWaypointsProxy>>){
  const s=l.data,t=p.waypointsTrial,vehicle=p.vehicle;
  markRequested(p);
  t.proxyState={proxySupport:proxy.proxySupport,proxyBuild:proxy.proxyBuild,sdkCommit:proxy.sdkCommit,
   sdkVersion:proxy.sdkVersion,protocolVersion:proxy.protocolVersion,protobufVersion:proxy.protobufVersion};
  const {wire}=wireOf(t);
  const client=new TeslaClient(c.env,l),path='/api/1/vehicles/'+encodeURIComponent(s.vehicles[vehicle]);
  const diagnostics:NonNullable<WaypointsTrial['diagnostics']>={httpStatus:null,result:null,reason:null,elapsedMs:null};
  t.diagnostics=diagnostics;
  try{
   const state=z.object({response:z.object({state:z.string(),drive_state:driveState.nullish()})}).safeParse(await client.get(path));
   if(!state.success)throw new Failure('INVALID_RESPONSE');
   if(state.data.response.state!=='online')throw new Failure('OFFLINE_OR_ASLEEP');
   if(trial){
    let gear=state.data.response.drive_state?.shift_state;
    if(!gear&&input.checkParked){
     const live=await client.get(path+'/vehicle_data?endpoints=drive_state').catch(()=>null);
     const driving=z.object({response:z.object({drive_state:driveState})}).safeParse(live);
     gear=driving.data?.response.drive_state.shift_state;
    }
    if(gear&&gear!=='P')throw new Failure('VEHICLE_NOT_PARKED',409);
    t.parkedEvidence=gear==='P'?'VEHICLE_REPORTED_P':'USER_REPORTED';
   }
   const result=await client.waypointsCommand(path,wire.body,proxy,diagnostics,async()=>{
    if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
    if(s.selected!==vehicle||!Object.hasOwn(s.vehicles,vehicle))throw new Failure('NO_VEHICLE_SELECTED');
    if(t.comparison&&t.comparison.locationGranted!==!!s.locationGranted)throw new Failure('WAYPOINTS_COMPARISON_MISMATCH',409);
    if(trial)t.sentAt=new Date().toISOString();
    p.status='SENDING';p.attempted=1;p.pending=true;p.error='COMMAND_RESULT_UNKNOWN';
    storeAttempt(s,p);
    await l.save();
   },data=>{t.vcpDiagnostics=data;});
   const acceptance=commandAcceptance(result);
   if(acceptance==='UNKNOWN')throw new Failure('COMMAND_RESULT_UNKNOWN');
   if(acceptance==='REJECTED')throw new Failure('COMMAND_REJECTED');
   p.status='API_ACCEPTED';delete p.error;
  }catch(e){
   p.status='API_FAILED';p.error=e instanceof Failure?e.code:'COMMAND_RESULT_UNKNOWN';
   p.pending=p.attempted===1&&['COMMAND_TIMEOUT','COMMAND_RESULT_UNKNOWN','SESSION_BUSY'].includes(p.error)&&diagnostics.signedCommandAttempted!==false;
  }finally{
   storeAttempt(s,p);
   audit(p,s,c.env);
  }
  return view(p,s,c.env);
 }
 operation('report',{...planInput.shape,observation},async(c,{data:s},vehicle,input)=>{
  const p=find(s,input.planId,vehicle);
  p.waypointsTrial.observation={...input.observation,source:'USER_REPORTED',recordedAt:new Date().toISOString()};
  p.pending=false;
  storeAttempt(s,p);
  audit(p,s,c.env);
  return view(p,s,c.env);
 });
 operation('reset',{...planInput.shape,reviewed:z.boolean()},async(_c,{data:s},vehicle,input)=>{
  const p=find(s,input.planId,vehicle);
  if((p.pending||(trial&&p.attempted>0&&p.waypointsTrial.comparison&&!p.waypointsTrial.observation))&&!input.reviewed)throw new Failure('WAYPOINTS_TRIAL_REVIEW_REQUIRED',409);
  storeAttempt(s,p);
  delete s.plan;
  if(trial)s.waypointsResetFor=vehicle;
  return {plan:null,...(trial?{attempts:(s.waypointsAttempts??[]).filter(a=>a.vehicle===vehicle).map(a=>a.summary)}:{})};
 });
}
