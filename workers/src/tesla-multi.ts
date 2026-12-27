import {probeWaypointsProxy,waypointsProxyState} from './tesla-waypoints-proxy';
import type {Hono,Context} from 'hono';
import {z} from 'zod';
import type {Bindings,Session,Plan,WaypointsCommandDiagnostics} from './types';
import type {Lease} from './repository';
import {configured,TeslaClient,type DriveStateReading} from './tesla-client';
import {Failure,now} from './utils';
import {commandAcceptance,isKoreaItinerary,multiCapabilities,verifiedNavigationItinerary,navigationDryRun,requireMultiFeature,requireMultiSend,dispatchNavigation} from './tesla-navigation';
import {resolveDetailedRoadAddress} from './juso-address';
import {reverseGeocodeKakao} from './kakao-local';
import {clearActiveRelay,getActiveRelayByVin,setActiveRelayAuto,upsertActiveRelay} from './relay-store';
import {googlePlaceCoverage} from './google-place-mapping';
import {mapGooglePlace,googlePlacesPolicy} from './google-places';
import {resolve,addGoogleMappings} from './tickets';
import type {GooglePlaceReference} from './types';
type C=Context<Bindings>;
type Dependencies={lease:(c:C)=>Lease;selected:(s:Session)=>string;outcome:(p:Plan)=>unknown};
const previewInput=z.object({ticket:z.string().min(1).max(65536),strategy:z.enum(['AUTO','KR_RELAY','WAYPOINTS','GPS_ORDERED']).optional()}).strict();
const planInput=z.object({planId:z.string().uuid()}).strict();
const relaySendInput=z.object({planId:z.string().uuid(),order:z.number().int().min(1).max(16),wakeIfAsleep:z.boolean().optional(),verifyRoute:z.boolean().optional()}).strict();
const relayVerifyDelayMs=4000;
const relayWakePollIntervalMs=3000;
const relayWakeMaxAttempts=5;
const relayLifetimeSeconds=12*60*60;
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
function didDriveStateChange(before:DriveStateReading|null,after:DriveStateReading|null):boolean{
 if(!after)return false;
 const destChanged=after.activeRouteDestination!=null&&after.activeRouteDestination!==before?.activeRouteDestination;
 const latChanged=after.activeRouteLatitude!=null&&(before?.activeRouteLatitude==null||Math.abs(after.activeRouteLatitude-before.activeRouteLatitude)>0.0001);
 const lonChanged=after.activeRouteLongitude!=null&&(before?.activeRouteLongitude==null||Math.abs(after.activeRouteLongitude-before.activeRouteLongitude)>0.0001);
 return destChanged||latChanged||lonChanged;
}
export function mountTeslaMulti(tesla:Hono<Bindings>,deps:Dependencies){
 const operation=(handler:(c:C)=>Promise<unknown>)=>async(c:C)=>{
  try{return c.json(await handler(c) as Record<string,unknown>);}
  catch(e){const error=e instanceof Failure?e:e instanceof z.ZodError||e instanceof SyntaxError?new Failure('INVALID_REQUEST'):new Failure('SERVICE_UNAVAILABLE',503);
   const p=deps.lease(c).data.plan;
   return c.json({...p?.mode==='MULTI_STOP'&&p.multi?.attemptedCommands?deps.outcome(p) as Record<string,unknown>:{commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED'},error:error.code},error.status);}
 };
 const authenticated=(c:C)=>{
  requireMultiFeature(c.env);if(!configured(c.env))throw new Failure('COMMAND_NOT_CONFIGURED');
  const s=deps.lease(c).data;deps.selected(s);if(!s.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED');return s;
 };
 const plan=async(c:C,id:string)=>{
  const s=authenticated(c),p=s.plan;
  if(!p||p.id!==id||p.expires<=now()||p.vehicle!==deps.selected(s))throw new Failure('PLAN_EXPIRED');
  if(p.mode!=='MULTI_STOP'||!p.multi)throw new Failure('WRONG_NAVIGATION_MODE');
  const trusted=await verifiedNavigationItinerary(p.multi.ticket,c.env);
  if(trusted.itineraryHash!==p.multi.itineraryHash||JSON.stringify(trusted.stops)!==JSON.stringify(p.stops))throw new Failure('INVALID_TICKET');
  return p;
 };
 tesla.post('/navigation/multi/preview',operation(async c=>{
  const s=authenticated(c);if(s.plan?.pending)return deps.outcome(s.plan);
  // A failed new request cannot leave an earlier, unsent plan usable.
  delete s.plan;
  const input=previewInput.parse(await c.req.json()),trusted=await verifiedNavigationItinerary(input.ticket,c.env,{allowCustomAddressFallback:input.strategy!=='WAYPOINTS'&&input.strategy!=='GPS_ORDERED'});
  const strategy:'KR_RELAY'|'WAYPOINTS'|'GPS_ORDERED'=
   input.strategy==='WAYPOINTS'||input.strategy==='GPS_ORDERED'
    ?input.strategy
    :isKoreaItinerary(trusted.stops)?'KR_RELAY':'WAYPOINTS';
  if(strategy!=='KR_RELAY'&&!trusted.roadVerified)throw new Failure('ROAD_VERIFICATION_REQUIRED');
  if(strategy==='KR_RELAY'){
   const kakaoKey=c.env.KAKAO_REST_API_KEY?.trim();
   const stops=await Promise.all(trusted.stops.map(async stop=>{
    const preserved=stop.roadAddress?.trim()||null;
    if(preserved){
     return {...stop,roadAddress:preserved,addressSource:stop.addressSource??('SEARCH' as const),plannedMethod:'C03_ADDRESS' as const};
    }
    const kakaoMatch=kakaoKey?await reverseGeocodeKakao(stop.latitude,stop.longitude,kakaoKey).catch(()=>null):null;
    if(kakaoMatch?.label){
     return {...stop,roadAddress:kakaoMatch.label,addressSource:'KAKAO_LOCAL' as const,plannedMethod:'C03_ADDRESS' as const};
    }
    const match=await resolveDetailedRoadAddress(c.env,stop.latitude,stop.longitude).catch(()=>({roadAddress:null,addressSource:'NONE' as const}));
    const roadAddress=match.roadAddress?.trim()||null;
    const addressSource=roadAddress?match.addressSource:('NONE' as const);
    const plannedMethod:'C03_ADDRESS'|'C01_GPS'=roadAddress?'C03_ADDRESS':'C01_GPS';
    return {...stop,roadAddress,addressSource,plannedMethod};
   }));
   const relay={currentOrder:0,sentOrders:[] as number[],completedOrders:[] as number[]};
   const p:Plan={id:crypto.randomUUID(),mode:'MULTI_STOP',vehicle:deps.selected(s),expires:now()+relayLifetimeSeconds,
    stops,attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:false,roadVerified:trusted.roadVerified,
    multi:{strategy:'KR_RELAY',ticket:input.ticket,itineraryHash:trusted.itineraryHash,dryRunValidated:true,attemptedCommands:0,acceptedCommands:0,totalCommands:stops.length,relay}};
   s.plan=p;
   return {planId:p.id,mode:p.mode,status:'PREVIEW_READY',strategy:'KR_RELAY',origin:trusted.origin,stops:p.stops,roundTrip:trusted.roundTrip,
    roadVerified:trusted.roadVerified,expiresInSeconds:p.expires-now(),commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
    relay,authorizationStatus:'SESSION_SCOPE_ONLY',capabilities:multiCapabilities(c.env,p.stops)};
  }
  const p:Plan={id:crypto.randomUUID(),mode:'MULTI_STOP',vehicle:deps.selected(s),expires:Math.min(now()+300,trusted.expiresAt),
   stops:trusted.stops,attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:false,roadVerified:true,
   multi:{strategy,ticket:input.ticket,itineraryHash:trusted.itineraryHash,dryRunValidated:false,attemptedCommands:0,acceptedCommands:0,totalCommands:null}};
  p.multi!.mappingResults=p.stops.map(stop=>({order:stop.order,name:stop.name,status:stop.googlePlace&&!googlePlaceCoverage([stop]).missing.length?'MAPPED':'NOT_REQUESTED',searchCalls:0,detailsCalls:0}));
  s.plan=p;
  return {planId:p.id,mode:p.mode,status:'PREVIEW_READY',strategy,origin:trusted.origin,stops:p.stops,roundTrip:trusted.roundTrip,
   roadVerified:true,expiresInSeconds:p.expires-now(),commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
   mappingResults:p.multi!.mappingResults,mappingConfigured:!!c.env.GOOGLE_PLACES_KEY&&c.env.GOOGLE_PLACE_MAPPING_ENABLED==='true',authorizationStatus:'SESSION_SCOPE_ONLY',googlePlaceCoverage:googlePlaceCoverage(p.stops),capabilities:multiCapabilities(c.env,p.stops)};
 }));
 tesla.post('/navigation/relay/send',async c=>{
  const l=deps.lease(c);
  try{
   const s=authenticated(c);
   if(c.env.TESLA_MULTI_STOP_MODE!=='enabled'||c.env.TESLA_MULTI_STOP_SEND_ENABLED!=='true')throw new Failure('MULTI_STOP_SEND_DISABLED');
   const input=relaySendInput.parse(await c.req.json());
   const vehicleId=deps.selected(s),vin=s.vehicles[vehicleId];
   const sessionPlan=s.plan&&s.plan.id===input.planId&&s.plan.expires>now()&&s.plan.vehicle===vehicleId&&s.plan.mode==='MULTI_STOP'&&s.plan.multi?.strategy==='KR_RELAY'&&s.plan.multi.relay?s.plan:undefined;
   const persisted=sessionPlan?null:await getActiveRelayByVin(c.env,vin);
   if(!sessionPlan&&(!persisted||persisted.planId!==input.planId)){
    if(s.plan&&s.plan.id===input.planId&&(s.plan.mode!=='MULTI_STOP'||s.plan.multi?.strategy!=='KR_RELAY'))throw new Failure('WRONG_NAVIGATION_MODE');
    throw new Failure('PLAN_EXPIRED');
   }
   const stops=sessionPlan?sessionPlan.stops:persisted!.stops;
   const stop=stops.find(st=>st.order===input.order);
   if(!stop)throw new Failure('INVALID_DESTINATION');
   const client=new TeslaClient(c.env,l),vehiclePath='/api/1/vehicles/'+encodeURIComponent(vin);
   await client.access();if(!s.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED');
   if(input.wakeIfAsleep===true){
    await client.wakeVehicle(vin);
    let state='unknown';
    for(let attempt=0;attempt<relayWakeMaxAttempts;attempt++){
     await sleep(relayWakePollIntervalMs);
     const parsed=z.object({response:z.object({state:z.string()})}).safeParse(await client.get(vehiclePath).catch(()=>null));
     state=parsed.success?parsed.data.response.state:'unknown';
     if(state==='online')break;
    }
    if(state!=='online'){
     return c.json({ok:false,code:'VEHICLE_ASLEEP',message:'차량이 아직 깨어나지 않았습니다. 잠시 후 다시 시도해 주세요.'},409);
    }
   }
   let method:'C03_ADDRESS'|'C01_GPS'='C01_GPS';
   let sent=false;
   if(stop.roadAddress){
    try{
     const shareRes=await client.sendShareAddress(vin,stop.roadAddress,'ko-KR');
     if(commandAcceptance(shareRes)==='ACCEPTED'){method='C03_ADDRESS';sent=true;}
    }catch(e){
     if(e instanceof Failure&&e.code==='VEHICLE_ASLEEP'){
      return c.json({ok:false,code:'VEHICLE_ASLEEP',message:'차량이 절전 상태입니다. 깨운 뒤 전송할까요?'},409);
     }
     // Fallback to C01 GPS when C03 share address fails (HTTP 4xx/5xx or rejected).
    }
   }
   if(!sent){
    try{
     const gpsRes=await client.sendGpsDestination(vin,stop.latitude,stop.longitude,0);
     if(commandAcceptance(gpsRes)!=='ACCEPTED')throw new Failure('COMMAND_REJECTED');
     method='C01_GPS';
    }catch(e){
     if(e instanceof Failure&&e.code==='VEHICLE_ASLEEP'){
      return c.json({ok:false,code:'VEHICLE_ASLEEP',message:'차량이 절전 상태입니다. 깨운 뒤 전송할까요?'},409);
     }
     throw e;
    }
   }
   let routeVerified=false;
   let warningCode:string|undefined;
   let afterDriveState:DriveStateReading|null=null;
   if(method==='C03_ADDRESS'&&input.verifyRoute===true){
    await sleep(relayVerifyDelayMs);
    afterDriveState=await client.getDriveState(vin).catch(()=>null);
    routeVerified=didDriveStateChange(null,afterDriveState);
    if(!routeVerified)warningCode='ROUTE_NOT_CONFIRMED';
   }
   const relay=sessionPlan?sessionPlan.multi!.relay!:{
    currentOrder:persisted!.currentOrder,
    sentOrders:[...persisted!.sentOrders],
    completedOrders:[...persisted!.completedOrders],
    ...(persisted!.lastResult?{lastResult:persisted!.lastResult}:{})
   };
   if(relay.currentOrder>0&&relay.currentOrder!==input.order&&!relay.completedOrders.includes(relay.currentOrder)){
    relay.completedOrders.push(relay.currentOrder);
   }
   relay.currentOrder=input.order;
   if(!relay.sentOrders.includes(input.order))relay.sentOrders.push(input.order);
   relay.lastResult={order:input.order,method,routeVerified,...(warningCode?{warningCode}:{})};
   if(sessionPlan){
    sessionPlan.status='API_ACCEPTED';sessionPlan.pending=false;sessionPlan.attempted=input.order;delete sessionPlan.error;
    sessionPlan.multi!.attemptedCommands++;sessionPlan.multi!.acceptedCommands++;
   }
   const nextOrder=stops.find(st=>st.order>input.order)?.order??null;
   const existingPersisted=persisted??await getActiveRelayByVin(c.env,vin);
   const autoRelayEnabled=existingPersisted&&existingPersisted.planId===input.planId?existingPersisted.autoRelayEnabled:true;
   const courseName=existingPersisted&&existingPersisted.planId===input.planId?existingPersisted.courseName:stops.map(st=>st.name).join(' · ');
   await upsertActiveRelay(c.env,{
    vin,
    sessionKey:l.key,
    planId:input.planId,
    courseName,
    stops,
    currentOrder:relay.currentOrder,
    sentOrders:relay.sentOrders,
    completedOrders:relay.completedOrders,
    autoRelayEnabled:nextOrder?autoRelayEnabled:false,
    status:nextOrder?'ACTIVE':'COMPLETED',
    lastResult:relay.lastResult??null,
    arrivalStreak:0,
    nextPollAt:Date.now()+15_000,
    consecutiveErrors:0,
    updatedAt:now()
   });
   if(c.env.TELEMETRY_HOSTNAME?.trim()){
    if(nextOrder&&autoRelayEnabled){
     await client.configureFleetTelemetry(vin).catch(()=>console.warn(JSON.stringify({event:'telemetry_config_failed'})));
    }else if(!nextOrder){
     await client.deleteFleetTelemetry(vin).catch(()=>console.warn(JSON.stringify({event:'telemetry_delete_failed'})));
    }
   }
   return c.json({planId:input.planId,order:input.order,method,roadAddress:stop.roadAddress??null,routeVerified,
    ...(warningCode?{warningCode}:{}),nextOrder,autoRelayEnabled:nextOrder?autoRelayEnabled:false,driveState:afterDriveState,relay});
  }catch(e){
   const error=e instanceof Failure?e:e instanceof z.ZodError||e instanceof SyntaxError?new Failure('INVALID_REQUEST'):new Failure('SERVICE_UNAVAILABLE',503);
   return c.json({ok:false,error:error.code,code:error.code},error.status);
  }
 });
 tesla.get('/navigation/relay/current',async c=>{
  const s=deps.lease(c).data,p=s.plan;
  const selectedVehicle=s.tokens&&s.selected&&Object.hasOwn(s.vehicles,s.selected)?s.selected:undefined;
  if(!selectedVehicle)return c.json({active:false});
  const vin=s.vehicles[selectedVehicle];
  const persisted=await getActiveRelayByVin(c.env,vin);
  if(persisted){
   return c.json({
    active:true,
    planId:persisted.planId,
    courseName:persisted.courseName,
    stops:persisted.stops,
    relay:{
     currentOrder:persisted.currentOrder,
     sentOrders:persisted.sentOrders,
     completedOrders:persisted.completedOrders,
     ...(persisted.lastResult?{lastResult:persisted.lastResult}:{})
    },
    autoRelayEnabled:persisted.autoRelayEnabled,
    status:persisted.status,
    updatedAt:persisted.updatedAt
   });
  }
  if(!p||p.expires<=now()||p.vehicle!==selectedVehicle||p.mode!=='MULTI_STOP'||p.multi?.strategy!=='KR_RELAY'||!p.multi.relay){
   return c.json({active:false});
  }
  const courseName=p.stops.map(st=>st.name).join(' · ');
  return c.json({active:true,planId:p.id,courseName,stops:p.stops,relay:p.multi.relay,autoRelayEnabled:true,status:'ACTIVE',expiresAt:p.expires});
 });
 tesla.post('/navigation/relay/toggle-auto',async c=>{
  const l=deps.lease(c);
  try{
   const s=authenticated(c);
   const input=z.object({enabled:z.boolean()}).strict().parse(await c.req.json());
   const vin=s.vehicles[deps.selected(s)];
   await setActiveRelayAuto(c.env,vin,input.enabled);
   if(c.env.TELEMETRY_HOSTNAME?.trim()){
    const client=new TeslaClient(c.env,l);
    if(input.enabled)await client.configureFleetTelemetry(vin).catch(()=>console.warn(JSON.stringify({event:'telemetry_config_failed'})));
    else await client.deleteFleetTelemetry(vin).catch(()=>console.warn(JSON.stringify({event:'telemetry_delete_failed'})));
   }
   return c.json({ok:true,autoRelayEnabled:input.enabled});
  }catch(e){
   const error=e instanceof Failure?e:e instanceof z.ZodError||e instanceof SyntaxError?new Failure('INVALID_REQUEST'):new Failure('SERVICE_UNAVAILABLE',503);
   return c.json({ok:false,error:error.code,code:error.code},error.status);
  }
 });
 tesla.post('/navigation/relay/clear',async c=>{
  const l=deps.lease(c);
  try{
   const s=authenticated(c);
   const vin=s.vehicles[deps.selected(s)];
   await clearActiveRelay(c.env,vin,'CANCELLED');
   if(s.plan?.mode==='MULTI_STOP'&&s.plan.multi?.strategy==='KR_RELAY')delete s.plan;
   if(c.env.TELEMETRY_HOSTNAME?.trim()){
    await new TeslaClient(c.env,l).deleteFleetTelemetry(vin).catch(()=>console.warn(JSON.stringify({event:'telemetry_delete_failed'})));
   }
   return c.json({ok:true,status:'CANCELLED'});
  }catch(e){
   const error=e instanceof Failure?e:e instanceof z.ZodError||e instanceof SyntaxError?new Failure('INVALID_REQUEST'):new Failure('SERVICE_UNAVAILABLE',503);
   return c.json({ok:false,error:error.code,code:error.code},error.status);
  }
 });
 tesla.post('/navigation/multi/map-places',operation(async c=>{
  const input=planInput.extend({order:z.number().int().min(1).max(16)}).parse(await c.req.json()),p=await plan(c,input.planId);
  if(p.status!=='NOT_SENT'||p.pending)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND');
  if(p.multi!.strategy!=='WAYPOINTS')throw new Failure('WRONG_NAVIGATION_MODE');
  const saved=await resolve(p.multi!.ticket,c.env.NAVIGATION_TICKET_SECRET),references=new Map<number,GooglePlaceReference>();
  const signal=AbortSignal.timeout(googlePlacesPolicy.operationMs);
  if(input.order>=saved.route.points.length)throw new Failure('INVALID_REQUEST');
  const result=await mapGooglePlace(saved.route.points[input.order],c.env,signal);
  if(result.reference)references.set(result.order,result.reference);
  const previous=p.multi!.mappingResults??p.stops.map(stop=>({order:stop.order,name:stop.name,status:'NOT_REQUESTED',searchCalls:0,detailsCalls:0}));
  const results=previous.map(entry=>entry.order!==result.order?entry:{order:result.order,name:result.name,status:result.status,reason:result.reason,cached:result.cached,searchCalls:entry.searchCalls+(result.searchCalls??0),detailsCalls:entry.detailsCalls+(result.detailsCalls??0)});
  p.multi!.mappingResults=results;
  const ticket=await addGoogleMappings(p.multi!.ticket,references,c.env.NAVIGATION_TICKET_SECRET),trusted=await verifiedNavigationItinerary(ticket,c.env);
  p.stops=trusted.stops;p.multi!.ticket=ticket;p.multi!.itineraryHash=trusted.itineraryHash;p.multi!.dryRunValidated=false;p.multi!.totalCommands=null;
  return {planId:p.id,mode:p.mode,status:'PREVIEW_READY',strategy:p.multi!.strategy,origin:trusted.origin,stops:p.stops,roundTrip:trusted.roundTrip,
   roadVerified:true,googlePlaceCoverage:googlePlaceCoverage(p.stops),mappingResults:results,attribution:'Google Maps',
   capabilities:multiCapabilities(c.env,p.stops),commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED'};
 }));
 tesla.post('/navigation/multi/dry-run',operation(async c=>{
  const input=planInput.parse(await c.req.json()),p=await plan(c,input.planId);
  if(p.status!=='NOT_SENT'||p.pending)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND');
  const proxy=p.multi!.strategy==='WAYPOINTS'&&googlePlaceCoverage(p.stops).complete?await waypointsProxyState(c.env):undefined;
  p.multi!.proxyState=proxy;
  const result=navigationDryRun(p.stops,p.multi!.strategy,c.env,proxy);p.multi!.dryRunValidated=result.status==='DRY_RUN_VALIDATED';p.multi!.totalCommands=result.commandCount;
  return {...result,vehicleSuffix:deps.lease(c).data.vehicles[p.vehicle].slice(-4),mappingConfigured:!!c.env.GOOGLE_PLACES_KEY&&c.env.GOOGLE_PLACE_MAPPING_ENABLED==='true',mappingResults:p.multi!.mappingResults??[],planId:p.id,mode:p.mode,stops:p.stops,authorizationStatus:'SESSION_SCOPE_ONLY'};
 }));
 tesla.post('/navigation/multi/send',operation(async c=>{
  const input=planInput.extend({confirmAllStops:z.literal(true),replaceNavigation:z.literal(true),confirmMappedPlaces:z.boolean().optional()}).parse(await c.req.json()),p=await plan(c,input.planId);
  if(p.status!=='NOT_SENT'||p.pending)throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND');
  if(!p.multi!.dryRunValidated)throw new Failure('DRY_RUN_REQUIRED');
  if(p.multi!.strategy==='WAYPOINTS'&&p.stops.some(s=>s.googlePlace?.verificationMethod==='TEXT_QUERY_UNIQUE_LOCATION')&&!input.confirmMappedPlaces)throw new Failure('GOOGLE_PLACE_REVIEW_REQUIRED');
  // No attempt is persisted and no token refresh, vehicle lookup or command is
  // performed while either the live flag or a certified serializer is missing.
  const l=deps.lease(c),s=l.data,client=new TeslaClient(c.env,l),base='/api/1/vehicles/'+encodeURIComponent(s.vehicles[deps.selected(s)]);
  const [wire]=requireMultiSend(c.env,p.multi!.strategy,p.stops);
  if(p.multi!.proxyState?.proxySupport!=='SUPPORTED')throw new Failure(p.multi!.proxyState?.proxySupport??'DRY_RUN_REQUIRED');
  const proxy=await probeWaypointsProxy(c.env);
  p.multi!.proxyState={proxySupport:proxy.proxySupport,proxyBuild:proxy.proxyBuild};
  const diagnostics:WaypointsCommandDiagnostics={httpStatus:null,result:null,reason:null,elapsedMs:null};
  p.multi!.diagnostics=diagnostics;
  await client.access();if(!s.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED');
  const vehicle=z.object({response:z.object({state:z.literal('online')})}).safeParse(await client.get(base));
  if(!vehicle.success)throw new Failure('OFFLINE_OR_ASLEEP');
  await dispatchNavigation([()=>client.waypointsCommand(base,wire.body,proxy,diagnostics)],async progress=>{
   if(progress.status==='SENDING'&&progress.error==='COMMAND_RESULT_UNKNOWN'&&p.expires<=now())throw new Failure('PLAN_EXPIRED');
   p.status=progress.status;p.pending=progress.pending;p.error=progress.error;
   p.multi!.attemptedCommands=progress.attemptedCommands;p.multi!.acceptedCommands=progress.acceptedCommands;p.multi!.totalCommands=progress.totalCommands;
   await l.save();
  });
  if(c.env.SAFE_UPSTREAM_DIAGNOSTICS==='true')console.info(JSON.stringify({event:'tesla_waypoints_command',planId:p.id,
   strategy:'WAYPOINTS',command:wire.command,transport:'SIGNED_WAYPOINTS_PROXY',...p.multi!.proxyState,
   plannedCommands:p.multi!.totalCommands,attemptedCommands:p.multi!.attemptedCommands,acceptedCommands:p.multi!.acceptedCommands,
   ...diagnostics,error:p.error,vehicleStatus:p.vehicleStatus}));
  return deps.outcome(p);
 }));
 tesla.post('/navigation/multi/confirm',operation(async c=>{
  const input=planInput.extend({matched:z.boolean(),confirmedStopCount:z.number().int().min(0),confirmedVisitOrder:z.boolean()}).parse(await c.req.json());
  const s=deps.lease(c).data,p=s.plan;
  // Reconciliation has no vehicle effect and must remain possible after expiry
  // or a feature rollback. Never turn it into another command attempt.
  if(!p||p.id!==input.planId||p.mode!=='MULTI_STOP'||!p.multi||p.vehicle!==deps.selected(s))throw new Failure('PLAN_EXPIRED');
  if(!p.pending)throw new Failure('NO_PENDING_COMMAND');
  if(input.matched&&(p.error==='PARTIAL_COMMAND_ACCEPTANCE'||input.confirmedStopCount!==p.stops.length||!input.confirmedVisitOrder||p.multi!.totalCommands===null||p.multi!.attemptedCommands!==p.multi!.totalCommands))throw new Failure('INCOMPLETE_ROUTE_CONFIRMATION');
  p.pending=false;if(input.matched)p.vehicleStatus='VEHICLE_CONFIRMED';return deps.outcome(p);
 }));
}
