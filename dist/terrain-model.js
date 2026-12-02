// Projection, validation and sampling shared by both renderers. No generated hills or routes.
const EARTH=6378137;
export function hasElevation(data,mx,my){const g=data.grid;const b=g.boundsMercator;if(data.elevationStatus==='UNAVAILABLE'||mx<b[0]||mx>b[2]||my<b[1]||my>b[3])return false;if(!g.validity)return true;const x=Math.max(0,Math.min(g.width-2,Math.floor((mx-b[0])/(b[2]-b[0])*(g.width-1)))),y=Math.max(0,Math.min(g.height-2,Math.floor((b[3]-my)/(b[3]-b[1])*(g.height-1))));return [y*g.width+x,y*g.width+x+1,(y+1)*g.width+x,(y+1)*g.width+x+1].every(i=>g.validity[i]===true);}
export function mercator(lon,lat){return [EARTH*lon*Math.PI/180,EARTH*Math.asinh(Math.tan(lat*Math.PI/180))]}
export function validateTerrain(data,id){if(!data||data.version!==1||data.courseId!==id)throw new Error('Terrain identity mismatch');const g=data.grid;if(!g||!Number.isInteger(g.width)||!Number.isInteger(g.height)||g.width<2||g.height<2||g.width>513||g.height>513||g.elevations?.length!==g.width*g.height)throw new Error('Invalid terrain grid');const b=g.boundsMercator;if(!Array.isArray(b)||b.length!==4||!b.every(Number.isFinite)||b[2]<=b[0]||b[3]<=b[1])throw new Error('Invalid terrain bounds');if(!g.elevations.every(v=>Number.isFinite(v)&&v>=-12000&&v<=9000))throw new Error('Invalid elevation value');const points=data.road?.coordinatesMercator;if(!Array.isArray(points)||points.length<(data.previewKind==='POI_AREA'?1:2)||!points.every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)&&p[0]>=b[0]&&p[0]<=b[2]&&p[1]>=b[1]&&p[1]<=b[3]))throw new Error('Invalid road geometry');if(!Array.isArray(data.road.anchors)||data.road.anchors.length<(data.previewKind==='POI_AREA'?1:2))throw new Error('Missing road anchors');return data}
export function elevationAt(data,mx,my){const g=data.grid,b=g.boundsMercator;const x=Math.max(0,Math.min(g.width-1,(mx-b[0])/(b[2]-b[0])*(g.width-1))),y=Math.max(0,Math.min(g.height-1,(b[3]-my)/(b[3]-b[1])*(g.height-1)));const ix=Math.min(g.width-2,Math.floor(x)),iy=Math.min(g.height-2,Math.floor(y)),fx=x-ix,fy=y-iy;const a=g.elevations[iy*g.width+ix],c=g.elevations[iy*g.width+ix+1],d=g.elevations[(iy+1)*g.width+ix],e=g.elevations[(iy+1)*g.width+ix+1];return (a*(1-fx)+c*fx)*(1-fy)+(d*(1-fx)+e*fx)*fy}
export function makeTerrainModel(data){
 validateTerrain(data,data.courseId);
 const g=data.grid;
 if(g.validity&&(!Array.isArray(g.validity)||g.validity.length!==g.elevations.length||g.validity.some(v=>typeof v!=='boolean')))throw Error('Invalid elevation coverage');
 const measured=data.elevationStatus==='UNAVAILABLE'?[]:g.elevations.filter((_,i)=>!g.validity||g.validity[i]);
 if(!measured.length&&data.elevationStatus!=='UNAVAILABLE')throw Error('Missing measured terrain');
 const b=g.boundsMercator,cx=(b[0]+b[2])/2,cy=(b[1]+b[3])/2,w=b[2]-b[0],h=b[3]-b[1];
 const cos=1/Math.cosh(cy/EARTH),horizontal=32/Math.max(w,h),metersToWorld=horizontal/cos,exaggeration=2;
 const min=measured.length?measured.reduce((a,b)=>Math.min(a,b),Infinity):null,max=measured.length?measured.reduce((a,b)=>Math.max(a,b),-Infinity):null;
 const baseline=Math.floor(Math.max(0,min)/100)*100;
 const toWorld=(mx,my)=>[(mx-cx)*horizontal,(Math.max(0,elevationAt(data,mx,my))-baseline)*metersToWorld*exaggeration+.26,(cy-my)*horizontal];
 const hasHeight=(x,z)=>hasElevation(data,cx+x/horizontal,cy-z/horizontal);
 const heightAt=(x,z)=>toWorld(cx+x/horizontal,cy-z/horizontal)[1];
 // A flat reference plane locates points with unknown elevation.
 const surfaceAt=(x,z)=>hasHeight(x,z)?heightAt(x,z):.26;
 const width=w*horizontal,depth=h*horizontal;
 const road=data.road.coordinatesMercator.map(([mx,my])=>{
  const x=(mx-cx)*horizontal,z=(cy-my)*horizontal;
  return [x,surfaceAt(x,z)+.045,z];
 });
 const lengths=[0];
 for(let i=1;i<road.length;i++)lengths.push(lengths[i-1]+Math.hypot(road[i][0]-road[i-1][0],road[i][2]-road[i-1][2]));
 const total=lengths.at(-1);
 const legDistances=(data.road.legEnds??[road.length-1]).map(i=>lengths[i]);
 function roadPoint(t){
  const d=Math.max(0,Math.min(1,t))*total;
  let lo=0,hi=lengths.length-1;
  while(lo<hi){
   const mid=(lo+hi)>>1;
   if(lengths[mid]<d)lo=mid+1;
   else hi=mid;
  }
  const j=Math.min(road.length-1,Math.max(1,lo)),a=road[Math.max(0,j-1)],b=road[j];
  const span=lengths[j]-lengths[Math.max(0,j-1)],f=span?(d-lengths[j-1])/span:0;
  const x=a[0]+(b[0]-a[0])*f,z=a[2]+(b[2]-a[2])*f;
  const leg=legDistances.findIndex(end=>end>d);
  return {x,y:surfaceAt(x,z)+.06,z,heading:Math.atan2(b[0]-a[0],b[2]-a[2]),measured:hasHeight(x,z),leg:leg<0?legDistances.length-1:leg};
 }
 function anchor(a,index){
  const q=mercator(...a.coordinate),p=toWorld(...q),available=hasElevation(data,...q);
  return {...a,order:a.order??index+1,point:[p[0],available?p[1]+.16:.42,p[2]],elevation:available?Math.round(elevationAt(data,...q)):null};
 }
 const anchors=data.road.anchors.map(anchor),visits=(data.road.visits??data.road.anchors).map(anchor);
 return {data,width,depth,heightAt,hasHeight,surfaceAt,toWorld,road,roadPoint,anchors,visits,baseline,min,max,exaggeration,metersToWorld,horizontal,center:[cx,cy],peak:(Math.max(0,max)-baseline)*metersToWorld*exaggeration+.26};
}
export function makeLatestTerrainLoader(fetcher){
 const cache=new Map();
 let version=0;
 const keyFor=(id,context)=>JSON.stringify([id,context?.route?.generatedAt,context?.route?.geometryStatus,context?.previewGeometry?.version]);
 return {
  async select(id,context){
   const token=++version,key=keyFor(id,context);
   if(!cache.has(key)){
    const pending=Promise.resolve().then(()=>fetcher(id,context)).then(d=>validateTerrain(d,id));
    cache.set(key,pending);
    while(cache.size>4)cache.delete(cache.keys().next().value);
    pending.catch(()=>{if(cache.get(key)===pending)cache.delete(key);});
   }
   const data=await cache.get(key);
   return {data,current:token===version};
  },
  evict(id,context){cache.delete(keyFor(id,context));version++;},
  invalidate(){version++;},
  size(){return cache.size;}
 };
}
