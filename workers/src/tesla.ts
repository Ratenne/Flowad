import {liveTeslaConfiguration} from './tesla-config';
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Bindings, Env, Plan, Route, Session } from './types';
import { Sessions, type Lease, quota, sessionLifetime } from './repository';
import { acceptTokens, configured, hasScope, TeslaClient } from './tesla-client';
import { coordinate, Failure, hash, nonce, now, round } from './utils';
import { destination } from './routing';
import {selectedRequest,vehicleConditions,prepareSelected,verifySelection} from './selected-route';
import {commandAcceptance,confirmsNewDestination,destinationBeforeSend,gpsNavigationCommand,multiCapabilities,multiNavigationOutcome,observeActiveDestination} from './tesla-navigation';
import {mountTeslaMulti} from './tesla-multi';
import {getActiveRelayByVin} from './relay-store';
// GPS step testing is archived in tesla-gps-trial.ts.
// import {mountTeslaGpsTrial,observeGpsTrialDestination} from './tesla-gps-trial';
import {mountWaypoints,waypointsEnabled,waypointsTrialEnabled} from './tesla-waypoints-trial';
import {resolveSelection} from './tickets';

const response=z.object({response:z.unknown()});
function payload(raw:unknown){const parsed=response.safeParse(raw);if(!parsed.success)throw new Failure('INVALID_RESPONSE');return parsed.data.response;}
const vehicle=z.object({vin:z.string().min(1),display_name:z.string().nullable().optional(),state:z.string().optional()});
const teslaModels:Record<string,string>={S:'Model S','3':'Model 3',X:'Model X',Y:'Model Y',C:'Cybertruck',R:'Roadster'};
function vehicleName(v:z.infer<typeof vehicle>){
  return v.display_name?.trim().slice(0,120)||(/^[A-HJ-NPR-Z0-9]{17}$/i.test(v.vin)?teslaModels[v.vin[3].toUpperCase()]:undefined)||'Tesla';
}
function selectedVehicleName(s:Session,id:string){return s.vehicleNames?.[id]??vehicleName({vin:s.vehicles[id]});}
const info=z.object({state:z.string().optional(),granular_access:z.object({hide_private:z.boolean().optional()}).optional()});
const charge=z.object({charge_state:z.object({battery_level:z.number().int().nullable().optional(),est_battery_range:z.number().nullable().optional(),timestamp:z.number().nullable().optional()}).nullable().optional()});
const location=z.object({drive_state:coordinate.extend({timestamp:z.number().nullable().optional()})});
type Context=import('hono').Context<Bindings>;
const cookie='__Host-flowad';
const oauthCookie='__Host-flowad-oauth';
function secure(c: Context){return new URL(c.req.url).protocol==='https:';}
function requireSecure(c: Context){if(!secure(c))throw new Failure('HTTPS_REQUIRED',403);}
function setSession(c: Context,id:string,s:Session){setCookie(c,cookie,id,{secure:true,httpOnly:true,sameSite:'Lax',path:'/',maxAge:sessionLifetime(s)});}
function requireCsrf(c: Context,s: Session){requireSecure(c);if(!s.csrf||c.req.header('X-CSRF-Token')!==s.csrf)throw new Failure('INVALID_CSRF',403);}
function pending(s: Session){return s.plan?.pending?s.plan:undefined;}
function selected(s: Session){if(!s.tokens)throw new Failure('NOT_CONNECTED');if(!s.selected||!Object.hasOwn(s.vehicles,s.selected))throw new Failure('NO_VEHICLE_SELECTED');return s.selected;}
function restoreVehicle(s:Session){
  if(s.selected&&Object.hasOwn(s.vehicles,s.selected))return;
  s.selected=Object.keys(s.vehicles).find(id=>s.vehicles[id]===s.lastVehicle);
}
function outcome(p: Plan){
  const confirmed=p.vehicleStatus==='VEHICLE_CONFIRMED';
  const commandStatus=p.status==='NOT_SENT'?'COMMAND_NOT_SENT':p.status==='API_ACCEPTED'?'COMMAND_API_ACCEPTED':
    p.status==='SENDING'||['COMMAND_TIMEOUT','COMMAND_RESULT_UNKNOWN'].includes(p.error??'')?'COMMAND_RESULT_UNKNOWN':'COMMAND_FAILED';
  return {planId:p.id,status:p.status,order:p.attempted,destination:p.stops[p.attempted-1]?.name,vehicleStatus:p.vehicleStatus,
    requiresVehicleCheck:p.pending,automaticallyVerified:p.confirmationSource==='VEHICLE_DATA',...(p.error?{error:p.error}:{}),commandStatus,
    navigationStatus:confirmed?'NAVIGATION_CONFIRMED':'NAVIGATION_NOT_CONFIRMED',
    confirmationSource:confirmed?p.confirmationSource??'USER_REPORTED':'NONE',
    ...(p.mode!=='MULTI_STOP'&&p.destinationBeforeSend==='MATCHED'?{destinationAlreadyActive:true}:{}),...multiNavigationOutcome(p)};
}
async function body<T extends z.ZodType>(c: Context,schema:T):Promise<z.infer<T>> {let raw:unknown;try{raw=await c.req.json();}catch{throw new Failure('INVALID_REQUEST');}const r=schema.safeParse(raw);if(!r.success)throw new Failure('INVALID_REQUEST');return r.data;}
function callbackUri(e: Env){if(!configured(e))throw new Failure('NOT_CONFIGURED',503);let u:URL;try{u=new URL(liveTeslaConfiguration(e).oauthRedirectUri!);}catch{throw new Failure('NOT_CONFIGURED',503);}if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!==`${e.API_PREFIX??''}/api/tesla/callback`)throw new Failure('NOT_CONFIGURED',503);return u.href;}
const workInput=z.object({selectionToken:z.string().min(1).max(65536),name:z.string().min(1).max(300),intent:z.enum(['details','transfer']),km:z.number().nonnegative().max(5000),minutes:z.number().nonnegative().max(1440)}).strict();
async function refreshConnection(c:Context,l:Lease){
  if(!l.data.tokens||!configured(c.env))return;
  try{await new TeslaClient(c.env,l).access();}
  catch(error){if(!(error instanceof Failure)||error.code!=='REAUTH_REQUIRED')throw error;}
}
export const tesla=new Hono<Bindings>();
tesla.get('/status',async c=>{
  let id=getCookie(c,cookie),lease:Lease;
  try{if(!id)throw new Failure('NOT_CONNECTED');lease=await new Sessions(c.env).open(id);}
  catch(e){if(!(e instanceof Failure)||!['NOT_CONNECTED','REAUTH_REQUIRED'].includes(e.code))throw e;id=await new Sessions(c.env).create();lease=await new Sessions(c.env).open(id);}
  const s=lease.data;
  try{
    if(secure(c))await refreshConnection(c,lease);
    restoreVehicle(s);
  }finally{await lease.save(true);}
  if(secure(c))setSession(c,id!,s);
  const selectedVehicle=s.tokens&&s.selected&&Object.hasOwn(s.vehicles,s.selected)?s.selected:undefined;
  const activePlan=selectedVehicle&&s.plan&&s.plan.expires>now()&&s.plan.vehicle===selectedVehicle&&s.plan.mode==='MULTI_STOP'&&s.plan.multi?.strategy==='KR_RELAY'&&s.plan.multi.relay?s.plan:undefined;
  const persistedRelay=selectedVehicle?await getActiveRelayByVin(c.env,s.vehicles[selectedVehicle]).catch(()=>null):null;
  const activeRelay=persistedRelay
    ?{planId:persistedRelay.planId,courseName:persistedRelay.courseName,stops:persistedRelay.stops,relay:{currentOrder:persistedRelay.currentOrder,sentOrders:persistedRelay.sentOrders,completedOrders:persistedRelay.completedOrders,...(persistedRelay.lastResult?{lastResult:persistedRelay.lastResult}:{})},autoRelayEnabled:persistedRelay.autoRelayEnabled,status:persistedRelay.status,updatedAt:persistedRelay.updatedAt}
    :activePlan?{planId:activePlan.id,courseName:activePlan.stops.map(st=>st.name).join(' · '),stops:activePlan.stops,relay:activePlan.multi!.relay!,autoRelayEnabled:true,status:'ACTIVE',expiresAt:activePlan.expires}:undefined;
  return c.json({connection:s.tokens?'CONNECTED':'NOT_CONNECTED',oauthStatus:s.tokens?'OAUTH_CONNECTED':'NOT_CONNECTED',
    ...(selectedVehicle?{selectedVehicle:true,vehicleCount:Object.keys(s.vehicles).length,vehicleName:selectedVehicleName(s,selectedVehicle),vehicleNameCached:!!s.vehicleNames?.[selectedVehicle]}:{}),
    ...(s.tokens&&s.locationGranted?{locationGranted:true}:{}),...(s.tokens&&s.commands?{commandsGranted:true}:{}),...(s.tokens&&s.work?.ready?{workReady:true}:{}),
    ...(activeRelay?{activeRelay}:{}),
    ...(secure(c)&&waypointsEnabled(c.env)?{waypointsAvailable:true}:{}),
    ...(secure(c)&&waypointsTrialEnabled(c.env)?{waypointsTrialAvailable:true}:{}),
    locationReady:secure(c)&&!!(s.locationGranted&&selectedVehicle),navigation:waypointsEnabled(c.env)?'WAYPOINTS':configured(c.env)?'SINGLE_DESTINATION':'NOT_CONFIGURED',csrf:s.csrf,secure:secure(c),...(multiCapabilities(c.env).featureEnabled?{multiNavigation:multiCapabilities(c.env)}:{}),message:waypointsEnabled(c.env)?'전송 후 차량 화면에서 방문 순서와 경로 안내를 확인하세요.':'단일 목적지 GPS 전송 후 차량 화면에서 경로 안내를 확인하세요.'});
});
// Every authenticated operation is serialized and saved, including error transitions.
tesla.use('*',async(c,next)=>{
  requireSecure(c);
  const callback=c.req.path.endsWith('/callback');
  const id=(callback?getCookie(c,oauthCookie):undefined)??getCookie(c,cookie);if(!id)throw new Failure(callback?'INVALID_STATE':'INVALID_CSRF',callback?400:403);
  const lease=await new Sessions(c.env).open(id);
  try{
    if(c.req.method!=='GET')requireCsrf(c,lease.data);
    await quota(c.env,`session:${lease.key}`,20);
    // Store in request-local context only, never isolate-global state.
    c.set('lease' as never,lease as never);
    await next();
  } finally {await lease.save(true);}
});
function lease(c:Context){return c.get('lease' as never) as Lease;}
mountTeslaMulti(tesla,{lease,selected,outcome});
// mountTeslaGpsTrial(tesla,lease,selected,selectedVehicleName);
mountWaypoints(tesla,lease,selected,selectedVehicleName,'WAYPOINTS_TRIAL');
mountWaypoints(tesla,lease,selected,selectedVehicleName,'WAYPOINTS');
tesla.post('/authorize',async c=>{
  const l=lease(c),s=l.data,uri=callbackUri(c.env);
  const returnTo=c.req.query('returnTo');
  const target=returnTo==='check'?'tesla-check.html':
    returnTo==='waypoints'&&waypointsTrialEnabled(c.env)?'tesla-waypoints-trial.html':
    returnTo==='waypoints-production'&&waypointsEnabled(c.env)?'tesla-waypoints.html':'';
  // Host-only cookies cannot follow a login from a preview host to production.
  if(new URL(c.req.url).origin!==new URL(uri).origin){
    return c.json({url:new URL(target,c.env.FRONTEND_URL).href});
  }
  const bool=(name:string)=>{const v=c.req.query(name);if(v!==undefined&&v!=='true'&&v!=='false')throw new Failure('INVALID_REQUEST');return v==='true';};
  const wantsLocation=bool('location'),wantsCommands=bool('commands');
  const work=c.req.header('Content-Type')?.toLowerCase().startsWith('application/json')
    ?(await body(c,z.object({work:workInput.optional()}).strict())).work:undefined;
  let pendingWork:Session['work'];
  if(work){
    const signed=await resolveSelection(work.selectionToken,c.env.NAVIGATION_TICKET_SECRET);
    pendingWork={...work,expiresAt:Math.min(signed.expiresAt,now()+300),ready:false};
  }
  await refreshConnection(c,l);
  if(s.tokens&&(!wantsLocation||s.locationGranted)&&(!wantsCommands||s.commands)){
    if(pendingWork)s.work={...pendingWork,ready:true};
    setSession(c,getCookie(c,cookie)!,s);
    return c.json({url:new URL(target,c.env.FRONTEND_URL).href,reused:true});
  }
  // Don't discard unresolved commands by beginning another OAuth flow.
  if(pending(s))throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND');
  const state=nonce();
  s.requestedLocation=wantsLocation||!!(s.tokens&&s.locationGranted);
  s.requestedCommands=wantsCommands||!!(s.tokens&&s.commands);
  s.state=await hash(state);s.returnTo=target;
  s.work=pendingWork;
  await l.state(state);await l.save();
  // Keep the initiating browser binding even if a concurrent status response
  // replaces the general session cookie while the user is on Tesla's site.
  setCookie(c,oauthCookie,getCookie(c,cookie)!,{secure:true,httpOnly:true,sameSite:'Lax',path:'/',maxAge:300});
  const q=new URLSearchParams({response_type:'code',client_id:c.env.TESLA_CLIENT_ID!,redirect_uri:uri,scope:'openid offline_access vehicle_device_data'+(s.requestedLocation?' vehicle_location':'')+(s.requestedCommands?' vehicle_cmds':''),state,prompt_missing_scopes:'true',require_requested_scopes:String(s.requestedCommands||s.requestedLocation)});
  return c.json({url:`${liveTeslaConfiguration(c.env).oauthAuthorizationUrl}?${q}`});
});
tesla.get('/callback',async c=>{
  const l=lease(c),s=l.data,state=c.req.query('state');
  if(!state||state.length>128||s.state!==await hash(state))throw new Failure('INVALID_STATE');
  const uri=callbackUri(c.env);if(new URL(c.req.url).origin!==new URL(uri).origin)throw new Failure('INVALID_STATE');
  await l.consumeState(state);delete s.state;await l.save();
  deleteCookie(c,oauthCookie,{path:'/',secure:true});
  const code=c.req.query('code');if(c.req.query('error')||!code||code.length>4096)throw new Failure('AUTHORIZATION_DENIED');
  const data=await new TeslaClient(c.env,l).token({grant_type:'authorization_code',client_id:c.env.TESLA_CLIENT_ID!,client_secret:c.env.TESLA_CLIENT_SECRET!,redirect_uri:uri,audience:liveTeslaConfiguration(c.env).oauthAudience,code});
  const t=acceptTokens(s,data);
  s.commands=t.scope===undefined?!!s.requestedCommands:hasScope(t,'vehicle_cmds');
  s.locationGranted=t.scope===undefined?!!s.requestedLocation:hasScope(t,'vehicle_location');
  if(s.work)s.work.ready=true;
  delete s.requestedCommands;delete s.requestedLocation;s.vehicles={};delete s.vehicleNames;delete s.selected;delete s.plan;delete s.activeDestination;s.csrf=nonce();
  const target=s.returnTo??'';delete s.returnTo;
  // Rotate browser identifier after authentication. New and old records are never
  // both authorized in a completed response; failures invalidate the old session.
  await l.remove();const id=await new Sessions(c.env).create(s);setSession(c,id,s);
  return c.redirect(new URL(target,c.env.FRONTEND_URL).href,303);
});
tesla.post('/resume',async c=>{
  const s=lease(c).data,work=s.work;
  if(!s.tokens)throw new Failure('NOT_CONNECTED');
  if(!work?.ready||work.expiresAt<=now())return c.body(null,204);
  delete s.work;
  const signed=await resolveSelection(work.selectionToken,c.env.NAVIGATION_TICKET_SECRET);
  return c.json({selectionToken:work.selectionToken,name:work.name,intent:work.intent,km:work.km,minutes:work.minutes,courseId:signed.courseId,points:signed.route.points});
});
tesla.post('/disconnect',async c=>{await lease(c).remove();deleteCookie(c,cookie,{path:'/',secure:true});deleteCookie(c,oauthCookie,{path:'/',secure:true});return c.body(null,204);});
async function loadVehicles(c:Context){
  const l=lease(c),s=l.data;
  if(pending(s))throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND');
  let raw:unknown;try{raw=await new TeslaClient(c.env,l).get('/api/1/vehicles');}catch(e){if(e instanceof Failure&&['NO_DATA','PERMISSION_DENIED','SERVICE_UNAVAILABLE','REQUEST_FAILED'].includes(e.code))throw new Failure(`VEHICLE_LIST_${({NO_DATA:'ENDPOINT_UNAVAILABLE',PERMISSION_DENIED:'PERMISSION_DENIED',SERVICE_UNAVAILABLE:'SERVICE_UNAVAILABLE',REQUEST_FAILED:'REQUEST_FAILED'} as Record<string,string>)[e.code]}`);throw e;}
  const parsed=z.array(vehicle).safeParse(payload(raw));if(!parsed.success)throw new Failure('INVALID_RESPONSE');
  const previous=s.vehicles;
  s.lastVehicle=previous[s.selected??'']??s.lastVehicle;
  s.vehicles={};const names:Record<string,string>={};s.vehicleNames=names;delete s.selected;
  const list=parsed.data.map(v=>{const id=Object.keys(previous).find(id=>previous[id]===v.vin)??nonce();s.vehicles[id]=v.vin;names[id]=vehicleName(v);return{id,name:names[id],state:v.state??'unknown'};});
  restoreVehicle(s);
  return list;
}
tesla.post('/vehicles',async c=>{
  const list=await loadVehicles(c);
  c.header('X-Flowad-Status',list.length?'VEHICLE_LIST_SUCCESS':'NO_ACCESSIBLE_VEHICLES');return c.json(list);
});
tesla.post('/select',async c=>{
  const s=lease(c).data,{id}=await body(c,z.object({id:z.string()}));if(pending(s))throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND');
  if(!Object.hasOwn(s.vehicles,id))throw new Failure('INVALID_VEHICLE');s.selected=id;s.lastVehicle=s.vehicles[id];delete s.plan;delete s.activeDestination;return c.body(null,204);
});
tesla.post('/reading',async c=>{
  const l=lease(c),s=l.data,vin=s.vehicles[selected(s)];
  const data=charge.safeParse(payload(await new TeslaClient(c.env,l).get(`/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data_cached`)));
  if(!data.success)throw new Failure('INVALID_RESPONSE');const d=data.data.charge_state;
  if(!d)return c.json({status:'NO_DATA',batteryPercent:null,estimatedRangeKm:null,observedAt:null,stale:true,latitude:null,longitude:null,locationStatus:'NOT_REQUESTED'});
  const at=d.timestamp??null;
  return c.json({status:'CACHED',batteryPercent:d.battery_level??null,estimatedRangeKm:d.est_battery_range==null?null:round(d.est_battery_range*1.609344,1),observedAt:at,stale:at==null||Date.now()-at>900000,latitude:null,longitude:null,locationStatus:'NOT_AVAILABLE_IN_CACHED_DATA'});
});
tesla.post('/location',async c=>{
  const session=lease(c).data;
  if(!session.tokens)throw new Failure('NOT_CONNECTED');
  if(!session.locationGranted)throw new Failure('PERMISSION_DENIED');
  restoreVehicle(session);
  if(!session.selected&&session.lastVehicle)await loadVehicles(c);
  const l=lease(c),s=l.data,vehicleId=selected(s),vin=s.vehicles[vehicleId],client=new TeslaClient(c.env,l),base=`/api/1/vehicles/${encodeURIComponent(vin)}`;
  if(!s.locationGranted)throw new Failure('PERMISSION_DENIED');
  delete s.activeDestination;
  await client.access();if(!s.locationGranted)throw new Failure('PERMISSION_DENIED');
  const parsed=info.safeParse(payload(await client.get(base)));if(!parsed.success)throw new Failure('INVALID_RESPONSE');const v=parsed.data;
  if(v.granular_access?.hide_private)throw new Failure('PERMISSION_DENIED');if(v.state!=='online')throw new Failure('OFFLINE_OR_ASLEEP');
  const data=payload(await client.get(base+'/vehicle_data?endpoints=location_data'));
  const d=location.safeParse(data);
  if(!d.success)throw new Failure('LOCATION_UNAVAILABLE');const p=d.data.drive_state,at=p.timestamp??null;
  const receivedAt=Date.now();
  s.activeDestination=observeActiveDestination((data as {drive_state:unknown}).drive_state,vehicleId,receivedAt);
  // observeGpsTrialDestination(s,c.env,receivedAt);
  const plan=s.plan;
  let navigationConfirmation;
  if(plan&&confirmsNewDestination(plan,s.activeDestination,receivedAt)){
    plan.pending=false;plan.vehicleStatus='VEHICLE_CONFIRMED';plan.confirmationSource='VEHICLE_DATA';
    navigationConfirmation=outcome(plan);
  }
  return c.json({status:'LIVE',batteryPercent:null,estimatedRangeKm:null,observedAt:at,stale:at==null||receivedAt-at>900000,latitude:p.latitude,longitude:p.longitude,locationStatus:'AVAILABLE',navigationConfirmation});
});
function preview(c: Context,r:Route,text?:string,proofExpiresAt?:number){
  const s=lease(c).data,v=selected(s);
  const stops=r.points.slice(1).map((p,i)=>({order:i+1,kind:p.type,name:p.name,latitude:p.latitude,longitude:p.longitude,navigationText:text??`${p.latitude},${p.longitude}`}));
  if(r.status!=='ROAD_ROUTED')throw new Failure('ROAD_ROUTE_REQUIRED');
  s.plan={id:crypto.randomUUID(),vehicle:v,expires:Math.min(now()+300,proofExpiresAt??now()+300),stops,attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:false,roadVerified:true};
  return {planId:s.plan.id,route:r,stops,mode:'SINGLE_DESTINATION',multiStopStatus:'UNSUPPORTED',...(multiCapabilities(c.env).featureEnabled?{multiCapabilities:multiCapabilities(c.env)}:{}),status:'NOT_SENT',commandStatus:'COMMAND_NOT_SENT',expiresInSeconds:s.plan.expires-now(),roadVerified:true,verificationStatus:'ROAD_ROUTE_VERIFIED'};
}
tesla.post('/navigation/preview',async c=>{
  const s=lease(c).data;if(!configured(c.env))throw new Failure('COMMAND_NOT_CONFIGURED');if(pending(s))return c.json(outcome(s.plan!));
  const input=await body(c,z.union([selectedRequest,vehicleConditions.extend({courseId:z.string(),latitude:z.number().min(-90).max(90),longitude:z.number().min(-180).max(180),returnLatitude:z.number().min(-90).max(90).optional(),returnLongitude:z.number().min(-180).max(180).optional()}).refine(v=>(v.returnLatitude===undefined)===(v.returnLongitude===undefined))]));selected(s);
  // A failed new verification invalidates a previously prepared, unsent plan.
  delete s.plan;
  const verified='ticket'in input?await prepareSelected(input,c.env):await verifySelection(input.courseId,input.latitude,input.longitude,input.returnLatitude??input.latitude,input.returnLongitude??input.longitude,input,c.env);
  return c.json({...preview(c,verified.route,undefined,'expiresAt'in verified&&typeof verified.expiresAt==='number'?verified.expiresAt:undefined),batteryStatus:verified.batteryStatus,withinAvailableMinutes:verified.withinAvailableMinutes,navigationTicket:verified.navigationTicket,note:verified.note});
});
tesla.post('/navigation/destination/preview',async c=>{
  const s=lease(c).data;if(!configured(c.env))throw new Failure('COMMAND_NOT_CONFIGURED');if(pending(s))return c.json(outcome(s.plan!));
  const input=await body(c,coordinate.extend({name:z.string().trim().min(1).max(120),address:z.string().trim().min(1).max(300).optional(),originLatitude:z.number().min(-90).max(90),originLongitude:z.number().min(-180).max(180)}));selected(s);
  delete s.plan;
  return c.json(preview(c,await destination(input.name,input.latitude,input.longitude,input.originLatitude,input.originLongitude,c.env),input.address?`${input.name}, ${input.address}`:undefined));
});
tesla.post('/navigation/send',async c=>{
  const l=lease(c),s=l.data,input=await body(c,z.object({planId:z.string(),order:z.number().int(),replaceDestination:z.boolean()})),p=s.plan;
  if(!p||p.id!==input.planId||p.expires<=now()||p.vehicle!==selected(s))throw new Failure('PLAN_EXPIRED');
  if(p.mode)throw new Failure('WRONG_NAVIGATION_MODE');
  if(p.status!=='NOT_SENT')throw new Failure('DUPLICATE_OR_UNCONFIRMED_COMMAND');
  if(p.roadVerified!==true)throw new Failure('ROAD_VERIFICATION_REQUIRED');
  if(!input.replaceDestination)throw new Failure(p.stops.length>1?'MULTI_STOP_UNSUPPORTED':'DESTINATION_REPLACEMENT_NOT_CONFIRMED');
  if(input.order<1||input.order>p.stops.length)throw new Failure('INVALID_DESTINATION');
  const stop=p.stops[input.order-1],wire=gpsNavigationCommand(stop, 1);
  p.attempted=input.order;p.status='SENDING';p.pending=true;p.error='COMMAND_RESULT_UNKNOWN';
  // Persist the attempt before any external effect. Crash recovery blocks resends.
  await l.save();
  try{
    if(!s.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED');const client=new TeslaClient(c.env,l);await client.access();if(!s.commands)throw new Failure('COMMAND_PERMISSION_REQUIRED');
    const base=`/api/1/vehicles/${encodeURIComponent(s.vehicles[selected(s)])}`;
    const parsed=info.safeParse(payload(await client.get(base)));if(!parsed.success)throw new Failure('INVALID_RESPONSE');const v=parsed.data;if(v.state!=='online')throw new Failure('OFFLINE_OR_ASLEEP');
    if(p.expires<=now())throw new Failure('PLAN_EXPIRED');
    if(s.locationGranted&&!v.granular_access?.hide_private)
      p.destinationBeforeSend=destinationBeforeSend(s.activeDestination,p.vehicle,stop,Date.now());
    const accepted=commandAcceptance(await client.command(base+'/command/'+wire.command,wire.body));
    if(accepted==='UNKNOWN')throw new Failure('COMMAND_RESULT_UNKNOWN');
    p.status=accepted==='ACCEPTED'?'API_ACCEPTED':'API_FAILED';p.pending=accepted==='ACCEPTED';
    if(p.pending){p.acceptedAt=Date.now();delete p.error;}else p.error='COMMAND_REJECTED';
  }catch(e){p.status='API_FAILED';p.error=e instanceof Failure?e.code:'COMMAND_RESULT_UNKNOWN';p.pending=['COMMAND_TIMEOUT','COMMAND_RESULT_UNKNOWN'].includes(p.error);}
  return c.json(outcome(p));
});
tesla.post('/navigation/confirm',async c=>{
  const p=lease(c).data.plan,input=await body(c,z.object({planId:z.string(),order:z.number().int(),matched:z.boolean()}));
  if(!p||p.id!==input.planId||p.attempted!==input.order||!p.pending)throw new Failure('NO_PENDING_COMMAND');
  if(p.mode)throw new Failure('WRONG_NAVIGATION_MODE');
  p.pending=false;
  if(input.matched&&p.destinationBeforeSend!=='MATCHED'){p.vehicleStatus='VEHICLE_CONFIRMED';p.confirmationSource='USER_REPORTED';}
  return c.json(outcome(p));
});
