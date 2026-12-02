import {bindTerrainGestures} from './terrain-gestures.js';
import {dynamicTerrain,retryTerrainData} from './dynamic-terrain.js';
import * as THREE from './assets/three.module.js';
import {makeTerrainModel,makeLatestTerrainLoader} from './terrain-model.js';
import {terrainKey} from './course-preview.js';
const safe=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const p=(x,y,z)=>new THREE.Vector3(x,y,z);
const mix=(a,b,t)=>a.clone().lerp(b,Math.max(0,Math.min(1,t)));
const shadeDirection=p(-.5,1,.65).normalize();
const markerColors={ORIGIN:'#edac78',ORIGIN_RETURN:'#edac78',SCENIC_WAYPOINT:'#cfbd91',DESTINATION:'#a6cc94',RETURN:'#a9c8d2'};
const low=new THREE.Color('#405d48'),high=new THREE.Color('#a0a58a'),water=new THREE.Color('#426e78');
const legacyFetch=async id=>{const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);try{const r=await fetch(new URL('./terrain/'+encodeURIComponent(id)+'.json',import.meta.url),{signal:controller.signal});if(!r.ok)throw Error('TERRAIN_UNAVAILABLE');return await r.json();}finally{clearTimeout(timer);}};
const cacheFetch=(id,course)=>id.startsWith('dyn-')?dynamicTerrain(course):legacyFetch(id);
export function createTerrainView({canvas,host,labelLayer,onStatus=()=>{},isInteractive=()=>true,fetcher=cacheFetch}){
 let gpu=true,renderer,ctx;try{renderer=new THREE.WebGLRenderer({canvas,alpha:true,antialias:true,powerPreference:'low-power'});renderer.setPixelRatio(Math.min(devicePixelRatio,1.7));renderer.setClearColor(0x000000,0);renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.22}catch(e){gpu=false;const fresh=document.createElement('canvas');fresh.id=canvas.id;fresh.setAttribute('aria-label','실제 고도 데이터로 표시하는 코스 주변 3D 지형');canvas.replaceWith(fresh);canvas=fresh;ctx=canvas.getContext('2d');if(!ctx)throw new Error('지형 화면을 지원하지 않는 환경입니다.')}
 canvas.tabIndex=isInteractive()?0:-1;canvas.setAttribute('aria-label','선택 코스 주변의 실제 고도 데이터 기반 3D 지형. 드래그 또는 방향키로 회전.');
 const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(36,1,.1,300),group=new THREE.Group();scene.add(group);scene.add(new THREE.HemisphereLight(0xe8f0dc,0x263527,2.5));const sun=new THREE.DirectionalLight(0xffedcd,3.1);sun.position.set(-20,35,16);scene.add(sun);const fill=new THREE.DirectionalLight(0xb2d9e3,1.0);fill.position.set(20,15,-20);scene.add(fill);
 const loader=makeLatestTerrainLoader(fetcher);
 const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
 const tourButton=document.querySelector('#tourBtn'),tourStatus=document.querySelector('#tourProgress');
 let model=null,course=null,key=null,labels=[],meshItems=[],carGroup=null,carBadge=null;
 let az=.55,el=.84,dist=57,baseDist=57,visible=true,enabled=true,dirty=true,touring=false,progress=0;
 let lastTick=null,lastDraw=0,animationFrame=0,loading=false,disposed=false,selectionVersion=0,contextLost=false;
 let followed=p(0,0,0),follow=true,heading=null,frameDelta=0,lastStatus='',cameraStamp='';
 const projectedVector=p(0,0,0);
 let viewportWidth=0,viewportHeight=0;
 const loadingEl=document.createElement('div');loadingEl.className='real-terrain-loading';loadingEl.hidden=true;host.append(loadingEl);
 const colorFor=(raw,slope=0)=>{if(raw<=0)return water.clone();const t=(raw-model.baseline)/Math.max(600,model.max-model.baseline);const c=mix(low,high,t*.75);return c.multiplyScalar(1-Math.min(.16,slope*.08))};
 function poly(points,color,layer=0,lit=true){
  let shade=1;
  if(lit){
   const normal=points[1].clone().sub(points[0]).cross(points[2].clone().sub(points[0])).normalize();
   shade=.76+.28*Math.max(0,normal.dot(shadeDirection));
  }
  return {points,color:new THREE.Color(color).multiplyScalar(shade),layer};
 }
 function disposeGroup(){group.traverse(n=>{n.geometry?.dispose();if(Array.isArray(n.material))n.material.forEach(m=>m.dispose());else n.material?.dispose()});group.clear();meshItems=[];carGroup=null;carBadge=null;labelLayer.innerHTML='';labels=[]}
 function coloredMesh(vertices,colors,indices=null,flat=false){
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
  if(indices)geometry.setIndex(indices);
  if(!flat)geometry.computeVertexNormals();
  const material=flat?new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide}):new THREE.MeshStandardMaterial({vertexColors:true,roughness:.96,side:THREE.DoubleSide,flatShading:true});
  const mesh=new THREE.Mesh(geometry,material);
  group.add(mesh);
  return mesh;
 }
 function meshFromPolys(items,flat=false){
  const vertices=[],colors=[];
  for(const item of items)for(let j=1;j<item.points.length-1;j++){
   for(const v of [item.points[0],item.points[j],item.points[j+1]]){
    vertices.push(v.x,v.y,v.z);colors.push(item.color.r,item.color.g,item.color.b);
   }
  }
  return coloredMesh(vertices,colors,null,flat);
 }
 async function build(token){
  const data=model.data,g=data.grid,b=g.boundsMercator;
  const step=gpu?(data.road.visits?1:((navigator.deviceMemory??8)<=4?2:1)):4;
  const terrain=[],sides=[],road=[],indices=[];
  const vertices=gpu?new Float32Array(g.width*g.height*3):null,colors=gpu?new Float32Array(g.width*g.height*3):null;
  const written=gpu?new Uint8Array(g.width*g.height):null;
  cameraStamp='';
  const valid=([x,y])=>data.elevationStatus!=='UNAVAILABLE'&&(!g.validity||g.validity[y*g.width+x]);
  const gridPoint=(x,y)=>p(...model.toWorld(b[0]+(b[2]-b[0])*x/(g.width-1),b[3]-(b[3]-b[1])*y/(g.height-1)));
  if(data.elevationStatus!=='UNAVAILABLE'){
   for(let j=0;j<g.height-1;j+=step){
    if(j&&j%(12*step)===0){
     await new Promise(resolve=>setTimeout(resolve,0));
     if(token!==selectionVersion||disposed)return false;
    }
    for(let i=0;i<g.width-1;i+=step){
     const i1=Math.min(g.width-1,i+step),j1=Math.min(g.height-1,j+step);
     const coords=[[i,j],[i1,j],[i1,j1],[i,j1]];
     if(!coords.every(valid))continue;
     if(gpu){
      const corners=coords.map(([x,y])=>{
       const index=y*g.width+x,offset=index*3;
       if(!written[index]){
        const v=gridPoint(x,y),c=colorFor(g.elevations[index]);
        vertices.set([v.x,v.y,v.z],offset);colors.set([c.r,c.g,c.b],offset);
        written[index]=1;
       }
       return index;
      });
      const [a,b,c,d]=corners;
      indices.push(a,c,b,a,d,c);
      continue;
     }
     const vs=coords.map(([x,y])=>gridPoint(x,y));
     const raw=coords.reduce((sum,[x,y])=>sum+g.elevations[y*g.width+x],0)/4,color=colorFor(raw);
     terrain.push(poly([vs[0],vs[2],vs[1]],color),poly([vs[0],vs[3],vs[2]],color));
    }
   }
  }
 const edge=[];for(let i=0;i<g.width;i+=step)edge.push([i,0]);if(edge.at(-1)[0]!==g.width-1)edge.push([g.width-1,0]);for(let j=step;j<g.height;j+=step)edge.push([g.width-1,j]);for(let i=g.width-1-step;i>=0;i-=step)edge.push([i,g.height-1]);for(let j=g.height-1-step;j>=0;j-=step)edge.push([0,j]);edge.push(edge[0]);
 for(let k=1;k<edge.length;k++){if(!valid(edge[k-1])||!valid(edge[k]))continue;const make=([x,y])=>p(...model.toWorld(b[0]+(b[2]-b[0])*x/(g.width-1),b[3]-(b[3]-b[1])*y/(g.height-1))),a=make(edge[k-1]),c=make(edge[k]);sides.push(poly([a,c,p(c.x,-.28,c.z),p(a.x,-.28,a.z)],'#293e31',0))}
 // Draw the complete OSRM polyline. Subdivide long segments for the relief
 // without changing their horizontal geometry or the animation's distance index.
 if(data.previewKind!=='POI_AREA'){
  const spacing=32/Math.max(g.width,g.height);
  for(let i=1;i<model.road.length;i++){
   if(i%500===0){
    await new Promise(resolve=>setTimeout(resolve,0));
    if(token!==selectionVersion||disposed)return false;
   }
   const a=model.road[i-1],b=model.road[i],dx=b[0]-a[0],dz=b[2]-a[2],length=Math.hypot(dx,dz);
   if(!length)continue;
   const count=Math.min(12,Math.ceil(length/spacing)),nx=-dz/length*.05,nz=dx/length*.05;
   let previous;
   for(let j=0;j<=count;j++){
    const x=a[0]+dx*j/count,z=a[2]+dz*j/count,measured=model.hasHeight(x,z),y=model.surfaceAt(x,z)+.08;
    const pair=[p(x+nx,y,z+nz),p(x-nx,y,z-nz)];
    if(previous)road.push(poly([previous.pair[0],pair[0],pair[1],previous.pair[1]],measured&&previous.measured?'#f1c38f':'#cfbd91',2,false));
    previous={pair,measured};
   }
  }
 }
 if(gpu){
  if(indices.length)coloredMesh(vertices,colors,indices);
  if(sides.length)meshFromPolys(sides);
  if(road.length){
   const line=meshFromPolys(road,true);
   line.material.depthTest=false;line.material.depthWrite=false;line.renderOrder=1;
  }
 }else meshItems=[...terrain,...sides,...road];
 for(const a of model.anchors){
  const q=p(...a.point),label=document.createElement('div'),color=markerColors[a.type]??markerColors.SCENIC_WAYPOINT;
  label.className='scene-label';label.dataset.stopType=a.type??'SCENIC_WAYPOINT';label.style.borderColor=color;label.title=a.label;
  label.innerHTML=`<small>${safe(a.badge??a.order)}</small>${safe(a.label)}${a.elevation===null?' <small>고도 미확인</small>':''}`;
  labelLayer.append(label);
  labels.push({label,p:q.clone().add(p(0,.67,0)),width:label.offsetWidth,height:label.offsetHeight});
  if(gpu){
   const pin=new THREE.Mesh(new THREE.SphereGeometry(.14,8,6),new THREE.MeshBasicMaterial({color,depthTest:false,depthWrite:false}));
   pin.position.copy(q).add(p(0,.45,0));pin.renderOrder=2;group.add(pin);
  }else meshItems.push({type:'marker',points:[q],color:new THREE.Color(color),layer:4});
 }
 carBadge=document.createElement('span');
 carBadge.className='scene-car';
 carBadge.textContent='▴';
 carBadge.hidden=true;
 labelLayer.append(carBadge);
 if(gpu){
  carGroup=new THREE.Group();
  const box=(size,y,z,color)=>{
   const part=new THREE.Mesh(new THREE.BoxGeometry(...size),new THREE.MeshBasicMaterial({color,depthTest:false,depthWrite:false}));
   part.position.set(0,y,z);part.renderOrder=3;carGroup.add(part);
  };
  box([.24,.13,.44],.085,0,'#f4e9ce');
  box([.175,.10,.22],.18,-.025,'#61766e');
  box([.19,.04,.025],.09,.22,'#fffde4');
  box([.19,.04,.025],.09,-.22,'#b65648');
  group.add(carGroup);
 }
 return true;
 }
 function fitDistance(){
  const aspect=Math.max(.25,host.clientWidth/Math.max(1,host.clientHeight));
  const vertical=THREE.MathUtils.degToRad(18),halfFov=Math.min(vertical,Math.atan(Math.tan(vertical)*aspect));
  const radius=Math.hypot(model.width,model.depth,model.peak)/2;
  return Math.max(42,radius/Math.sin(halfFov)*1.09);
 }
 function positionCar(){
  if(model.data.previewKind!=='POI_AREA')return model.roadPoint(progress);
  const stop=Math.min(model.visits.length-1,Math.floor(progress*model.visits.length));
  const a=model.visits[stop],b=model.visits[Math.min(stop+1,model.visits.length-1)];
  return {x:a.point[0],y:a.point[1],z:a.point[2],heading:Math.atan2(b.point[0]-a.point[0],b.point[2]-a.point[2]),measured:a.elevation!==null,stop};
 }
 const projectedPoint=q=>{
  const v=projectedVector.copy(q).project(camera);
  return {x:(v.x*.5+.5)*viewportWidth,y:(-v.y*.5+.5)*viewportHeight,z:v.z};
 };
 function render(){
  if(!model||loading||contextLost)return;
  const w=host.clientWidth,h=host.clientHeight;
  if(!w||!h)return;
  viewportWidth=w;viewportHeight=h;
  const car=positionCar(),target=p(0,model.peak*.3,0);
  if(gpu&&follow&&!reduced&&progress>0){
   target.x=car.x*.56;target.z=car.z*.56;
   followed.lerp(target,1-Math.exp(-Math.max(.015,frameDelta)*5));
  }else followed.copy(target);
  camera.aspect=w/h;camera.far=Math.max(300,dist+150);camera.updateProjectionMatrix();
  camera.position.set(followed.x+Math.sin(az)*dist*Math.cos(el),Math.sin(el)*dist+followed.y,followed.z+Math.cos(az)*dist*Math.cos(el));
  camera.lookAt(followed);camera.updateMatrixWorld();
  const stamp=[w,h,az,el,dist,followed.x,followed.z].join('/');
  const delta=heading===null?0:Math.atan2(Math.sin(car.heading-heading),Math.cos(car.heading-heading));
  heading=heading===null?car.heading:heading+delta*(1-Math.exp(-Math.max(.015,frameDelta)*10));
  if(carGroup){
   carGroup.visible=car.measured;
   carGroup.position.set(car.x,car.y+.16,car.z);
   carGroup.rotation.y=heading;
   carGroup.scale.setScalar(THREE.MathUtils.clamp(camera.position.distanceTo(carGroup.position)/h*35,.95,8));
  }
  const hideBadge=!!carGroup&&car.measured;
  if(carBadge.hidden!==hideBadge)carBadge.hidden=hideBadge;
  if(!carBadge.hidden){
   const q=projectedPoint(p(car.x,car.y+.18,car.z)),front=projectedPoint(p(car.x+Math.sin(heading),car.y+.18,car.z+Math.cos(heading)));
   carBadge.style.transform=`translate(${q.x.toFixed(1)}px,${q.y.toFixed(1)}px) translate(-50%,-50%) rotate(${Math.atan2(front.x-q.x,q.y-front.y)}rad)`;
   const title=car.measured?'미리보기 차량':'미리보기 차량 · 고도 미확인';
   if(carBadge.title!==title)carBadge.title=title;
   carBadge.classList.toggle('unknown-height',!car.measured);
  }
  updateTourStatus(car);
  if(gpu)renderer.render(scene,camera);
  else if(stamp!==cameraStamp){
   const dpr=Math.min(devicePixelRatio,1.5),width=Math.round(w*dpr),height=Math.round(h*dpr);
   if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height;}
   ctx.setTransform(dpr,0,0,dpr,0,0);
   ctx.clearRect(0,0,w,h);
   const items=meshItems.map(item=>{
    const points=item.points.map(projectedPoint);
    return {item,points,z:points.reduce((sum,q)=>sum+q.z,0)/points.length};
   }).sort((a,b)=>a.item.layer-b.item.layer||b.z-a.z);
   for(const {item,points} of items){
    if(item.type==='marker'){
     const anchor=points[0],tip=projectedPoint(item.points[0].clone().add(p(0,.55,0)));
     ctx.strokeStyle='#d3cfa8';ctx.lineWidth=1.3;ctx.beginPath();
     ctx.moveTo(anchor.x,anchor.y);ctx.lineTo(tip.x,tip.y);ctx.stroke();
     ctx.fillStyle='#'+item.color.getHexString();ctx.beginPath();ctx.arc(tip.x,tip.y,3.5,0,Math.PI*2);ctx.fill();
     continue;
    }
    ctx.beginPath();
    points.forEach((q,i)=>i?ctx.lineTo(q.x,q.y):ctx.moveTo(q.x,q.y));
    ctx.closePath();ctx.fillStyle='#'+item.color.getHexString();ctx.fill();
    ctx.strokeStyle=ctx.fillStyle;ctx.lineWidth=.45;ctx.stroke();
   }
  }
 const placed=[];
 if(stamp!==cameraStamp){
 for(const item of labels){
  const {label,p:anchor,width,height}=item,point=projectedPoint(anchor);
  let left,bottom,position;
  for(let slot=0;slot<27;slot++){
   const column=(slot%3+1)>>1,row=Math.floor(slot/3),side=slot%3===1?-1:1;
   left=Math.max(4,Math.min(w-width-4,point.x-width/2+side*column*(width*.68+8)));
   bottom=Math.max(height+4,Math.min(h-4,point.y+(row%2?1:-1)*Math.ceil(row/2)*(height+5)));
   position={left,right:left+width,top:bottom-height,bottom};
   if(placed.every(other=>left>=other.right+4||position.right+4<=other.left||position.top>=other.bottom+4||bottom+4<=other.top))break;
  }
  placed.push(position);
  const transform=`translate(${Math.round(left+width/2)}px,${Math.round(bottom)}px) translate(-50%, -100%)`;
  if(item.transform!==transform){label.style.transform=transform;item.transform=transform;}
 }
 const n=projectedPoint(p(0,0,-5)),c=projectedPoint(p(0,0,0)),compass=host.querySelector('.map-compass svg');
 if(compass)compass.style.transform=`rotate(${Math.atan2(n.x-c.x,-(n.y-c.y))}rad)`;
 }
 cameraStamp=stamp;
 dirty=false;
 }
 function updateTourStatus(car){
  if(!tourStatus)return;
  const percent=Math.floor(progress*100),road=model.data.previewKind!=='POI_AREA';
  const next=road?model.visits[car.leg+1]:model.visits[car.stop+1];
  const current=model.visits[road?car.leg:car.stop];
  const text=progress>=1?`완료 · ${model.visits.at(-1).label} · 100%`:
   `${road?'구간 '+(car.leg+1)+'/'+(model.visits.length-1):'방문 '+(car.stop+1)+'/'+model.visits.length} · ${current?.label??''}${next?' → '+next.label:''} · ${percent}%${car.measured?'':' · 차량 고도 미확인'}`;
  if(text!==lastStatus){tourStatus.textContent=text;lastStatus=text;}
 }
 function resize(){
  if(gpu)renderer.setSize(host.clientWidth,host.clientHeight,false);
  if(model&&!loading){
   const ratio=dist/baseDist;
   baseDist=fitDistance();dist=baseDist*ratio;
   for(const item of labels){item.width=item.label.offsetWidth;item.height=item.label.offsetHeight;}
  }
  invalidate();
 }
 const resizeObserver=new ResizeObserver(resize);resizeObserver.observe(host);
 function setTourButton(){
  if(!tourButton)return;
  const action=model?.data.previewKind==='POI_AREA'?'경유지 둘러보기':'미리 달리기';
  const text=touring?'잠시 멈추기':progress>0&&progress<1?'이어서 보기':action;
  tourButton.classList.toggle('active',touring);
  tourButton.querySelector('use').setAttribute('href',touring?'#i-pause':'#i-play');
  tourButton.querySelector('.tour-label').textContent=text;
  tourButton.setAttribute('aria-label',text);
 }
 const lost=e=>{
  e.preventDefault();contextLost=true;stopFrames();setTourButton();
  onStatus({state:'error',id:course?.id,key,error:'WEBGL_CONTEXT_LOST'});
 };
 const restored=()=>{
  contextLost=false;
  if(model&&!loading){onStatus({state:'ready',id:course?.id,key,model,renderer:'webgl'});invalidate();}
 };
 if(gpu){canvas.addEventListener('webglcontextlost',lost);canvas.addEventListener('webglcontextrestored',restored);}
 const api={
  clear(){
   selectionVersion++;loader.invalidate();course=null;model=null;key=null;loading=false;progress=0;touring=false;
   stopFrames();disposeGroup();setTourButton();canvas.style.visibility='hidden';labelLayer.style.visibility='hidden';
   loadingEl.hidden=true;host.dataset.terrainCourse='';
  },
  async setRoute(r){
   const nextKey=terrainKey(r);
   if(key===nextKey&&(model||loading))return;
   const sameCourse=course?.id===r.id&&course.route?.points?.[0]?.latitude===r.route?.points?.[0]?.latitude&&course.route?.points?.[0]?.longitude===r.route?.points?.[0]?.longitude;
   const token=++selectionVersion;course=r;key=nextKey;loading=true;progress=0;touring=false;heading=null;
   stopFrames();disposeGroup();setTourButton();
   if(!sameCourse){az=.55;el=.84;dist=baseDist;follow=true;}
   loadingEl.hidden=false;loadingEl.textContent='코스 지형을 불러오는 중이에요';onStatus({state:'loading',id:r.id,key});
   try{
    const result=await loader.select(r.id,r);
    if(!result.current||token!==selectionVersion||disposed)return;
    model=makeTerrainModel(result.data);
    const ratio=dist/baseDist;
    baseDist=fitDistance();dist=baseDist*ratio;
    if(!await build(token)||token!==selectionVersion||disposed)return;
    loading=false;loadingEl.hidden=true;
    canvas.style.visibility=contextLost?'hidden':'visible';labelLayer.style.visibility=contextLost?'hidden':'visible';
    host.dataset.terrainCourse=r.id;host.dataset.terrainSource=model.data.elevationStatus==='UNAVAILABLE'?'unavailable':'dem';
    host.dataset.terrainRenderer=gpu?'webgl':'canvas';setTourButton();
    onStatus(contextLost?{state:'error',id:r.id,key,error:'WEBGL_CONTEXT_LOST'}:{state:'ready',id:r.id,key,model,renderer:gpu?'webgl':'canvas'});
    invalidate();
   }catch(e){
    if(token!==selectionVersion||disposed)return;
    loading=false;model=null;host.dataset.terrainCourse='';loadingEl.hidden=true;
    onStatus({state:'error',id:r.id,key,error:e.message});
   }
  },
  retry(){if(!course||contextLost)return;const r=course;loader.evict(r.id,r);retryTerrainData();key=null;return api.setRoute(r);},
  weather(s){
   sun.intensity=s.weather==='rainy'?1.7:s.weather==='cloudy'?2.3:3.1;
   host.style.backgroundColor=s.weather==='rainy'?'#202c27':s.weather==='cloudy'?'#1f2b23':'#1c291f';
   invalidate();
  },
  setEnabled(on){if(enabled===on)return;enabled=on;if(!on){api.pause();stopFrames();}else invalidate();},
  toggleTour(){
   if(!model||loading||!enabled||contextLost||!isInteractive())return;
   if(progress>=1){progress=0;heading=null;}
   touring=!touring;lastTick=null;
   setTourButton();invalidate();
  },
  pause(){touring=false;lastTick=null;setTourButton();invalidate();},
  reset(){
   progress=0;touring=false;lastTick=null;heading=null;az=.55;el=.84;dist=baseDist;follow=true;
   setTourButton();invalidate();
  },
  dispose(){
   releaseGestures();disposed=true;selectionVersion++;loader.invalidate();stopFrames();
   resizeObserver.disconnect();intersection.disconnect();document.removeEventListener('visibilitychange',onVisibility);
   canvas.removeEventListener('keydown',onKey);
   canvas.removeEventListener('webglcontextlost',lost);canvas.removeEventListener('webglcontextrestored',restored);
   disposeGroup();loadingEl.remove();renderer?.dispose();
  }
 };
 function interact(){follow=false;invalidate();}
 const releaseGestures=bindTerrainGestures(canvas,()=>isInteractive()&&!loading&&!contextLost,(dx,dy)=>{
  az-=dx*.006;el=Math.max(.38,Math.min(1.23,el+dy*.004));interact();
 },factor=>{dist=Math.max(baseDist*.38,Math.min(baseDist*1.5,dist*factor));interact();});
 function onKey(e){
  if(!isInteractive()||loading||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','+','-'].includes(e.key))return;
  e.preventDefault();
  if(e.key==='ArrowLeft')az-=.16;
  if(e.key==='ArrowRight')az+=.16;
  if(e.key==='ArrowUp')el=Math.min(1.23,el+.08);
  if(e.key==='ArrowDown')el=Math.max(.38,el-.08);
  if(e.key==='+')dist=Math.max(baseDist*.38,dist-3);
  if(e.key==='-')dist=Math.min(baseDist*1.5,dist+3);
  interact();
 }
 canvas.addEventListener('keydown',onKey);
 const intersection=new IntersectionObserver(entries=>{visible=entries[0].isIntersecting;if(visible)invalidate();else stopFrames();},{threshold:.01});
 intersection.observe(host);
 function onVisibility(){if(document.hidden)stopFrames();else invalidate();}
 document.addEventListener('visibilitychange',onVisibility);
 function canDraw(){return !disposed&&visible&&enabled&&!document.hidden&&!loading&&model&&!contextLost;}
 function stopFrames(){if(animationFrame)cancelAnimationFrame(animationFrame);animationFrame=0;lastTick=null;}
 function invalidate(){dirty=true;if(!animationFrame&&canDraw())animationFrame=requestAnimationFrame(frame);}
 function frame(now){
  animationFrame=0;
  if(!canDraw())return;
  if(!touring||now-lastDraw>=65){
   frameDelta=lastTick===null?0:(now-lastTick)/1000;lastTick=now;
   if(touring){
    const duration=model.data.previewKind==='POI_AREA'?model.visits.length*2.2:Math.min(36,Math.max(12,model.data.road.distanceMeters/4200));
    progress=Math.min(1,progress+frameDelta/duration);
    if(progress>=1){touring=false;setTourButton();}
    dirty=true;
   }
   if(dirty){render();lastDraw=now;}
  }
  if(touring)animationFrame=requestAnimationFrame(frame);
 }
 resize();document.querySelector('#sceneLoading')?.remove();return api;
}
