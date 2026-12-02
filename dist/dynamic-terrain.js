import {detailAreas} from './terrain-detail.js';
import {mercator,elevationAt} from './terrain-model.js';
import {actualRoadLegs,visitMarkers,visitPoints} from './course-preview.js';

const assetCache=new Map(),pendingAssets=new Set();
const R=6378137,W=Math.PI*R;
const maxDetailTiles=9;
const yieldTask=()=>new Promise(resolve=>setTimeout(resolve,0));

function asset(path){
 if(!assetCache.has(path)){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
  const pending=fetch(new URL('./terrain/'+path,import.meta.url),{signal:controller.signal}).then(r=>{
   if(!r.ok)throw Error('TERRAIN_UNAVAILABLE');
   return r.json();
  }).finally(()=>clearTimeout(timer));
  pendingAssets.add(path);
  assetCache.set(path,pending);
  pending.then(()=>{pendingAssets.delete(path);trimAssets();},()=>{
   pendingAssets.delete(path);
   if(assetCache.get(path)===pending)assetCache.delete(path);
  });
  trimAssets();
 }
 return assetCache.get(path);
}
function trimAssets(){
 while(assetCache.size>16){
  const key=[...assetCache.keys()].find(path=>!pendingAssets.has(path)&&path!=='tiles/overview.json'&&path!=='tiles/manifest.json');
  if(!key)break;
  assetCache.delete(key);
 }
}
export function retryTerrainData(){
 for(const path of ['tiles/overview.json','tiles/manifest.json']){
  if(!pendingAssets.has(path))assetCache.delete(path);
 }
}
function gridAsset(data){
 const g=data?.grid,b=g?.boundsMercator;
 if(!g||![g.width,g.height].every(n=>Number.isInteger(n)&&n>=2&&n<=129)
   ||!Array.isArray(b)||b.length!==4||!b.every(Number.isFinite)||b[0]>=b[2]||b[1]>=b[3]
   ||!Array.isArray(g.elevations)||g.elevations.length!==g.width*g.height||g.elevations.some(v=>!Number.isFinite(v)||v< -12000||v>9000))return null;
 return data;
}
const project=p=>mercator(p.longitude,p.latitude);
export function routeWindow(course){
 const points=visitPoints(course);
 if(!points.length)throw Error('WAYPOINTS_UNAVAILABLE');
 const legs=actualRoadLegs(course),legEnds=[];
 const road=legs.flatMap((leg,i)=>{
  const coords=(i?leg.geometry.slice(1):leg.geometry).map(project);
  legEnds.push((legEnds.at(-1)??-1)+coords.length);
  return coords;
 });
 const projected=points.map(project),all=[...projected,...road];
 const cos=Math.cos(points.reduce((sum,p)=>sum+p.latitude,0)/points.length*Math.PI/180);
 const xs=all.map(p=>p[0]),ys=all.map(p=>p[1]);
 const minX=Math.min(...xs),minY=Math.min(...ys),maxX=Math.max(...xs),maxY=Math.max(...ys);
 const spanMeters=Math.max(maxX-minX,maxY-minY)*cos;
 const pad=Math.max(1000,spanMeters*.045)/Math.max(.1,cos);
 const totalKm=road.slice(1).reduce((sum,p,i)=>sum+Math.hypot(p[0]-road[i][0],p[1]-road[i][1])*cos/1000,0);
 return {
  bounds:[minX-pad,minY-pad,maxX+pad,maxY+pad],spanMeters,cos,legEnds,
  road:road.length?road:[projected[0]],
  visits:points.map(p=>({label:p.name,order:p.order,type:p.type,coordinate:[p.longitude,p.latitude]})),
  anchors:visitMarkers(points).map(p=>({label:p.name,order:p.order,type:p.markerType,badge:p.badge,coordinate:[p.longitude,p.latitude]})),
  coverage:{kind:legs.length?'FULL_ROUTE':'VISIT_ORDER',fromKm:0,toKm:totalKm,totalKm,shownStops:points.length,totalStops:points.length}
 };
}
export const poiWindow=routeWindow;

export function terrainResolution(spanMeters,device={}){
 const low=(device.deviceMemory??8)<=4||(device.hardwareConcurrency??8)<=4;
 if(spanMeters<=25000)return low?49:97;
 if(spanMeters<=80000)return low?41:65;
 return low?33:49;
}
function tileIndex(x,y,n){
 return [Math.floor((x+W)/(2*W)*n),Math.floor((W-y)/(2*W)*n)];
}
function tileBounds(x,y,n){
 return [x/n*2*W-W,W-(y+1)/n*2*W,(x+1)/n*2*W-W,W-y/n*2*W];
}
async function sourcesFor(bounds,spanMeters){
 const manifest=spanMeters<=80000?await asset('tiles/manifest.json').catch(()=>null):null;
 const zoom=manifest?.zoom??10,n=2**zoom;
 const [x0,y0]=tileIndex(bounds[0],bounds[3],n),[x1,y1]=tileIndex(bounds[2],bounds[1],n);
 const tileCount=(x1-x0+1)*(y1-y0+1);
 const withinBudget=manifest&&tileCount<=maxDetailTiles;
 const tiles=new Map(),captures=[];
 if(withinBudget){
  const requests=[];
  for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++){
   const key=x+'/'+y,url=manifest.tiles?.[key]?.url;
   if(/^\d+\/\d+\/\d+\.json$/.test(url??'')&&(pendingAssets.size<15||assetCache.has('tiles/'+url)))requests.push(asset('tiles/'+url).then(gridAsset).then(data=>{if(data)tiles.set(key,data);}).catch(()=>{}));
  }
  const areas=detailAreas.filter(({bounds:b})=>b[0]<bounds[2]&&b[2]>bounds[0]&&b[1]<bounds[3]&&b[3]>bounds[1]).slice(0,2);
  for(const {id} of areas)if(pendingAssets.size<15||assetCache.has(id+'.json'))requests.push(asset(id+'.json').then(gridAsset).then(data=>{if(data)captures.push(data);}).catch(()=>{}));
  await Promise.all(requests);
 }
 const overview=tiles.size<tileCount?await asset('tiles/overview.json').catch(()=>null):null;
 const sample=(x,y)=>{
  const capture=captures.find(({grid:{boundsMercator:b}})=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3]);
  if(capture)return elevationAt(capture,x,y);
  const [tx,ty]=tileIndex(x,y,n),key=tx+'/'+ty;
  let source=tiles.get(key);
  if(!source&&overview){
   const overviewN=2**overview.zoom,[ox,oy]=tileIndex(x,y,overviewN),overviewKey=ox+'/'+oy;
   if(tiles.has('overview/'+overviewKey))return elevationAt(tiles.get('overview/'+overviewKey),x,y);
   const elevations=overview.version===1&&overview.size===9?overview.tiles?.[overviewKey]:null;
   if(!elevations)return null;
   source=gridAsset({grid:{width:9,height:9,boundsMercator:tileBounds(ox,oy,overviewN),elevations}});
   if(source)tiles.set('overview/'+overviewKey,source);
  }
  return source?elevationAt(source,x,y):null;
 };
 return {sample,capturedAt:overview?.generatedAt??manifest?.generatedAt??null,detail:tiles.size>0};
}

export async function dynamicTerrain(course,{device=globalThis.navigator}={}){
 const window=routeWindow(course),{bounds,coverage,spanMeters}=window;
 const size=terrainResolution(spanMeters,device),elevations=[],validity=[];
 const source=await sourcesFor(bounds,spanMeters);
 let measured=0;
 for(let y=0;y<size;y++){
  for(let x=0;x<size;x++){
   const mx=bounds[0]+(bounds[2]-bounds[0])*x/(size-1),my=bounds[3]-(bounds[3]-bounds[1])*y/(size-1);
   const value=source.sample(mx,my);
   validity.push(value!==null);
   elevations.push(value===null?0:value);
   if(value!==null)measured++;
  }
  if(y%12===11)await yieldTask();
 }
 const status=measured===0?'UNAVAILABLE':measured===validity.length?'AVAILABLE':'PARTIAL';
 const verified=coverage.kind==='FULL_ROUTE';
 return {version:1,courseId:course.id,capturedAt:source.capturedAt,elevationStatus:status,coverage,previewKind:verified?'ROAD':'POI_AREA',
  roadVerified:course.route?.status==='ROAD_ROUTED',roadGeometryAvailable:verified,
  grid:{width:size,height:size,boundsMercator:bounds,elevations,validity,sourceResolutionMeters:source.detail?90:Math.round(4900*window.cos),spacingGroundMeters:Math.max(bounds[2]-bounds[0],bounds[3]-bounds[1])*window.cos/(size-1)},
  road:{coordinatesMercator:window.road,distanceMeters:coverage.totalKm*1000,anchors:window.anchors,visits:window.visits,legEnds:window.legEnds},
  sources:{elevation:measured?'Copernicus GLO-90 DSM':'UNAVAILABLE',road:verified?'OSRM / © OpenStreetMap contributors':'PUBLIC_POI_LOCATIONS'}};
}
