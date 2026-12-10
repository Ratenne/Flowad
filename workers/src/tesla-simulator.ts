import {Hono} from 'hono';
import {bodyLimit} from 'hono/body-limit';
import {getCookie,setCookie} from 'hono/cookie';
import {z} from 'zod';
import {Sessions,quota,type Lease} from './repository';
import {TeslaClient,acceptTokens} from './tesla-client';
import {simulatorTeslaConfiguration,teslaUpstream,virtualAccess,virtualRefresh,virtualVin,type TeslaConfiguration} from './tesla-config';
import {probeWaypointsProxy,proxyConfigurationIssue} from './tesla-waypoints-proxy';
import type {Bindings,Env,WaypointsCommandDiagnostics} from './types';
import {Failure,from64,hash,httpJson,now} from './utils';

const cookie='flowad-tesla-simulator';
const clientId='flowad-simulator';
const profileSchema=z.string().regex(virtualVin);
const implementationSchema=z.enum(['custom','tesla-http','maps2tesla']);
const vehiclePath=(vin:string)=>'/api/1/vehicles/'+profileSchema.parse(vin);
const sessionData=z.object({response:z.object({state:z.enum(['online','offline','asleep'])})});
const inputSchema=z.object({
 kind:z.enum(['place','coordinates','address','raw']),
 value:z.string().trim().min(1).max(512)
}).strict();
const commandSchema=z.object({
 vin:profileSchema,implementation:implementationSchema,points:z.array(inputSchema).min(1).max(16),
 transport:z.enum(['signed','rest']).default('signed'),
 proxyFault:z.enum(['normal','bad-proxy-hmac','proxy-replay','sdk-version','environment']).default('normal')
}).strict();
const sendSchema=commandSchema.extend({requestId:z.uuid()});
const controls=z.object({
 vin:profileSchema,state:z.enum(['online','offline','asleep']).optional(),
 battery:z.number().int().min(0).max(100).optional(),charging:z.boolean().optional(),
 rangeKm:z.number().min(0).max(1000).optional(),latitude:z.number().min(-90).max(90).optional(),
 longitude:z.number().min(-180).max(180).optional(),paired:z.boolean().optional(),
 scenario:z.enum(['normal','401','403','429','500','503','timeout','bad-vcp-hmac','bad-protobuf','lost-response','token-expired','refresh-transient','refresh-rejected']).optional(),
 reset:z.boolean().optional()
}).strict();
const readingSchema=z.object({
 response:z.object({
  vin:profileSchema,name:z.string(),state:z.string(),battery:z.number(),charging:z.boolean(),rangeKm:z.number(),
  latitude:z.number(),longitude:z.number(),paired:z.boolean(),waypoints:z.array(z.string()),destination:z.string(),
  commandCount:z.number(),scenario:z.string(),
  trace:z.object({handshakes:z.number(),attempts:z.number(),hmacVerified:z.boolean(),protobuf:z.string().optional(),error:z.string().optional(),durationMs:z.number(),
   sessionMs:z.number().optional(),signatureMs:z.number().optional(),protobufMs:z.number().optional(),navigationMs:z.number().optional()})
 })
});
type Command=z.infer<typeof commandSchema>;
type Vehicle=z.infer<typeof readingSchema>['response'];
export type SimulatorRun={
 requestId:string; planId:string; commandId:string; fingerprint:string; implementation:Command['implementation']; vin:string;
 request:{waypoints:string}; status:string; stages:Record<string,{status:string;elapsedMs:number|null}>;
 proxy?:WaypointsCommandDiagnostics; vehicle?:Vehicle; createdAt:number;
};

function accessCodeMatches(a:string,b:string){
 return Promise.all([hash(a),hash(b)]).then(([first,second])=>{
  let mismatch=0;
  for(let i=0;i<first.length;i++)mismatch|=first.charCodeAt(i)^second.charCodeAt(i);
  return mismatch===0;
 });
}

async function isolatedEnvironment(env:Env){
 const db=env.TESLA_SIMULATOR_DB,key=env.TESLA_SIMULATOR_ENCRYPTION_KEY,access=env.TESLA_SIMULATOR_ACCESS_CODE,secret=env.TESLA_SIMULATOR_FLEET_SECRET;
 if(env.TESLA_SIMULATOR_ENABLED!=='true'||!db||db===env.DB||!key||key===env.TOKEN_ENCRYPTION_KEY||
  !access||access.length<16||!secret||secret.length<32||secret===env.TESLA_CLIENT_SECRET||
  !env.TESLA_SIMULATOR_PROXY_SECRET||env.TESLA_SIMULATOR_PROXY_SECRET===env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET)
  throw new Failure('SIMULATOR_NOT_CONFIGURED',503);
 try{
  if(from64(key).length!==32||!await db.prepare('SELECT id FROM simulator_binding WHERE id=1').first('id'))throw new Error();
 }catch{throw new Failure('SIMULATOR_NOT_CONFIGURED',503);}
 const config=simulatorTeslaConfiguration(env);
 if(proxyConfigurationIssue(env,config))throw new Failure('SIMULATOR_NOT_CONFIGURED',503);
 // Construct the minimal environment explicitly so LIVE bindings and secrets
 // cannot be used by the simulator client or its session repository.
 return {config,env:{DB:db,TOKEN_ENCRYPTION_KEY:key,NAVIGATION_TICKET_SECRET:secret,
  TESLA_CLIENT_ID:clientId,TESLA_SIMULATOR_ENABLED:'true',TESLA_SIMULATOR_PROXY_SECRET:env.TESLA_SIMULATOR_PROXY_SECRET,
  ALLOWED_ORIGINS:'',FRONTEND_URL:env.FRONTEND_URL} satisfies Env,access,secret};
}

type Isolated=Awaited<ReturnType<typeof isolatedEnvironment>>;
function fleet(ctx:Isolated,path:string,init:RequestInit={},timeout=ctx.config.fleetRequestTimeoutMs){
 return httpJson(teslaUpstream(ctx.config,ctx.config.fleetApiOrigin+path),init,timeout,{maxBytes:16000});
}
function accessClient(ctx:Isolated,lease:Pick<Lease,'data'|'save'>){return new TeslaClient(ctx.env,lease,ctx.config);}
function validVirtualTokens(data:Lease['data']){
 if(!data.tokens||!virtualAccess.test(data.tokens.access)||!virtualRefresh.test(data.tokens.refresh))throw new Failure('REAUTH_REQUIRED',401);
}
function commandBody(input:Command){
 const points=input.points.map(point=>{
  if(point.kind!=='place'||!/^[A-Za-z0-9_-]{10,512}$/.test(point.value))throw new Failure('UNSUPPORTED_INPUT',422);
  return 'refId:'+point.value;
 });
 return {waypoints:points.join(',')};
}
function decodeVehicle(data:unknown){return readingSchema.parse(data).response;}
async function controlVehicle(ctx:Isolated,client:TeslaClient,vin:string,body:unknown){
 const reply=await fleet(ctx,vehiclePath(vin)+'/simulator',{
  method:'POST',headers:{Authorization:'Bearer '+await client.access(),'X-Flowad-Simulator':ctx.secret,'Content-Type':'application/json'},
  body:JSON.stringify(body)
 });
 if(reply.status!==200)throw new Failure('SIMULATOR_CONTROL_FAILED',502);
 return decodeVehicle(reply.data);
}
function record(run:SimulatorRun,step:string,status:string,started?:number){
 run.stages[step]={status,elapsedMs:started===undefined?null:Date.now()-started};
}

async function execute(ctx:Isolated,config:TeslaConfiguration,client:TeslaClient,lease:Lease,input:Command,run:SimulatorRun){
 const path=vehiclePath(input.vin);
 let started=Date.now(),stage='vehicle',beforeCount:number|undefined;
 try{
  const info=sessionData.parse(await client.get(path)).response;
  if(info.state!=='online')throw new Failure(info.state==='asleep'?'VEHICLE_ASLEEP':'VEHICLE_OFFLINE',409);
  beforeCount=(await controlVehicle(ctx,client,input.vin,{clearTrace:true})).commandCount;
  record(run,stage,'ok',started);
  started=Date.now();stage='capability';
  if(input.transport==='rest'){
   const reply=await fleet(ctx,path+'/command/navigation_waypoints_request',{
    method:'POST',headers:{Authorization:'Bearer '+await client.access(),'Content-Type':'application/json'},body:JSON.stringify(run.request)
   });
   if(reply.status!==200)throw new Failure(reply.status===400?'COMMAND_PROTOCOL_REQUIRED':'COMMAND_REJECTED',409);
   run.status='ACCEPTED';
  }else{
   const proxy=await probeWaypointsProxy(ctx.env,config,input.proxyFault);
   record(run,stage,'ok',started);
   started=Date.now();stage='proxy';
   const diagnostics:WaypointsCommandDiagnostics={httpStatus:null,result:null,reason:null,elapsedMs:null};
   run.proxy=diagnostics;
   const reply=await client.waypointsCommand(path,run.request,proxy,diagnostics);
   if(reply.response?.result!==true)throw new Failure('COMMAND_REJECTED');
   record(run,stage,'ok',started);
   run.status='ACCEPTED';
  }
 }catch(error){
  run.status=error instanceof Failure?error.code:'SIMULATOR_UPSTREAM_FAILED';
  record(run,stage,'failed',started);
 }
 if(lease.data.tokens){
  try{
   run.vehicle=decodeVehicle(await client.get(path+'/simulator'));
   const trace=run.vehicle.trace,fleetStarted=beforeCount!==undefined;
   if(fleetStarted&&trace.sessionMs!==undefined)run.stages.session={status:trace.handshakes?'ok':'failed',elapsedMs:trace.sessionMs};
   if(fleetStarted&&trace.attempts)run.stages.receive={status:'ok',elapsedMs:trace.durationMs};
   if(fleetStarted&&trace.signatureMs!==undefined)run.stages.signature={status:trace.hmacVerified?'ok':'failed',elapsedMs:trace.signatureMs};
   if(fleetStarted&&trace.protobufMs!==undefined)run.stages.protobuf={status:trace.protobuf?'ok':'failed',elapsedMs:trace.protobufMs};
   if(fleetStarted&&trace.navigationMs!==undefined)run.stages.navigation={status:'ok',elapsedMs:trace.navigationMs};
  }catch{/* The retained proxy result remains available if status lookup fails. */}
 }
 if(run.status==='ACCEPTED'){
  const observed=run.vehicle,verified=!!observed&&observed.commandCount===Number(beforeCount)+1&&
   observed.waypoints.join(',')===run.request.waypoints&&
   (input.transport==='rest'||observed.trace.hmacVerified&&observed.trace.protobuf==='NavigationWaypointsRequest');
  if(!verified)run.status='COMMAND_RESULT_UNKNOWN';
  run.stages.navigation={status:verified?'ok':'failed',elapsedMs:observed?.trace.navigationMs??null};
 }
 record(run,'response',run.status==='ACCEPTED'?'ok':'failed',run.createdAt);
}

export const simulatorApi=new Hono<Bindings>();
simulatorApi.use('*',async(c,next)=>{
 c.header('Cache-Control','no-store');
 c.header('Referrer-Policy','no-referrer');
 c.header('X-Content-Type-Options','nosniff');
 if(c.req.method!=='GET'&&(c.req.header('Origin')!==new URL(c.req.url).origin||
    c.req.header('Content-Type')?.split(';')[0]!=='application/json'))throw new Failure('INVALID_ORIGIN_OR_TYPE',403);
 await bodyLimit({maxSize:12000,onError:c=>c.json({error:'REQUEST_TOO_LARGE'},413)})(c,next);
});
simulatorApi.onError((error,c)=>{
 if(error instanceof Failure){if(error.retryAfterSeconds)c.header('Retry-After',String(error.retryAfterSeconds));return c.json({error:error.code},error.status);}
 if(error instanceof z.ZodError||error instanceof SyntaxError)return c.json({error:'INVALID_REQUEST'},400);
 return c.json({error:'SIMULATOR_UPSTREAM_FAILED'},503);
});

function implementationConfig(ctx:Isolated,env:Env,implementation:Command['implementation']){
 if(implementation==='custom')return ctx.config;
 const python=implementation==='maps2tesla';
 const origin=python?env.TESLA_SIMULATOR_PYTHON_ORIGIN:env.TESLA_SIMULATOR_REFERENCE_ORIGIN;
 if(!origin||origin===ctx.config.waypointsProxyOrigin)throw new Failure('UNSUPPORTED',422);
 const config=simulatorTeslaConfiguration({...env,TESLA_SIMULATOR_PROXY_ORIGIN:origin});
 return {...config,expectedProxyBuild:python?ctx.config.expectedPythonBuild:ctx.config.expectedReferenceBuild,
  expectedSdkCommit:python?ctx.config.expectedPythonSdkVersion:ctx.config.expectedSdkCommit};
}

simulatorApi.get('/status',async c=>{
 const ctx=await isolatedEnvironment(c.env);
 return c.json({environment:'SIMULATOR',connected:!!getCookie(c,cookie),sdkCommit:ctx.config.expectedSdkCommit,pythonVersion:ctx.config.expectedPythonSdkVersion,
  implementations:{custom:true,'tesla-http':!!c.env.TESLA_SIMULATOR_REFERENCE_ORIGIN,maps2tesla:!!c.env.TESLA_SIMULATOR_PYTHON_ORIGIN}});
});

simulatorApi.post('/connect',async c=>{
 const ctx=await isolatedEnvironment(c.env);
 await quota(ctx.env,'sim-login:'+(c.req.header('CF-Connecting-IP')??'local'),5);
 const {code}=z.object({code:z.string().min(1).max(256)}).strict().parse(await c.req.json());
 if(!await accessCodeMatches(code,ctx.access))throw new Failure('ACCESS_DENIED',403);
 const redirect=ctx.config.oauthRedirectUri??new URL((c.env.API_PREFIX??'')+'/tesla-simulator/',c.req.url).href;
 const grant=await fleet(ctx,new URL(ctx.config.oauthAuthorizationUrl).pathname,{method:'POST',
  headers:{'X-Flowad-Simulator':ctx.secret,'Content-Type':'application/json'},body:JSON.stringify({redirect_uri:redirect})});
 if(grant.status!==200)throw new Failure('SIMULATOR_AUTH_UNAVAILABLE',503);
 const authorization=z.object({code:z.string().regex(/^sim-code-[A-Za-z0-9_-]{43}$/)}).parse(grant.data);
 const session:Lease['data']={csrf:crypto.randomUUID(),vehicles:{},commands:true,locationGranted:true};
 const client=accessClient(ctx,{data:session,save:async()=>{}});
 acceptTokens(session,await client.token({grant_type:'authorization_code',code:authorization.code,client_id:clientId,
  client_secret:ctx.secret,audience:ctx.config.oauthAudience,redirect_uri:redirect}));
 validVirtualTokens(session);
 const id=await new Sessions(ctx.env).create(session);
 const url=new URL(c.req.url),local=url.hostname==='127.0.0.1'||url.hostname==='localhost';
 setCookie(c,cookie,id,{httpOnly:true,secure:!local||url.protocol==='https:',sameSite:'Strict',path:(c.env.API_PREFIX??'')+'/api/tesla-simulator',maxAge:7200});
 return c.json({environment:'SIMULATOR',connected:true});
});

simulatorApi.on(['GET','POST'],['/vehicles','/vehicle','/controls','/preview','/send','/history'],async c=>{
 const ctx=await isolatedEnvironment(c.env),id=getCookie(c,cookie);
 if(!id)throw new Failure('NOT_CONNECTED',401);
 const lease=await new Sessions(ctx.env).open(id);
 try{
  validVirtualTokens(lease.data);
  await quota(ctx.env,'sim-session:'+lease.key,40);
  const client=accessClient(ctx,lease);
  const operation=c.req.path.slice(1);
  const history=lease.data.simulatorRuns??=[];
  if(operation==='history'&&c.req.method==='GET')return c.json({history:history.filter(run=>run.createdAt>(lease.data.simulatorResetAt??0))});
  if(operation==='vehicles'&&c.req.method==='GET'){
   const data=z.object({response:z.array(z.object({vin:profileSchema,display_name:z.string(),state:z.string()}))}).parse(await client.get('/api/1/vehicles'));
   return c.json(data);
  }
  if(operation==='vehicle'&&c.req.method==='GET'){
   const vin=profileSchema.parse(c.req.query('vin'));
   return c.json({vehicle:decodeVehicle(await client.get(vehiclePath(vin)+'/simulator'))});
  }
  if(c.req.method!=='POST')throw new Failure('METHOD_NOT_ALLOWED',405);
  if(operation==='controls'){
   const {vin,...body}=controls.parse(await c.req.json());
   const vehicle=await controlVehicle(ctx,client,vin,body);
   if(['token-expired','refresh-transient','refresh-rejected'].includes(body.scenario??''))lease.data.tokens!.expires=now();
   if(body.reset)lease.data.simulatorResetAt=Date.now();
   return c.json({vehicle});
  }
  if(operation!=='preview'&&operation!=='send')throw new Failure('METHOD_NOT_ALLOWED',405);
  const input=await c.req.json();
  if(operation==='preview'){
   const parsed=commandSchema.parse(input);
   implementationConfig(ctx,c.env,parsed.implementation);
   return c.json({environment:'SIMULATOR',implementation:parsed.implementation,request:commandBody(parsed)});
  }
  const {requestId,...parsed}=sendSchema.parse(input);
  const config=implementationConfig(ctx,c.env,parsed.implementation);
  const body=commandBody(parsed),fingerprint=await hash(JSON.stringify(parsed));
  const prior=history.find(run=>run.requestId===requestId);
  if(prior){
   if(prior.fingerprint!==fingerprint)throw new Failure('REQUEST_ID_CONFLICT',409);
   return c.json({run:prior,reused:true});
  }
  if(history.length>=100)throw new Failure('SIMULATOR_HISTORY_FULL',409);
  const run:SimulatorRun={requestId,fingerprint,planId:crypto.randomUUID(),commandId:crypto.randomUUID(),implementation:parsed.implementation,
   vin:parsed.vin,request:body,status:'PENDING',createdAt:Date.now(),stages:{worker:{status:'ok',elapsedMs:0}}};
  history.unshift(run);
  await lease.save();
  await execute(ctx,config,client,lease,parsed,run);
  return c.json({run,reused:false});
 }finally{await lease.save(true);}
});
