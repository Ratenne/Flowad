import {proxyConfigurationIssue,signedWaypointsTransport,type ProxyState} from './tesla-waypoints-proxy';
import {z} from 'zod';
import type {ActiveDestinationObservation,Env,Coordinate,Point,Stop,Plan} from './types';
import {destinationBaselineMs} from './types';
import {distance,Failure,hash} from './utils';
import {resolve} from './tickets';
import {assessGooglePlace,googlePlaceCoverage} from './google-place-mapping';

// Evidence pin, not a claim about an operator's installed proxy version.
export const navigationSdk={repository:'teslamotors/vehicle-command',commit:'0a582da430c4aca6d397fb6cbed5b4d6bb380125',latestTag:'v0.4.1'} as const;
export const navigationStrategy=z.enum(['KR_RELAY','WAYPOINTS','GPS_ORDERED']);
export type NavigationStrategy=z.infer<typeof navigationStrategy>;
export function isKoreaCoordinate(point:Coordinate):boolean{
 return point.latitude>=33.0&&point.latitude<=38.7&&point.longitude>=124.5&&point.longitude<=132.0;
}
export function isKoreaItinerary(stops:ReadonlyArray<Coordinate>):boolean{
 return stops.length>0&&stops.every(isKoreaCoordinate);
}
// Flowad's existing signed-ticket limit; the Tesla API maximum is unconfirmed.
export const maxNavigationStops=16;
// Internal visit indices are not Tesla's insertion enum. These values are
// corroborated by the public protocol implementation; the pinned official SDK
// contains no navigation GPS enum/message. Numeric values are corroborated by the public implementation.
export const gpsInsertionOrder=Object.freeze({REPLACE:0,PREPEND:1,APPEND:2} as const);
export const gpsOrderEvidence={publicImplementation:'Teslemetry/python-tesla-fleet-api',commit:'f7f39c8c2320ee3289a8a0242b3629e355ef532e',officialSdkCrossCheck:'ENUM_AND_COMMAND_ABSENT',officialSemanticsVerified:false} as const;
const gpsBody=z.object({lat:z.number().min(-90).max(90),lon:z.number().min(-180).max(180),order:z.union([z.literal(0),z.literal(1),z.literal(2)])}).strict();
export function gpsNavigationCommand(point:{latitude:number;longitude:number},order:0|1|2=gpsInsertionOrder.REPLACE){
 const body=gpsBody.safeParse({lat:point.latitude,lon:point.longitude,order});
 if(!body.success)throw new Failure('INVALID_DESTINATION');
 return {command:'navigation_gps_request',body:body.data} as const;
}
const waypointBody=z.object({waypoints:z.string().regex(/^refId:[A-Za-z0-9_-]{10,512}(,refId:[A-Za-z0-9_-]{10,512})*$/)}).strict();
export function waypointNavigationCommand(ids:readonly string[]){
 const body=waypointBody.safeParse({waypoints:ids.map(id=>'refId:'+id).join(',')});
 if(!body.success)throw new Failure('WAYPOINTS_SERIALIZATION_FAILED');
 return {command:'navigation_waypoints_request',body:body.data} as const;
}
export function multiCapabilities(env:Env,stops?:Stop[],proxy?:ProxyState){
 const featureEnabled=['dry-run','enabled'].includes(env.TESLA_MULTI_STOP_MODE??''),live=env.TESLA_MULTI_STOP_MODE==='enabled'&&env.TESLA_MULTI_STOP_SEND_ENABLED==='true';
 return {featureEnabled,mode:!featureEnabled?'OFF':live?'EXPLICIT_CONSENT_REQUIRED':'DRY_RUN_ONLY',liveSendEnabled:live,
  commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
  limits:{flowadMaxStops:maxNavigationStops,teslaMaxStops:null},
  transport:signedWaypointsTransport,
  installedProxyVersion:proxy?.proxyBuild??'NOT_VERIFIED',sdk:navigationSdk,
  methods:([
   ['WAYPOINTS','navigation_waypoints_request'],['GPS_ORDERED','navigation_gps_request']
  ] as const).map(([strategy,command])=>{
 const blockers=[
  ...(!live?[featureEnabled?'DRY_RUN_ONLY':'MULTI_STOP_FEATURE_DISABLED']:[]),
  ...(strategy==='GPS_ORDERED'?['GPS_ORDERED_DISABLED']:proxy?.proxySupport==='SUPPORTED'?[]:[proxy?.proxySupport??proxyConfigurationIssue(env)??'PROXY_VERSION_UNVERIFIED']),
  ...(!stops?['ITINERARY_REQUIRED']:strategy==='WAYPOINTS'&&!googlePlaceCoverage(stops).complete?['GOOGLE_PLACE_IDS_REQUIRED']:[])
 ];
 return {strategy,command,endpointDocumented:true,
   schemaStatus:'REQUIRED_FIELDS_CONFIRMED',serializationAvailable:true,proxySupport:strategy==='WAYPOINTS'?(proxy?.proxySupport??proxyConfigurationIssue(env)??'PROXY_VERSION_UNVERIFIED'):'GPS_ORDERED_DISABLED',
   fulfillsSingleRequestGoal:strategy==='WAYPOINTS',...(strategy==='GPS_ORDERED'?{orderEvidence:gpsOrderEvidence}:{requiresVerifiedGooglePlaceIds:true}),
   vehicleSupport:'NOT_VERIFIED',realVehicleVerified:false,blockers,canSend:blockers.length===0,
   transportStatus:strategy==='WAYPOINTS'?signedWaypointsTransport:'GPS_ORDERED_DISABLED'};})};
}
export function requireMultiFeature(env:Env){if(!['dry-run','enabled'].includes(env.TESLA_MULTI_STOP_MODE??''))throw new Failure('MULTI_STOP_FEATURE_DISABLED');}
export function multiNavigationOutcome(p:Plan){
 if(p.mode!=='MULTI_STOP')return {};
 return {mode:p.mode,strategy:p.multi?.strategy,...(p.multi?.relay?{relay:p.multi.relay}:{}),stops:p.stops,transport:signedWaypointsTransport,...p.multi?.proxyState,diagnostics:p.multi?.diagnostics,attemptedCommands:p.multi?.attemptedCommands,acceptedCommands:p.multi?.acceptedCommands,totalCommands:p.multi?.totalCommands,
  commandStatus:p.status==='NOT_SENT'?'COMMAND_NOT_SENT':p.status==='API_ACCEPTED'?'COMMAND_API_ACCEPTED':p.status==='SENDING'||['COMMAND_RESULT_UNKNOWN','COMMAND_TIMEOUT'].includes(p.error??'')?'COMMAND_RESULT_UNKNOWN':'COMMAND_REJECTED',
  vehicleNavigationStatus:p.vehicleStatus==='VEHICLE_CONFIRMED'?'VEHICLE_NAVIGATION_CONFIRMED':'VEHICLE_NAVIGATION_NOT_CONFIRMED'};
}
export function orderedNavigationStops(points:Point[]):Stop[]{
 if(points.length<2||points[0]?.type!=='ORIGIN')throw new Failure('INVALID_NAVIGATION_ITINERARY');
 if(points.length-1>maxNavigationStops)throw new Failure('WAYPOINT_LIMIT_EXCEEDED');
 let destination=false;
 for(let i=0;i<points.length;i++){
  const p=points[i];
  if(p.order!==i||!p.name.trim()||p.name.length>200||!Number.isFinite(p.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>90||Math.abs(p.longitude)>180||p.verification==='NO_CAR_ACCESS')throw new Failure('INVALID_NAVIGATION_ITINERARY');
  if(!i)continue;
  if(p.type==='DESTINATION'){if(destination)throw new Failure('INVALID_NAVIGATION_ITINERARY');destination=true;}
  else if(p.type==='RETURN'){if(!destination||i!==points.length-1)throw new Failure('INVALID_NAVIGATION_ITINERARY');}
  else if(!['SCENIC_WAYPOINT','CHARGING_STOP'].includes(p.type)||destination)throw new Failure('INVALID_NAVIGATION_ITINERARY');
 }
 if(!destination||!['DESTINATION','RETURN'].includes(points.at(-1)!.type))throw new Failure('INVALID_NAVIGATION_ITINERARY');
 // The car starts at its own location. RETURN stays, even at ORIGIN's coordinates.
 // Repeated visits are intentional; never deduplicate coordinates or names.
 return points.slice(1).map(p=>({order:p.order,kind:p.type,name:p.name,latitude:p.latitude,longitude:p.longitude,navigationText:`${p.latitude},${p.longitude}`,...(p.googlePlace?{googlePlace:p.googlePlace}:{}),...(p.googlePlaceMappingIssue?{googlePlaceMappingIssue:p.googlePlaceMappingIssue}:{}),...(p.roadAddress?{roadAddress:p.roadAddress}:{}),...(p.addressSource?{addressSource:p.addressSource}:{})}));
}
export function hasValidCustomAddresses(courseId:string,stops:ReadonlyArray<Stop>):boolean{
 if(!courseId.startsWith('dyn-custom-')||!stops.length)return false;
 const targets=stops.filter(s=>s.kind!=='RETURN');
 return targets.length>0&&targets.every(s=>typeof s.roadAddress==='string'&&s.roadAddress.trim().length>0);
}
export async function verifiedNavigationItinerary(ticket:string,env:Env,options?:{allowCustomAddressFallback?:boolean}){
 const saved=await resolve(ticket,env.NAVIGATION_TICKET_SECRET),r=saved.route,summary=r.roadSummary;
 if(r.status==='ROAD_ROUTED'&&summary){
  const stops=orderedNavigationStops(r.points);
  if(summary.legs.length!==stops.length||summary.legs.some((l,i)=>l.fromOrder!==i||l.toOrder!==i+1))throw new Failure('INVALID_TICKET');
  return {courseId:saved.courseId,expiresAt:saved.expiresAt,origin:r.points[0],stops,
   roundTrip:stops.at(-1)!.kind==='RETURN',itineraryHash:await hash(JSON.stringify([r.points,summary])),roadVerified:true};
 }
 if(options?.allowCustomAddressFallback===true&&r.status==='ESTIMATED_NOT_ROAD_ROUTED'){
  const stops=orderedNavigationStops(r.points);
  if(hasValidCustomAddresses(saved.courseId,stops)&&isKoreaItinerary(stops)){
   return {courseId:saved.courseId,expiresAt:saved.expiresAt,origin:r.points[0],stops,
    roundTrip:stops.at(-1)!.kind==='RETURN',itineraryHash:await hash(JSON.stringify([r.points,'CUSTOM_ADDRESS_ONLY'])),roadVerified:false};
  }
 }
 throw new Failure('ROAD_VERIFICATION_REQUIRED');
}
export interface NavigationCommandAdapter {
 strategy:NavigationStrategy;
 command:'navigation_waypoints_request'|'navigation_gps_request';
 // Body fields are confirmed; insertion semantics/transport certification are
 // independent live-send gates rather than reasons to omit the Dry-run plan.
 serialize(stops:Stop[]):ReadonlyArray<NavigationWireCommand>;
}
export interface NavigationWireCommand {command:'navigation_waypoints_request'|'navigation_gps_request';body:Record<string,unknown>}
function validateStops(stops:Stop[]){
 if(!stops.length||stops.length>maxNavigationStops)throw new Failure('WAYPOINT_LIMIT_EXCEEDED');
 if(stops.some((p,i)=>p.order!==i+1||!Number.isFinite(p.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>90||Math.abs(p.longitude)>180))throw new Failure('INVALID_NAVIGATION_ITINERARY');
}
export const navigationAdapters:Record<'WAYPOINTS'|'GPS_ORDERED',NavigationCommandAdapter>={
 WAYPOINTS:{strategy:'WAYPOINTS',command:'navigation_waypoints_request',serialize(stops){
  validateStops(stops);
  const coverage=googlePlaceCoverage(stops);
  if(!coverage.complete){const error=new Failure('GOOGLE_PLACE_IDS_REQUIRED');error.context={waypointOrders:coverage.missing.map(p=>p.order)};throw error;}
  const ids=stops.map(p=>{const result=assessGooglePlace(p,p.googlePlace);if('reason'in result)throw new Failure('GOOGLE_PLACE_IDS_REQUIRED');return result.id;});
  return [waypointNavigationCommand(ids)];
 }},
 GPS_ORDERED:{strategy:'GPS_ORDERED',command:'navigation_gps_request',serialize(stops){
  validateStops(stops);
  return stops.map((p,index)=>gpsNavigationCommand(p,index===0?gpsInsertionOrder.REPLACE:gpsInsertionOrder.APPEND));
 }}
};
export function navigationDryRun(stops:Stop[],strategy:NavigationStrategy,env:Env,proxy?:ProxyState){
 requireMultiFeature(env);
 validateStops(stops);
 const live=env.TESLA_MULTI_STOP_MODE==='enabled'&&env.TESLA_MULTI_STOP_SEND_ENABLED==='true';
 const capabilities=multiCapabilities(env,stops,proxy);
 if(strategy==='KR_RELAY'){
  const blockers=live?[]:['DRY_RUN_ONLY'];
  return {transport:'FLEET_API_REST',proxySupport:'NOT_REQUIRED',status:'DRY_RUN_VALIDATED',scope:'SIGNED_ITINERARY_AND_WIRE_PLAN',
   commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
   strategy,command:'navigation_request',stopCount:stops.length,attemptedCommands:0,
   schemaValidated:true,wireRequests:[],commandCount:stops.length,fulfillsSingleRequestGoal:false,
   canSend:blockers.length===0,blockers,vehicleSupport:'NOT_VERIFIED',capabilities};
 }
 const coverage=googlePlaceCoverage(stops);
 const method=capabilities.methods.find(method=>method.strategy===strategy)!;
 const {blockers,proxySupport}=method;
 const proxyMetadata={transport:method.transportStatus,proxySupport,proxyBuild:proxy?.proxyBuild};
 const vehicleSupport='NOT_VERIFIED';
 if(strategy==='WAYPOINTS'&&!coverage.complete)return {...proxyMetadata,status:'DRY_RUN_BLOCKED',scope:'SINGLE_REQUEST_PLACE_ID_COVERAGE',
  strategy,command:navigationAdapters[strategy].command,stopCount:stops.length,commandCount:0,attemptedCommands:0,schemaValidated:false,wireRequests:[],
  fulfillsSingleRequestGoal:false,commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
  canSend:false,googlePlaceCoverage:coverage,blockers,vehicleSupport,capabilities};
 const commands=navigationAdapters[strategy].serialize(stops);
 return {...proxyMetadata,status:'DRY_RUN_VALIDATED',scope:'SIGNED_ITINERARY_AND_WIRE_PLAN',
  commandStatus:'COMMAND_NOT_SENT',vehicleNavigationStatus:'VEHICLE_NAVIGATION_NOT_CONFIRMED',
  strategy,command:navigationAdapters[strategy].command,stopCount:stops.length,attemptedCommands:0,
  schemaValidated:true,wireRequests:commands,commandCount:commands.length,fulfillsSingleRequestGoal:strategy==='WAYPOINTS'&&commands.length===1,googlePlaceCoverage:coverage,orderSemanticsVerifiedOfficially:strategy==='GPS_ORDERED'?false:null,canSend:blockers.length===0,blockers,vehicleSupport,capabilities};
}
export function requireMultiSend(env:Env,strategy:NavigationStrategy,stops:Stop[]):ReadonlyArray<NavigationWireCommand>{
 requireMultiFeature(env);
 if(env.TESLA_MULTI_STOP_MODE!=='enabled'||env.TESLA_MULTI_STOP_SEND_ENABLED!=='true')throw new Failure('MULTI_STOP_SEND_DISABLED');
 if(strategy!=='WAYPOINTS')throw strategy==='GPS_ORDERED'?new Failure('GPS_ORDERED_DISABLED',403):new Failure('WRONG_NAVIGATION_MODE',400);
 return navigationAdapters[strategy].serialize(stops);
}

export type DispatchResult={status:'SENDING'|'API_ACCEPTED'|'API_FAILED';attemptedCommands:number;acceptedCommands:number;totalCommands:number;pending:boolean;error?:string};
export function commandAcceptance(raw:unknown):'ACCEPTED'|'REJECTED'|'UNKNOWN'{
 const r=z.object({response:z.object({result:z.boolean()})}).safeParse(raw);
 return !r.success?'UNKNOWN':r.data.response.result?'ACCEPTED':'REJECTED';
}
const destinationCheckMs=120_000;
const activeDestinationFields=z.object({
 timestamp:z.number().int(),active_route_latitude:z.number().min(-90).max(90),active_route_longitude:z.number().min(-180).max(180)
});
export function observeActiveDestination(driveState:unknown,vehicle:string,at:number):ActiveDestinationObservation|undefined{
 const result=activeDestinationFields.safeParse(driveState);
 if(!result.success)return;
 const {timestamp,active_route_latitude:latitude,active_route_longitude:longitude}=result.data;
 if(timestamp<=0||timestamp>at||at-timestamp>destinationBaselineMs)return;
 return {vehicle,observedAt:timestamp,destination:{latitude,longitude}};
}
function destinationDistance(active:Coordinate,requested:Coordinate){
 return distance(active.latitude,active.longitude,requested.latitude,requested.longitude);
}
export function destinationBeforeSend(observation:ActiveDestinationObservation|undefined,vehicle:string,stop:Coordinate,at:number){
 if(!observation||observation.vehicle!==vehicle||at-observation.observedAt>destinationBaselineMs)return;
 const km=destinationDistance(observation.destination,stop);
 if(km<=0.025)return 'MATCHED';
 if(km>0.050)return 'DIFFERENT';
}
export function confirmsNewDestination(plan:Plan,observation:ActiveDestinationObservation|undefined,at:number){
 return !plan.mode&&observesDestinationTransition(plan,observation,at);
}
export function observesDestinationTransition(plan:Plan,observation:ActiveDestinationObservation|undefined,at:number){
 return !!(observation&&plan.status==='API_ACCEPTED'&&plan.pending&&plan.acceptedAt!==undefined
  &&plan.destinationBeforeSend==='DIFFERENT'&&plan.vehicle===observation.vehicle&&at-plan.acceptedAt<=destinationCheckMs
  &&observation.observedAt>plan.acceptedAt&&destinationDistance(observation.destination,plan.stops[plan.attempted-1])<=0.025);
}
// Command-independent transaction engine for a future certified serializer.
// A checkpoint must succeed before each effect. It never retries or falls back
// from batch to ordered GPS/single destination after an uncertain response.
export async function dispatchNavigation(commands:ReadonlyArray<()=>Promise<unknown>>,checkpoint:(r:DispatchResult)=>Promise<void>):Promise<DispatchResult>{
 if(!commands.length||commands.length>maxNavigationStops)throw new Failure('WAYPOINT_LIMIT_EXCEEDED');
 const state:DispatchResult={status:'SENDING',attemptedCommands:0,acceptedCommands:0,totalCommands:commands.length,pending:false};
 for(const command of commands){
  state.attemptedCommands++;state.pending=true;state.error='COMMAND_RESULT_UNKNOWN';
  await checkpoint({...state});
  let rejectionCode:string|undefined;
  let result:'ACCEPTED'|'REJECTED'|'UNKNOWN';
  try{result=commandAcceptance(await command());}catch(e){
   rejectionCode=e instanceof Failure?e.code:undefined;
   result=!rejectionCode||['COMMAND_RESULT_UNKNOWN','COMMAND_TIMEOUT'].includes(rejectionCode)?'UNKNOWN':'REJECTED';
  }
  if(result==='ACCEPTED'){state.acceptedCommands++;delete state.error;if(state.acceptedCommands<state.totalCommands)await checkpoint({...state});}
  else{state.status='API_FAILED';state.error=result==='UNKNOWN'?(rejectionCode??'COMMAND_RESULT_UNKNOWN'):state.acceptedCommands?'PARTIAL_COMMAND_ACCEPTANCE':rejectionCode??'COMMAND_REJECTED';state.pending=result==='UNKNOWN'||state.acceptedCommands>0;await checkpoint({...state});return state;}
 }
 state.status='API_ACCEPTED';state.pending=true;await checkpoint({...state});return state;
}
