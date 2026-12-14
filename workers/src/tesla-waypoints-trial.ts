import {liveTeslaConfiguration,waypointProxyVariant} from './tesla-config';
import {coordinateRefIds,vcpTrialCase,waypointBody,waypointImplementation,waypointPoint,pythonProfile} from './waypoints-formats';
import {previewMatrixWaypoints,probeWaypointsProxy,proxyConfigurationIssue,signedGpsTransport,signedWaypointsTransport,waypointsProxyState} from './tesla-waypoints-proxy';
import type {Context,Hono} from 'hono';
import {z} from 'zod';
import {lookupTrialPlace,placeId,searchTrialPlaces} from './google-places';
import {checkTrialRoads,preserveRoadFailure} from './waypoints-road-access';
import type {Lease} from './repository';
import {configured,TeslaClient} from './tesla-client';
import {commandAcceptance,maxNavigationStops,waypointNavigationCommand} from './tesla-navigation';
import type {Bindings,Env,Plan,Session,TrialPlaceEvidence,WaypointsTrial} from './types';
import {bytes,Failure,hash,now} from './utils';
import {gpsRestCase,matrixCase,matrixCounts,matrixVehicleKey,matrixWire,MatrixRuns,restCase,signedGPSCase} from './tesla-waypoints-matrix';

export const waypointsActions=['status','search','verify','road-check','dry-run','send','report','reset','result'];
export const trialGpsAction='navigation_gps_request';
const command='navigation_waypoints_request';
const planInput=z.object({planId:z.uuid()});
const uniquePlaceIds=z.array(placeId).max(maxNavigationStops)
 .refine(ids=>new Set(ids).size===ids.length);
const actions=z.number().int().min(0).max(200);
const observation=z.object({
 scenario:z.enum(['TWO_NO_ROUTE','THREE_NO_ROUTE','ACTIVE_ROUTE','REVERSED_ORDER','ADDRESS','OTHER']),
 behaviors:z.array(z.enum(['AUTO_GUIDANCE','START_REQUIRED','REGISTRATION_REQUIRED','PARTIAL_WAYPOINTS','FINAL_ONLY',
  'PLACE_ONLY','ROUTE_REPLACED','STOPS_ADDED','NO_CHANGE','OTHER_ERROR','RECENT_DESTINATION','SUGGESTED_ROUTE',
  'FULL_NATIVE_ROUTE','WRONG_ORDER','URL_ONLY','BROWSER_ONLY','UNKNOWN_PLACE','POPUP_REPLACED'])).min(1).max(18),
 observedCount:z.number().int().min(0).max(50).nullable(),
 observedOrder:z.string().trim().max(2000),
 startActions:actions,addActions:actions,totalActions:actions,
 softwareVersion:z.string().trim().max(80),memo:z.string().trim().max(3000),
 orderMatches:z.boolean().optional()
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
function wireFor(trial:WaypointsTrial,places:TrialPlaceEvidence[]){
 if(trial.matrix)return matrixWire(trial.matrix.id,places,trial.matrix.timestampMs);
 if(trial.vcpCase==='CASE_3_COORDINATE_REFID')
  return {command,body:{waypoints:coordinateRefIds.map(point=>'refId:'+point).join(','),format:'COORDINATE_REFIDS'}};
 if(trial.vcpCase){
  const body=waypointBody(trial.placeIds.map(value=>({kind:'place',value})),trial.implementation??'custom',trial.pythonProfile);
  return {command,body:trial.vcpCase==='CASE_2_WITH_TRIP_PLAN'?
   {...body,trip_plan_options:{destination_start_soe:80,destination_arrival_soe:50}}:body};
 }
 return trial.input?{command,body:waypointBody(trial.input,trial.implementation??'custom',trial.pythonProfile)}:
  waypointNavigationCommand(trial.placeIds);
}
function proxyFor(env:Env,trial:Pick<WaypointsTrial,'input'|'implementation'|'pythonProfile'|'vcpCase'>){
 const config=waypointProxyVariant(env,liveTeslaConfiguration(env),trial.implementation??'custom',trial.pythonProfile,!!trial.input);
 return trial.vcpCase?{...config,vcpTrialCapability:true,extendedCapability:true}:config;
}
function matrixStatus(p:TrialPlan){
 const trial=p.waypointsTrial,d=trial.diagnostics,obs=trial.observation;
 if(trial.matrix&&gpsRestCase(trial.matrix.id)){
  const required=trial.matrix.vehicleStatus?.vehicleCommandProtocolRequired;
  if(required===true)return 'UNSUPPORTED_BY_DOCUMENTATION';
  if(required!==false)return 'PRECONDITION_FAILED';
 }
 if(obs){
  const seen=obs.behaviors;
  if(seen.includes('BROWSER_ONLY'))return 'BROWSER_ONLY';
  if(seen.includes('NO_CHANGE'))return 'VEHICLE_UI_NO_RESPONSE';
  if(seen.includes('FINAL_ONLY')||seen.includes('FULL_NATIVE_ROUTE')&&obs.observedCount===1)return 'SINGLE_DESTINATION_SUCCESS';
  if(seen.includes('PARTIAL_WAYPOINTS'))return 'PARTIAL_WAYPOINTS_SUCCESS';
  if(seen.includes('FULL_NATIVE_ROUTE')&&obs.observedCount===trial.placeIds.length&&obs.observedCount>=2){
   if(seen.includes('WRONG_ORDER')||obs.orderMatches===false)return 'MULTI_WAYPOINTS_WRONG_ORDER';
   const singleAction=restCase(trial.matrix!.id)?trial.matrix!.commandDispatch==='WORKER_TO_FLEET'&&p.status==='API_ACCEPTED':
    d?.vcpDiagnostics?.signedActions===1;
   if(obs.orderMatches===true&&singleAction){
    if(obs.addActions>0||seen.includes('REGISTRATION_REQUIRED'))return 'MULTI_WAYPOINTS_WITH_CONFIRMATION';
    if(obs.totalActions<=1)return 'MULTI_WAYPOINTS_SUCCESS';
   }
  }
  return 'INCONCLUSIVE';
 }
 if(p.status==='API_ACCEPTED')return 'COMMAND_ACCEPTED_UI_UNVERIFIED';
 if(d?.vcpDiagnostics?.decoded?.decodeStatus==='FAILED')return 'RESPONSE_DECODE_FAILED';
 if(p.pending||p.status==='SENDING')return 'INCONCLUSIVE';
 if(p.status==='API_FAILED')return p.error==='COMMAND_REJECTED'?'COMMAND_REJECTED':
  p.error==='OFFLINE_OR_ASLEEP'?'PRECONDITION_FAILED':'API_REJECTED';
 const expectedSupport=trial.matrix&&restCase(trial.matrix.id)?'REST_REQUEST_VALIDATED':'SUPPORTED';
 return trial.proxyState?.proxySupport===expectedSupport?'DRY_RUN_PASSED':'DRY_RUN_FAILED';
}
function trialWire(p:TrialPlan,s:Session){
 const t=p.waypointsTrial;
 if(t.matrix)return t.matrix.wire;
 return wireFor(t,freshPlaces(s));
}
function view(p:TrialPlan,s:Session,env:Env){
 const trial=p.waypointsTrial,places=freshPlaces(s);
 const selectedPlaces=trial.placeIds.map(id=>places.find(place=>place.id===id));
 const currentVerifiedCount=selectedPlaces.filter(Boolean).length;
 const proxy=trial.proxyState??{proxySupport:proxyConfigurationIssue(env)??'PROXY_VERSION_UNVERIFIED'};
 const useRest=trial.matrix&&restCase(trial.matrix.id);
 const useSignedGPS=trial.matrix&&signedGPSCase(trial.matrix.id);
 const staleRESTPreview=useSignedGPS&&proxy.proxySupport==='REST_REQUEST_VALIDATED';
 const gpsRESTBlocker=trial.matrix&&gpsRestCase(trial.matrix.id)?unsignedGPSBlocker(trial.matrix.vehicleStatus):undefined;
 const schemaValidated=!trial.matrix||!!useRest||!!trial.matrix.action;
 const blockers=[
  ...(!liveEnabled(env)?['MULTI_STOP_SEND_DISABLED']:[]),
  ...(trial.matrix&&env.TESLA_WAYPOINTS_MATRIX_SEND_ENABLED!=='true'?['WAYPOINTS_MATRIX_SEND_DISABLED']:[]),
  ...(gpsRESTBlocker?[gpsRESTBlocker]:[]),
  ...(p.expires<=now()?['PLAN_EXPIRED']:[]),
  ...(p.status!=='NOT_SENT'||trial.observation?['DUPLICATE_OR_UNCONFIRMED_COMMAND']:[]),
  ...(currentVerifiedCount!==trial.placeIds.length?['GOOGLE_PLACE_IDS_REQUIRED']:[]),
  ...(!trial.dryRunApproval||!trial.placeEvidenceHash||staleRESTPreview?['DRY_RUN_REQUIRED']:[]),
  ...(proxy.proxySupport===(useRest?'REST_REQUEST_VALIDATED':'SUPPORTED')||staleRESTPreview?[]:[proxy.proxySupport])
 ];
 const wire=trialWire(p,s),order=trial.vcpCase==='CASE_3_COORDINATE_REFID'?[...coordinateRefIds]:trial.input?.map(point=>point.value)??trial.placeIds;
 const count=order.length;
 return {planId:p.id,mode:p.mode,strategy:wire.command==='navigation_gps_request'?'GPS_SINGLE':'WAYPOINTS',command:wire.command,vehicleName:trial.vehicleName,
  ...(trial.matrix?{testCase:trial.matrix.id,placeLabels:trial.matrix.placeLabels,finalStatus:matrixStatus(p),
   firmwareVersion:trial.matrix.vehicleStatus?.firmwareVersion??null,
   vehicleCommandProtocolRequired:trial.matrix.vehicleStatus?.vehicleCommandProtocolRequired??null,
   commandDispatch:trial.matrix.commandDispatch}:{}),
  vcpCase:trial.vcpCase,
  stopCount:count,implementation:trial.implementation??'custom',pythonProfile:trial.pythonProfile,commandCount:1,schemaValidated,wireRequests:[wire],fulfillsSingleRequestGoal:true,
  roadResults:selectedPlaces.flatMap(place=>place?[placeView(place)]:[]),
  requestedOrder:order,placeCount:count,verifiedCount:trial.placeIds.length,currentVerifiedCount,
  dryRun:trial.dryRunApproval?{status:schemaValidated?'DRY_RUN_VALIDATED':'DRY_RUN_BLOCKED',schemaValidated,plannedCommandCount:1,
   ...wire,approval:trial.dryRunApproval,...(trial.matrix?{unsignedAction:trial.matrix.action}: {})}:null,
  expiresAt:p.expires,canSend:blockers.length===0,blockers,pending:p.pending,apiStatus:apiStatus(p),
  attemptedCommands:p.attempted,acceptedCommands:p.status==='API_ACCEPTED'?1:0,diagnostics:trial.diagnostics,error:p.error,
  commandStatus:p.status==='API_ACCEPTED'?'COMMAND_API_ACCEPTED':p.attempted?(p.pending?'COMMAND_RESULT_UNKNOWN':'COMMAND_REJECTED'):'COMMAND_NOT_SENT',
  vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
  failureStage:trial.diagnostics?.failureStage??(p.error?(p.attempted?'TESLA_COMMAND':'VEHICLE_PREFLIGHT'):undefined),
  vehicleConfirmation:trial.observation?'USER_REPORTED':'VEHICLE_NOT_CONFIRMED',observation:trial.observation,
  transport:useRest?'FLEET_REST':useSignedGPS?signedGpsTransport:signedWaypointsTransport,...proxy,vehicleSupport:'NOT_VERIFIED'};
}
function unsignedGPSBlocker(status:NonNullable<WaypointsTrial['matrix']>['vehicleStatus']){
 const required=status?.vehicleCommandProtocolRequired;
 return required===false?undefined:required===true?'COMMAND_PROTOCOL_REQUIRED':'VCP_REQUIREMENT_UNKNOWN';
}
function resultSnapshot(p:TrialPlan,s:Session,env:Env){
 const result=view(p,s,env);
 // Copy only noncredential preview fields. The approval is a send capability.
 const {status,schemaValidated,plannedCommandCount,body,unsignedAction}=result.dryRun!;
 return {testRunId:p.id,testCase:result.testCase,environment:'LIVE',createdAt:new Date(p.waypointsTrial.matrix!.timestampMs).toISOString(),
  region:'NA',transport:result.transport,command:result.command,requestedOrder:result.requestedOrder,
  placeCount:result.placeCount,proxyBuild:result.proxyBuild,proxySupport:result.proxySupport,proxySdkCommit:result.proxySdkCommit,
  vehicleRef:p.waypointsTrial.matrix!.vehicleRef,firmwareVersion:result.firmwareVersion,
  vehicleCommandProtocolRequired:result.vehicleCommandProtocolRequired,dryRun:{status,schemaValidated,plannedCommandCount,body,unsignedAction},
  attemptedCommands:result.attemptedCommands,acceptedCommands:result.acceptedCommands,
  commandDispatch:result.commandDispatch,diagnostics:result.diagnostics,apiStatus:result.apiStatus,error:result.error,
  observation:result.observation,finalStatus:result.finalStatus};
}
function audit(p:TrialPlan,s:Session,env:Env){
 if(env.SAFE_UPSTREAM_DIAGNOSTICS!=='true')return;
 const result=view(p,s,env);
 console.info(JSON.stringify({event:'tesla_waypoints_trial',planId:p.id,mode:p.mode,strategy:result.strategy,command:result.command,vcpCase:result.vcpCase,
  attemptedCommands:p.attempted,placeCount:result.placeCount,verifiedCount:result.verifiedCount,
  schemaValidated:!!result.dryRun,apiStatus:result.apiStatus,error:p.error,failureStage:result.failureStage,...result.diagnostics,
  transport:result.transport,proxySupport:result.proxySupport,proxyBuild:result.proxyBuild,
  proxyVersionDiagnostic:result.proxyVersionDiagnostic,plannedCommands:result.commandCount,
  acceptedCommands:p.status==='API_ACCEPTED'?1:0,vehicleConfirmation:result.vehicleConfirmation}));
}
export function mountWaypoints(tesla:Hono<Bindings>,lease:(c:C)=>Lease,selected:(s:Session)=>string,label:(s:Session,id:string)=>string,mode:'WAYPOINTS'|'WAYPOINTS_TRIAL'){
 const trial=mode==='WAYPOINTS_TRIAL', route=trial?'/navigation/waypoints-trial/':'/navigation/waypoints/';
 // Older Workers must not mistake a stored matrix plan for a legacy WAYPOINTS trial after rollback.
 const ownsPlan=(p:Plan|undefined):p is TrialPlan=>!!p?.waypointsTrial&&(p.mode===mode||trial&&p.mode==='WAYPOINTS_MATRIX');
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
  if(!ownsPlan(p)||p.id!==id||p.vehicle!==vehicle)throw new Failure('PLAN_EXPIRED');
  return p;
 }
 operation('status',{},async(c,{data:s},vehicle)=>({
  vehicleName:label(s,vehicle),extendedEnabled:c.env.TESLA_WAYPOINTS_EXTENDED_ENABLED==='true',
  implementations:{custom:true,'tesla-http':!!c.env.TESLA_WAYPOINTS_REFERENCE_URL,maps2tesla:!!c.env.TESLA_WAYPOINTS_PYTHON_URL},
  savedPlaces:freshPlaces(s).map(placeView),liveEnabled:liveEnabled(c.env),
  plan:ownsPlan(s.plan)&&s.plan.vehicle===vehicle?view(s.plan,s,c.env):null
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
  savePlace(s,place);
  return {place:placeView(place)};
 });
 operation('road-check',{placeIds:uniquePlaceIds.min(2)},async(c,{data:s},_vehicle,input)=>{
  const places=freshPlaces(s),matches=input.placeIds.map(id=>places.find(place=>place.id===id));
  const verified=matches.filter((place):place is TrialPlaceEvidence=>!!place);
  if(verified.length!==input.placeIds.length)throw new Failure('GOOGLE_PLACE_IDS_REQUIRED');
  await assessRoads(c.env,s,verified);
  return {roadResults:verified.map(placeView)};
 });
 operation('dry-run',{placeIds:uniquePlaceIds.optional(),testCase:matrixCase.optional(),
  points:z.array(waypointPoint).min(1).max(16).optional(),vcpCase:vcpTrialCase.optional(),
  implementation:waypointImplementation.optional(),pythonProfile:pythonProfile.optional()},async(c,l,vehicle,input)=>{
  const s=l.data;
  if(s.plan?.pending)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  if(ownsPlan(s.plan)&&(s.plan.status!=='NOT_SENT'||s.plan.waypointsTrial.observation))throw new Failure('WAYPOINTS_TRIAL_RESET_REQUIRED',409);
  const ids=input.placeIds??[];
  if(input.testCase){
   if(!trial||input.vcpCase||input.points||input.pythonProfile||input.implementation&&input.implementation!=='custom'||
      ids.length!==matrixCounts[input.testCase])throw new Failure('INVALID_REQUEST');
  }else if(input.vcpCase){
   const required={CASE_1_LANDMARK_SINGLE:1,CASE_2_WITH_TRIP_PLAN:2,CASE_3_COORDINATE_REFID:0}[input.vcpCase];
   if(!trial||input.points||ids.length!==required||input.implementation==='tesla-http')throw new Failure('INVALID_REQUEST');
  }else if(!!input.points===!!input.placeIds||input.placeIds&&ids.length<2)throw new Failure('INVALID_REQUEST');
  const request={input:input.points,implementation:input.implementation,pythonProfile:input.pythonProfile,vcpCase:input.vcpCase};
  if(input.points?.some(point=>point.kind==='place')||input.pythonProfile&&input.implementation!=='maps2tesla')throw new Failure('UNSUPPORTED_INPUT',422);
  const legacyProxyConfig=input.testCase?undefined:proxyFor(c.env,request);
  const places=freshPlaces(s),matches=ids.map(id=>places.find(place=>place.id===id));
  const verified=matches.filter((place):place is TrialPlaceEvidence=>!!place);
  const verifiedCount=verified.length;
  // OSRM checks run only on the optional road-check endpoint.
  const blockers=verifiedCount!==ids.length?['GOOGLE_PLACE_IDS_REQUIRED']:[];
  const id=crypto.randomUUID();
  if(blockers.length){
   if(ownsPlan(s.plan))delete s.plan;
   const result={status:'DRY_RUN_BLOCKED',testPlanId:id,strategy:'WAYPOINTS',command,vcpCase:input.vcpCase,testCase:input.testCase,placeCount:ids.length,
    verifiedCount,attemptedCommands:0,stopCount:ids.length,commandCount:0,schemaValidated:false,
    wireRequests:[],fulfillsSingleRequestGoal:false,apiStatus:'NOT_SENT',canSend:false,blockers,
    roadResults:verified.map(placeView),
    failureStage:'GOOGLE_PLACE_VALIDATION'};
   if(c.env.SAFE_UPSTREAM_DIAGNOSTICS==='true')console.info(JSON.stringify({event:'tesla_waypoints_trial',
    testPlanId:id,mode,command,stopCount:result.stopCount,verifiedCount,failureStage:result.failureStage,blockers}));
   return result;
  }
  const trialInputs={...request,placeIds:ids,vehicleName:label(s,vehicle)};
  const timestampMs=Date.now(),useRest=input.testCase&&restCase(input.testCase);
  const matrixPlaces:(TrialPlaceEvidence&{name?:string})[]=[];
  if(input.testCase)for(const place of verified){
   const name=input.testCase==='T-05B'||input.testCase==='T-05D'?(await lookupTrialPlace(place.id,c.env)).name:undefined;
   matrixPlaces.push({...place,name});
  }
  const wire=input.testCase?matrixWire(input.testCase,matrixPlaces,timestampMs):wireFor(trialInputs,verified);
  const evidence=await (input.points?hash(JSON.stringify(wire)):placeEvidenceHash(matches));
  let proxyState:NonNullable<WaypointsTrial['proxyState']>;
  let action:NonNullable<WaypointsTrial['matrix']>['action'];
  if(useRest)proxyState={proxySupport:'REST_REQUEST_VALIDATED'};
  else if(input.testCase){
   const config={...liveTeslaConfiguration(c.env),matrixCapability:true,gpsMatrixCapability:signedGPSCase(input.testCase),extendedCapability:true};
   proxyState=await waypointsProxyState(c.env,config,async proxy=>{
    try{action=await previewMatrixWaypoints(proxy,wire.body);}
    catch{throw new Failure('PROXY_PREVIEW_FAILED',503);}
   });
  }else proxyState=await waypointsProxyState(c.env,legacyProxyConfig);
  const vehicleKey=input.testCase?await matrixVehicleKey(c.env,s.vehicles[vehicle]):'';
  const matrix=input.testCase?{id:input.testCase,timestampMs,action,vehicleRef:vehicleKey.slice(0,16),
   vehicleStatus:await new TeslaClient(c.env,l).trialVehicleStatus(s.vehicles[vehicle]),
   wire:wire as NonNullable<WaypointsTrial['matrix']>['wire'],
   placeLabels:matrixPlaces.map(place=>place.name||place.id)}:undefined;
  const p:TrialPlan={id,mode:matrix?'WAYPOINTS_MATRIX':mode,vehicle,expires:Math.min(now()+300,...matches.map(p=>p!.expires)),
   stops:[],attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:false,
   waypointsTrial:{...trialInputs,matrix,placeEvidenceHash:evidence,proxyState,dryRunApproval:await hash(JSON.stringify([id,vehicle,wire,evidence]))}};
  if(matrix)await new MatrixRuns(c.env,l.key).create(id,vehicleKey,resultSnapshot(p,s,c.env));
  s.plan=p;
  audit(p,s,c.env);
  return view(p,s,c.env);
 });
 const sendInput=z.object({...planInput.shape,approval:z.string().min(1).max(100),parked:z.literal(true),acceptRouteReplacement:z.literal(true)});
 async function send(c:C,l:Lease,vehicle:string,input:z.output<typeof sendInput>,dedicatedGPS:boolean){
  const s=l.data,p=find(s,input.planId,vehicle),t=p.waypointsTrial;
  if(dedicatedGPS!==(t.matrix?.id==='T-06E'))throw new Failure('INVALID_REQUEST');
  if(!liveEnabled(c.env))throw new Failure('MULTI_STOP_SEND_DISABLED',403);
  if(t.matrix&&c.env.TESLA_WAYPOINTS_MATRIX_SEND_ENABLED!=='true')throw new Failure('WAYPOINTS_MATRIX_SEND_DISABLED',403);
  if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
  if(p.status!=='NOT_SENT'||p.pending||t.observation)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND',409);
  const places=freshPlaces(s),matches=t.placeIds.map(id=>places.find(place=>place.id===id));
  if(matches.some(place=>!place))throw new Failure('GOOGLE_PLACE_IDS_REQUIRED');
  const wire=trialWire(p,s);
  if(!t.placeEvidenceHash||t.placeEvidenceHash!==await (t.input?hash(JSON.stringify(wire)):placeEvidenceHash(matches)))throw new Failure('DRY_RUN_REQUIRED',409);
  if(t.dryRunApproval!==input.approval)throw new Failure('WAYPOINTS_TRIAL_APPROVAL_REQUIRED',403);
  const useRest=t.matrix&&restCase(t.matrix.id);
  const useSignedGPS=!!t.matrix&&signedGPSCase(t.matrix.id);
  const usesUnsignedGPS=!!t.matrix&&gpsRestCase(t.matrix.id);
  const gpsRESTBlocker=usesUnsignedGPS?unsignedGPSBlocker(t.matrix?.vehicleStatus):undefined;
  if(gpsRESTBlocker)throw new Failure(gpsRESTBlocker,403);
  if(useSignedGPS&&t.proxyState?.proxySupport==='REST_REQUEST_VALIDATED')throw new Failure('DRY_RUN_REQUIRED',409);
  if(t.proxyState?.proxySupport!==(useRest?'REST_REQUEST_VALIDATED':'SUPPORTED'))throw new Failure(t.proxyState?.proxySupport??'DRY_RUN_REQUIRED');
  const runs=t.matrix?new MatrixRuns(c.env,l.key):undefined;
  const proxy=useRest?undefined:await probeWaypointsProxy(c.env,t.matrix?
   {...liveTeslaConfiguration(c.env),matrixCapability:true,gpsMatrixCapability:useSignedGPS,extendedCapability:true}:proxyFor(c.env,t));
  if(proxy)t.proxyState={proxySupport:proxy.proxySupport,proxyBuild:proxy.proxyBuild,...(t.matrix?{proxySdkCommit:proxy.proxySdkCommit}:{})};
  const client=new TeslaClient(c.env,l),path='/api/1/vehicles/'+encodeURIComponent(s.vehicles[vehicle]);
  const diagnostics:NonNullable<WaypointsTrial['diagnostics']>={httpStatus:null,result:null,reason:null,elapsedMs:null};
  t.diagnostics=diagnostics;
  try{
   if(t.matrix&&(!t.matrix.vehicleStatus||usesUnsignedGPS)){
    t.matrix.vehicleStatus=await client.trialVehicleStatus(s.vehicles[vehicle]);
    const blocker=usesUnsignedGPS?unsignedGPSBlocker(t.matrix.vehicleStatus):undefined;
    if(blocker)throw new Failure(blocker,403);
   }
   const state=z.object({response:z.object({state:z.string()})}).safeParse(await client.get(path));
   if(!state.success)throw new Failure('INVALID_RESPONSE');
   if(state.data.response.state!=='online')throw new Failure('OFFLINE_OR_ASLEEP');
   const beforeSend=async()=>{
    if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
    if(s.selected!==vehicle||!Object.hasOwn(s.vehicles,vehicle))throw new Failure('NO_VEHICLE_SELECTED');
    if(runs)await runs.claim(p.id,{...resultSnapshot(p,s,c.env),attemptedCommands:1,apiStatus:'RESULT_UNKNOWN',finalStatus:'INCONCLUSIVE'});
    p.status='SENDING';p.attempted=1;p.pending=true;p.error='COMMAND_RESULT_UNKNOWN';
    await l.save();
    if(t.matrix)t.matrix.commandDispatch=useRest?'WORKER_TO_FLEET':'WORKER_TO_PROXY';
   };
   const started=Date.now();
   const result=proxy?await client.waypointsCommand(path,wire.body,proxy,diagnostics,beforeSend):
    await client.sendTrialNavigationREST(path,wire.command==='navigation_gps_request'?'navigation_gps_request':'navigation_request',wire.body,data=>{
     diagnostics.httpStatus=data.httpStatus;
     diagnostics.result=data.result;
     diagnostics.reason=data.reason;
    },beforeSend).finally(()=>{diagnostics.elapsedMs=Date.now()-started;});
   const acceptance=commandAcceptance(result);
   if(acceptance==='UNKNOWN')throw new Failure('COMMAND_RESULT_UNKNOWN');
   if(acceptance==='REJECTED')throw new Failure('COMMAND_REJECTED');
   if(t.matrix&&!useRest){
    const decoded=diagnostics.vcpDiagnostics?.decoded;
    if(decoded?.decodeStatus!=='DECODED'||decoded.actionStatus!==0)throw new Failure('COMMAND_RESULT_UNKNOWN');
   }
   p.status='API_ACCEPTED';delete p.error;
  }catch(e){
   p.status='API_FAILED';p.error=e instanceof Failure?e.code:'COMMAND_RESULT_UNKNOWN';
   p.pending=p.attempted===1&&['COMMAND_TIMEOUT','COMMAND_RESULT_UNKNOWN','SESSION_BUSY'].includes(p.error)&&diagnostics.signedCommandAttempted!==false;
  }finally{
   if(runs)await runs.save(p.id,resultSnapshot(p,s,c.env),!p.pending);
   audit(p,s,c.env);
  }
  return view(p,s,c.env);
 }
 operation('send',sendInput.shape,(c,l,vehicle,input)=>send(c,l,vehicle,input,false));
 if(trial)operation(trialGpsAction,sendInput.shape,(c,l,vehicle,input)=>send(c,l,vehicle,input,true));
 operation('report',{...planInput.shape,observation},async(c,l,vehicle,input)=>{
  const s=l.data;
  const p=find(s,input.planId,vehicle);
  if(p.waypointsTrial.matrix&&!p.attempted)throw new Failure('INVALID_REQUEST',409);
  p.waypointsTrial.observation={...input.observation,source:'USER_REPORTED',recordedAt:new Date().toISOString()};
  p.pending=false;
  if(p.waypointsTrial.matrix)await new MatrixRuns(c.env,l.key).save(p.id,resultSnapshot(p,s,c.env),true);
  audit(p,s,c.env);
  return view(p,s,c.env);
 });
 if(trial)operation('result',planInput.shape,async(c,l,_vehicle,{planId})=>
  new MatrixRuns(c.env,l.key).read(planId));
 operation('reset',{...planInput.shape,reviewed:z.boolean()},async(_c,{data:s},vehicle,input)=>{
  const p=find(s,input.planId,vehicle);
  if(p.pending&&!input.reviewed)throw new Failure('WAYPOINTS_TRIAL_REVIEW_REQUIRED',409);
  delete s.plan;
  return {plan:null};
 });
}
