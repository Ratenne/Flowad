import type { Env } from './types';
import { cleanup } from './repository';
import {createApiApp} from './http-app';
import {mountRecommendationApi,recommendationMethods} from './recommendation-api';
import { tesla } from './tesla';
import {simulatorApi} from './tesla-simulator';
import { charging } from './charging';
import { locations } from './location';
import {cleanupGooglePlaces} from './google-places';
import {keepaliveCron,runRoadKeepalive} from './road-keepalive';
import {waypointsActions} from './tesla-waypoints-trial';
import {navMatrix} from './lab/navMatrix';
import {mountCustomCourseApi} from './custom-course';
import {teslaTelemetry} from './tesla-telemetry';
import {runScheduledRelayPoller} from './relay-poller';
const methods:Record<string,'GET'|'POST'>={
  ...recommendationMethods,'/api/charging/recommendations':'POST',
  '/api/location/address':'POST','/api/location/map-config':'GET',
  '/api/places/search':'POST','/api/courses/custom':'POST',
  '/api/internal/tesla/telemetry':'POST',
  ...Object.fromEntries(['status','callback','authorize','resume','disconnect','vehicles','select','reading','location','navigation/preview','navigation/destination/preview','navigation/send','navigation/confirm','navigation/multi/preview','navigation/multi/dry-run','navigation/multi/send','navigation/multi/confirm','navigation/multi/map-places','navigation/relay/send','navigation/relay/current','navigation/relay/toggle-auto','navigation/relay/clear',
   // ...['status','prepare','send','report','stop','reset'].map(action=>'navigation/gps-trial/'+action),
   ...['waypoints','waypoints-trial'].flatMap(surface=>waypointsActions.map(action=>'navigation/'+surface+'/'+action))].map(p=>['/api/tesla/'+p,p==='status'||p==='callback'||p==='navigation/relay/current'?'GET':'POST'])) as Record<string,'GET'|'POST'>
};
export const app=createApiApp(methods);
mountRecommendationApi(app);
mountCustomCourseApi(app);
app.route('/api/tesla',tesla);app.route('/api/charging',charging);app.route('/api/location',locations);app.route('/api/lab/nav-matrix',navMatrix);app.route('/api/internal/tesla/telemetry',teslaTelemetry);
export default {
  async fetch(request:Request,env:Env,ctx:ExecutionContext){
    const u=new URL(request.url),prefix=env.API_PREFIX??'';
    const simulatorBase=prefix+'/api/tesla-simulator';
    if(u.pathname===simulatorBase||u.pathname.startsWith(simulatorBase+'/')){
      u.pathname=u.pathname.slice(simulatorBase.length)||'/';
      return simulatorApi.fetch(new Request(u,request),env,ctx);
    }
    if(env.ASSETS&&!u.pathname.startsWith('/api/')&&!u.pathname.startsWith(prefix+'/api/')){
      if(env.TESLA_REDIRECT_URI&&u.origin!==new URL(env.FRONTEND_URL).origin){
        const target=new URL(env.FRONTEND_URL);
        target.pathname=u.pathname===prefix?prefix+'/':prefix&&u.pathname.startsWith(prefix+'/')?u.pathname:prefix+u.pathname;
        target.search=u.search;
        return Response.redirect(target.href,307);
      }
      if(prefix&&(u.pathname===prefix||u.pathname==='/'))return Response.redirect(new URL(prefix+'/',u).href,308);
      if(prefix&&u.pathname.startsWith(prefix+'/'))u.pathname=u.pathname.slice(prefix.length);
      // Both composer URLs use the same HTML and JavaScript. Keep the public URL
      // at the browser so it selects the regular endpoint and OAuth return path.
      if(/^\/tesla-waypoints(?:\.html)?$/.test(u.pathname))u.pathname='/tesla-waypoints-trial';
      const response=await env.ASSETS.fetch(new Request(u,request)),location=response.headers.get('Location');
      if(prefix&&location&&response.status>=300&&response.status<400){
        const target=new URL(location,u);
        if(target.origin===u.origin&&target.pathname!==prefix&&!target.pathname.startsWith(prefix+'/')){
          target.pathname=prefix+target.pathname;const headers=new Headers(response.headers);headers.set('Location',target.href);
          return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
        }
      }
      return response;
    }
    if(u.pathname.endsWith('/api/tesla/callback')&&env.TESLA_REDIRECT_URI){
      const registered=new URL(env.TESLA_REDIRECT_URI);
      if(u.origin!==registered.origin||u.pathname!==registered.pathname)return Response.json({error:'INVALID_STATE'},{status:400,headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
    }
    if(prefix&&u.pathname.startsWith(prefix+'/api/')){u.pathname=u.pathname.slice(prefix.length);request=new Request(u,request);}
    return app.fetch(request,env,ctx);
  },
  async scheduled(event:ScheduledController,env:Env,ctx?:ExecutionContext){
    if(event.cron==='* * * * *'){
      const task=runScheduledRelayPoller(env);
      if(ctx?.waitUntil)ctx.waitUntil(task);
      else await task;
    }
    if(event.cron==='*/30 * * * *'){
      await cleanup(env);await cleanupGooglePlaces(env);
      if(env.TESLA_SIMULATOR_DB&&env.TESLA_SIMULATOR_ENABLED==='true'&&env.TESLA_SIMULATOR_DB!==env.DB&&
        await env.TESLA_SIMULATOR_DB.prepare('SELECT id FROM simulator_binding WHERE id=1').first('id'))await cleanup({...env,DB:env.TESLA_SIMULATOR_DB});
    }
    if(event.cron===keepaliveCron)await runRoadKeepalive(env,event.scheduledTime);
  }
} satisfies ExportedHandler<Env>;
