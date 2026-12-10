import {describe,expect,it} from 'vitest';
import entry from '../src/index';
import {liveTesla,simulatorTeslaConfiguration,teslaUpstream,waypointProxyVariant} from '../src/tesla-config';
import {TeslaClient} from '../src/tesla-client';
import {config,external,json} from './helpers';
import {httpJson} from '../src/utils';

describe('Tesla simulator isolation',()=>{
 it('keeps the simulator route closed without its own database and credentials',async()=>{
  const response=await entry.fetch(new Request('https://ravirgo.com/flowad/api/tesla-simulator/status'),
   config({API_PREFIX:'/flowad',TESLA_SIMULATOR_ENABLED:'true',TESLA_SIMULATOR_DB:config().DB}),{} as ExecutionContext);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({error:'SIMULATOR_NOT_CONFIGURED'});
 });

 it('rejects live hosts and configured live proxies even when explicitly allowlisted',()=>{
  for(const value of [liveTesla.fleetApiOrigin,'https://auth.tesla.com.','https://live-proxy.example']){
   expect(()=>simulatorTeslaConfiguration({...config(),TESLA_WAYPOINTS_PROXY_URL:'https://live-proxy.example',
    TESLA_SIMULATOR_FLEET_ORIGIN:value,TESLA_SIMULATOR_ALLOWED_ORIGINS:value})).toThrow();
  }
  const simulator=simulatorTeslaConfiguration(config());
  expect(()=>teslaUpstream(simulator,liveTesla.oauthTokenUrl)).toThrow();
 });

 it('guards the VIN, access token and refresh token before touching the network',async()=>{
  const simulator=simulatorTeslaConfiguration(config());
  const upstream=external(()=>json({response:{}}));
  const data={csrf:'csrf',vehicles:{},tokens:{access:'live-access',refresh:'live-refresh',expires:Number.MAX_SAFE_INTEGER}};
  const client=new TeslaClient(config(),{data,save:async()=>{}},simulator);
  await expect(client.get('/api/1/vehicles/5YJ3E1EA7KF000000')).rejects.toMatchObject({code:'INVALID_DESTINATION'});
  await expect(client.get('/api/1/vehicles')).rejects.toMatchObject({code:'REAUTH_REQUIRED'});
  await expect(client.token({grant_type:'refresh_token',refresh_token:'live-refresh'})).rejects.toMatchObject({code:'REAUTH_REQUIRED'});
  expect(upstream).not.toHaveBeenCalled();
 });

 it('handles redirects manually and leaves the Location destination unfetched',async()=>{
  const simulator=simulatorTeslaConfiguration(config());
  const upstream=external((_url,init)=>{
   expect(init?.redirect).toBe('manual');
   return new Response(null,{status:307,headers:{Location:liveTesla.fleetApiOrigin}});
  });
  expect((await httpJson(teslaUpstream(simulator,simulator.fleetApiOrigin+'/api/1/vehicles'))).status).toBe(307);
  expect(upstream).toHaveBeenCalledTimes(1);
 });
 it('pins hosted calls to an authenticated HTTPS gateway without sharing it with LIVE',async()=>{
  const origin='https://simulator.example';
  const env=config({TESLA_SIMULATOR_GATEWAY_ORIGIN:origin,TESLA_SIMULATOR_ALLOWED_ORIGINS:origin,
   TESLA_SIMULATOR_GATEWAY_SECRET:'a'.repeat(43)});
  const sim=simulatorTeslaConfiguration(env);
  expect(waypointProxyVariant(env,sim,'maps2tesla','1.24.0',false)).toMatchObject({gatewayProxyPath:'/maps2tesla',proxyPathPrefix:'/python/1.24.0'});
  expect(()=>simulatorTeslaConfiguration({...env,TESLA_COMMAND_PROXY_URL:origin})).toThrow();
  expect(()=>simulatorTeslaConfiguration({...env,TESLA_SIMULATOR_GATEWAY_SECRET:undefined})).toThrow();
  const upstream=external((url,init)=>{
   expect(url).toBe(origin+'/fleet/api/1/vehicles');
   expect(new Headers(init?.headers).get('X-Flowad-Simulator-Gateway')).toBe('a'.repeat(43));
   expect(init?.redirect).toBe('manual');
   return json({response:[]});
  });
  const data={csrf:'test',vehicles:{},tokens:{access:'sim-access-'+'a'.repeat(43),refresh:'sim-refresh-'+'a'.repeat(43),expires:Number.MAX_SAFE_INTEGER}};
  const client=new TeslaClient(env,{data,save:async()=>{}},sim);
  expect(await client.get('/api/1/vehicles')).toEqual({response:[]});
  expect(upstream).toHaveBeenCalledTimes(1);
 });

});
