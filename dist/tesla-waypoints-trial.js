import {signedWaypointMessages} from './tesla-multi.js';
import {startTeslaLogin} from './tesla-login.js';

const $=id=>document.getElementById(id);
const isTrial=/\/tesla-waypoints-trial(?:\.html)?$/.test(location.pathname);
const apiSurface=isTrial?'navigation/waypoints-trial/':'navigation/waypoints/';
const actions={
 AUTO_GUIDANCE:'전체 경유지가 등록되고 길 안내 자동 시작', START_REQUIRED:'전체 경유지 표시 후 시작 버튼 필요',
 REGISTRATION_REQUIRED:'전체 경유지 표시 후 등록 확인 필요', PARTIAL_WAYPOINTS:'일부 경유지만 표시',
 FINAL_ONLY:'마지막 목적지만 표시', PLACE_ONLY:'장소 정보만 표시', ROUTE_REPLACED:'기존 경로 대체',
 STOPS_ADDED:'기존 경로에 경유지 추가', NO_CHANGE:'차량 화면 변화 없음', OTHER_ERROR:'기타 오류'
};
const statuses={NOT_SENT:'명령 미전송',ACCEPTED:'명령 수락',REJECTED:'명령 거절',RESULT_UNKNOWN:'명령 결과 불명확',API_ERROR:'API 또는 네트워크 오류'};
const errors={
 WAYPOINTS_DISABLED:'현재 환경에서 Tesla 경유지 전송을 사용할 수 없습니다.',
 REFERENCE_PROXY_DISABLED:'원본 Tesla Proxy 비교가 꺼져 있습니다.',
 WAYPOINTS_COMPARISON_MISMATCH:'이전 시험과 차량, 장소 순서 또는 비교 조건이 다릅니다. 같은 조건으로 복원하거나 새 비교 그룹을 시작하세요.',
 VEHICLE_NOT_PARKED:'차량이 P 기어 상태일 때 다시 시험하세요.',
 PYTHON_PLACE_ID_ONLY:'Python Reference는 Google Place ID 방식만 지원합니다.',
 WAYPOINTS_FORMATS_DISABLED:'실험 입력 형식이 비활성화되어 있습니다.',
 WAYPOINTS_COORDINATES_OUT_OF_RANGE:'위도는 −90~90, 경도는 −180~180 범위여야 합니다.',
 WAYPOINTS_COORDINATE_OVERRIDE_MISMATCH:'최종 문자열에서 위도와 경도의 값과 순서를 유지하세요.',
 WAYPOINTS_ATTEMPT_CHANGED:'다른 전송 시도가 기록됐습니다. 상태를 갱신하세요.',
 WAYPOINTS_PRECHECK_INTERRUPTED:'전송 전 확인이 중단됐습니다. 다시 승인해 시험을 진행하세요.',
 WAYPOINTS_DUPLICATE_ACK_REQUIRED:'이전 명령이 차량에 적용됐을 수 있습니다. 중복 가능성을 확인하세요.',
 WAYPOINTS_ATTEMPT_STORAGE_LIMIT:'이 세션의 저장 한도에 도달했습니다. 기존 시험 결과는 보존되어 있습니다.',
 WAYPOINTS_TRIAL_DISABLED:'이 환경에서 WAYPOINTS 시험이 꺼져 있습니다.',
 WAYPOINTS_TRIAL_ACCESS_DENIED:'접근 코드를 확인하세요.',
 WAYPOINTS_TRIAL_RESET_REQUIRED:'이전 결과를 확인한 뒤 새 전송을 준비하세요.',
 WAYPOINTS_TRIAL_REVIEW_REQUIRED:'차량 화면 결과를 확인한 뒤 초기화하세요.',
 WAYPOINTS_TRIAL_APPROVAL_REQUIRED:'표시된 요청으로 다시 Dry Run을 실행하세요.',
 WAYPOINTS_SERIALIZATION_FAILED:'WAYPOINTS 요청 JSON 생성에 실패했습니다.',
 MULTI_STOP_SEND_DISABLED:'이 환경은 Dry Run만 허용합니다.',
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
let repeatEnabled=false,repeatAfterLoad=false,sending=false,lastSettings=null;
let attempts=[],comparisonId=null,viewGroup=null,referenceEnabled=false,formatsEnabled=false,pythonEnabled=false;
const proxyNames={FLOWAD_CUSTOM:'Flowad Custom Proxy',TESLA_HTTP_REFERENCE:'Tesla HTTP Proxy Reference',TESLA_PYTHON_REFERENCE:'Maps2Tesla Python Reference'};
const proxyImplementation=()=>$('proxyImplementation').value||'FLOWAD_CUSTOM';
const comparisonEnabled=()=>isTrial&&(referenceEnabled||formatsEnabled||pythonEnabled);
const usingPython=()=>proxyImplementation()==='TESLA_PYTHON_REFERENCE';
const selectedProfile=()=>usingPython()?$('pythonProfile').value||'1.24.0':undefined;
const chosenFormat=()=>isTrial&&formatsEnabled&&!usingPython()?$('waypointsFormat').value||'PLACE_ID':'PLACE_ID';
const formatNames={PLACE_ID:'Google Place ID',RAW_COORDINATES:'좌표 직접 전달',RAW_ADDRESS:'주소 직접 전달',RAW_WAYPOINTS:'Raw WAYPOINTS'};
function experimentalInput(){
 const format=chosenFormat();
 if(format==='RAW_COORDINATES')return {format,coordinates:$('coordinateEntries').value.split('\n').map(line=>line.split(',').map(part=>part.trim())),
  wireOverride:$('coordinateOverride').value||undefined};
 if(format==='RAW_ADDRESS')return {format,addresses:$('addressEntries').value.split('\n')};
 if(format==='RAW_WAYPOINTS')return {format,waypoints:$('rawWaypoints').value};
}
function restoreInput(experiment){
 $('waypointsFormat').value=experiment?.format??'PLACE_ID';
 if(!experiment)return;
 if(experiment.format==='RAW_COORDINATES'){
  $('coordinateEntries').value=experiment.coordinates.map(pair=>pair.join(',')).join('\n');
  $('coordinateOverride').value=experiment.wireOverride??'';
 }
 if(experiment.format==='RAW_ADDRESS')$('addressEntries').value=experiment.addresses.join('\n');
 if(experiment.format==='RAW_WAYPOINTS')$('rawWaypoints').value=experiment.waypoints;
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
  throw Object.assign(Error(error?.error||'REQUEST_FAILED'),{httpStatus:response.status});
 }
 return response.status===204?null:response.json();
}
const waypointApi=(action,data={})=>api(apiSurface+action,isTrial?{...data,accessCode}:data);
const status=text=>{$('status').textContent=text;};
function invalidate(){
 preview=null;
 $('consent').checked=false;$('duplicate').checked=false;
}
function previousAttempt(){
 return isTrial&&repeatEnabled&&(plan?plan.apiStatus!=='NOT_SENT':repeatAfterLoad)?attempts[0]:null;
}
function duplicateRisk(attempt){
 return attempt?.apiStatus==='RESULT_UNKNOWN'?'UNKNOWN_RESULT':
  attempt?.apiStatus==='ACCEPTED'&&!attempt.observation?'UNCONFIRMED_ACCEPTANCE':null;
}
function selection(){
 const experiment=experimentalInput();
 return {...(experiment?{experiment}:{placeIds:draft.map(p=>p.id)}),
  ...(comparisonId?{comparisonId}:{}),
  ...(comparisonEnabled()?{proxyImplementation:proxyImplementation(),pythonProfile:selectedProfile(),
   sameStops:$('sameStops').checked||undefined,
   baseline:{navigation:$('baselineNavigation').value,firmware:$('baselineFirmware').value}}:{})};
}
function settingsKey(input){
 return JSON.stringify({...input,comparisonId:undefined,sameStops:undefined});
}
function draftBody(input){
 const e=input.experiment;
 if(!e)return {waypoints:input.placeIds.map(id=>'refId:'+id).join(',')};
 if(e.format==='RAW_COORDINATES')return {waypoints:e.wireOverride??e.coordinates.flat().join(',')};
 if(e.format==='RAW_ADDRESS')return {waypoints:e.addresses.join(',')};
 return {waypoints:e.waypoints};
}
function consentAvailable(){
 if(needsRefresh||plan?.inFlight)return false;
 if(!previousAttempt())return preview?.canSend&&preview.expiresAt>Date.now()/1000;
 const input=selection();
 return input.experiment?!!draftBody(input).waypoints.trim():input.placeIds.length>=2;
}
function canSend(){
 return !busy&&consentAvailable()&&$('consent').checked&&(!duplicateRisk(previousAttempt())||$('duplicate').checked);
}
function updateAttempt(){
 if(!plan?.attempt)return;
 attempts=[plan.attempt,...attempts.filter(a=>a.attemptId!==plan.attempt.attemptId)];
 if(plan.attempt.comparisonId)comparisonId=plan.attempt.comparisonId;
 viewGroup=plan.attempt.comparisonId??'ungrouped';
}
function comparisonAttempts(){
 return attempts.filter(a=>(a.comparisonId??'ungrouped')===viewGroup);
}
function chosenAttempt(select){
 return comparisonAttempts().find(a=>a.attemptId===select.value);
}
const display=value=>value==null?'미확인':typeof value==='boolean'?(value?'예':'아니요'):String(value);
const observed=a=>a.observation?.behaviors.map(value=>actions[value]).join(' / ');
const comparisonRows=[
 ['시도 ID',a=>a.attemptId],['계획 ID',a=>a.planId??a.attemptId],
 ['차량 명령 호출 횟수',a=>a.attemptedCommands],
 ['전송 시각 (한국 시간)',a=>a.sentAt?new Date(a.sentAt).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'}):null],
 ['데이터 형식',a=>formatNames[a.waypointsFormat??'PLACE_ID']],
 ['SDK 버전 / 커밋',a=>a.sdkVersion??a.sdkCommit],['Protocol 버전',a=>a.protocolVersion],
 ['명령 Domain / 필드 번호',a=>[a.vcpDiagnostics?.commandDomain,a.vcpDiagnostics?.commandFieldNumber].filter(Boolean).join(' · ')||null],
 ['요청 인증 방식',a=>a.vcpDiagnostics?.requestAuthMethod],['요청 flags',a=>a.vcpDiagnostics?.requestFlags],
 ['암호화 응답 요청',a=>a.vcpDiagnostics?.encryptResponseRequested],['TripPlanOptions',a=>a.vcpDiagnostics?.tripPlanOptionsPresent],
 ['CarServer 요청 크기 (바이트)',a=>a.vcpDiagnostics?.commandPayloadBytes],['CarServer 요청 SHA-256',a=>a.vcpDiagnostics?.commandPayloadSha256],['Proxy 빌드',a=>a.proxyBuild],['Fleet API 리전',a=>a.fleetRegion],
 ['전송 전 내비 상태 (사용자 확인)',a=>({NO_ACTIVE_ROUTE:'활성 경로 없음',ACTIVE_ROUTE:'활성 경로 있음'})[a.baseline?.navigation]],
 ['차량 펌웨어 (사용자 확인)',a=>a.baseline?.firmware||a.observation?.softwareVersion],
 ['정차 근거',a=>({VEHICLE_REPORTED_P:'차량 API에서 P 확인',USER_REPORTED:'사용자 확인 · API 미확인'})[a.parking]],
 ['세션 연결',a=>a.vcpDiagnostics?.sessionEstablished],
 ['세션 Domain',a=>a.vcpDiagnostics?.sessionDomains?.join(', ')],
 ['Tesla Action HTTP 상태',a=>a.vcpDiagnostics?.teslaHttpStatus],
 ['SessionInfo 요청 횟수',a=>a.vcpDiagnostics?.sessionRequestCount],
 ['서명 Action 전송 횟수',a=>a.vcpDiagnostics?.signedActionRequestCount],
 ['RoutableMessage 상태',a=>a.vcpDiagnostics?.routableMessageOperationStatus],
 ['RoutableMessage 오류',a=>a.vcpDiagnostics?.routableMessageFault],
 ['응답 Payload 크기 (바이트)',a=>a.vcpDiagnostics?.responsePayloadBytes],
 ['응답 복호화 후 크기 (바이트)',a=>a.vcpDiagnostics?.decodedPayloadBytes],
 ['응답 인증',a=>a.vcpDiagnostics?.responseAuthenticated],
 ['ActionStatus 존재',a=>a.vcpDiagnostics?.actionStatusPresent],
 ['OperationStatus',a=>a.vcpDiagnostics?.operationStatus],
 ['OperationStatus enum 명시',a=>a.vcpDiagnostics?.operationStatusFieldPresent],
 ['ResultReason',a=>a.vcpDiagnostics?.resultReason],
 ['Unknown Fields',a=>{
  const d=a.vcpDiagnostics;
  return d?.unknownFieldCount==null?null:[d.unknownFieldCount+'개',d.unknownFieldBytes+'바이트',d.unknownFieldNumbers.join(', ')].filter(Boolean).join(' · ');
 }],
 ['SDK 반환 결과',a=>a.vcpDiagnostics?.sdkReturnedError==null?null:a.vcpDiagnostics.sdkReturnedError?(a.vcpDiagnostics.sdkErrorCode||'오류'):'오류 없음'],
 ['성공 판정 근거',a=>a.vcpDiagnostics?.successDecision],
 ['API 상태',a=>statuses[a.apiStatus]],
 ['명령 처리 시간 (ms)',a=>a.diagnostics?.elapsedMs],
 ['차량 화면 반영 (사용자 확인)',observed],
 ['경유지 수 (확인 / 요청)',a=>a.observation?.observedCount==null?null:a.observation.observedCount+' / '+(a.expectedCount??'미지정')],
 ['방문 순서 (사용자 확인)',a=>({MATCHED:'일치',DIFFERENT:'불일치'})[a.observation?.orderMatch]],
 ['내비게이션 자동 시작 (사용자 확인)',a=>a.observation?a.observation.behaviors.includes('AUTO_GUIDANCE'):null],
 ['사용자 추가 조작 횟수',a=>a.observation?.totalActions]
];
function renderComparison(){
 $('comparisonResults').hidden=!isTrial||!attempts.length;
 if(!isTrial||!attempts.length)return;
 const groups=[...new Set(attempts.map(a=>a.comparisonId??'ungrouped'))];
 if(!groups.includes(viewGroup))viewGroup=groups[0];
 $('resultGroup').replaceChildren(...groups.map((group,index)=>new Option(group==='ungrouped'?'독립 시도':'비교 '+(groups.length-index),group)));
 $('resultGroup').value=viewGroup;
 const history=comparisonAttempts();
 const showPython=pythonEnabled||attempts.some(a=>a.proxyImplementation==='TESLA_PYTHON_REFERENCE');
 $('pythonColumn').hidden=$('pythonAttemptLabel').hidden=!showPython;
 const selects=[$('customAttempt'),$('referenceAttempt'),...(showPython?[$('pythonAttempt')]:[])];
 for(const [i,implementation] of Object.keys(proxyNames).slice(0,selects.length).entries()){
  const select=selects[i],previous=select.value;
  const entries=history.filter(a=>a.proxyImplementation===implementation);
  select.replaceChildren(...entries.map((a,index)=>new Option(
   '시도 '+(entries.length-index)+' · '+[a.sdkVersion,formatNames[a.waypointsFormat],statuses[a.apiStatus]].filter(Boolean).join(' · '),a.attemptId)));
  select.value=entries.some(a=>a.attemptId===previous)?previous:entries[0]?.attemptId??'';
  select.disabled=!entries.length;
 }
 const selected=selects.map(chosenAttempt);
 const details=element('tr',''),heading=element('th','실제 요청 JSON');heading.scope='row';
 details.append(heading,...selected.map(attempt=>{
  const cell=element('td','');
  if(attempt){
   const button=element('button','보기');button.type='button';
   button.onclick=()=>run(async()=>{
    const result=await waypointApi('attempt-detail',{attemptId:attempt.attemptId});
    $('attemptBody').textContent=JSON.stringify(result.observation?{requestBody:result.requestBody,observation:result.observation}:result.requestBody,null,2);$('attemptBody').hidden=false;
   });
   cell.append(button);
  }
  return cell;
 }));
 $('comparisonRows').replaceChildren(details,...comparisonRows.map(([label,value])=>{
  const row=element('tr',''),heading=element('th',label);heading.scope='row';
  row.append(heading,...selected.map(attempt=>element('td',display(attempt?value(attempt):null))));
  return row;
 }));
}
function render(){
 const previous=previousAttempt(),risk=duplicateRisk(previous);
 const locked=needsRefresh||!!plan?.inFlight||!previous&&!!(plan&&(plan.apiStatus!=='NOT_SENT'||plan.pending||plan.observation));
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
 $('comparisonSetup').hidden=!comparisonEnabled();
 $('orderMatchLabel').hidden=!isTrial;
 $('proxyImplementation').disabled=busy||needsRefresh;
 $('checkProxy').disabled=busy;
 $('newComparison').hidden=!comparisonId;
 $('newComparison').disabled=busy||locked;
 $('baselineNavigation').disabled=busy||locked||!!comparisonId&&!previous;
 $('baselineFirmware').disabled=busy||locked||!!comparisonId&&!previous;
 const format=chosenFormat(),placeMode=format==='PLACE_ID';
 $('placeEntry').hidden=!placeMode;
 $('goReferenceOption').hidden=!referenceEnabled;
 $('pythonReferenceOption').hidden=!pythonEnabled;
 $('sdkLabel').hidden=!usingPython();
 $('formatLabel').hidden=!formatsEnabled||usingPython();
 $('coordinateLabel').hidden=$('coordinateOverrideLabel').hidden=format!=='RAW_COORDINATES';
 $('addressLabel').hidden=$('addressSeparator').hidden=format!=='RAW_ADDRESS';
 $('rawLabel').hidden=format!=='RAW_WAYPOINTS';
 $('experimentalNotice').hidden=placeMode;
 $('sameStopsLabel').hidden=!comparisonId||!formatsEnabled;
 for(const id of ['pythonProfile','waypointsFormat'])$(id).disabled=busy||needsRefresh;
 for(const id of ['coordinateEntries','coordinateOverride','addressEntries','rawWaypoints','sameStops'])
  $(id).disabled=busy||locked;
 $('dry').disabled=busy||locked||!!previous||(placeMode&&draft.length<2);
 $('roadCheck').disabled=busy||locked||draft.length<2;
 $('refreshTrial').hidden=!isTrial||!needsRefresh||sending;
 $('refreshTrial').disabled=busy;
 $('send').disabled=!canSend();
 $('send').textContent=sending?'차량 명령 전송 중':risk==='UNKNOWN_RESULT'?'이전 결과 확인 후 다시 전송':
  previous?(lastSettings!==settingsKey(selection())?'변경된 설정으로 WAYPOINTS 전송':'WAYPOINTS 다시 전송'):
   '실제 차량으로 WAYPOINTS 전송';
 $('duplicateLabel').hidden=!risk||!consentAvailable();
 $('duplicate').disabled=busy;
 $('duplicateWarning').textContent=risk==='UNKNOWN_RESULT'?
  '이전 명령의 결과가 불명확합니다. 차량 화면을 확인했으며 경로가 중복 적용될 수 있음을 이해합니다.':
  '이전 명령은 API에서 수락됐지만 차량 화면 반영은 미확인입니다. 경로가 중복 적용될 수 있음을 이해합니다.';
 $('consentLabel').hidden=!consentAvailable();
 $('checkParkedLabel').hidden=!comparisonEnabled()||!consentAvailable();
 $('checkParked').disabled=busy;
 $('consent').disabled=busy;
 $('wire').hidden=!previous&&!preview?.dryRun;
 $('wire').textContent=previous?JSON.stringify(draftBody(selection()),null,2):
  preview?.dryRun?JSON.stringify(preview.dryRun.body,null,2):'';
 $('summary').textContent=previous?[
  proxyNames[proxyImplementation()],selectedProfile(),formatNames[chosenFormat()],
  '현재 차량과 요청 JSON을 확인한 뒤 한 건씩 승인하세요. 만료된 Place ID는 전송 전에 다시 검증합니다.'
 ].filter(Boolean).join(' · '):preview?[
  preview.vehicleName,preview.command,comparisonEnabled()?proxyNames[preview.proxyImplementation]:null,
  preview.sdkVersion?`SDK ${preview.sdkVersion} · Protocol ${preview.protocolVersion} · Protobuf ${preview.protobufVersion}`:
   comparisonEnabled()&&preview.sdkCommit?('Go SDK '+preview.sdkCommit):null,
  preview.experimentalFormat?'실험 형식 · '+formatNames[preview.waypointsFormat]+' · 차량 지원 미확인':
   `경유지 ${preview.placeCount}개 · Place ID 검증 ${preview.verifiedCount}/${preview.placeCount}`,
  `API 명령 예정 ${preview.dryRun?.plannedCommandCount??0}회`,
  preview.transport==='SIGNED_WAYPOINTS_PROXY'?['WAYPOINTS 서명 프록시',preview.proxyBuild,preview.proxySupport==='SUPPORTED'?'지원 확인':null].filter(Boolean).join(' · '):'',
  preview.canSend&&consentAvailable()?'승인 후 전송 가능':(preview.blockers?.map(message).join(' / ')||message('PLAN_EXPIRED'))
 ].filter(Boolean).join(' · '):'장소를 검증한 뒤 Dry Run을 실행하세요.';
 $('record').hidden=!plan&&!preview;
 $('observation').hidden=!plan;
 $('reviewLabel').hidden=!(plan?.pending||(isTrial&&plan?.comparisonId&&plan.attemptedCommands&&!plan.observation));
 $('reset').disabled=busy||needsRefresh;
 const result=plan??preview;
 $('apiResult').textContent=result?[statuses[result.apiStatus],`차량 명령 호출 ${result.attemptedCommands}회`,
  result.diagnostics?.httpStatus?('HTTP '+result.diagnostics.httpStatus):'',
  result.error?message(result.error):'',result.observation?'차량 화면 결과 기록됨 (USER_REPORTED)':'차량 화면 결과 미확인'
 ].filter(Boolean).join(' · '):'';
 for(const control of $('observation').elements)control.disabled=busy||needsRefresh;
 renderComparison();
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
function readTrial(result,{keepDraft=false}={}){
 saved=result.savedPlaces.map(withDetails);plan=result.plan;preview=plan;
 attempts=result.attempts??[];referenceEnabled=result.referenceEnabled===true;
 formatsEnabled=result.formatsEnabled===true;pythonEnabled=result.pythonEnabled===true;
 repeatEnabled=result.repeatEnabled===true;repeatAfterLoad=!!result.resume;
 const resume=plan??result.resume;
 comparisonId=resume?.comparisonId??null;viewGroup=comparisonId;
 if(resume&&!keepDraft){
  const order=resume.requestedOrder.length?resume.requestedOrder:result.resume?.requestedOrder??[];
  draft=order.map(id=>saved.find(p=>p.id===id)??{id});
 }
 if(isTrial&&!keepDraft){
  $('proxyImplementation').value=resume?.proxyImplementation??'FLOWAD_CUSTOM';
  $('pythonProfile').value=resume?.pythonProfile??'1.24.0';
  restoreInput(resume?.experiment);$('sameStops').checked=false;
  $('baselineNavigation').value=resume?.baseline?.navigation??'UNKNOWN';
  $('baselineFirmware').value=resume?.baseline?.firmware??'';
  $('proxyStatus').textContent='';
 }
 if(!plan)resetObservation();
 if(plan?.observation){
  const form=$('observation'),value=plan.observation;
  for(const input of form.elements){
   if(input.name==='behaviors')input.checked=value.behaviors.includes(input.value);
   else if(input.name&&Object.hasOwn(value,input.name))input.value=value[input.name]??'';
  }
 }
 $('vehicleName').textContent='현재 차량 · '+result.vehicleName;
 $('trial').hidden=false;needsRefresh=false;$('consent').checked=false;$('duplicate').checked=false;
 if(!keepDraft)lastSettings=settingsKey(selection());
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
$('refreshTrial').onclick=()=>run(async()=>{
 readTrial(await waypointApi('status'),{keepDraft:true});
 status('서버의 전송 결과를 갱신했습니다. 차량 화면을 확인하세요.');
});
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
$('dry').onclick=()=>run(async()=>{
 const input=selection();
 invalidate();const result=await waypointApi('dry-run',input);
 preview=result;plan=result.planId?result:null;
 status(result.planId?'Dry Run 완료. 실제 차량 명령 0회.':'Dry Run에서 전송을 차단했습니다.');
});
$('consent').onchange=$('duplicate').onchange=render;
$('send').onclick=()=>{
 if(!canSend())return;
 void run(async()=>{
  const previous=previousAttempt(),approved=preview,input=selection();
  const acknowledged=$('duplicate').checked;
  const consent={parked:true,acceptRouteReplacement:true};
  const options=comparisonEnabled()?{checkParked:$('checkParked').checked}:{};
  sending=true;needsRefresh=true;invalidate();render();
  try{
   plan=previous?await waypointApi('repeat',{...input,...consent,...options,
    requestId:crypto.randomUUID(),previousAttemptId:previous.attemptId,acknowledgeDuplicate:acknowledged||undefined}):
    await waypointApi('send',{planId:approved.planId,approval:approved.dryRun.approval,...consent,...options,
     ...(comparisonEnabled()?{proxyImplementation:approved.proxyImplementation,pythonProfile:approved.pythonProfile}:{})});
   preview=plan;updateAttempt();needsRefresh=false;lastSettings=settingsKey(input);
   if(isTrial){
    resetObservation();$('review').checked=false;
    for(const place of plan.roadResults??[]){
     const fresh=withDetails(place);
     draft=draft.map(item=>item.id===fresh.id?fresh:item);
     saved=[fresh,...saved.filter(item=>item.id!==fresh.id)];
    }
   }
   status(statuses[plan.apiStatus]);
  }catch(e){
   if(previous&&e.httpStatus>=400&&e.httpStatus<500&&!['SESSION_BUSY','WAYPOINTS_ATTEMPT_CHANGED'].includes(e.message))needsRefresh=false;
   status(message(e.message)+(needsRefresh?' · 상태를 갱신하고 차량 화면을 확인하세요.':''));
  }finally{sending=false;}
 });
};
form('observation',async data=>{
 const observedCount=data.get('observedCount');
 const behaviors=data.getAll('behaviors');
 if(!behaviors.length){status('차량 화면에서 확인한 결과를 하나 이상 선택하세요.');return;}
 const payload={
  scenario:data.get('scenario'),behaviors,observedCount:observedCount===''?null:Number(observedCount),
  ...(isTrial?{orderMatch:data.get('orderMatch')||'UNKNOWN'}:{}),
  observedOrder:data.get('observedOrder'),startActions:Number(data.get('startActions')),
  addActions:Number(data.get('addActions')),totalActions:Number(data.get('totalActions')),
  softwareVersion:data.get('softwareVersion'),memo:data.get('memo')
 };
 plan=await waypointApi('report',{planId:plan.planId,observation:payload});
 preview=plan;updateAttempt();$('consent').checked=false;$('duplicate').checked=false;status('차량 화면에서 확인한 결과를 기록했습니다.');
});
$('copy').onclick=()=>run(async()=>{
 const {dryRun,roadResults, ...record}=plan??preview;
 const result=isTrial&&plan?.attempt?plan.attempt:{...record,roadResults:roadResults?.map(({id,roadAccess,roadAccessStatus})=>({id,roadAccess,roadAccessStatus})),dryRun:dryRun&&{status:dryRun.status,schemaValidated:dryRun.schemaValidated,plannedCommandCount:dryRun.plannedCommandCount,body:dryRun.body}};
 const text=JSON.stringify(result,null,2);
 $('output').value=text;$('outputLabel').hidden=false;
 try{await navigator.clipboard.writeText(text);status('결과 JSON을 복사했습니다.');}
 catch{$('output').select();status('선택한 결과 JSON을 복사하세요.');}
});
$('reset').onclick=()=>run(async()=>{
 if(plan){
  const result=await waypointApi('reset',{planId:plan.planId,reviewed:$('review').checked});
  attempts=result.attempts??attempts;
 }
 draft=[];
 if(isTrial){
  comparisonId=null;repeatAfterLoad=false;lastSettings=null;
  restoreInput();
  for(const id of ['coordinateEntries','coordinateOverride','addressEntries','rawWaypoints','baselineFirmware'])$(id).value='';
  $('baselineNavigation').value='UNKNOWN';$('proxyImplementation').value='FLOWAD_CUSTOM';$('pythonProfile').value='1.24.0';
  $('checkParked').checked=false;$('proxyStatus').textContent='';$('attemptBody').hidden=true;
 }
 plan=null;invalidate();resetObservation();$('review').checked=false;
 $('sameStops').checked=false;
 $('output').value='';$('outputLabel').hidden=true;$('searchResults').replaceChildren();
 status('새 방문 순서를 준비할 수 있습니다. 검증한 장소는 다시 추가할 수 있습니다.');
});
$('proxyImplementation').onchange=()=>{
 invalidateUnsent();$('proxyStatus').textContent='';void run(checkProxy);
};
$('pythonProfile').onchange=$('waypointsFormat').onchange=()=>{invalidateUnsent();$('proxyStatus').textContent='';void run(checkProxy);};
function invalidateUnsent(){
 if(previousAttempt()||!plan||plan.apiStatus==='NOT_SENT')invalidate();
}
for(const id of ['coordinateEntries','coordinateOverride','addressEntries','rawWaypoints','sameStops']){
 $(id).oninput=()=>{invalidate();render();};
 $(id).onchange=()=>{if(plan?.apiStatus==='NOT_SENT')void run(()=>waypointApi('invalidate',{planId:plan.planId}));};
}
$('baselineNavigation').onchange=$('baselineFirmware').oninput=()=>{invalidate();render();};
$('checkProxy').onclick=()=>run(checkProxy);
async function checkProxy(){
 const proxy=await waypointApi('capability',{proxyImplementation:proxyImplementation(),pythonProfile:selectedProfile(),format:chosenFormat()});
 $('proxyStatus').textContent=[proxyNames[proxyImplementation()],proxy.proxySupport==='SUPPORTED'?'지원 확인':message(proxy.proxySupport),
  proxy.proxyBuild,proxy.sdkCommit,proxy.sdkVersion,proxy.protocolVersion].filter(Boolean).join(' · ');
}
$('newComparison').onclick=()=>{comparisonId=null;invalidate();render();};
$('resultGroup').onchange=()=>{viewGroup=$('resultGroup').value;$('attemptBody').hidden=true;renderComparison();};
$('customAttempt').onchange=$('referenceAttempt').onchange=$('pythonAttempt').onchange=renderComparison;
$('copyComparison').onclick=()=>run(async()=>{
 const text=JSON.stringify(comparisonAttempts(),null,2);
 $('comparisonOutput').value=text;$('comparisonOutputLabel').hidden=false;
 try{await navigator.clipboard.writeText(text);status('비교 결과 JSON을 복사했습니다.');}
 catch{$('comparisonOutput').select();status('선택한 비교 JSON을 복사하세요.');}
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
