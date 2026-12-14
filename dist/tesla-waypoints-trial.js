import {signedWaypointMessages} from './tesla-multi.js';
import {startTeslaLogin} from './tesla-login.js';

const $=id=>document.getElementById(id);
const isTrial=/\/tesla-waypoints-trial(?:\.html)?$/.test(location.pathname);
const apiSurface=isTrial?'navigation/waypoints-trial/':'navigation/waypoints/';
const actions={
 AUTO_GUIDANCE:'전체 경유지가 등록되고 길 안내 자동 시작', START_REQUIRED:'전체 경유지 표시 후 시작 버튼 필요',
 REGISTRATION_REQUIRED:'전체 경유지 표시 후 등록 확인 필요', PARTIAL_WAYPOINTS:'일부 경유지만 표시',
 FINAL_ONLY:'마지막 목적지만 표시', PLACE_ONLY:'장소 정보만 표시', ROUTE_REPLACED:'기존 경로 대체',
 STOPS_ADDED:'기존 경로에 경유지 추가', NO_CHANGE:'차량 화면 변화 없음', OTHER_ERROR:'기타 오류',
 ...(isTrial?{RECENT_DESTINATION:'최근 목적지에 표시',SUGGESTED_ROUTE:'제안된 경로에 표시',
  FULL_NATIVE_ROUTE:'순정 내비에 전체 경로 등록',WRONG_ORDER:'경유지 순서 불일치',URL_ONLY:'URL만 표시',
  BROWSER_ONLY:'차량 브라우저 열림',UNKNOWN_PLACE:'알 수 없는 장소 표시',POPUP_REPLACED:'이전 팝업 덮어쓰기'}:{})
};
const statuses={NOT_SENT:'명령 미전송',ACCEPTED:'명령 수락',REJECTED:'명령 거절',RESULT_UNKNOWN:'명령 결과 불명확',API_ERROR:'API 또는 네트워크 오류'};
const errors={
 WAYPOINTS_DISABLED:'현재 환경에서 Tesla 경유지 전송을 사용할 수 없습니다.',
 WAYPOINTS_TRIAL_DISABLED:'이 환경에서 WAYPOINTS 시험이 꺼져 있습니다.',
 WAYPOINTS_TRIAL_ACCESS_DENIED:'접근 코드를 확인하세요.',
 WAYPOINTS_TRIAL_RESET_REQUIRED:'이전 결과를 확인한 뒤 새 전송을 준비하세요.',
 WAYPOINTS_TRIAL_REVIEW_REQUIRED:'차량 화면 결과를 확인한 뒤 초기화하세요.',
 WAYPOINTS_TRIAL_APPROVAL_REQUIRED:'표시된 요청으로 다시 Dry Run을 실행하세요.',
 WAYPOINTS_SERIALIZATION_FAILED:'WAYPOINTS 요청 JSON 생성에 실패했습니다.',
 MULTI_STOP_SEND_DISABLED:'이 환경은 Dry Run만 허용합니다.',
 WAYPOINTS_MATRIX_SEND_DISABLED:'비교 매트릭스는 Dry Run만 허용합니다.',
 PROXY_PREVIEW_FAILED:'프록시에서 Action 직렬화를 확인하지 못했습니다.',
 PLACE_NAMES_REQUIRED:'장소명 상세 조회를 완료하세요.',
 MAP_URL_TOO_LONG:'Google Maps 경로 링크 길이 제한을 초과했습니다.',
 GOOGLE_PLACE_NOT_FOUND:'Google에서 해당 Place ID를 찾을 수 없습니다.',
 GOOGLE_PLACE_NOT_USABLE:'요청한 ID와 일치하는 사용 가능한 장소 정보를 받지 못했습니다.',
 GOOGLE_PLACE_IDS_REQUIRED:'장소별 Place ID 검증을 완료하세요.',
 ROAD_ACCESS_UNAVAILABLE:'OSRM 서비스 응답 실패 · 차량 접근성 미확인',
 ROAD_ACCESS_NO_SEGMENT:'100m 이내에 연결 가능한 차량 도로 없음',
 ROAD_ACCESS_SNAP_TOO_FAR:'차량 도로 스냅 거리 100m 초과',
 ROAD_ACCESS_CONNECTION_UNCONFIRMED:'선택한 장소 사이에 연결 가능한 차량 경로 미확인',
 OSRM_NEAREST_UNSUPPORTED:'OSRM nearest 미지원',
 OSRM_ROUTE_UNSUPPORTED:'OSRM route도 지원되지 않아 차량 접근성 미확인',
 OSRM_INVALID_ROAD_RESPONSE:'OSRM 응답 형식 오류 · 차량 접근성 미확인',
 ROAD_PROVIDER_RATE_LIMIT:'OSRM 요청 한도 초과 · 차량 접근성 미확인',
 OSRM_ROUTE_DRIVING_ROAD_WITHIN_100M:'OSRM route 대체 검증 성공',
 NOT_VERIFIED:'차량 접근성 미확인',
 DRY_RUN_REQUIRED:'장소 또는 도로 검증 결과가 바뀌었습니다. Dry Run을 다시 실행하세요.',
 ROAD_ROUTE_REQUIRED:'OSRM 차량 도로 서버 설정이 필요합니다.',
 OSRM_DRIVING_ROAD_WITHIN_100M:'OSRM 차량 도로 확인',
 DUPLICATE_OR_UNCONFIRMED_COMMAND:'이미 전송한 시험 또는 결과 확인이 필요한 내비 명령이 있습니다.',
 COMMAND_PROTOCOL_REQUIRED:'Tesla 차량 명령 서명과 가상 키가 필요합니다.',
 VCP_REQUIREMENT_UNKNOWN:'차량의 VCP 필요 여부를 확인하지 못해 REST GPS 전송을 잠갔습니다.',
 UNSUPPORTED_COMMAND:'현재 Tesla 전송 경로에서 이 명령을 지원하지 않습니다.',
 COMMAND_TIMEOUT:'Tesla 응답 시간 초과. 차량 화면을 확인하세요.',
 COMMAND_RESULT_UNKNOWN:'Tesla 응답으로 수락 여부를 확인하지 못했습니다. 차량 화면을 확인하세요.',
 COMMAND_REJECTED:'Tesla API가 명령을 거절했습니다.',
 OFFLINE_OR_ASLEEP:'차량이 오프라인 또는 절전 상태입니다.',
 PLAN_EXPIRED:'시험이 만료되었거나 선택 차량이 변경됐습니다. 상태를 갱신하세요.',
 INVALID_REQUEST:'입력 형식, 장소 개수 또는 조작 횟수를 확인하세요.',
 SESSION_BUSY:'다른 요청을 처리 중입니다. 상태를 갱신하세요.'
};
const message=code=>errors[code]||signedWaypointMessages[code]||code;
const element=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
const coords=p=>p.latitude.toFixed(6)+', '+p.longitude.toFixed(6);
let csrf='',accessCode='',busy=false,plan=null,preview=null,draft=[],saved=[],needsRefresh=false;
let extended=false;
let implementations={custom:true};
const selectedCase=()=>isTrial?$('vcpCase').value:'';
const matrixCounts={'T-01':1,'T-02A':2,'T-02B':2,'T-02C':3,'T-02D':3,'T-03A':2,'T-03B':1,
 'T-04A':2,'T-04B':2,'T-04C':2,'T-04D':2,'T-05B':3,'T-05C':3,'T-05D':3,'T-06C':1,'T-06D':1,'T-06E':1};
const selectedMatrix=()=>Object.hasOwn(matrixCounts,selectedCase())?selectedCase():'';
const casePlaceIds=()=>selectedCase()==='CASE_3_COORDINATE_REFID'?[]:
 [$('vcpStation').value.trim(),...(selectedCase()==='CASE_2_WITH_TRIP_PLAN'?[$('vcpAirport').value.trim()]:[])];
const directFormat=()=>extended?$('waypointFormat').value:'place';
function extendedInput(){
 if(!extended)return {};
 const implementation=$('waypointProxy').value;
 return {implementation,...(implementation==='maps2tesla'?{pythonProfile:$('waypointSdk').value}:{})};
}
function directPoints(){
 const kind=directFormat(),value=$('waypointDirect').value;
 return kind==='raw'?[{kind,value}]:value.split(/\r?\n/).map(value=>value.trim()).filter(Boolean).map(value=>({kind,value}));
}
const searches=new Map();
const placeDetails=new Map();
function withDetails(place){
 if(place.name)placeDetails.set(place.id,{name:place.name,address:place.address,types:place.types});
 return {...placeDetails.get(place.id),...place};
}

async function api(path,data,signal){
 const response=await fetch('./api/tesla/'+path,{
  method:'POST',headers:{'X-CSRF-Token':csrf,...(data?{'Content-Type':'application/json'}:{})},
  body:data?JSON.stringify(data):undefined,cache:'no-store',signal
 });
 if(!response.ok){
  const error=await response.json().catch(()=>null);
  throw Error(error?.error||'REQUEST_FAILED');
 }
 return response.status===204?null:response.json();
}
const waypointApi=(action,data={})=>api(apiSurface+action,isTrial?{...data,accessCode}:data);
const status=text=>{$('status').textContent=text;};
function invalidate(){
 preview=null;
 $('consent').checked=false;
 $('vcpVerifiedPlaces').textContent='';
}
function consentAvailable(){
 return !needsRefresh&&preview?.canSend&&preview.expiresAt>Date.now()/1000;
}
function canSend(){
 return !busy&&consentAvailable()&&$('consent').checked;
}
function render(){
 const locked=needsRefresh||!!(plan&&(plan.apiStatus!=='NOT_SENT'||plan.pending||plan.observation));
 const children=draft.map((p,index)=>{
  const item=element('li',''),name=element('strong',p.name||p.id);
  item.append(name,element('p',p.id));
  if(p.location){
   item.append(element('p',[p.address||'주소 미제공',p.types?.join(', ')||'유형 미제공',coords(p.location)].join(' · ')));
   const detail=['Place ID 검증 성공','도로 참고 정보',message(p.roadAccess)];
   if(p.nearestUnsupported&&p.roadAccess!=='OSRM_NEAREST_UNSUPPORTED')detail.push('OSRM nearest 미지원');
   if(p.access)detail.push(coords(p.access.location)+' · '+p.access.meters.toFixed(1)+'m');
   item.append(element('p',detail.join(' · ')));
   const link=element('a','Google Maps에서 장소 확인');
   link.href='https://www.google.com/maps/search/?'+new URLSearchParams({api:'1',query:p.name||coords(p.location),query_place_id:p.id});
   link.target='_blank';link.rel='noopener noreferrer';item.append(link);
  }
  const controls=[['up','위로',index===0],['down','아래로',index===draft.length-1],['remove','삭제',false]];
  if(p.location&&!p.name)controls.push(['details','Google 장소 정보 조회',false]);
  for(const [action,label,limit] of controls){
   const button=element('button',label);button.type='button';button.dataset.action=action;button.dataset.index=index;
   button.setAttribute('aria-label',(p.name||p.id)+' '+label);
   button.disabled=busy||locked||limit;item.append(button);
  }
  return item;
 });
 $('places').replaceChildren(...children);
 $('saved').replaceChildren(...saved.filter(p=>!draft.some(d=>d.id===p.id)).map(p=>new Option(p.name||p.id,p.id)));
 $('reuse').hidden=!$('saved').options.length;
 for(const id of ['verify','search','reuse'])for(const control of $(id).elements)control.disabled=busy||locked;
 for(const list of ['searchResults','courseSearchButtons'])for(const button of $(list).querySelectorAll('button'))button.disabled=busy||locked;
 const testCase=selectedMatrix(),vcpCase=testCase?'':selectedCase();
 const kind=directFormat(),direct=!testCase&&kind!=='place';
 $('vcpCase').disabled=busy||locked;
 $('vcpStation').disabled=$('vcpAirport').disabled=busy||locked;
 $('vcpPlaceFields').hidden=!vcpCase||vcpCase==='CASE_3_COORDINATE_REFID';
 $('vcpAirportLabel').hidden=vcpCase!=='CASE_2_WITH_TRIP_PLAN';
 $('verifiedPlaceSection').hidden=!!vcpCase||direct;
 $('matrixHint').hidden=$('matrixDefaults').hidden=!testCase;
 $('matrixHint').textContent=testCase?'검증한 장소 '+matrixCounts[testCase]+'개를 방문 순서대로 선택하세요. '+
  (testCase==='T-06C'?'VCP가 필요하지 않다고 확인된 차량에서만 REST 전송을 허용합니다.':
   testCase==='T-06D'||testCase==='T-06E'?'목적지 한 곳의 좌표를 VCP로 서명해 보냅니다.':
   testCase.startsWith('T-05')?'앞의 두 장소는 경유지, 마지막 장소는 목적지입니다. 링크에는 출발지를 지정하지 않습니다.':
   '마지막 장소를 최종 목적지로 전달하며 차량 화면에서 실제 결과를 확인합니다.'):'';
 for(const button of $('matrixDefaults').querySelectorAll('button'))button.disabled=busy||locked;
 $('extendedWaypoints').hidden=!extended||!!testCase;
 if(extended){
  const python=$('waypointProxy').value==='maps2tesla';
  $('waypointSdkLabel').hidden=!python;
  $('waypointFormatLabel').hidden=!!vcpCase;
  $('waypointDirectLabel').hidden=$('waypointDirectHint').hidden=!!vcpCase||!direct;
  for(const option of $('waypointProxy').options)option.disabled=!implementations[option.value]||!!vcpCase&&option.value==='tesla-http';
  $('waypointDirectHint').textContent={coordinates:'경유지마다 위도,경도를 한 줄에 입력하세요.',address:'경유지 주소를 한 줄에 하나씩 입력하세요.',raw:'전송할 WAYPOINTS 문자열을 입력하세요.'}[kind]??'';
  for(const option of $('waypointFormat').options)option.disabled=python&&option.value!=='place';
  for(const id of ['waypointProxy','waypointSdk','waypointFormat','waypointDirect'])$(id).disabled=busy||locked;
 }
 $('dry').disabled=busy||locked||(testCase?draft.length!==matrixCounts[testCase]:vcpCase?casePlaceIds().some(id=>!id):direct?!directPoints().some(point=>point.value.trim()):draft.length<2);
 $('roadCheck').disabled=busy||locked||draft.length<2;
 $('send').disabled=!canSend();
 $('send').textContent=preview?.command==='navigation_gps_request'?'실제 차량으로 GPS 목적지 전송':
  preview?.transport==='FLEET_REST'?'실제 차량으로 지도 링크 공유':'실제 차량으로 WAYPOINTS 전송';
 $('consentLabel').hidden=!consentAvailable();
 $('consent').disabled=busy;
 $('wire').hidden=!preview?.dryRun;
 $('wire').textContent=preview?.dryRun?JSON.stringify(preview.testCase?
  {method:'POST',command:preview.command,body:preview.dryRun.body,unsignedAction:preview.dryRun.unsignedAction}:preview.dryRun.body,null,2):'';
 $('summary').textContent=preview?[
  preview.vehicleName,preview.command,preview.implementation,preview.pythonProfile,
  preview.vcpCase||preview.testCase,preview.placeLabels?.join(' → '),
  preview.testCase?'펌웨어 '+(preview.firmwareVersion??'미확인')+' · VCP '+(preview.vehicleCommandProtocolRequired===true?'필요':
   preview.vehicleCommandProtocolRequired===false?'필수 아님':'요건 미확인'):'',
  preview.dryRun?.body?.format?`좌표 또는 문자열 입력 · API 명령 예정 ${preview.dryRun?.plannedCommandCount??0}회`:`경유지 ${preview.placeCount}개 · Place ID 검증 ${preview.verifiedCount}/${preview.placeCount} · API 명령 예정 ${preview.dryRun?.plannedCommandCount??0}회`,
  preview.transport==='SIGNED_WAYPOINTS_PROXY'?['WAYPOINTS 서명 프록시',preview.proxyBuild,preview.proxySupport==='SUPPORTED'?'지원 확인':null].filter(Boolean).join(' · '):'',
  preview.transport==='SIGNED_GPS_PROXY'?['GPS 서명 프록시',preview.proxyBuild,preview.proxySupport==='SUPPORTED'?'지원 확인':null].filter(Boolean).join(' · '):'',
  preview.transport==='FLEET_REST'?(preview.command==='navigation_gps_request'?'Fleet REST · GPS 본문 미리보기':'Fleet REST · URL 본문 미리보기'):'',
  preview.canSend&&consentAvailable()?'승인 후 전송 가능':(preview.blockers?.map(message).join(' / ')||message('PLAN_EXPIRED'))
 ].filter(Boolean).join(' · '):'장소를 검증한 뒤 Dry Run을 실행하세요.';
 $('record').hidden=!plan&&!preview;
 $('observation').hidden=!plan||!!plan.testCase&&!plan.attemptedCommands;
 $('matrixOrder').hidden=!plan?.testCase;
 $('download').hidden=!plan?.testCase;
 $('scenarioLabel').hidden=!isTrial||!!(plan?.vcpCase||plan?.testCase);
 $('vcpObservationHint').hidden=!plan?.vcpCase;
 $('reviewLabel').hidden=!plan?.pending;
 $('reset').disabled=busy||needsRefresh;
 const result=plan??preview;
 $('apiResult').textContent=result?[statuses[result.apiStatus],`차량 명령 호출 ${result.attemptedCommands}회`,
  result.diagnostics?.httpStatus?((result.diagnostics.signedCommandAttempted===false?'VCP 세션':'Tesla 명령')+' HTTP '+result.diagnostics.httpStatus):'',
  result.diagnostics?.vcpDiagnostics?`VCP 세션 ${result.diagnostics.vcpDiagnostics.sessionRequests}회 · 서명 명령 ${result.diagnostics.vcpDiagnostics.signedActions}회 · 응답 ${result.diagnostics.vcpDiagnostics.responseBytes} B`:'',
  result.finalStatus,result.error?message(result.error):'',result.observation?'차량 화면 결과 기록됨 (USER_REPORTED)':'차량 화면 결과 미확인'
 ].filter(Boolean).join(' · '):'';
 if($('vcpTrace')){
  $('vcpTrace').hidden=!result?.diagnostics?.vcpDiagnostics;
  $('vcpTraceValue').textContent=result?.diagnostics?.vcpDiagnostics?JSON.stringify(result.diagnostics.vcpDiagnostics,null,2):'';
 }
 for(const control of $('observation').elements)control.disabled=busy||needsRefresh;
}
async function refreshConnection(){
 const r=await fetch('./api/tesla/status',{cache:'no-store'});
 if(!r.ok)throw Error('STATUS_UNAVAILABLE');
 const d=await r.json();csrf=d.csrf;
 if(isTrial?!d.waypointsTrialAvailable:!d.waypointsAvailable){
  status(message(isTrial?'WAYPOINTS_TRIAL_DISABLED':'WAYPOINTS_DISABLED'));return;
 }
 const connected=d.connection==='CONNECTED';
 $('connection').hidden=false;
 $('authorize').hidden=connected&&d.commandsGranted;
 $('list').hidden=!connected;
 const ready=d.commandsGranted&&d.selectedVehicle;
 $('unlock').hidden=!isTrial||!ready;
 $('refreshWaypoints').hidden=isTrial||!ready;
 $('vehicleName').textContent=d.selectedVehicle?'현재 차량 · '+d.vehicleName:'전송할 차량을 선택하세요.';
 if(!isTrial&&ready){
  readTrial(await waypointApi('status'));
  status('방문 장소를 선택해 주세요.');
 }else status(ready?'검증 접근 코드를 입력하세요.':'Tesla 내비 권한을 연결하고 차량을 선택하세요.');
}
function readTrial(result){
 saved=result.savedPlaces.map(withDetails);plan=result.plan;preview=plan;
 extended=result.extendedEnabled===true;
 $('extendedWaypoints').hidden=!extended;
 implementations=result.implementations??{custom:true};
 $('vcpCases').hidden=!isTrial;
 $('vcpCase').value=plan?.testCase??plan?.vcpCase??'';
 if(plan?.vcpCase&&plan.vcpCase!=='CASE_3_COORDINATE_REFID'){
  $('vcpStation').value=plan.requestedOrder[0];
  if(plan.requestedOrder[1])$('vcpAirport').value=plan.requestedOrder[1];
 }
 if(extended){
  if(plan){
   $('waypointProxy').value=plan.implementation??'custom';
   $('waypointSdk').value=plan.pythonProfile??'1.25.0';
   const format=plan.dryRun?.body?.format;
   const kind={RAW_COORDINATES:'coordinates',RAW_ADDRESS:'address',RAW_WAYPOINTS:'raw'}[format];
   $('waypointFormat').value=kind??'place';
   $('waypointDirect').value=kind?plan.requestedOrder.join('\n'):'';
  }
 }
 if(plan&&!plan.vcpCase&&!plan.dryRun?.body?.format)draft=plan.requestedOrder.map(id=>saved.find(p=>p.id===id)??{id});
 if(!plan)resetObservation();
 if(plan?.observation){
  const form=$('observation'),value=plan.observation;
  for(const input of form.elements){
   if(input.name==='behaviors')input.checked=value.behaviors.includes(input.value);
   else if(input.name==='orderMatches')input.value=value.orderMatches===undefined?'':value.orderMatches?'yes':'no';
   else if(input.name&&Object.hasOwn(value,input.name))input.value=value[input.name]??'';
  }
 }
 $('vehicleName').textContent='현재 차량 · '+result.vehicleName;
 $('trial').hidden=false;needsRefresh=false;$('consent').checked=false;
}
async function run(operation){
 if(busy)return;
 busy=true;render();
 try{await operation();}
 catch(e){status(message(e.message));}
 finally{busy=false;render();}
}
async function add(id,{refreshDetails=false}={}){
 const index=draft.findIndex(p=>p.id===id);
 if(index<0&&draft.length>=16){status('시험 장소는 최대 16개입니다.');return;}
 invalidate();
 const result=await waypointApi('verify',{placeId:id,...(refreshDetails?{refreshDetails}:{})});
 const place=withDetails(result.place);
 if(index<0)draft.push(place);else draft[index]=place;
 saved=[place,...saved.filter(p=>p.id!==id)];
 status((place.name||place.id)+' · Place ID 검증 성공');
}
function form(id,operation){
 $(id).addEventListener('submit',event=>{event.preventDefault();const data=new FormData(event.currentTarget);void run(()=>operation(data));});
}
for(const [value,label] of Object.entries(actions)){
 const row=element('label',''),check=Object.assign(document.createElement('input'),{type:'checkbox',name:'behaviors',value});
 row.append(check,' '+label);$('behaviors').append(row);
}
$('authorize').onclick=()=>startTeslaLogin($('authorize'),signal=>api('authorize?commands=true&returnTo='+(isTrial?'waypoints':'waypoints-production'),undefined,signal),e=>status(message(e.message)));
$('list').onclick=()=>run(async()=>{
 const vehicles=await api('vehicles');
 $('vehicle').replaceChildren(...vehicles.map(v=>new Option(v.name+' · '+v.state,v.id)));
 $('vehicleChoice').hidden=$('select').hidden=!vehicles.length;
 status(vehicles.length?'목록에서 차량을 선택하세요.':'접근할 수 있는 차량이 없습니다.');
});
$('select').onclick=()=>run(async()=>{
 await api('select',{id:$('vehicle').value});plan=null;draft=[];invalidate();$('trial').hidden=true;
 await refreshConnection();
 if(accessCode&&!$('unlock').hidden){readTrial(await waypointApi('status'));status('선택 차량을 갱신했습니다.');}
});
$('refreshWaypoints').onclick=()=>run(refreshConnection);
form('unlock',async()=>{
 const entered=$('code').value;
 const result=await api(apiSurface+'status',{accessCode:entered});
 accessCode=entered;
 readTrial(result);status(result.liveEnabled?'WAYPOINTS 시험을 열었습니다.':'Dry Run 전용 환경입니다.');
});
form('verify',async()=>{await add($('placeId').value.trim());$('placeId').value='';});
form('reuse',async()=>add($('saved').value));
form('search',async()=>{
 const query=$('query').value.trim();
 if(!searches.has(query))searches.set(query,(await waypointApi('search',{query})).places.map(withDetails));
 const matches=searches.get(query);
 $('searchResults').replaceChildren(...matches.map(place=>{
  const row=element('li',''),button=element('button',place.name+' 선택');
  button.type='button';button.onclick=()=>run(()=>add(place.id));
  row.append(button,element('p',[place.address,place.types.join(', ')].filter(Boolean).join(' · ')));
  return row;
 }));
 status(matches.length?'검색 결과에서 검증할 장소를 선택하세요.':'검색 결과가 없습니다.');
});
$('places').addEventListener('click',event=>{
 const button=event.target.closest('button[data-action]');if(!button)return;
 const index=Number(button.dataset.index),action=button.dataset.action;
 void run(async()=>{
  if(action==='details'){await add(draft[index].id,{refreshDetails:true});return;}
  invalidate();
  if(action==='remove')draft.splice(index,1);
  else{
   const target=index+(action==='up'?-1:1);
   [draft[index],draft[target]]=[draft[target],draft[index]];
  }
  status('방문 장소를 변경했습니다.');
 }).then(()=>{
  const controls=$('places').querySelectorAll('button[data-action]');
  [...controls].find(control=>!control.disabled&&control.dataset.index===String(Math.min(index,draft.length-1)))?.focus();
 });
});
$('roadCheck').onclick=()=>run(async()=>{
 const result=await waypointApi('road-check',{placeIds:draft.map(p=>p.id)});
 for(const place of result.roadResults.map(withDetails)){
  draft=draft.map(p=>p.id===place.id?place:p);
  saved=[place,...saved.filter(p=>p.id!==place.id)];
 }
 if(plan)plan.roadResults=result.roadResults;
 status('OSRM 도로 확인 결과를 방문 장소에 표시했습니다.');
});
for(const id of ['waypointProxy','waypointSdk','waypointFormat','waypointDirect']){
 $(id)?.addEventListener(id==='waypointDirect'?'input':'change',()=>{
  if(!extended)return;
  if(id==='waypointProxy'&&$('waypointProxy').value==='maps2tesla')$('waypointFormat').value='place';
  invalidate();render();
 });
}
$('vcpCase').addEventListener('change',()=>{
 if(selectedCase()&&$('waypointProxy').value==='tesla-http')$('waypointProxy').value='custom';
 invalidate();render();
});
$('matrixDefaults').addEventListener('click',event=>{
 const button=event.target.closest('button[data-place-query]');
 if(!button)return;
 $('query').value=button.dataset.placeQuery;
 $('search').requestSubmit();
});
for(const id of ['vcpStation','vcpAirport'])$(id).addEventListener('input',()=>{invalidate();render();});
$('dry').onclick=()=>run(async()=>{
 invalidate();
 const testCase=selectedMatrix(),vcpCase=testCase?'':selectedCase();
 let input;
 if(testCase){
  input={testCase,placeIds:draft.map(place=>place.id)};
 }else if(vcpCase){
  const placeIds=casePlaceIds(),verified=[];
  for(const placeId of placeIds){
   const {place}=await waypointApi('verify',{placeId,refreshDetails:true});
   verified.push(withDetails(place));
  }
  $('vcpVerifiedPlaces').textContent=verified.map(place=>[place.name||place.id,place.address].filter(Boolean).join(' · ')).join(' → ');
  input={vcpCase,placeIds};
 }else{
  input=directFormat()==='place'?{placeIds:draft.map(p=>p.id)}:{points:directPoints()};
 }
 const result=await waypointApi('dry-run',{...(testCase?{}:extendedInput()),...input});
 preview=result;plan=result.planId?result:null;
 status(result.finalStatus==='DRY_RUN_FAILED'?'Dry Run 실패. 실제 차량 명령 0회.':
  result.planId?'Dry Run 완료. 실제 차량 명령 0회.':'Dry Run에서 전송을 차단했습니다.');
});
$('consent').onchange=render;
$('send').onclick=()=>{
 if(!canSend())return;
 if(preview.testCase){
  const places=preview.requestedOrder.map((id,index)=>draft.find(place=>place.id===id)?.name||preview.placeLabels[index]);
  if(!confirm([preview.vehicleName+' · '+preview.testCase,preview.command,places.join(' → '),
   '정차 중인 이 차량으로 명령 한 건을 전송할까요?'].join('\n')))return;
 }
 void run(async()=>{
  const {planId,dryRun,testCase}=preview;
  needsRefresh=true;invalidate();
  try{
   plan=await waypointApi(testCase==='T-06E'?'navigation_gps_request':'send',{planId,approval:dryRun.approval,parked:true,acceptRouteReplacement:true});
   preview=plan;needsRefresh=false;status(statuses[plan.apiStatus]);
  }catch(e){
   status(message(e.message)+' · 상태를 갱신하고 차량 화면을 확인하세요.');
  }
 });
};
form('observation',async data=>{
 const observedCount=data.get('observedCount');
 const behaviors=data.getAll('behaviors');
 if(!behaviors.length){status('차량 화면에서 확인한 결과를 하나 이상 선택하세요.');return;}
 const payload={
  scenario:plan.vcpCase||plan.testCase?'OTHER':data.get('scenario'),behaviors,observedCount:observedCount===''?null:Number(observedCount),
  observedOrder:data.get('observedOrder'),startActions:Number(data.get('startActions')),
  addActions:Number(data.get('addActions')),totalActions:Number(data.get('totalActions')),
  softwareVersion:data.get('softwareVersion'),memo:data.get('memo'),
  ...(plan.testCase&&data.get('orderMatches')?{orderMatches:data.get('orderMatches')==='yes'}:{})
 };
 plan=await waypointApi('report',{planId:plan.planId,observation:payload});
 preview=plan;$('consent').checked=false;status('차량 화면에서 확인한 결과를 기록했습니다.');
});
$('copy').onclick=()=>run(async()=>{
 const {dryRun,roadResults, ...record}=plan??preview;
 const result={...record,roadResults:roadResults?.map(({id,roadAccess,roadAccessStatus})=>({id,roadAccess,roadAccessStatus})),dryRun:dryRun&&{status:dryRun.status,schemaValidated:dryRun.schemaValidated,plannedCommandCount:dryRun.plannedCommandCount,body:dryRun.body}};
 const text=JSON.stringify(result,null,2);
 $('output').value=text;$('outputLabel').hidden=false;
 try{await navigator.clipboard.writeText(text);status('결과 JSON을 복사했습니다.');}
 catch{$('output').select();status('선택한 결과 JSON을 복사하세요.');}
});
$('download').onclick=()=>run(async()=>{
 if(!plan?.testCase)return;
 const result=await waypointApi('result',{planId:plan.planId});
 const link=element('a','');
 const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
 link.href=url;link.download='tesla-'+plan.testCase+'-'+plan.planId+'.json';
 document.body.append(link);
 link.click();
 link.remove();
 setTimeout(()=>URL.revokeObjectURL(url),1000);
});
$('reset').onclick=()=>run(async()=>{
 if(plan)await waypointApi('reset',{planId:plan.planId,reviewed:$('review').checked});
 plan=null;draft=[];invalidate();resetObservation();$('review').checked=false;
 $('vcpCase').value='';
 $('output').value='';$('outputLabel').hidden=true;$('searchResults').replaceChildren();
 status('새 방문 순서를 준비할 수 있습니다. 검증한 장소는 다시 추가할 수 있습니다.');
});
function resetObservation(){
 $('observation').reset();
 if(!isTrial)$('scenario').value='OTHER';
}
if(!isTrial){
 document.title='Tesla 경유지 보내기 · Flowad';
 $('heading').textContent='Tesla 경유지 보내기';
 $('intro').textContent='Google 장소를 선택해 방문 순서대로 차량 내비에 보냅니다.';
 $('recordTitle').textContent='차량 결과 확인';
 $('report').textContent='차량에서 확인한 결과 기록';
 $('copy').textContent='전송 결과 JSON 복사';
 $('reset').textContent='새 전송 준비';
 $('scenarioLabel').hidden=true;
 resetObservation();
 const initialQueries=new URLSearchParams(location.hash.slice(1)).getAll('stop').filter(q=>q.length>=2&&q.length<=150).slice(0,16);
 let suggestions=initialQueries;
 try{
  const key='flowad-tesla-public-stop-searches';
  if(initialQueries.length)sessionStorage.setItem(key,JSON.stringify(initialQueries));
  else{
   const savedQueries=JSON.parse(sessionStorage.getItem(key)??'[]');
   if(Array.isArray(savedQueries))suggestions=savedQueries.filter(q=>typeof q==='string'&&q.length>=2&&q.length<=150).slice(0,16);
  }
  if(!initialQueries.length)sessionStorage.removeItem(key);
 }catch{}
 $('courseSuggestions').hidden=!suggestions.length;
 $('courseSearchButtons').replaceChildren(...suggestions.map(query=>{
  const button=element('button',query+' 검색');
  button.type='button';
  button.onclick=()=>{$('query').value=query;$('search').requestSubmit();};
  return button;
 }));
}
void run(refreshConnection);
