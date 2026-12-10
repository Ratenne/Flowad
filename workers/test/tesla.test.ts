import { describe,it,expect,vi } from 'vitest';
import { authenticated,call,config,external,json } from './helpers';
import { Sessions,cleanup } from '../src/repository';
import { hash,now } from '../src/utils';
import live from '../../deploy/tesla-waypoints-proxy/config/live.json';
const {oauthAudience:AUDIENCE,oauthTokenUrl:TOKEN}=live;
import {finish,point} from '../src/routing';
import {issue,issueCourseCredentials} from '../src/tickets';
const oauth=()=>config({TESLA_CLIENT_ID:'mock-client',TESLA_CLIENT_SECRET:'mock-secret',TESLA_REDIRECT_URI:'https://flowad.test/api/tesla/callback',FRONTEND_URL:'https://flowad.test/'});
const token={access_token:'mock-access',refresh_token:'mock-refresh',expires_in:3600,scope:'openid offline_access vehicle_device_data vehicle_location vehicle_cmds'};
async function login(){const a=await authenticated({tokens:undefined},oauth());const r=await a.post('authorize?location=true&commands=true&returnTo=check');const d=await r.json() as {url:string};return{...a,state:new URL(d.url).searchParams.get('state')!,url:d.url};}
describe('Tesla OAuth and Fleet mock-only',()=>{
  it('returns legacy status, secure host cookie and safe unsupported HTTP status',async()=>{
    const r=await call('/api/tesla/status');expect(r.status).toBe(200);expect(r.headers.get('set-cookie')).toContain('__Host-flowad=');expect(r.headers.get('set-cookie')).toContain('HttpOnly');expect(r.headers.get('set-cookie')).toContain('SameSite=Lax');expect(await r.json()).toMatchObject({connection:'NOT_CONNECTED',secure:true});
    const plain=await call('/api/tesla/status',undefined,{url:'http://localhost'});expect((await plain.json() as {secure:boolean}).secure).toBe(false);expect(plain.headers.get('set-cookie')).toBeNull();
  });
  it('requires HTTPS and session CSRF, including unauthenticated requests',async()=>{
    expect((await call('/api/tesla/vehicles',{})).status).toBe(403);
    const a=await authenticated();expect((await call('/api/tesla/vehicles',{}, {headers:{Cookie:a.headers.Cookie},env:a.env})).status).toBe(403);
    expect((await call('/api/tesla/vehicles',{}, {headers:a.headers,env:a.env,url:'http://localhost'})).status).toBe(403);
  });
  it('generates random state, binds session and exact callback, exchanges once and rotates cookie',async()=>{
    const a=await login();expect(a.state).toMatch(/^[\w-]{43}$/);expect(a.url).toContain('vehicle_location');expect(a.url).toContain('vehicle_cmds');
    const fn=external((url,init)=>{expect(url).toBe(TOKEN);const form=new URLSearchParams(String(init?.body));expect(form.get('client_secret')).toBe('mock-secret');expect(form.get('audience')).toBe(AUDIENCE);return json(token);});
    const callback=()=>call('/api/tesla/callback?state='+a.state+'&code=mock-code',undefined,{headers:a.headers,env:a.env});
    const r=await callback();expect(r.status).toBe(303);expect(r.headers.get('Location')).toBe('https://flowad.test/tesla-check.html');expect(r.headers.get('Set-Cookie')).not.toContain(a.id);expect(fn).toHaveBeenCalledTimes(1);
    expect((await callback()).status).toBe(400);expect(fn).toHaveBeenCalledTimes(1);
    const sessionCookie=r.headers.getSetCookie().find(value=>value.startsWith('__Host-flowad='))!;
    expect(sessionCookie).toContain('Max-Age=2592000');
    const started=Date.now(), clock=vi.spyOn(Date,'now').mockReturnValue(started+24*60*60*1000);
    try{
      const headers={Cookie:sessionCookie.split(';')[0]};
      const refreshed=external((url,init)=>{
        if(url===TOKEN){expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe('mock-refresh');return json({...token,access_token:'mock-renewed',refresh_token:'mock-rotated'});}
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer mock-renewed');return json({response:[]});
      });
      const status=await call('/api/tesla/status',undefined,{headers,env:a.env});
      const data=await status.json();expect(data).toMatchObject({connection:'CONNECTED',oauthStatus:'OAUTH_CONNECTED',locationGranted:true,commandsGranted:true});
      expect(status.headers.get('Set-Cookie')).toContain('Max-Age=2592000');
      expect(refreshed).toHaveBeenCalledOnce();
      const postHeaders={...headers,'X-CSRF-Token':(data as {csrf:string}).csrf};
      const reused=await call('/api/tesla/authorize?location=true&commands=true',{}, {headers:postHeaders,env:a.env});
      expect(await reused.json()).toEqual({url:'https://flowad.test/',reused:true});
      expect(reused.headers.get('Set-Cookie')).not.toContain('__Host-flowad-oauth');
      expect(refreshed).toHaveBeenCalledOnce();
      expect((await call('/api/tesla/vehicles',{}, {headers:postHeaders,env:a.env})).status).toBe(200);
      expect(refreshed).toHaveBeenCalledTimes(2);
    }finally{clock.mockRestore();}
  });
  it('asks Tesla only about missing grants without forcing login for a signed-in Tesla account',async()=>{
    const a=await authenticated({locationGranted:true,commands:false},oauth());
    const upstream=external(()=>{throw Error('unexpected upstream call');});
    const result=await a.post('authorize?commands=true');
    const url=new URL((await result.json() as {url:string}).url);
    expect(url.origin).toBe('https://auth.tesla.com');
    expect(url.searchParams.get('prompt_missing_scopes')).toBe('true');
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(expect.arrayContaining(['vehicle_location','vehicle_cmds']));
    expect(upstream).not.toHaveBeenCalled();
  });
  it('uses the grants reported by a refreshed token and falls back to login if Tesla revokes it',async()=>{
    const a=await authenticated({locationGranted:false,commands:true,tokens:{access:'expired',refresh:'old-refresh',expires:now()-1}},oauth());
    const refreshed=external(()=>json({...token,scope:'openid offline_access vehicle_device_data vehicle_location'}));
    const status=await call('/api/tesla/status',undefined,{headers:a.headers,env:a.env});
    const data=await status.json();expect(data).toMatchObject({connection:'CONNECTED',locationGranted:true});expect(data).not.toHaveProperty('commandsGranted');
    expect(refreshed).toHaveBeenCalledOnce();
    const b=await authenticated({tokens:{access:'expired',refresh:'revoked-refresh',expires:now()-1}},oauth());
    external(()=>json({error:'login_required'},401));
    expect(await(await call('/api/tesla/status',undefined,{headers:b.headers,env:b.env})).json()).toMatchObject({connection:'NOT_CONNECTED'});
  });
  it('rejects state in another browser, expires state, and cannot replay a denied authorization',async()=>{
    const a=await login(),other=await authenticated({tokens:undefined},a.env);
    expect((await call('/api/tesla/callback?state='+a.state+'&code=x',undefined,{headers:other.headers,env:a.env})).status).toBe(400);
    await a.env.DB.prepare('UPDATE oauth_states SET expires_at=?').bind(now()-1).run();
    expect((await call('/api/tesla/callback?state='+a.state+'&code=x',undefined,{headers:a.headers,env:a.env})).status).toBe(400);
    const b=await login();expect((await call('/api/tesla/callback?state='+b.state+'&error=access_denied',undefined,{headers:b.headers,env:b.env})).status).toBe(400);
    expect((await call('/api/tesla/callback?state='+b.state+'&code=x',undefined,{headers:b.headers,env:b.env})).status).toBe(400);
  });
  it('restores signed course context once after OAuth without a vehicle request',async()=>{
    const a=await authenticated({tokens:undefined},oauth());
    const points=[point(0,'ORIGIN','공개 출발',37,127),point(1,'DESTINATION','공개 경유',37.1,127.1)];
    const route=finish(points,{legs:[],status:'ESTIMATED_NOT_ROAD_ROUTED',provider:'TEST',geometryStatus:'NOT_AVAILABLE'},0,'UNAVAILABLE',[]);
    const {selectionToken}=await issueCourseCredentials('dyn-resume',route,a.env.NAVIGATION_TICKET_SECRET);
    const work={selectionToken,name:'공개 코스',intent:'transfer',km:15,minutes:45};
    const start=await a.post('authorize?commands=true',{work});expect(start.status).toBe(200);
    const state=new URL((await start.json() as {url:string}).url).searchParams.get('state')!;
    expect(await(await a.post('resume')).json()).toMatchObject({error:'NOT_CONNECTED'});
    const upstream=external(url=>{expect(url).toBe(TOKEN);return json(token);});
    const callback=await call('/api/tesla/callback?state='+state+'&code=x',undefined,{headers:a.headers,env:a.env});
    expect(callback.status).toBe(303);
    const id=callback.headers.getSetCookie().find(value=>value.startsWith('__Host-flowad='))!.split(';')[0];
    const status=await call('/api/tesla/status',undefined,{headers:{Cookie:id},env:a.env});
    const d=await status.json() as {csrf:string;workReady:boolean};
    expect(d.workReady).toBe(true);
    const resume=()=>call('/api/tesla/resume',undefined,{method:'POST',headers:{Cookie:id,'X-CSRF-Token':d.csrf},env:a.env});
    expect(await(await resume()).json()).toMatchObject({...work,courseId:'dyn-resume',points});
    expect((await resume()).status).toBe(204);
    expect(upstream).toHaveBeenCalledOnce();
  });
  it('keeps OAuth bound to its initiating browser when the general cookie changes',async()=>{
    const a=await authenticated({tokens:undefined},oauth());
    const start=await a.post('authorize?commands=true&returnTo=check');
    const state=new URL((await start.json() as {url:string}).url).searchParams.get('state')!;
    const binding=start.headers.get('Set-Cookie')!;
    expect(binding).toContain('__Host-flowad-oauth=');expect(binding).toContain('HttpOnly');expect(binding).toContain('Secure');expect(binding).toContain('SameSite=Lax');
    const other=await authenticated({tokens:undefined},a.env);
    const fn=external(()=>json(token));
    const path='/api/tesla/callback?state='+state+'&code=mock-code';
    expect((await call(path,undefined,{headers:other.headers,env:a.env})).status).toBe(400);
    expect((await call('/api/tesla/callback?state=wrong&code=mock-code',undefined,{headers:{Cookie:binding.split(';')[0]},env:a.env})).status).toBe(400);
    expect(fn).not.toHaveBeenCalled();
    const r=await call(path,undefined,{headers:{Cookie:other.headers.Cookie+'; '+binding.split(';')[0]},env:a.env});
    expect(r.status).toBe(303);expect(r.headers.get('Location')).toBe('https://flowad.test/tesla-check.html');
    expect(r.headers.get('Set-Cookie')).toContain('__Host-flowad-oauth=;');expect(fn).toHaveBeenCalledTimes(1);
    expect((await call(path,undefined,{headers:{Cookie:binding.split(';')[0]},env:a.env})).status).toBe(400);
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it('returns to the canonical site before starting OAuth from a preview host',async()=>{
    const a=await authenticated({tokens:undefined},oauth());
    const r=await call('/api/tesla/authorize?returnTo=check',{}, {headers:a.headers,env:a.env,url:'https://preview.test'});
    expect(await r.json()).toEqual({url:'https://flowad.test/tesla-check.html'});
    expect(r.headers.get('Set-Cookie')).toBeNull();
    expect(await a.env.DB.prepare('SELECT hash FROM oauth_states').first()).toBeNull();
  });
  it('atomically allows only one state consumer and one session lease',async()=>{
    const a=await authenticated(),repo=new Sessions(a.env),l=await repo.open(a.id);await l.state('one-state');
    const consumed=await Promise.allSettled([l.consumeState('one-state'),l.consumeState('one-state')]);expect(consumed.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    await expect(repo.open(a.id)).rejects.toMatchObject({code:'SESSION_BUSY'});await l.save(true);const next=await repo.open(a.id);await next.save(true);
  });
  it('encrypts tokens, VINs and CSRF in D1; expires and removes sessions',async()=>{
    const a=await authenticated();const row=await a.env.DB.prepare('SELECT * FROM sessions WHERE id=?').bind(await hash(a.id)).first();const raw=JSON.stringify(row);expect(raw).not.toContain('test-access');expect(raw).not.toContain('TEST-VIN');expect(raw).not.toContain('test-csrf');expect(raw).not.toContain(a.id);
    await a.env.DB.prepare('UPDATE sessions SET expires_at=?').bind(now()-1).run();await expect(new Sessions(a.env).open(a.id)).rejects.toMatchObject({code:'NOT_CONNECTED'});await cleanup(a.env);expect(await a.env.DB.prepare('SELECT id FROM sessions').first()).toBeNull();
  });
  it('rejects missing setup and invalid callbacks without outbound calls',async()=>{
    const a=await authenticated();expect(await(await a.post('authorize')).json()).toEqual({error:'NOT_CONFIGURED'});
    for(const uri of ['http://flowad.test/api/tesla/callback','https://flowad.test/wrong','https://user@flowad.test/api/tesla/callback']){const b=await authenticated({},config({...oauth(),TESLA_REDIRECT_URI:uri}));expect((await b.post('authorize')).status).toBe(503);}
  });
  it('accepts callbacks only on the exact registered HTTPS origin and path',async()=>{const a=await authenticated({},config({...oauth(),API_PREFIX:'/flowad',TESLA_REDIRECT_URI:'https://flowad.test/flowad/api/tesla/callback'}));expect((await call('/api/tesla/callback?state=x',undefined,{headers:a.headers,env:a.env})).status).toBe(400);expect((await call('/flowad/api/tesla/callback?state=x',undefined,{headers:a.headers,env:a.env,url:'https://wrong.test'})).status).toBe(400);});
  it('keeps an empty list and exposes NO_ACCESSIBLE_VEHICLES without inventing a car',async()=>{const a=await authenticated();external(()=>json({response:[]}));const r=await a.post('vehicles');expect(await r.json()).toEqual([]);expect(r.headers.get('X-Flowad-Status')).toBe('NO_ACCESSIBLE_VEHICLES');expect((await a.post('select',{id:'fake'})).status).toBe(400);});
  it('returns opaque vehicle IDs, checks ownership and parses battery cache',async()=>{
    const a=await authenticated();const fn=external(url=>json(url.endsWith('/vehicles')?{response:[{vin:'private-vin',display_name:'Test Tesla',state:'online'}]}:{response:{charge_state:{battery_level:70,est_battery_range:100,timestamp:Date.now()}}}));
    const list=await a.post('vehicles');const cars=await list.json() as {id:string;name:string}[];expect(JSON.stringify(cars)).not.toContain('private-vin');expect(list.headers.get('X-Flowad-Status')).toBe('VEHICLE_LIST_SUCCESS');
    expect((await a.post('select',{id:cars[0].id})).status).toBe(204);const r=await a.post('reading');expect(await r.json()).toMatchObject({status:'CACHED',batteryPercent:70,estimatedRangeKm:160.9,stale:false,latitude:null});expect(fn.mock.calls.at(-1)?.[0]).toContain('/private-vin/vehicle_data_cached');
    expect(await(await a.post('select',{id:'toString'})).json()).toEqual({error:'INVALID_VEHICLE'});
  });
  it('uses a Tesla display name or the VIN model and exposes only the selected label in status',async()=>{
    const a=await authenticated();
    const synthetic=Array.from({length:3},(_,i)=>`7SAYGDEE0PF00000${i}`);
    const api=external(()=>json({response:[
      {vin:synthetic[0],display_name:'  주말차  '},{vin:synthetic[1],display_name:' '},{vin:synthetic[2],display_name:null}
    ]}));
    const response=await a.post('vehicles'),vehicles=await response.json() as {id:string;name:string}[];
    expect(vehicles.map(v=>v.name)).toEqual(['주말차','Model Y','Model Y']);
    expect(JSON.stringify(vehicles)).not.toContain(synthetic[1]);
    expect((await a.post('select',{id:vehicles[1].id})).status).toBe(204);
    const status=await call('/api/tesla/status',undefined,{headers:a.headers,env:a.env});
    const data=await status.json();expect(data).toMatchObject({selectedVehicle:true,vehicleName:'Model Y',vehicleNameCached:true,vehicleCount:3});
    expect(JSON.stringify(data)).not.toContain(synthetic[1]);
    expect(api).toHaveBeenCalledOnce();
  });
  it('serializes token rotation and recovers an uncertain exchange within Tesla grace period',async()=>{
    const a=await authenticated({tokens:{access:'expired',refresh:'single-use',expires:now()-1}},oauth());let refreshes=0;
    external((url,init)=>{if(url===TOKEN){refreshes++;expect(String(init?.body)).toContain('single-use');return json(token);}expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer mock-access');return json({response:[]});});
    expect((await a.post('vehicles')).status).toBe(200);expect((await a.post('vehicles')).status).toBe(200);expect(refreshes).toBe(1);
    const l=await new Sessions(a.env).open(a.id);expect(l.data.tokens?.refresh).toBe('mock-refresh');await l.save(true);
    const b=await authenticated({tokens:{access:'expired',refresh:'do-not-retry',expires:now()-1}},oauth());const fn=external(()=>{throw new Error('network lost');});
    expect(await(await call('/api/tesla/status',undefined,{headers:b.headers,env:b.env})).json()).toEqual({error:'SERVICE_UNAVAILABLE'});expect(fn).toHaveBeenCalledTimes(3);
    const saved=await new Sessions(b.env).open(b.id);expect(saved.data.tokens?.refresh).toBe('do-not-retry');expect(saved.data.tokens?.refreshAttemptAt).toBeDefined();await saved.save(true);
    external((url)=>url===TOKEN?json({...token,refresh_token:'recovered'}):json({response:[]}));
    const restored=await call('/api/tesla/status',undefined,{headers:b.headers,env:b.env});
    expect(await restored.json()).toMatchObject({connection:'CONNECTED'});
    expect(restored.headers.get('Set-Cookie')).toContain('Max-Age=2592000');
    const recovered=await new Sessions(b.env).open(b.id);expect(recovered.data.tokens?.refresh).toBe('recovered');expect(recovered.data.tokens?.refreshAttemptAt).toBeUndefined();await recovered.save(true);
  });
  it('retries a transient refresh in the same status request and persists the rotated token',async()=>{
    const a=await authenticated({tokens:{access:'expired',refresh:'retry-refresh',expires:now()-1}},oauth());
    let attempts=0;
    const upstream=external((url,init)=>{
      expect(url).toBe(TOKEN);
      expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe('retry-refresh');
      if(++attempts===1)return json({},503);
      return json({...token,refresh_token:'rotated-after-retry'});
    });
    const response=await call('/api/tesla/status',undefined,{headers:a.headers,env:a.env});
    expect(await response.json()).toMatchObject({connection:'CONNECTED'});
    expect(upstream).toHaveBeenCalledTimes(2);
    const saved=await new Sessions(a.env).open(a.id);expect(saved.data.tokens?.refresh).toBe('rotated-after-retry');await saved.save(true);
  });
  it('defers a rate-limited refresh and honors its persisted cooldown on subsequent requests',async()=>{
    const a=await authenticated({tokens:{access:'expired',refresh:'rate-limited',expires:now()-1}},oauth());
    const upstream=external(()=>new Response('{}',{status:429,headers:{'Retry-After':'60'}}));
    const status=()=>call('/api/tesla/status',undefined,{headers:a.headers,env:a.env});
    expect((await status()).status).toBe(503);
    expect((await status()).status).toBe(503);
    expect(upstream).toHaveBeenCalledOnce();
    const saved=await new Sessions(a.env).open(a.id);expect(saved.data.tokens?.refresh).toBe('rate-limited');expect(saved.data.tokens?.refreshRetryAt).toBeGreaterThan(now());await saved.save(true);
  });
  it.each([[401,'REAUTH_REQUIRED'],[403,'VEHICLE_LIST_PERMISSION_DENIED'],[404,'VEHICLE_LIST_ENDPOINT_UNAVAILABLE'],[412,'PRECONDITION_FAILED'],[402,'PAYMENT_REQUIRED'],[421,'INCORRECT_REGION'],[429,'VEHICLE_LIST_SERVICE_UNAVAILABLE'],[500,'VEHICLE_LIST_SERVICE_UNAVAILABLE']])('keeps Tesla HTTP %i error classification',async(status,code)=>{const a=await authenticated();external(()=>json({},Number(status)));const r=await a.post('vehicles');expect(r.status).toBe(400);expect(await r.json()).toEqual({error:code});});
  it('rejects malformed vehicle/token responses without returning upstream bodies',async()=>{const a=await authenticated();external(()=>json({response:[{secret:'do-not-return'}]}));const r=await a.post('vehicles');expect(await r.json()).toEqual({error:'INVALID_RESPONSE'});const b=await login();external(()=>json({access_token:'secret'}));const cb=await call('/api/tesla/callback?state='+b.state+'&code=x',undefined,{headers:b.headers,env:b.env});expect(await cb.json()).toEqual({error:'TOKEN_RESPONSE_INVALID'});});
  it('does not wake sleeping vehicles or request location without scope',async()=>{const a=await authenticated();const fn=external(()=>json({response:{state:'asleep'}}));expect(await(await a.post('location')).json()).toEqual({error:'OFFLINE_OR_ASLEEP'});expect(fn).toHaveBeenCalledTimes(1);const b=await authenticated({locationGranted:false});expect(await(await b.post('location')).json()).toEqual({error:'PERMISSION_DENIED'});expect(fn).toHaveBeenCalledTimes(1);});
  it('parses live location only after online and privacy checks',async()=>{const a=await authenticated();external(url=>json({response:url.endsWith('location_data')?{drive_state:{latitude:37.5,longitude:127,timestamp:Date.now()}}:{state:'online'}}));expect(await(await a.post('location')).json()).toMatchObject({status:'LIVE',latitude:37.5,longitude:127,locationStatus:'AVAILABLE',stale:false});});
  it('preserves the selected car and opaque ID when the vehicle list is refreshed',async()=>{
    const a=await authenticated();
    external(url=>json({response:url.endsWith('/vehicles')?[{vin:'TEST-VIN',display_name:'Selected Tesla',state:'online'}]:url.endsWith('location_data')?{drive_state:{latitude:37.5,longitude:127,timestamp:Date.now()}}:{state:'online'}}));
    expect(await(await a.post('vehicles')).json()).toMatchObject([{id:'car'}]);
    expect(await(await a.post('vehicles')).json()).toMatchObject([{id:'car'}]);
    const l=await new Sessions(a.env).open(a.id);expect(l.data.selected).toBe('car');expect(l.data.lastVehicle).toBe('TEST-VIN');delete l.data.selected;await l.save(true);
    expect(await(await a.post('location')).json()).toMatchObject({status:'LIVE',latitude:37.5});
  });
  it('restores a remembered car only after finding it in the current authorized list',async()=>{
    const a=await authenticated({vehicles:{},selected:undefined,lastVehicle:'TEST-VIN'});
    const fn=external(url=>json({response:url.endsWith('/vehicles')?[{vin:'other-vin'},{vin:'TEST-VIN'}]:url.endsWith('location_data')?{drive_state:{latitude:37.5,longitude:127,timestamp:Date.now()}}:{state:'online'}}));
    expect(await(await a.post('location')).json()).toMatchObject({status:'LIVE'});
    expect(fn.mock.calls[1][0]).toContain('/TEST-VIN');expect(fn.mock.calls).toHaveLength(3);
    const stored=await a.env.DB.prepare('SELECT ciphertext FROM sessions').all();expect(JSON.stringify(stored)).not.toContain('TEST-VIN');
  });
  it('does not silently choose a different or first vehicle when the last selection is missing',async()=>{
    const a=await authenticated({selected:undefined});const fn=external(()=>json({response:[{vin:'other-vin'}]}));
    expect(await(await a.post('location')).json()).toEqual({error:'NO_VEHICLE_SELECTED'});expect(fn).not.toHaveBeenCalled();
    const b=await authenticated({selected:undefined,vehicles:{},lastVehicle:'removed-vin'});
    expect(await(await b.post('location')).json()).toEqual({error:'NO_VEHICLE_SELECTED'});expect(fn).toHaveBeenCalledTimes(1);
  });
  it('maps abortable upstream timeout and never retries',async()=>{
    const a=await authenticated();vi.useFakeTimers();try{const fn=external((_url,init)=>new Promise((_resolve,reject)=>{init?.signal?.addEventListener('abort',()=>reject(new Error('aborted')));}));const pending=a.post('vehicles');await vi.advanceTimersByTimeAsync(11000);const r=await pending;expect(await r.json()).toEqual({error:'VEHICLE_LIST_SERVICE_UNAVAILABLE'});expect(fn).toHaveBeenCalledTimes(1);}finally{vi.useRealTimers();}
  });
  it('disconnects and invalidates user access',async()=>{const a=await authenticated();expect((await a.post('disconnect')).status).toBe(204);expect(await a.env.DB.prepare('SELECT id FROM sessions WHERE id=?').bind(await hash(a.id)).first()).toBeNull();expect((await a.post('reading')).status).toBe(400);});
});

describe('navigation commands: mocked side effects only',()=>{
  async function planned(){const a=await authenticated({},oauth());const l=await new Sessions(a.env).open(a.id);l.data.plan={id:'plan',vehicle:'car',expires:now()+300,stops:[{order:1,kind:'DESTINATION',name:'Public test destination',latitude:37,longitude:127,navigationText:'37,127'}],attempted:0,status:'NOT_SENT',vehicleStatus:'VEHICLE_NOT_CONFIRMED',pending:false,roadVerified:true};await l.save(true);return a;}
  it('rejects an existing plan without road-verification proof before any vehicle API',async()=>{const a=await planned(),l=await new Sessions(a.env).open(a.id);delete l.data.plan!.roadVerified;await l.save(true);const fn=external(()=>json({}));expect(await(await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true})).json()).toEqual({error:'ROAD_VERIFICATION_REQUIRED'});expect(fn).not.toHaveBeenCalled();});
  it('requires road-routed preview and never sends during preview',async()=>{const a=await authenticated({},oauth());const r=await a.post('navigation/preview',{courseId:'yangpyeong',latitude:37.5665,longitude:126.978});expect(await r.json()).toEqual({error:'ROAD_ROUTE_REQUIRED'});});
  it('preserves successful destination and course preview contracts without sending a vehicle command',async()=>{
    const a=await authenticated({},config({...oauth(),ROAD_ROUTING_URL:'https://roads.test'}));
    const fn=external(url=>{expect(new URL(url).origin).toBe('https://roads.test');const coords=new URL(url).pathname.split('/').at(-1)!.split(';').map(s=>s.split(',').map(Number));return json({code:'Ok',waypoints:coords.map(location=>({location,distance:0})),routes:[{legs:coords.slice(1).map((b,i)=>({distance:1000,duration:60,steps:[{geometry:{coordinates:[coords[i],b]}}]}))}]});});
    const r=await a.post('navigation/destination/preview',{name:'Public destination',address:'Public street',latitude:37,longitude:127,originLatitude:38,originLongitude:128});
    expect(r.status).toBe(200);expect(await r.json()).toMatchObject({mode:'SINGLE_DESTINATION',multiStopStatus:'UNSUPPORTED',status:'NOT_SENT',expiresInSeconds:300,route:{status:'ROAD_ROUTED'},stops:[{order:1,kind:'DESTINATION',navigationText:'Public destination, Public street'}]});
    const course=await a.post('navigation/preview',{courseId:'yangpyeong',latitude:37.5665,longitude:126.978});const p=await course.json() as {stops:{kind:string}[]};expect(course.status).toBe(200);expect(p.stops).toHaveLength(4);expect(p.stops.at(-1)?.kind).toBe('RETURN');expect(fn).toHaveBeenCalledTimes(2);
  });
  it('requires replacement approval, persists one attempt, separates API acceptance and user confirmation',async()=>{
    const a=await planned();expect(await(await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:false})).json()).toEqual({error:'DESTINATION_REPLACEMENT_NOT_CONFIRMED'});
    let commands=0;const api=external((url,init)=>{if(url.endsWith('navigation_gps_request')){commands++;expect(JSON.parse(String(init?.body))).toEqual({lat:37,lon:127,order:1});return json({response:{result:true}});}expect(url).toBe(AUDIENCE+'/api/1/vehicles/TEST-VIN');return json({response:{state:'online'}});});
    const r=await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true});expect(await r.json()).toMatchObject({status:'API_ACCEPTED',commandStatus:'COMMAND_API_ACCEPTED',navigationStatus:'NAVIGATION_NOT_CONFIRMED',automaticallyVerified:false,requiresVehicleCheck:true});
    expect(await(await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true})).json()).toEqual({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});expect(commands).toBe(1);
    expect(await(await a.post('vehicles')).json()).toEqual({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
    const confirmed=await a.post('navigation/confirm',{planId:'plan',order:1,matched:true});expect(await confirmed.json()).toMatchObject({navigationStatus:'NAVIGATION_CONFIRMED',confirmationSource:'USER_REPORTED',automaticallyVerified:false});
    expect(api).toHaveBeenCalledTimes(2);
  });
  it('keeps uncertain command result pending across requests, preventing a second send or new preview',async()=>{
    const a=await planned();const fn=external(url=>{if(url.endsWith('navigation_gps_request'))throw new Error('network lost');return json({response:{state:'online'}});});
    const r=await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true});expect(await r.json()).toMatchObject({commandStatus:'COMMAND_RESULT_UNKNOWN',error:'COMMAND_RESULT_UNKNOWN',requiresVehicleCheck:true});
    const preview=await a.post('navigation/preview',{});expect(await preview.json()).toMatchObject({planId:'plan',requiresVehicleCheck:true});await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true});expect(fn).toHaveBeenCalledTimes(2);
  });
  it('recovers a crash after persisted SENDING as an unresolved command',async()=>{const a=await planned(),l=await new Sessions(a.env).open(a.id);Object.assign(l.data.plan!,{status:'SENDING',pending:true,attempted:1});await l.save(true);expect(await(await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true})).json()).toEqual({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});});
  it('uses the OSRM snap for a standalone destination rather than the unsnapped search point',async()=>{
    const a=await authenticated({},config({...oauth(),ROAD_ROUTING_URL:'https://roads.test'}));
    const target=[129.2133,35.19612],origin=[129.0756,35.1796];
    const requests=external((url,init)=>{
      if(url.startsWith('https://roads.test/')){
        expect(new URL(url).searchParams.get('radiuses')).toBe('100;100');
        return json({code:'Ok',waypoints:[{location:origin,distance:0},{location:target,distance:15}],routes:[{legs:[{distance:1000,duration:60,steps:[{geometry:{coordinates:[origin,target]}}]}]}]});
      }
      if(url.endsWith('navigation_gps_request')){expect(JSON.parse(String(init?.body))).toEqual({lat:target[1],lon:target[0],order:1});return json({response:{result:true}});}
      expect(url).toBe(AUDIENCE+'/api/1/vehicles/TEST-VIN');return json({response:{state:'online'}});
    });
    const preview=await(await a.post('navigation/destination/preview',{name:'Public destination',latitude:35.19602,longitude:129.2132,originLatitude:origin[1],originLongitude:origin[0]})).json() as {planId:string};
    expect(preview).toMatchObject({stops:[{latitude:target[1],longitude:target[0]}]});
    expect(await(await a.post('navigation/send',{planId:preview.planId,order:1,replaceDestination:true})).json()).toMatchObject({status:'API_ACCEPTED'});
    expect(requests).toHaveBeenCalledTimes(3);
  });
  it('sends the chosen point from valid signed road proof without another OSRM or Places request',async()=>{
    const a=await authenticated({},config({...oauth(),GOOGLE_PLACE_MAPPING_ENABLED:'true',GOOGLE_PLACES_KEY:'mock-only'}));
    const points=[point(0,'ORIGIN','Origin',35,128),point(1,'SCENIC_WAYPOINT','Scenic point',35.1,128.1),point(2,'DESTINATION','Destination',35.8174672,128.5485979)];
    const legs=points.slice(1).map((_,i)=>({fromOrder:i,toOrder:i+1,distanceKm:1,durationSeconds:60,geometry:null}));
    const proof=await issue('dyn-mock-gps',finish(points,{legs,status:'ROAD_ROUTED',provider:'TEST',geometryStatus:'NOT_AVAILABLE'},0,'UNAVAILABLE',[]),a.env.NAVIGATION_TICKET_SECRET);
    const fn=external((url,init)=>{
      if(url.endsWith('navigation_gps_request')){expect(JSON.parse(String(init?.body))).toEqual({lat:points[2].latitude,lon:points[2].longitude,order:1});return json({response:{result:true}});}
      expect(url).toBe(AUDIENCE+'/api/1/vehicles/TEST-VIN');return json({response:{state:'online'}});
    });
    const [p,s]=proof.split('.');
    expect(await(await a.post('navigation/preview',{ticket:(p[0]==='a'?'b':'a')+p.slice(1)+'.'+s})).json()).toMatchObject({error:'INVALID_TICKET'});
    const prepared=await call('/api/navigation/verify',{ticket:proof,reuseRoadProof:true},{env:a.env});
    expect(await prepared.json()).toMatchObject({navigationTicket:proof,expiresAt:expect.any(Number),route:{points}});
    const route=await(await a.post('navigation/preview',{ticket:proof})).json() as {planId:string};
    expect(fn).not.toHaveBeenCalled();
    expect(await(await a.post('navigation/send',{planId:route.planId,order:2,replaceDestination:true,latitude:0,longitude:0})).json()).toMatchObject({status:'API_ACCEPTED'});
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it('blocks invalid coordinates without sending a request',async()=>{
    const a=await planned(),l=await new Sessions(a.env).open(a.id);l.data.plan!.stops[0].longitude=181;await l.save(true);
    const fn=external(()=>json({}));
    expect(await(await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true})).json()).toEqual({error:'INVALID_DESTINATION'});
    expect(fn).not.toHaveBeenCalled();
  });
  it('records a Tesla rejection and prevents another send of the same plan',async()=>{
    const a=await planned();
    const fn=external(url=>json({response:url.endsWith('navigation_gps_request')?{result:false}:{state:'online'}}));
    const send=()=>a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true});
    expect(await(await send()).json()).toMatchObject({commandStatus:'COMMAND_FAILED',error:'COMMAND_REJECTED',requiresVehicleCheck:false});
    expect(await(await send()).json()).toMatchObject({error:'DUPLICATE_OR_UNCONFIRMED_COMMAND'});
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it('locks out a simultaneous single-destination send while the first command is in flight',async()=>{
    const a=await planned();
    let entered!:()=>void,release!:()=>void;
    const enteredCommand=new Promise<void>(resolve=>{entered=resolve;});
    const waiting=new Promise<void>(resolve=>{release=resolve;});
    const fn=external(async url=>{
      if(!url.endsWith('navigation_gps_request'))return json({response:{state:'online'}});
      entered();await waiting;
      return json({response:{result:true}});
    });
    const send=()=>a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true});
    const first=send();
    try{
      await enteredCommand;
      expect(await(await send()).json()).toMatchObject({error:'SESSION_BUSY'});
    }finally{release();}
    expect(await(await first).json()).toMatchObject({commandStatus:'COMMAND_API_ACCEPTED'});
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it('keeps a command timeout unresolved and never retries the POST',async()=>{
    const a=await planned();vi.useFakeTimers();
    try{
      const fn=external((url,init)=>url.endsWith('navigation_gps_request')?new Promise((_resolve,reject)=>{
        init?.signal?.addEventListener('abort',()=>reject(new Error('aborted')));
      }):json({response:{state:'online'}}));
      const send=a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true});
      await vi.advanceTimersByTimeAsync(11000);
      expect(await(await send).json()).toMatchObject({commandStatus:'COMMAND_RESULT_UNKNOWN',error:'COMMAND_TIMEOUT',requiresVehicleCheck:true});
      expect(fn).toHaveBeenCalledTimes(2);
    }finally{vi.useRealTimers();}
  });
  it.each(['different','already active','missing baseline','stale sample','different result','failed lookup'] as const)(
    'uses only the existing consented location request to check destination changes (%s)',async scenario=>{
      const a=await planned();vi.useFakeTimers({toFake:['Date']});
      try{
        const at=Date.now();
        const drive=(fields:Record<string,unknown>)=>json({response:{drive_state:{latitude:37.1,longitude:127.1,timestamp:Date.now(),...fields}}});
        const target={active_route_latitude:37,active_route_longitude:127};
        let after=false;
        const fn=external(url=>{
          if(url.endsWith('navigation_gps_request'))return json({response:{result:true}});
          if(!url.endsWith('location_data'))return json({response:{state:'online'}});
          if(!after)return drive(scenario==='missing baseline'?{}:scenario==='already active'?target:{active_route_latitude:36,active_route_longitude:126});
          if(scenario==='failed lookup')return json({},503);
          return drive(scenario==='stale sample'?{...target,timestamp:at}:scenario==='different result'?{...target,active_route_latitude:36}:target);
        });
        expect((await a.post('location')).status).toBe(200);
        vi.setSystemTime(at+1000);
        const sent=await(await a.post('navigation/send',{planId:'plan',order:1,replaceDestination:true})).json();
        expect(sent).toMatchObject({status:'API_ACCEPTED',navigationStatus:'NAVIGATION_NOT_CONFIRMED'});
        expect(fn).toHaveBeenCalledTimes(4);
        if(scenario==='already active')expect(sent).toMatchObject({destinationAlreadyActive:true});
        after=true;vi.setSystemTime(at+2000);
        const checked=await(await a.post('location')).json();
        expect(fn).toHaveBeenCalledTimes(6);
        if(scenario==='different')expect(checked).toMatchObject({navigationConfirmation:{automaticallyVerified:true,confirmationSource:'VEHICLE_DATA',navigationStatus:'NAVIGATION_CONFIRMED',requiresVehicleCheck:false}});
        else{
          expect(checked).not.toHaveProperty('navigationConfirmation');
          const result=await(await a.post('navigation/confirm',{planId:'plan',order:1,matched:scenario==='already active'})).json();
          expect(result).toMatchObject({navigationStatus:'NAVIGATION_NOT_CONFIRMED',automaticallyVerified:false});
        }
      }finally{vi.useRealTimers();}
    });
});
