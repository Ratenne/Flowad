const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const valid=p=>Number.isFinite(p?.latitude)&&Number.isFinite(p?.longitude)&&Math.abs(p.latitude)<=90&&Math.abs(p.longitude)<=180;
export const visitPoints=course=>(course.route?.points??[]).filter(valid).filter(p=>['ORIGIN','SCENIC_WAYPOINT','DESTINATION','RETURN'].includes(p.type)).sort((a,b)=>(a.order??0)-(b.order??0));
const pointLabel=(p,i)=>({ORIGIN:'출발',DESTINATION:'목적지',RETURN:'복귀'})[p.type]??`경유 ${i}`;
export function visitMarkers(points){
 const origin=points[0],last=points.at(-1);
 const combined=points.length>1&&origin.type==='ORIGIN'&&last.type==='RETURN'&&origin.latitude===last.latitude&&origin.longitude===last.longitude;
 return points.flatMap((p,i)=>combined&&p===last?[]:[{...p,markerType:combined&&i===0?'ORIGIN_RETURN':p.type,badge:combined&&i===0?'출발 / 복귀':pointLabel(p,i)}]);
}
export function actualRoadLegs(course){
 const legs=course.previewGeometry?.legs??(course.route?.status==='ROAD_ROUTED'?course.route.legs:null);
 if(!Array.isArray(legs)||!legs.length)return [];
 let count=0;
 for(const [i,leg] of legs.entries()){
  const g=leg.geometry,prev=legs[i-1]?.geometry?.at(-1);
  if(!Array.isArray(g)||g.length<2||(count+=g.length)>12000||g.some(p=>!valid(p))
    ||prev&&(g[0].latitude!==prev.latitude||g[0].longitude!==prev.longitude))return [];
 }
 if(course.previewGeometry&&(legs.length!==visitPoints(course).length-1||legs.some((l,i)=>l.fromOrder!==i||l.toOrder!==i+1)))return [];
 return legs;
}
export const actualRoadPoints=course=>actualRoadLegs(course).flatMap((l,i)=>i?l.geometry.slice(1):l.geometry);
export const terrainKey=course=>JSON.stringify([course.id,course.route?.generatedAt,course.route?.geometryStatus,course.previewGeometry?.version]);
export function previewMarkup(course){
 const points=visitPoints(course),geometry=actualRoadPoints(course);
 const verified=geometry.length>1,line=verified?geometry:points;
 if(!line.length)return '<p class="preview-empty">경유지 위치가 없어 미리보기를 준비하지 못했어요. 상세 정보에서 방문 순서를 확인하세요.</p>';
 const bounds=[...line,...points],sx=p=>p.longitude*Math.cos(line[0].latitude*Math.PI/180),sy=p=>-p.latitude,xs=bounds.map(sx),ys=bounds.map(sy),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys),scale=Math.min(500/Math.max(.005,maxX-minX),245/Math.max(.005,maxY-minY));
 const at=p=>[(sx(p)-(minX+maxX)/2)*scale+320,(sy(p)-(minY+maxY)/2)*scale+175];
 const path=line.map(p=>at(p).map(v=>v.toFixed(2)).join(',')).join(' ');
 const stops=visitMarkers(points);
 return '<svg class="course-sketch" viewBox="0 0 640 360" role="img" aria-label="'+escape(course.name)+' · '+(verified?'OSRM 도로 경로':'방문 순서')+'"><path d="M20 90H620M20 175H620M20 260H620M150 20V330M320 20V330M490 20V330" class="sketch-grid"/><polyline points="'+path+'" class="sketch-route" '+(verified?'':'stroke-dasharray="8 8"')+'/>'+stops.map(p=>{const [x,y]=at(p);return '<g data-stop-type="'+p.markerType+'"><circle cx="'+x+'" cy="'+y+'" r="8" class="sketch-stop"/><text x="'+Math.max(80,Math.min(560,x))+'" y="'+(y+26)+'" text-anchor="middle" class="sketch-label">'+escape(p.badge+' '+p.name.slice(0,20))+'</text></g>';}).join('')+'</svg><p class="preview-caption">'+(verified?'OSRM 도로 경로 · © OpenStreetMap':'점선은 방문 순서이며 실제 주행 도로가 아닙니다.')+'</p>';
}
