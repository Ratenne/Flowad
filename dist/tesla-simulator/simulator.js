const el=id=>document.getElementById(id);
const base=new URL('../api/tesla-simulator/',location.href);
const fixtures={
 FlowadFixturePalace:{name:'경복궁',lat:37.5796,lon:126.9770},
 FlowadFixtureCityHall:{name:'서울시청',lat:37.5665,lon:126.9780},
 FlowadFixtureNamsan:{name:'남산',lat:37.5512,lon:126.9882},
 FlowadFixtureYeouido:{name:'여의도공원',lat:37.5266,lon:126.9245},
};
const stages={
 worker:'Worker 요청 수신',vehicle:'차량 연결 상태',capability:'Capability 검증',proxy:'Proxy HMAC 및 명령 전송',
 session:'VCP Session Handshake',protobuf:'Protobuf WAYPOINTS 디코딩',receive:'가상 차량 수신',
 signature:'차량 HMAC 검증',navigation:'가상 내비게이션 상태 갱신',response:'최종 응답'
};
const names={custom:'Flowad Custom Go','tesla-http':'Tesla HTTP Reference',maps2tesla:'Maps2Tesla Python'};
const errors={
 SIMULATOR_NOT_CONFIGURED:'시뮬레이터 서버와 연결 설정이 필요합니다.',
 ACCESS_DENIED:'테스트 접근 코드가 일치하지 않습니다.',NOT_CONNECTED:'가상 차량을 다시 연결해 주세요.',
 REAUTH_REQUIRED:'가상 인증이 만료되었습니다. 접근 코드로 다시 연결해 주세요.',
 UNSUPPORTED_INPUT:'선택한 프록시 또는 전송 방식에서 지원하는 입력 형식을 확인하세요. Raw 문자열은 한 항목으로 입력하세요.',
 UNSUPPORTED:'이 전송 구현이 현재 구성에 연결되어 있지 않습니다.',
 COMMAND_RESULT_UNKNOWN:'응답을 받지 못했습니다. 차량 상태에서 반영 여부를 확인하세요.',
 COMMAND_TIMEOUT:'전송 시간이 초과되었습니다. 차량 상태에서 반영 여부를 확인하세요.',
 SESSION_BUSY:'이전 요청이 처리 중입니다. 잠시 후 결과를 다시 확인하세요.',
};
const model={status:null,vehicle:null,points:[
 {kind:'place',value:'FlowadFixturePalace'},{kind:'place',value:'FlowadFixtureNamsan'}
],lastInput:null,pending:null,output:null,busy:false};

async function api(path,body){
 const response=await fetch(new URL(path,base),body===undefined?{cache:'no-store'}:{
  method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'
 });
 const data=await response.json();
 if(!response.ok)throw new Error(data.error??'SIMULATOR_UPSTREAM_FAILED');
 return data;
}
function message(error,target='status'){el(target).textContent=errors[error]??error;}
function updateSdk(){
 const key=el('implementation').value;
 el('active-proxy').textContent=names[key];
 const python=key==='maps2tesla';
 el('python-profile-field').hidden=!python;
 const version=python?model.status.pythonProfiles[el('python-profile').value]:model.status.sdkCommit;
 el('sdk').textContent=python?version:version.slice(0,12);
 el('sdk').title=version;
}
function presentVehicle(vehicle,controls=false){
 if(vehicle.vin!==el('vehicle').value)return;
 model.vehicle=vehicle;
 el('vehicle-name').textContent=vehicle.name;
 el('connection').textContent={online:'Online',offline:'Offline',asleep:'Asleep'}[vehicle.state];
 el('charge-level').textContent=vehicle.battery+'% · '+(vehicle.charging?'충전 중':'충전 대기');
 el('map-position').textContent=vehicle.latitude.toFixed(5)+', '+vehicle.longitude.toFixed(5);
 el('total-commands').textContent='수락한 명령 '+vehicle.commandCount+'건';
 el('visit-order').replaceChildren(...vehicle.waypoints.map((waypoint,index)=>{
  const item=document.createElement('li');
  item.textContent=(fixtures[waypoint.replace(/^refId:/,'')]?.name??waypoint)+(index===vehicle.waypoints.length-1?' · 최종 목적지':'');
  return item;
 }));
 if(controls){
  const fields=el('controls').elements;
  for(const key of ['state','battery','rangeKm','latitude','longitude','scenario'])fields[key].value=vehicle[key];
  for(const key of ['paired','charging'])fields[key].checked=vehicle[key];
 }
 drawMap();
}
function drawMap(){
 if(!model.vehicle||el('cockpit').hidden)return;
 const canvas=el('map'),view=canvas.getBoundingClientRect(),dpr=Math.min(devicePixelRatio,2);
 if(!view.width||!view.height)return;
 canvas.width=Math.round(view.width*dpr);
 canvas.height=Math.round(view.height*dpr);
 const ctx=canvas.getContext('2d');
 ctx.scale(dpr,dpr);
 const {width,height}=view;
 const vehicle=model.vehicle;
 const items=[{lat:vehicle.latitude,lon:vehicle.longitude,index:0}];
 vehicle.waypoints.forEach((waypoint,index)=>{
  const fixture=fixtures[waypoint.replace(/^refId:/,'')];
  if(fixture)items.push({...fixture,index:index+1});
  else if(/^[-+]?\d*\.?\d+,[-+]?\d*\.?\d+$/.test(waypoint)){
   const [lat,lon]=waypoint.split(',').map(Number);
   items.push({lat,lon,index:index+1});
  }
 });
 const latitudes=items.map(p=>p.lat),longitudes=items.map(p=>p.lon);
 const minLat=Math.min(...latitudes),minLon=Math.min(...longitudes);
 const rangeLat=Math.max(...latitudes)-minLat,rangeLon=Math.max(...longitudes)-minLon;
 const scale=Math.min((width-100)/Math.max(rangeLon,.035),(height-94)/Math.max(rangeLat,.035));
 const project=(lat,lon)=>[width/2+(lon-minLon-rangeLon/2)*scale,height/2-(lat-minLat-rangeLat/2)*scale];
 ctx.clearRect(0,0,width,height);
 ctx.strokeStyle='#31483f';
 ctx.lineWidth=1;
 for(let x=24;x<width;x+=38){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,height);ctx.stroke();}
 for(let y=24;y<height;y+=38){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(width,y);ctx.stroke();}
 const mapped=items.map(point=>({...point,xy:project(point.lat,point.lon)}));
 ctx.lineWidth=3;
 ctx.strokeStyle='#c5e3a0';
 ctx.setLineDash([5,6]);
 for(let i=1;i<mapped.length;i++){
  if(mapped[i].index!==mapped[i-1].index+1)continue;
  ctx.beginPath();ctx.moveTo(...mapped[i-1].xy);ctx.lineTo(...mapped[i].xy);ctx.stroke();
 }
 ctx.setLineDash([]);
 for(const item of mapped){
  const [x,y]=item.xy;
  ctx.beginPath();ctx.arc(x,y,13,0,Math.PI*2);ctx.fillStyle=item.index?'#def2b2':'#91cbd2';ctx.fill();
  ctx.fillStyle='#12201a';ctx.font='bold 12px system-ui';ctx.textAlign='center';ctx.textBaseline='middle';
  ctx.fillText(item.index?String(item.index):'V',x,y);
  if(item.name){
   ctx.fillStyle='#e8f1e1';ctx.textBaseline='top';ctx.fillText(item.name,x,y+18);
  }
 }
 ctx.fillStyle='#b0c1b4';ctx.font='12px system-ui';ctx.textAlign='left';ctx.textBaseline='alphabetic';
 ctx.fillText('V  차량 위치',14,22);
 if(mapped.length!==vehicle.waypoints.length+1)ctx.fillText('좌표가 없는 Place ID는 방문 순서에 표시됩니다.',14,height-14);
}
new ResizeObserver(drawMap).observe(el('map'));

function option(value,label){
 const item=document.createElement('option');item.value=value;item.textContent=label;return item;
}
function action(label,aria,fn,disabled=false){
 const button=document.createElement('button');
 button.type='button';button.textContent=label;button.setAttribute('aria-label',aria);button.disabled=disabled;
 button.addEventListener('click',fn);
 return button;
}
function changePoint(index,offset){
 if(offset===0)model.points.splice(index,1);
 else {
  const neighbor=index+offset;
  [model.points[index],model.points[neighbor]]=[model.points[neighbor],model.points[index]];
 }
 renderPoints();
 el('points').children[Math.min(model.points.length-1,Math.max(0,index+offset))]?.querySelector('select')?.focus();
}
function renderPoints(){
 const kinds={place:'Google Place ID',coordinates:'위도 · 경도',address:'도로명주소',raw:'Raw 문자열'};
 el('points').replaceChildren(...model.points.map((point,index)=>{
  const li=document.createElement('li');li.className='point-row';
  const row=document.createElement('div'),kind=document.createElement('label'),value=document.createElement('label');
  const select=document.createElement('select'),input=document.createElement('input');
  select.replaceChildren(...Object.entries(kinds).map(([key,label])=>option(key,label)));
  select.value=point.kind;
  select.addEventListener('change',()=>{point.kind=select.value;});
  input.value=point.value;input.required=true;input.maxLength=4096;input.placeholder='예: FlowadFixtureCityHall';
  input.addEventListener('input',()=>{point.value=input.value;});
  kind.append('입력 형식',select);value.append('경유지 값',input);
  const controls=document.createElement('div');controls.className='row-actions';
  controls.append(action('↑','위로 이동',()=>changePoint(index,-1),index===0),
   action('↓','아래로 이동',()=>changePoint(index,1),index===model.points.length-1),
   action('삭제','경유지 삭제',()=>changePoint(index,0),model.points.length===1));
  row.append(kind,value,controls);li.append(row);return li;
 }));
 el('add-point').disabled=model.points.length>=16;
}
function showResult(value){
 model.output=value;
 el('output').textContent=value?JSON.stringify(value,null,2):'';
 const run=value?.run??value?.runs?.at(-1);
 el('comparison').hidden=!value?.runs;
 el('comparison-results').replaceChildren(...(value?.runs??[]).map(item=>{
  const trace=item.vehicle?.trace,cells=[names[item.implementation],item.status,trace?.handshakes??'—',
   trace?.hmacVerified?'성공':trace?.attempts?'실패':'—',trace?.attempts??'—',
   item.stages?.response?.elapsedMs==null?'—':item.stages.response.elapsedMs+' ms'];
  const row=document.createElement('tr');
  for(const content of cells){const cell=document.createElement('td');cell.textContent=content;row.append(cell);}
  return row;
 }));
 el('stages').replaceChildren(...Object.entries(stages).map(([id,label])=>{
  const li=document.createElement('li'),name=document.createElement('span'),status=document.createElement('strong');
  const step=run?.stages?.[id];
  name.textContent=label;
  status.dataset.outcome=step?.status??'idle';
  status.textContent=(step?step.status==='ok'?'성공':'실패':'미실행')+(step?.elapsedMs!=null?' · '+Number(step.elapsedMs.toFixed(2))+' ms':'');
  li.append(name,status);return li;
 }));
}
function input(){
 return {vin:el('vehicle').value,implementation:el('implementation').value,points:structuredClone(model.points),
  transport:el('transport').value,...(el('implementation').value==='maps2tesla'?{pythonProfile:el('python-profile').value}:{}),proxyFault:el('proxy-fault').value};
}
async function renderHistory(){
 const {history}=await api('history');
 el('history').replaceChildren(...history.map(run=>{
  const li=document.createElement('li');
  li.append(action(new Date(run.createdAt).toLocaleTimeString('ko-KR')+' · '+names[run.implementation]+' · '+run.status,
   '전송 결과 열기',()=>showResult({run})));
  return li;
 }));
}
async function readVehicle(controls=false){
 const {vehicle}=await api('vehicle?vin='+encodeURIComponent(el('vehicle').value));
 presentVehicle(vehicle,controls);
}
async function loadCockpit(){
 const {response}=await api('vehicles');
 el('vehicle').replaceChildren(...response.map(vehicle=>option(vehicle.vin,vehicle.display_name)));
 el('connect').hidden=true;
 el('cockpit').hidden=false;
 el('telemetry').hidden=false;
 updateSdk();
 await readVehicle(true);
 await renderHistory();
 message('가상 차량이 연결되었습니다.');
}
async function guarded(fn,target='run-status'){
 if(model.busy)return;
 model.busy=true;
 const buttons=[...document.querySelectorAll('button')];
 const locked=buttons.filter(button=>!button.disabled);
 for(const button of locked)button.disabled=true;
 try{await fn();}
 catch(error){
  message(error.message,target);
  if(['NOT_CONNECTED','REAUTH_REQUIRED'].includes(error.message)){el('connect').hidden=false;el('cockpit').hidden=true;message(error.message);}
 }finally{
  for(const button of locked)button.disabled=false;
  el('repeat').disabled=!model.lastInput;
  el('add-point').disabled=model.points.length>=16;
  model.busy=false;
 }
}
async function send(body,newRequest=false){
 const fingerprint=JSON.stringify(body);
 if(newRequest||model.pending?.fingerprint!==fingerprint)model.pending={fingerprint,id:crypto.randomUUID()};
 const {run,reused}=await api('send',{...body,requestId:model.pending.id});
 if(run.status!=='PENDING')model.pending=null;
 model.lastInput=body;
 if(run.vehicle)presentVehicle(run.vehicle);
 message(run.status==='ACCEPTED'?'가상 차량이 명령을 수락했습니다.':run.status,'run-status');
 return {run,reused};
}
el('connect').addEventListener('submit',event=>{
 event.preventDefault();
 void guarded(async()=>{
  const code=el('access').value;
  el('access').value='';
  await api('connect',{code});
  await loadCockpit();
 },'status');
});
el('vehicle').addEventListener('change',()=>void guarded(()=>readVehicle(true)));
el('implementation').addEventListener('change',updateSdk);
el('python-profile').addEventListener('change',updateSdk);
el('read').addEventListener('click',()=>void guarded(()=>readVehicle(true)));
el('controls').addEventListener('submit',event=>{
 event.preventDefault();
 void guarded(async()=>{
  const data=new FormData(event.currentTarget);
  const settings={vin:el('vehicle').value,state:data.get('state'),scenario:data.get('scenario')};
  for(const key of ['battery','rangeKm','latitude','longitude'])settings[key]=Number(data.get(key));
  for(const key of ['paired','charging'])settings[key]=data.has(key);
  const {vehicle}=await api('controls',settings);
  presentVehicle(vehicle);
  message('차량 설정을 적용했습니다.','run-status');
 });
});
el('add-point').addEventListener('click',()=>{
 if(model.points.length<16){model.points.push({kind:'place',value:''});renderPoints();el('points').lastElementChild.querySelector('input').focus();}
});
el('preview').addEventListener('click',()=>void guarded(async()=>{
 if(!el('test-form').reportValidity())return;
 showResult(await api('preview',input()));
 message('Dry Run을 완료했습니다.','run-status');
}));
el('test-form').addEventListener('submit',event=>{
 event.preventDefault();
 void guarded(async()=>{showResult(await send(input()));await renderHistory();});
});
el('repeat').addEventListener('click',()=>void guarded(async()=>{
 showResult(await send(model.lastInput,true));
 await renderHistory();
}));
el('compare').addEventListener('click',()=>void guarded(async()=>{
 if(!el('test-form').reportValidity())return;
 const {pythonProfile,...common}=input(),runs=[];
 for(const implementation of Object.keys(names)){
  if(!model.status.implementations[implementation]){runs.push({implementation,status:'UNSUPPORTED'});continue;}
  try{runs.push((await send({...common,implementation,transport:'signed',...(implementation==='maps2tesla'?{pythonProfile:pythonProfile??el('python-profile').value}:{})},true)).run);}
  catch(error){runs.push({implementation,status:error.message});}
 }
 showResult({runs});
 message(runs.map(run=>names[run.implementation]+' · '+run.status).join(' / '),'run-status');
 await renderHistory();
}));
el('reset').addEventListener('click',()=>void guarded(async()=>{
 const {vehicle}=await api('controls',{vin:el('vehicle').value,reset:true});
 model.pending=null;model.lastInput=null;
 presentVehicle(vehicle,true);showResult(null);
 await renderHistory();
 message('가상 내비게이션과 전송 이력을 초기화했습니다.','run-status');
}));
el('copy').addEventListener('click',()=>void guarded(async()=>{
 if(!model.output)return;
 await navigator.clipboard.writeText(el('output').textContent);
 message('결과 JSON을 복사했습니다.','run-status');
}));
renderPoints();
showResult(null);
try{
 model.status=await api('status');
 for(const item of el('implementation').options)item.disabled=!model.status.implementations[item.value];
 if(model.status.connected)await loadCockpit();
 else{el('connect').hidden=false;message('테스트 접근 코드를 입력해 주세요.');}
}catch(error){
 message(error.message);
 if(['NOT_CONNECTED','REAUTH_REQUIRED'].includes(error.message))el('connect').hidden=false;
}
