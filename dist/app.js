import {bindTerrainGestures} from './terrain-gestures.js';
import {createLocationService, validCoordinates} from './location-service.js';
import {detectLocationEnvironment,locationProvider,originSource,sameOrigin,createNativeLocationService} from './location-environment.js';
import {assessBattery,recommendationBatteryInputs} from './battery.js';
import {weatherAt,departureTimestamp} from './engine.js';
import {requestWeather,weatherFailureMessage} from './weather-client.js';
import {createNaverMapView} from './naver-map.js';
import {hasFreshRoadProof,requestRoadVerification,roadRetryMessage,roadVerificationCredential} from './navigation-readiness.js';
import {previewMarkup,actualRoadLegs,terrainKey} from './course-preview.js';
import {connectionSection,integrations} from './ux-presentation.js';
import {haversineMeters,multiEntryMarkup,multiPreviewMarkup,multiResultMarkup,relayPanelMarkup,relayResumeBannerMarkup,signedWaypointMessages} from './tesla-multi.js';
// import {bindGpsTrial,gpsTrialEntry} from './tesla-gps-trial.js';
import {courseFromApi,bookmarkTemplate,restoreBookmarks,bookmarkCourse,arrivalTimes,applyVerifiedRoute} from './dynamic-courses.js';
import {initCustomCourseModal} from './custom-course.js';
let routes=[];
import {startTeslaLogin} from './tesla-login.js';
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const icon=(name,cls='')=>`<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
let bookmarkState;try{bookmarkState=restoreBookmarks(localStorage);}catch{bookmarkState={templates:new Map(),legacyCount:0};}const bookmarks=bookmarkState.templates;let saved=new Set(bookmarks.keys());
const state={mood:'all',vehicle:'ice',weather:'sunny',temp:22,wind:2,tab:'all',selected:null,location:null,weatherSource:'demo',forecasts:[],locating:false,drivingPreview:false,settingsTab:'trip'};
try{const vehicle=localStorage.getItem('flowad-recommendation-vehicle');if(['ice','ev'].includes(vehicle)){state.vehicle=vehicle;state.vehicleChoice=true;}}catch{}
const terrainModels=new Map();const compareIds=new Set();
let geometryRequest=null,sketchKey=null;
const locationService=createLocationService({
 geolocation:navigator.geolocation, secure:window.isSecureContext
});
const locationEnvironment=detectLocationEnvironment({userAgent:navigator.userAgent,nativeLocation:window.FlowadLocation,nativeNavigation:window.FlowadNative??window.FlowadVehicle});
const nativeLocationService=createNativeLocationService(window.FlowadLocation);
state.integration=locationEnvironment.provider==='tesla'?'tesla':locationEnvironment.provider==='native'?'pleos':'none';
try{const choice=localStorage.getItem('flowad-integration');if(integrations.includes(choice))state.integration=choice;}catch{}
let locationRevision=0;
let teslaLocationAbort=null;
let addressAbort=null;
function invalidateLocationWork(){
 locationRevision++;
 cancelPreviewGeometry();
 state.pendingBrowserFix=null;
 $('#useApproximateLocation').hidden=true;
 locationService.cancel();
 teslaLocationAbort?.abort();
 addressAbort?.abort();
 weatherRequest++;
 weatherAbort?.abort();
 recommendationRequest++;
 recommendationAbort?.abort();
 state.recommendationLoading=false;state.pendingRecommendationKey=null;
}
function setLocating(on){
 state.locating=on;
 $('#cancelBrowserLocation').hidden=!on||state.locationRequestKind!=='browser';
 $$('#heroLocate,#locateBtn,#emptyLocate,#retryLocation').forEach(button=>{
  button.disabled=on;
  button.classList.toggle('location-pending',on);
 });
 syncFooter();
}
let teslaBatteryReading=null;

let recommendations=[],sceneAPI=null,toastTimer,detailId=null,weatherRequest=0,weatherAbort=null, recommendationRequest=0, recommendationAbort=null;
const safeText=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const timeText=m=>`${Math.floor(m/60)}시간${m%60?' '+m%60+'분':''}`;
const savedRoutes=()=>[...bookmarks.values()].map(r=>state.savedRoute?.id===r.id?state.savedRoute:r);
const effectiveRoutes=()=>[...new Map([...savedRoutes(),...routes].map(r=>[r.id,r])).values()];
const routeForDetail=id=>state.tab==='saved'?savedRoutes().find(r=>r.id===id):effectiveRoutes().find(r=>r.id===id);
const courseMinutes=r=>r.apiMinutes ?? (r.minutes-($('#walking').checked?0:r.walk));
const weatherName=w=>({sunny:'맑음',cloudy:'흐림',rainy:'비'}[w]||'흐림');
function setWeatherIcon(weather){
  const name={sunny:'sun',cloudy:'cloud',rainy:'rain'}[weather]||'cloud';
  $('#weatherIcon use').setAttribute('href','#i-'+name);
}
const formatKST=t=>new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(t));
function toast(msg){$('#toast').textContent=msg;$('#toast').classList.add('visible');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').classList.remove('visible'),3200)}
function energyInputs(){
 const manual={batteryPercent:+$('#battery').value,estimatedRangeKm:+$('#range').value,reservePercent:+$('#reserve').value};
 return recommendationBatteryInputs(teslaBatteryReading,manual);
}
function evPlan(r){
 const {batteryPercent:battery,estimatedRangeKm,reservePercent,source}=energyInputs(),remaining=estimatedRangeKm*battery/100;
 const assessment=assessBattery({routeStatus:r.route?.status,distanceKm:r.route?.distanceKm,batteryPercent:battery,remainingRangeKm:remaining,reservePercent,observedAt:Date.now()});
 return {...assessment,charge:assessment.status==='CHARGING_MAY_BE_NEEDED',battery,remaining,source};
}
function paintRecommendationVehicle(){
 $('#batteryOption').hidden=state.vehicle!=='ev';
 const energy=energyInputs();
 $('#batteryInputSource').textContent=energy.source;
 $('#batteryValue').textContent=energy.batteryPercent+'%';
 $('#useTeslaRecommendation').hidden=!state.teslaVehicleName||state.vehicleChoice||state.vehicle==='ev';
 $$('[data-vehicle]').forEach(button=>{
  const selected=button.dataset.vehicle===state.vehicle;
  button.classList.toggle('selected',selected);button.setAttribute('aria-pressed',selected);
 });
}
function setRecommendationVehicle(vehicle){
 const changed=state.vehicle!==vehicle;
 state.vehicle=vehicle;state.vehicleChoice=true;
 try{localStorage.setItem('flowad-recommendation-vehicle',vehicle);}catch{}
 syncFooter();
 if(changed)updateResults();
}
function evText(ep){return ({ROAD_ROUTE_REQUIRED:'실제 도로 왕복 경로가 없어 충전 필요성을 판단할 수 없어요.',INSUFFICIENT_INPUT:'배터리 또는 주행거리 정보가 부족해 판단할 수 없어요.',STALE_DATA:'차량 정보가 오래되어 충전 필요성을 판단할 수 없어요.',ESTIMATED_SUFFICIENT:'입력과 예비 잔량 기준 주행 가능 범위로 추정해요.',CHARGING_MAY_BE_NEEDED:'예비 잔량을 고려하면 충전이 필요할 수 있어요.'})[ep.status];}
function scoreRoute(r){const w=weatherFor(r);let weather=.76;
if(w.weather==='sunny')weather=w.temp>=28?.25+.7*r.shade:w.temp<8?.8-.4*r.exposure-.2*r.altitude:.96-.15*r.shade;
if(w.weather==='cloudy')weather=.9-.12*r.altitude;
if(w.weather==='rainy')weather=.75-.3*r.altitude-.15*r.exposure;
weather=Math.max(.05,weather-w.wind/16*r.exposure*.5);
const preference=state.mood==='all'?.83:r.mood===state.mood?1:.24;
const scenery=w.temp>=28?r.shade:w.temp<8?1-r.altitude:w.weather==='sunny'?(.8+r.exposure*.2):.8;
const distanceComfort=state.location?Math.max(.3,1-(r.approach||0)/180):1;
const convenience=state.vehicle==='ev'&&evPlan(r).charge?r.ease*.78:r.ease;
const sunset=$('#departure').value==='sunset'&&r.scene!=='forest'?.04:0;
return Math.round(Math.min(.99,weather*.35+scenery*.25+preference*.2+(convenience*.5+distanceComfort*.5)*.1+r.novelty*.1+sunset)*100)}
function reasons(r){const w=weatherFor(r);const a=[];if(state.location)a.push(`${safeText(state.location.label)}에서 출발해 돌아오는 거리와 시간을 계산했어요.`);if(w.time)a.push(`코스 주변 ${formatKST(w.time)} 예보: ${weatherName(w.weather)} ${w.temp}°C · 바람 ${w.wind}m/s.`);
if(w.temp>=28)a.push(r.shade>.6?'더운 날, 그늘 비중이 높은 숲 구간에 가중치를 줬어요.':'탁 트인 풍경을 좋아한다면, 야외 정차는 짧게 계획해 보세요.');
else if(w.temp<8)a.push('기온이 낮아 높은 지대보다 부담이 적은 코스를 우선했어요.');
else if(w.weather==='rainy')a.push('비 오는 날에는 차 안에서 풍경을 즐기기 좋은 구간을 우선했어요.');
else a.push(r.mood==='open'?'포근한 날, 햇살과 넓은 풍경을 즐기기 좋은 코스예요.':r.mood==='coast'?'선선한 공기와 해안 풍경이 잘 어울리는 코스예요.':'편안한 숲길과 물가 풍경을 번갈아 즐길 수 있어요.');
if(w.wind>=7)a.push('바람 노출도를 감점해 비교적 노출이 적은 코스를 골랐어요.');
if(state.mood!=='all'&&r.mood===state.mood)a.push('선택한 풍경 취향을 추천에 반영했어요.');
if($('#departure').value==='sunset'&&r.scene!=='forest')a.push('노을 무렵의 개방된 전망에 가중치를 더했어요.');
if(state.vehicle==='ev')a.push(evText(evPlan(r)));
return a}
function calculate(){const limit=+$('#duration').value;let excluded=0;
if(!state.location){recommendations=[];return {excluded,candidates:[]}}
const candidates=effectiveRoutes().filter(r=>{if(courseMinutes(r)>limit)return false;const w=weatherFor(r);if(w.severe||state.originSevere||(w.wind>=10&&r.exposure>=.7)||(w.weather==='rainy'&&r.altitude>.6)){excluded++;return false}return true}).map(r=>({...r,score:scoreRoute(r)})).sort((a,b)=>b.score-a.score||a.km-b.km);
const selected=[];const remaining=[...candidates];while(remaining.length&&selected.length<3){remaining.sort((a,b)=>(b.score-(selected.some(x=>x.mood===b.mood)?7:0))-(a.score-(selected.some(x=>x.mood===a.mood)?7:0)));selected.push(remaining.shift())}recommendations=selected;return {excluded,candidates}}
function activeCourse(){return routeForDetail(state.selected)}
function canPreview(){return !activeCourse()?.savedTemplate&&(recommendations.some(r=>r.id===state.selected)||state.tab==='saved'&&saved.has(state.selected))}
function render(){for(const id of compareIds)if(!recommendations.some(r=>r.id===id))compareIds.delete(id);$('#compareRoutes').hidden=state.tab==='saved'||recommendations.length<2;$('#compareRoutes').disabled=compareIds.size<2;$('#refreshRecommendations').hidden=!state.location||(!recommendations.length&&!state.savedRoute);const list=state.tab==='saved'?savedRoutes():recommendations;
$('#routeCards').innerHTML=list.map(route=>{
  const selected=state.selected===route.id;
  const duration=route.savedTemplate?'현재 위치로 재계산 필요':timeText(courseMinutes(route));
  const charge=state.vehicle==='ev'&&evPlan(route).charge;
  return `<article class="route-card ${selected?'active':''}">
    <button class="route-select" data-preview="${route.id}" aria-label="${safeText(route.name)}, ${safeText(route.area)}, ${duration}${route.savedTemplate?'':', '+(route.roundTrip===false?'편도':'왕복')+' 약 '+route.km+'킬로미터'}${charge?', 충전 계획':''}" aria-pressed="${selected}">
      <div class="route-copy">
        <h2>${safeText(route.name)}</h2>
        <div class="route-meta"><span>${safeText(route.area)}</span><span>· ${duration}${route.savedTemplate?'':' · '+route.km+'km'}</span>${charge?`<span class="charge-note">${icon('bolt')}충전 계획</span>`:''}</div>
        <span class="route-metric-status">${route.route?.status==='ROAD_ROUTED'?'도로 연결 확인':'거리·시간 추정'}</span>
      </div>
      ${icon('check','selected-check')}
    </button>${state.tab==='all'?`<div class="route-card-actions"><label><input type="checkbox" data-compare="${route.id}" ${compareIds.has(route.id)?'checked':''}> 비교</label></div>`:''}
  </article>`;
}).join('');
document.body.classList.toggle('has-courses',!!list.length);$('#routeCards').hidden=!list.length;$('#locationEmpty').hidden=!!state.location||state.tab==='saved';$('#emptyState').hidden=state.tab!=='saved'||!!list.length;$('#noMatch').hidden=state.tab!=='all'||!state.location||!!list.length;
$('#savedCount').textContent=saved.size?String(saved.size):'';$('#recommendationCount').textContent=recommendations.length;$('#allTab').classList.toggle('selected',state.tab==='all');$('#allTab').setAttribute('aria-pressed',state.tab==='all');$('#savedNav').classList.toggle('selected',state.tab==='saved');$('#savedNav').setAttribute('aria-pressed',state.tab==='saved');
$('#resultsTitle').innerHTML=state.tab==='saved'?'저장한 길':state.location?'오늘의 추천':'지금 여기서,<br> 좋은 길로.';$('#panelEyebrow').textContent=state.tab==='saved'?'YOUR COLLECTION':state.location?'YOUR NEXT DRIVE':'A LITTLE DETOUR';
$('#resultsSubtitle').innerHTML=state.tab==='saved'?'저장한 명소를 현재 출발지로 다시 계산합니다.'+(bookmarkState.legacyCount?' 이전 예시 코스 북마크 '+bookmarkState.legacyCount+'건은 별도로 보존했습니다.':''):state.location?state.temp>=28?'더운 날, 그늘이 있는 길을 먼저.':state.wind>=10?'바람 노출이 적은 길을 먼저.':state.weather==='rainy'?'빗길 조건을 반영해 골랐어요.':'날씨와 취향에 어울리는 '+recommendations.length+'개의 길.':'목적지는 비워두세요.<br>오늘 어울리는 길을 찾아드릴게요.';
syncFooter();syncSelection(false);if(state.compareMode)renderComparison();
}
function syncFooter(){const mode={now:'지금 출발',morning:'아침 출발',afternoon:'오후 출발',sunset:'노을 무렵 출발'}[$('#departure').value];$('#tripContextLabel').textContent=mode+' · '+($('#tripMode').value==='oneway'?'편도':'왕복')+' '+(+$('#duration').value===480?'하루':(+$('#duration').value/60)+'시간');$('#vehicleLabel').textContent=state.vehicle==='ev'?'전기차 기준 · '+energyInputs().batteryPercent+'%':'일반 차량 기준';paintLocationEnvironment();paintRecommendationVehicle();$$('[data-duration]').forEach(b=>{const on=b.dataset.duration===$('#duration').value;b.classList.toggle('selected',on);b.setAttribute('aria-pressed',on)});$('#iceNote').hidden=state.vehicle==='ev';syncSteppers()}
function syncSelection(updateScene=true){
 const r=activeCourse(),valid=canPreview();
 const pending=state.location&&$('#locationEnvironment').value!==originSource(state.location);
 $('#selectedDetail').hidden=!valid||!!pending;
 $('#heroLocate').hidden=valid&&!pending;
 $$('[data-preview]').forEach(button=>{
  const selected=button.dataset.preview===state.selected;
  button.setAttribute('aria-pressed',selected);
  button.closest('.route-card').classList.toggle('active',selected);
 });
 if(!r||!valid){
  cancelPreviewGeometry();
  sceneAPI?.clear();
  $('#courseFallback').hidden=true;
  $('#tourBtn').disabled=true;
  for(const id of ['tourProgress','geometryRetry','terrainRetry','terrainScale','previewMode'])$('#'+id).hidden=true;
  if(r?.savedTemplate){
   $('#sceneCaption').textContent=r.name;
   $('#sceneSubcaption').textContent='출발 위치를 선택하고 저장한 명소 조합을 다시 계산하세요.';
  }
  return;
 }
 $('#selectedDetail').setAttribute('aria-label',r.name+' 자세히 보기');
 $('#selectedDetailLabel').textContent=r.name+' 상세 보기';
 $('#sceneCaption').textContent=r.name;
 refreshCoursePreview(r);
 showTerrainSummary(r.id);
 const w=weatherFor(r);
 setWeatherIcon(w.weather);
 $('#sceneTemp').textContent=w.temp+'°';
 $('#sceneWeatherText').textContent=(w.time?'도착 무렵 '+weatherName(w.weather):'예시 · '+weatherName(w.weather))+' · '+w.wind+'m/s';
 if(updateScene){
  sceneAPI?.setRoute(r);
  sceneAPI?.weather(w);
  loadPreviewGeometry(r);
 }
 $('#driveArea').textContent=r.area;
 $('#driveName').textContent=r.name;
 $('#driveTime').textContent=timeText(courseMinutes(r));
 $('#driveKm').textContent=r.km+'km';
 $('#driveStop').textContent=r.route?.points?.find(p=>['SCENIC_WAYPOINT','DESTINATION'].includes(p.type))?.name||'경유지';
}
function selectRoute(id){const selected=routeForDetail(id);if(!selected)return;state.selected=id;state.explicitCourseSelection=true;syncSelection();syncFooter();}
function applyRecommendationResponse(data,next){
 const previous=state.selected;
 recommendations=next;routes=next;
 if(state.tab==='all'&&next.length)state.selected=next.some(r=>r.id===previous)?previous:next[0].id;
 else if(!next.length&&state.drivingPreview)setDrivingPreview(false);
 render();
 if(state.tab==='all')$('#resultStatus').textContent=next.length?'추천 '+next.length+'개 · '+(next[0].route?.status==='ROAD_ROUTED'?'도로 연결 확인 · 시간은 예상이에요.':'거리와 시간은 추정이에요. 코스를 골라 도로를 확인할 수 있어요.'):(data.status==='WEATHER_UNSAFE'?'날씨가 좋지 않아 코스 추천을 쉬고 있어요.':'조건에 맞는 코스를 찾지 못했어요. 출발지나 여정 시간을 바꿔 보세요.');
 syncSelection();
}
async function updateResults({savedCourse,force=false,background=false}={}){
 if(state.locating)return;
 if($('#settingsDialog').open){state.settingsDirty=true;return;}
 if(Date.now()<(state.recommendationRetryAt??0)){$('#resultStatus').textContent=recommendationRateMessage();return;}
 state.settingsDirty=false;
 if(!state.location){recommendations=[];render();return;}
 const toWeather=w=>({condition:w.weather,temperatureC:w.temp,windMps:w.wind,severe:!!w.severe,source:state.weatherSource==='live'?(w.scope==='origin'?'Open-Meteo origin forecast':'Open-Meteo forecast'):state.weatherSource==='manual'?'user input':'example',observedAt:w.time?new Date(w.time).toISOString():null});
 const courseWeather=Object.fromEntries(effectiveRoutes().map(r=>[r.id,toWeather(weatherFor(r))]));
 const poiIds=savedCourse?.waypoints.map(p=>p.id).filter(Boolean);
 const body={requestId:crypto.randomUUID(),originSource:state.location.kind,roundTrip:savedCourse?.roundTrip??($('#tripMode').value!=='oneway'),poiIds,latitude:state.location.lat,longitude:state.location.lng,availableMinutes:+$('#duration').value,scenery:state.mood,...vehicleRecommendationConditions(),weather:toWeather({weather:state.weather,temp:state.temp,wind:state.wind,severe:state.originSevere}),courseWeather,originSevere:!!state.originSevere,walking:$('#walking').checked,departure:$('#departure').value};
 const requestKey=JSON.stringify({...body,requestId:undefined});
 if(state.recommendationLoading&&state.pendingRecommendationKey===requestKey)return;
 if(!savedCourse&&!force&&!state.recommendationLoading&&state.lastRecommendationKey===requestKey)return;
 const token=++recommendationRequest;recommendationAbort?.abort();
 const controller=new AbortController();recommendationAbort=controller;const timer=setTimeout(()=>controller.abort(),120000);
 state.recommendationLoading=true;state.pendingRecommendationKey=requestKey;
 $('#routeCards').ariaBusy='true';$('#refreshRecommendations').disabled=true;$('#noMatch').hidden=true;
 if(!savedCourse&&state.tab==='all')$('#resultStatus').textContent=recommendations.length?'새 코스를 찾고 있어요. 지금 코스도 계속 살펴볼 수 있어요.':'주변 풍경을 골라 코스를 만들고 있어요…';
 try{
  const response=await fetch('./api/recommendations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.signal});
  if(token!==recommendationRequest)return;
  if(!response.ok){let error={};try{error=await response.json();}catch{}if(token!==recommendationRequest)return;if(error.error==='ROAD_PROVIDER_RATE_LIMIT')state.recommendationRetryAt=Date.now()+Math.max(1,Number(response.headers?.get?.('Retry-After'))||30)*1000;throw Error(error.error||'SERVICE_UNAVAILABLE');}
  const data=await response.json();if(token!==recommendationRequest)return;
  const next=data.courses.map(courseFromApi);
  if(savedCourse){
   const match=next.find(r=>r.waypoints.length===poiIds.length&&r.waypoints.every((p,i)=>p.id===poiIds[i]));
   if(!match)return {status:data.status,changed:next.length>0};
   return {course:match};
  }
  state.lastRecommendationKey=requestKey;
  if(background&&recommendations.length&&(state.explicitCourseSelection||state.compareMode||state.drivingPreview||$('#detailDialog').open)){
   state.pendingForecastResults={data,next};state.reviewedForecastCourse=null;
   $('#refreshRecommendations').textContent='새 예보 반영 코스 보기';
   $('#resultStatus').textContent='새 예보를 반영한 추천이 준비됐어요. 보고 있던 코스는 그대로 열려 있어요.';
   paintTransferWeather();
   return;
  }
  state.pendingForecastResults=null;$('#refreshRecommendations').textContent='주변 코스 다시 찾기';
  applyRecommendationResponse(data,next);
  if(!state.courseForecastLoaded&&next.length&&state.weatherSource==='live'){state.courseForecastLoaded=true;loadWeather({background:true});}
 }catch(error){
  if(token!==recommendationRequest)return;
  if(savedCourse)return {error:error.message};
  console.warn(JSON.stringify({event:'recommendation_failed',code:/^[A-Z_]+$/.test(error.message)?error.message:'SERVICE_UNAVAILABLE'}));
  render();$('#noMatch').hidden=true;
  $('#resultStatus').textContent=error.message==='ROAD_PROVIDER_RATE_LIMIT'?recommendationRateMessage():error.message==='RECOMMENDATION_BUSY'?'코스를 찾는 요청이 많아요. 잠시 후 다시 시도해 주세요.':recommendations.length?'새 코스를 불러오지 못했어요. 기존 코스는 유지했어요. 잠시 후 다시 찾아보세요.':'코스를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.';
 }finally{clearTimeout(timer);if(token===recommendationRequest){state.recommendationLoading=false;state.pendingRecommendationKey=null;$('#routeCards').ariaBusy='false';$('#refreshRecommendations').disabled=false;}}
}
function refreshRecommendations(){
 if(!state.location||state.locating)return;
 const pending=state.tab==='all'?state.pendingForecastResults:null;
 state.pendingForecastResults=null;state.explicitCourseSelection=false;
 $('#refreshRecommendations').textContent='주변 코스 다시 찾기';
 if(pending){applyRecommendationResponse(pending.data,pending.next);return;}
 setTab('all');return updateResults({force:true});
}
function openSavedCourse(course){
 selectRoute(course.id);renderDetail(course.id);openDialog($('#detailDialog'));
 const output=$('#savedRouteStatus');
 if(!output)return;
 if(!state.location){openManualDeparture(course.id);return;}
 recalculateSavedCourse(course,output);
}
async function recalculateSavedCourse(course,output){
 if(!course)return;
 const origin=state.location;
 if(!origin){openManualDeparture(course.id);return;}
 output.textContent='저장한 명소를 현재 출발지에서 다시 연결하고 있어요…';
 const result=await updateResults({savedCourse:course});
 if(!output.isConnected||state.location!==origin)return;
 if(!result?.course){
  output.textContent=result?.changed?'저장한 방문 순서를 유지할 수 없어요. 다른 출발지나 여정 시간을 선택해 보세요.':result?.error?'경로를 불러오지 못했어요. 잠시 후 다시 계산해 주세요.':result?.status==='WEATHER_UNSAFE'?'현재 날씨에는 이 코스를 추천하기 어려워요.':'현재 조건에서 저장한 명소를 모두 연결하지 못했어요. 출발지나 여정 시간을 바꿔 보세요.';
  return;
 }
 state.savedRoute={...result.course,id:course.id};render();renderDetail(course.id);
}
function recommendationRateMessage(){return '도로 정보를 불러오는 중 문제가 발생했어요. '+Math.max(1,Math.ceil(((state.recommendationRetryAt??Date.now())-Date.now())/1000))+'초 뒤 다시 시도해 주세요.';}
function applyRecommendationSettings(){
 $('#settingsDialog').close();
 if(state.locating){toast('위치를 확인하고 있어요. 측정 후 추천을 진행합니다.');return;}
 if(!state.location){requestPreferredLocation();return;}
 const dirty=state.settingsDirty;state.settingsDirty=false;
 if(dirty||!recommendations.length&&!state.recommendationLoading)return updateResults();
}
$('#settingsDialog').addEventListener('close',()=>{if(state.settingsDirty&&state.location&&!state.locating){state.settingsDirty=false;updateResults();}});

$('#routeCards').addEventListener('change',e=>{const checkbox=e.target.closest('[data-compare]');if(!checkbox)return;const id=checkbox.dataset.compare;if(checkbox.checked){if(compareIds.size>=3){checkbox.checked=false;toast('최대 3개 코스를 비교할 수 있어요.');return;}compareIds.add(id);}else compareIds.delete(id);$('#compareRoutes').disabled=compareIds.size<2;});
function renderComparison(){
 const list=recommendations.filter(r=>compareIds.has(r.id));
 if(list.length<2){exitComparison();return;}
 if(!list.some(r=>r.id===state.selected))state.selected=list[0].id;
 $('#comparisonTabs').innerHTML=list.map(r=>'<button class="comparison-course '+(r.id===state.selected?'active':'')+'" data-compare-preview="'+safeText(r.id)+'" aria-pressed="'+(r.id===state.selected)+'">'+previewMarkup(r)+'<strong>'+safeText(r.name)+'</strong><span>'+timeText(courseMinutes(r))+' · '+r.km+'km · '+({forest:'숲',coast:'바다',open:'전망'})[r.mood]+'</span></button>').join('');
 const r=list.find(r=>r.id===state.selected);
 $('#comparisonSummary').textContent=(r.waypoints??[]).map((p,i)=>(i+1)+'. '+p.name).join(' → ');
}
function exitComparison(commit=false){
 state.compareMode=false;document.body.classList.remove('comparing');$('#visualComparison').hidden=true;
 if(!commit&&recommendations.some(r=>r.id===state.beforeCompareSelection))state.selected=state.beforeCompareSelection;
 syncSelection();
}
$('#compareRoutes').addEventListener('click',()=>{if(compareIds.size<2)return;state.beforeCompareSelection=state.selected;state.compareMode=true;document.body.classList.add('comparing');$('#visualComparison').hidden=false;renderComparison();syncSelection();});
$('#comparisonTabs').addEventListener('click',e=>{const b=e.target.closest('[data-compare-preview]');if(!b)return;state.selected=b.dataset.comparePreview;renderComparison();syncSelection();});
$('#leaveComparison').addEventListener('click',()=>exitComparison());
$('#chooseComparedCourse').addEventListener('click',()=>{exitComparison(true);render();showDetail(state.selected);});
$('#refreshRecommendations').addEventListener('click',refreshRecommendations);

function saveRoute(id){if(saved.has(id)){saved.delete(id);bookmarks.delete(id);}else{const course=effectiveRoutes().find(r=>r.id===id);if(!course)return;saved.add(id);bookmarks.set(id,bookmarkCourse(course));}let ok=true;try{localStorage.setItem('flowad-bookmarks-v2',JSON.stringify([...bookmarks.values()].map(bookmarkTemplate)))}catch{ok=false}render();if(detailId===id&&$('#detailDialog').open){const b=$('#detailDialog [data-save]');const on=saved.has(id);b.classList.toggle('saved',on);b.setAttribute('aria-pressed',on);b.innerHTML=icon('bookmark')+(on?'저장됨':'저장하기')}toast(ok?(saved.has(id)?'저장한 길에 담았어요.':'저장한 길에서 지웠어요.'):'이번 세션에 저장했어요. 브라우저 보관은 사용할 수 없어요.')}
function setTab(tab){if(tab==='saved')cancelLocationRequest();state.tab=tab;const list=tab==='saved'?savedRoutes():recommendations;if(list.length&&!list.some(r=>r.id===state.selected))state.selected=list[0].id;render();syncSelection();$('#resultStatus').textContent=tab==='saved'?'이 브라우저에 저장된 코스입니다.':state.location?'현재 위치에서 출발 · 거리·시간 추정':''}
function weatherFor(r){if(state.weatherSource==='live'){const found=state.forecastIds?.indexOf(r.id)??-1;const index=found+1;const arrival=departureTimestamp($('#departure').value)+(r.route?.legs?.[0]?.durationSeconds??r.km/2/55*3600)*1000;const w=weatherAt(state.forecasts[index],arrival);if(w)return {...w,scope:found>=0?'course':'origin'}}return{weather:state.weather,temp:state.temp,wind:state.wind,severe:false}}
function paintWeather(){const live=state.weatherSource==='live';setWeatherIcon(state.weather);$('#sceneTemp').textContent=state.temp+'°';$('#sceneWeatherText').textContent=(live?'예보 · ':'예시 · ')+weatherName(state.weather)+' · '+state.wind+'m/s';$('#tempValue').textContent=state.temp+'°C';$('#windValue').textContent=state.wind+'m/s';$('#temperature').value=state.temp;$('#wind').value=state.wind;$$('[data-weather]').forEach(b=>{const on=b.dataset.weather===state.weather;b.classList.toggle('selected',on);b.setAttribute('aria-pressed',on)});$('#dataSourceLabel').textContent=live?'Open-Meteo 예보':state.weatherSource==='manual'?'설정한 날씨':state.weatherSource==='loading'?'예보 조회 중 · 예시 날씨':state.weatherSource==='error'?'예보 조회 실패 · 예시 날씨 적용':state.location?.kind==='demo'?'서울 체험 위치 · 예시 날씨':'위치 대기 · 전국 공개 명소 탐색';$('#sourcePill').textContent=live?'예보 반영':state.weatherSource==='loading'?'예보 조회 중':state.location?.kind==='demo'?'체험 코스':state.weatherSource==='manual'?'설정 날씨':'코스 탐색';$('#weatherModeInfo').textContent=live?'출발지와 도착 무렵의 코스 주변 예보를 반영합니다. 직접 바꾸면 시뮬레이션으로 전환합니다.':state.weatherSource==='error'?'예보를 불러오지 못했습니다. 현재 날씨는 예시입니다.':state.weatherSource==='manual'?'직접 설정한 날씨로 추천하고 있습니다.':'현재 위치 확인 후 예보를 조회합니다. 지금은 예시 날씨입니다.';syncSteppers();paintWeatherNotice();sceneAPI?.weather(state)}
function paintWeatherNotice(){
 if(state.weatherSource==='live'&&state.weatherWarning){$('#dataSourceLabel').textContent=state.weatherWarning;$('#weatherModeInfo').textContent='출발지 예보를 유지합니다. 코스별 예보는 확인하지 못했으므로 출발지 예보를 사용합니다.';}
 if(state.weatherSource==='error'&&state.weatherError){$('#dataSourceLabel').textContent=state.weatherError+' · 예시 날씨 적용';$('#weatherModeInfo').textContent=state.weatherError+'입니다. 예보 다시 불러오기로 재조회하거나 날씨를 직접 설정할 수 있습니다.';}
}
function updateWeather(){state.weatherSource='manual';state.originSevere=false;weatherRequest++;weatherAbort?.abort();paintWeather();updateResults()}
function openDialog(d){if(state.drivingPreview){toast('정차 화면에서 설정할 수 있어요.');return}$$('dialog[open]').forEach(x=>x.close());d.showModal();document.body.classList.add('modal-open')}
function showSettings(page='trip'){setSettingsTab(page);openDialog($('#settingsDialog'))}
function setSettingsTab(page){state.settingsTab=page;$$('[data-setting-tab]').forEach(b=>{const on=b.dataset.settingTab===page;b.classList.toggle('selected',on);b.setAttribute('aria-selected',on);b.tabIndex=on?0:-1});['trip','vehicle','weather'].forEach(key=>$('#settings'+key[0].toUpperCase()+key.slice(1)).hidden=page!==key);$('.settings-content').scrollTop=0}
function syncSteppers(){$$('[data-step]').forEach(b=>{const [id,amount]=b.dataset.step.split(':'),input=$('#'+id);const v=+input.value;b.disabled=+amount<0?v<=+input.min:v>=+input.max})}
function renderDetail(id){const r=routeForDetail(id);if(!r)return;detailId=id;
 if(r.savedTemplate){
  $('#detailContent').innerHTML=`<header class="detail-top"><h2>${safeText(r.name)}</h2><button class="dialog-close" data-close-detail aria-label="코스 상세 닫기">${icon('close')}</button></header><div class="detail-scroll"><ol class="timeline">${r.waypoints.map(p=>`<li><b>${safeText(p.name)}</b></li>`).join('')}</ol><p id="savedRouteStatus" role="status"></p><button class="button-secondary" data-saved-recalculate="${id}">이 코스 다시 계산</button><button class="button-secondary" data-saved-departure="${id}">출발 위치 선택</button></div><footer class="detail-footer"><button class="detail-save saved" data-save="${id}" aria-pressed="true">${icon('bookmark')}저장됨</button></footer>`;
  return;
 }
 const min=courseMinutes(r),ep=evPlan(r);const departure=departureTimestamp($('#departure').value),arrivals=arrivalTimes(r,departure);const stops=r.spots.map((s,i)=>{const time=Number.isFinite(arrivals[i])?new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(arrivals[i])):'재계산 후 안내';const pt=r.route?.points[i],kind=pt?.type,label=({ORIGIN:'출발',RETURN:'복귀',DESTINATION:'최종 목적지'})[kind]||'경유 '+i;const roadAddr=pt?.roadAddress?`<p class="stop-road-address">${safeText(pt.roadAddress)}</p>`:'';return `<li><small>${time} · ${label}</small><b>${safeText(s[0])}</b>${roadAddr}<p>${safeText(s[1])}</p></li>`}).join('');
$('#detailContent').innerHTML=`<header class="detail-top"><div><p class="overline">${safeText(r.area)} · COURSE DETAIL</p><h2>${safeText(r.name)}</h2><p>${r.tags.join(' · ')}</p></div><button class="dialog-close" data-close-detail aria-label="코스 상세 닫기">${icon('close')}</button></header><div class="detail-scroll"><div><div class="detail-metrics"><div><span>코스 예상</span><strong>${timeText(min)}</strong></div><div><span>도로 거리</span><strong>약 ${r.km}km · ${r.route?.status==='ROAD_ROUTED'?'도로 경로':'추정'}</strong></div></div><h3 class="detail-section-title">이 길을 고른 이유</h3><ul class="detail-reasons">${(r.apiReasons||reasons(r)).slice(0,4).map(t=>`<li>${safeText(t)}</li>`).join('')}</ul>${state.vehicle==='ev'?`<div class="ev-box"><strong>${icon('bolt')}${evText(ep)}</strong>${ep.source} · 배터리 ${ep.battery}% · 예상 잔여 ${Number.isFinite(ep.remaining)?Math.round(ep.remaining):'미제공'}km · 예비 ${$('#reserve').value}%<br>충전소 정보는 별도 확인이 필요합니다. 실제 호환성·운영 상태와 충전 시간은 미확인입니다.<br><button class="button-secondary" data-mock-chargers="${r.id}">모의 충전소 확인</button><p id="mockChargingResult"></p></div>`:''}</div><div><h3 class="detail-section-title" style="margin-top:0">이렇게 다녀와요</h3><ol class="timeline">${stops}</ol><p class="detail-notice">${r.route?.status==='ROAD_ROUTED'?'실제 도로 연결을 확인했어요. 현재 통행·주차와 소요 시간은 달라질 수 있어요.':'거리·시간은 추정이에요. 선택한 코스의 도로 확인이 필요해요.'}<br>${r.route?.status==='ROAD_ROUTED'?'전체 경로는 도로 제공자의 거리와 예상 시간입니다. 차량 통행 가능 여부와 도착 시간은 바뀔 수 있습니다.':'실제 도로 연결은 아직 확인 전입니다.'} 미리보기에서 전체 코스와 방문 순서를 확인할 수 있어요.</p></div>${connectionSection(r,state.integration,!!window.FlowadNative?.postMessage,state.teslaConnected,state.teslaNavigationGranted,state.integration==='tesla'?state.teslaVehicleName:state.nativeVehicleName)}</div><footer class="detail-footer"><button class="detail-save ${saved.has(id)?'saved':''}" data-save="${id}" aria-pressed="${saved.has(id)}">${icon('bookmark')}${saved.has(id)?'저장됨':'저장하기'}</button><button class="button-secondary" data-drive-detail="${id}">주행 화면 미리보기${icon('arrow')}</button></footer>`;
 if(state.integration==='tesla'&&state.teslaConnected&&state.teslaNavigationGranted&&state.teslaMultiEnabled)$('#detailContent #teslaNavigationPreview')?.insertAdjacentHTML('beforebegin',multiEntryMarkup(id,true));
 // if(state.integration==='tesla'&&state.teslaGpsTrialAvailable)$('#detailContent .navigation-panel')?.insertAdjacentHTML('beforeend',gpsTrialEntry(id));
 paintTransferWeather();
}
function showDetail(id,{transfer=false}={}){
 const course=routeForDetail(id);if(!course)return;
 if(course.savedTemplate)return openSavedCourse(course);
 selectRoute(id);renderDetail(id);openDialog($('#detailDialog'));
 if(transfer){
  const connection=$('#detailContent .vehicle-access');
  connection?.querySelector('[data-tesla-waypoints],button')?.focus();
 }
}
function setDrivingPreview(on){if(on&&!canPreview()){toast('먼저 현재 위치에서 코스를 추천받아 주세요.');return}if(on){cancelLocationRequest();$$('dialog[open]').forEach(d=>d.close());sceneAPI?.pause();syncSelection()}state.drivingPreview=on;document.body.classList.toggle('drive-preview',on);$('#driveSummary').hidden=!on;$('#returnParked').hidden=!on;$('#driveModeBtn').setAttribute('aria-pressed',on);$('#modeLabel').textContent=on?'주행 UI 미리보기':'정차 화면';$('#modeIndicator').textContent=on?'D':'P';$('#sourcePill').textContent=on?'차량 연동 없음':state.weatherSource==='live'?'예보 반영':'코스 탐색';$('#routePanel').inert=on;$('#terrainCanvas').tabIndex=on?-1:0;$('.app-rail').inert=on;$('#driveModeBtn').setAttribute('aria-label',on?'정차 화면으로 돌아가기':'주행 화면 미리보기');if(on)$('#returnParked').focus();else $('#driveModeBtn').focus()}
function initCarControls(){
$('#allTab').addEventListener('click',()=>setTab('all'));$('#savedNav').addEventListener('click',()=>setTab('saved'));$('#backToResults').addEventListener('click',()=>setTab('all'));
$('#routeCards').addEventListener('click',e=>{
 const preview=e.target.closest('[data-preview]');
 if(preview&&state.tab==='saved')showDetail(preview.dataset.preview);
 else if(preview)selectRoute(preview.dataset.preview);
});
$('#selectedDetail').addEventListener('click',()=>showDetail(state.selected));
$('#heroLocate').addEventListener('click',()=>{if(state.location&&$('#locationEnvironment').value===originSource(state.location))refreshRecommendations();else requestPreferredLocation();});
$$('[data-duration]').forEach(b=>b.addEventListener('click',()=>{if($('#duration').value===b.dataset.duration)return;$('#duration').value=b.dataset.duration;updateResults();}));$('#expandDuration').addEventListener('click',()=>{if($('#duration').value==='480')return;$('#duration').value='480';updateResults();});
$('#settingsBtn').addEventListener('click',()=>showSettings('trip'));$('#quickSettings').addEventListener('click',()=>showSettings('trip'));$('#vehicleSettings').addEventListener('click',()=>showSettings('vehicle'));$('#applySettings').addEventListener('click',applyRecommendationSettings);$$('[data-setting-tab]').forEach(b=>{b.addEventListener('click',()=>setSettingsTab(b.dataset.settingTab));b.addEventListener('keydown',e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const tabs=$$('[data-setting-tab]'),i=tabs.indexOf(b),j=e.key==='Home'?0:e.key==='End'?2:(i+(e.key==='ArrowRight'?1:2))%3;setSettingsTab(tabs[j].dataset.settingTab);tabs[j].focus()})});
$('#moodChips').addEventListener('click',e=>{const b=e.target.closest('[data-mood]');if(!b||state.mood===b.dataset.mood)return;state.mood=b.dataset.mood;$$('[data-mood]').forEach(x=>{x.classList.toggle('selected',x===b);x.setAttribute('aria-pressed',x===b)});updateResults()});
$$('[data-vehicle]').forEach(b=>b.addEventListener('click',()=>setRecommendationVehicle(b.dataset.vehicle)));
$$('[data-weather]').forEach(b=>b.addEventListener('click',()=>{state.weather=b.dataset.weather;updateWeather()}));$$('[data-step]').forEach(b=>b.addEventListener('click',()=>{const [id,amount]=b.dataset.step.split(':'),input=$('#'+id);input.value=Math.min(+input.max,Math.max(+input.min,+input.value+(+amount)));if(id==='battery'){teslaBatteryReading=null;$('#batteryValue').textContent=input.value+'%';updateResults()}else{state[id==='temperature'?'temp':'wind']=+input.value;updateWeather()}}));
['duration','walking','range','reserve'].forEach(id=>$('#'+id).addEventListener('change',()=>{if(id==='range')teslaBatteryReading=null;updateResults()}));$('#departure').addEventListener('change',()=>{if(state.weatherSource==='live')applyOriginWeather();paintWeather();updateResults()});
$('#detailDialog').addEventListener('click',async e=>{
 const close=e.target.closest('[data-close-detail]'),save=e.target.closest('[data-save]'),drive=e.target.closest('[data-drive-detail]');
 const native=e.target.closest('[data-native-route]'),recalculate=e.target.closest('[data-saved-recalculate]'),departure=e.target.closest('[data-saved-departure]');
 if(native&&state.integration==='pleos'&&window.FlowadNative?.postMessage)sendPleosRoute(native);
 if(departure)openManualDeparture(departure.dataset.savedDeparture);
 if(recalculate){
  recalculate.disabled=true;
  try{await recalculateSavedCourse(bookmarks.get(recalculate.dataset.savedRecalculate),$('#savedRouteStatus'));}
  finally{recalculate.disabled=false;}
 }
 if(e.target.closest('[data-mock-chargers]'))showMockChargers(e.target.closest('[data-mock-chargers]').dataset.mockChargers);
 if(close)$('#detailDialog').close();if(save)saveRoute(save.dataset.save);
 if(drive){selectRoute(drive.dataset.driveDetail);$('#detailDialog').close();setDrivingPreview(true);}
});
$('#aboutBtn').addEventListener('click',()=>openDialog($('#aboutDialog')));
const customCourseModal=initCustomCourseModal({
 dialog:$('#customCourseDialog'),
 getOrigin:()=>state.location,
 getConditions:()=>({...vehicleRecommendationConditions(),walking:$('#walking').checked}),
 openLocationPicker:()=>openManualDeparture(),
 onCourseCreated:rawCourse=>{
  const course=courseFromApi(rawCourse);
  routes=[course,...routes.filter(r=>r.id!==course.id)];
  recommendations=[course,...recommendations.filter(r=>r.id!==course.id)];
  state.tab='all';state.selected=course.id;state.explicitCourseSelection=true;
  render();syncSelection();showDetail(course.id);
 },
 toast
});
$('#customCourseBtn')?.addEventListener('click',()=>customCourseModal.open());
$('#openCustomCourse')?.addEventListener('click',()=>customCourseModal.open());
$$('[data-close]').forEach(b=>b.addEventListener('click',()=>$('#'+b.dataset.close).close()));$$('dialog').forEach(d=>{d.addEventListener('close',()=>{if(!$('dialog[open]'))document.body.classList.remove('modal-open');if(d.id==='detailDialog'&&!d.open)detailId=null});d.addEventListener('click',e=>{if(e.target===d){const b=d.getBoundingClientRect();if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)d.close()}})});
const sketch=$('#courseFallback');
function adjustSketch(dx=0,dy=0,factor=1){
 const svg=sketch.querySelector('svg');if(!svg)return;
 const b=svg.viewBox.baseVal,w=Math.max(240,Math.min(800,b.width*factor)),h=w*360/640;
 const scale=b.width/Math.max(1,svg.clientWidth);
 svg.setAttribute('viewBox',[Math.max(-w/2,Math.min(640-w/2,b.x+(b.width-w)/2-dx*scale)),Math.max(-h/2,Math.min(360-h/2,b.y+(b.height-h)/2-dy*scale)),w,h].join(' '));
}
bindTerrainGestures(sketch,()=>!sketch.hidden&&!state.drivingPreview,(dx,dy)=>adjustSketch(dx,dy),factor=>adjustSketch(0,0,factor));
sketch.tabIndex=0;
sketch.addEventListener('keydown',e=>{if(!state.drivingPreview&&['+','-'].includes(e.key)){e.preventDefault();adjustSketch(0,0,e.key==='+'?.85:1.18);}});
$('#tourBtn').addEventListener('click',()=>{if(sceneAPI)sceneAPI.toggleTour();else toast('3D 화면을 준비하고 있어요.')});$('#resetView').addEventListener('click',()=>{sceneAPI?.reset();sketch.querySelector('svg')?.setAttribute('viewBox','0 0 640 360');});$('#driveModeBtn').addEventListener('click',()=>setDrivingPreview(!state.drivingPreview));$('#returnParked').addEventListener('click',()=>setDrivingPreview(false));
const tick=()=>{$('#clockTime').textContent=new Intl.DateTimeFormat('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date())};tick();setInterval(tick,15000);
}
initCarControls();initLocationControls();paintWeather();updateResults();
// A selected preview uses the signed recommendation but carries no vehicle proof.
function cancelPreviewGeometry(){
 if(!geometryRequest)return;
 const {course,controller,timer}=geometryRequest;
 geometryRequest=null;
 course.previewGeometryStatus=null;
 clearTimeout(timer);controller.abort();
}
function loadPreviewGeometry(course){
 if(geometryRequest?.course!==course)cancelPreviewGeometry();
 const credential=roadVerificationCredential(course);
 if(course.previewGeometryStatus||!credential||!course.id.startsWith('dyn-')||state.location?.kind==='demo'||!state.location||actualRoadLegs(course).length)return;
 const controller=new AbortController();
 const request={course,controller,timer:setTimeout(async()=>{
  const timeout=setTimeout(()=>controller.abort(),10000);
  try{
   const response=await fetch('./api/navigation/geometry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(credential),cache:'no-store',signal:controller.signal});
   if(!response.ok)throw Error('GEOMETRY_UNAVAILABLE');
   const previewGeometry=await response.json();
   if(typeof previewGeometry.version!=='string'||!actualRoadLegs({...course,previewGeometry}).length)throw Error('GEOMETRY_UNAVAILABLE');
   if(geometryRequest!==request||activeCourse()!==course)return;
   course.previewGeometry=previewGeometry;course.previewGeometryStatus='READY';
   sceneAPI?.setRoute(course);
  }catch{
   if(geometryRequest!==request||activeCourse()!==course)return;
   course.previewGeometryStatus='UNAVAILABLE';
  }finally{
   clearTimeout(timeout);
   if(geometryRequest===request){
    geometryRequest=null;
    if(activeCourse()===course){refreshCoursePreview(course);showTerrainSummary(course.id);}
   }
  }
 },250)};
 geometryRequest=request;
 course.previewGeometryStatus='LOADING';
 showTerrainSummary(course.id);
}
function readyTerrain(course){
 const model=terrainModels.get(course.id);
 return model?.requestStamp===terrainKey(course)&&!model.previewUnavailable?model:null;
}
function refreshCoursePreview(r){
 const key=terrainKey(r);
 if(sketchKey!==key){$('#courseFallback').innerHTML=previewMarkup(r);sketchKey=key;}
 const ready=readyTerrain(r),flat=state.force2D||!ready;
 $('#previewMode').hidden=!ready;
 $('#courseFallback').hidden=!flat;
 $('#terrainCanvas').style.visibility=flat?'hidden':'visible';
 $('#sceneLocations').style.visibility=flat?'hidden':'visible';
 $('#previewMode').textContent=state.force2D?'3D 지형 보기':'2D 지도 보기';
 $('#tourBtn').disabled=Boolean(flat);
 $('#tourProgress').hidden=Boolean(flat);
 sceneAPI?.setEnabled(!state.force2D);
}
function showTerrainSummary(id){
 const course=activeCourse();
 if(course?.id!==id)return;
 const model=readyTerrain(course),elevation=model?.data.elevationStatus,showScale=model&&elevation!=='UNAVAILABLE'&&!state.force2D;
 $('#terrainScale').hidden=!showScale;
 if(showScale)$('#terrainScale').textContent=`해발 ${Math.round(model.min)}–${Math.round(model.max)}m · 높이 2배 · 격자 약 ${Math.round(model.data.grid.spacingGroundMeters??90)}m`;
 const road=actualRoadLegs(course).length>0;
 const geometry=road?'OSRM 도로 경로':course.previewGeometryStatus==='LOADING'?'도로선 불러오는 중':course.previewGeometryStatus==='UNAVAILABLE'?'도로선 미확보 · 방문 순서':'경유지 방문 순서';
 const relief=elevation==='PARTIAL'?'일부 고도 미확인':elevation==='UNAVAILABLE'?'고도 자료 없음':'';
 const coverage=[geometry,!state.force2D?relief:''].filter(Boolean).join(' · ');
 $('#sceneSubcaption').textContent=coverage;
 $('#geometryRetry').hidden=course.previewGeometryStatus!=='UNAVAILABLE';
 $('.scene-credit').textContent=(showScale?'Copernicus GLO-90 · ':'')+(road?'OSRM · © OpenStreetMap':'전체 방문 순서');
}
function terrainStatus(status){
 const r=activeCourse();if(!r||terrainKey(r)!==status.key)return;
 const previous=terrainModels.get(r.id);
 if(status.state==='ready'){
  status.model.requestStamp=status.key;status.model.previewUnavailable=false;
  terrainModels.set(r.id,status.model);
  while(terrainModels.size>3)terrainModels.delete(terrainModels.keys().next().value);
  $('#terrainRetry').hidden=!['PARTIAL','UNAVAILABLE'].includes(status.model.data.elevationStatus);
 }else{
  if(previous)previous.previewUnavailable=true;
  $('#terrainRetry').hidden=status.state==='loading'||status.error==='WEBGL_CONTEXT_LOST';
 }
 refreshCoursePreview(r);showTerrainSummary(r.id);
 if(status.error==='WEBGL_CONTEXT_LOST')$('#sceneSubcaption').textContent+=' · 3D 복구 대기 중';
}
function startTerrain(){
 return import('./terrain-view.js').then(({createTerrainView})=>{sceneAPI=createTerrainView({canvas:$('#terrainCanvas'),host:$('#landscape'),labelLayer:$('#sceneLocations'),isInteractive:()=>!state.drivingPreview,onStatus:terrainStatus});if(canPreview())syncSelection();else sceneAPI.weather(state);}).catch(()=>{const r=activeCourse();if(r)refreshCoursePreview(r);$('#sceneLoading')?.remove();$('#sceneSubcaption').textContent='간단한 경유지 지도로 보여드려요.';$('#terrainRetry').hidden=false;$('#tourBtn').disabled=true;});
}
$('#terrainRetry').addEventListener('click',()=>{const r=activeCourse();if(!r)return;state.force2D=false;if(sceneAPI)sceneAPI.retry();else startTerrain();});
$('#geometryRetry').addEventListener('click',()=>{const r=activeCourse();if(r?.previewGeometryStatus==='UNAVAILABLE'){r.previewGeometryStatus=null;loadPreviewGeometry(r);}});
$('#previewMode').addEventListener('click',()=>{const r=activeCourse();if(!r)return;state.force2D=!state.force2D;refreshCoursePreview(r);showTerrainSummary(r.id);});
window.addEventListener('pagehide',()=>{cancelPreviewGeometry();sceneAPI?.dispose();sceneAPI=null;});
window.addEventListener('pageshow',event=>{if(!event.persisted)return;const canvas=$('#terrainCanvas');canvas.replaceWith(canvas.cloneNode(false));terrainModels.clear();startTerrain();});
startTerrain();

function departureCities(){return [{name:'서울',lat:37.5665,lng:126.978},{name:'수원',lat:37.2636,lng:127.0286},{name:'인천',lat:37.4563,lng:126.7052},{name:'성남',lat:37.4201,lng:127.1265},{name:'일산',lat:37.6584,lng:126.832},{name:'강릉',lat:37.7519,lng:128.8761},{name:'속초',lat:38.207,lng:128.5918},{name:'원주',lat:37.3422,lng:127.9202},{name:'부산',lat:35.1796,lng:129.0756},{name:'울산',lat:35.5384,lng:129.3114},{name:'창원',lat:35.228,lng:128.6811},{name:'대전',lat:36.3504,lng:127.3845},{name:'대구',lat:35.8714,lng:128.6014},{name:'광주',lat:35.1595,lng:126.8526},{name:'제주',lat:33.4996,lng:126.5312}]}
function renderCities(){const query=$('#citySearch').value.trim();const list=departureCities().filter(c=>c.name.includes(query));$('#cityChoices').innerHTML=list.length?list.map(c=>`<button data-city="${c.name}">${c.name}</button>`).join(''):'<p>등록된 출발 지역이 없어요. 현재 위치 기능을 사용해 주세요.</p>'}
function describeOrigin(location){
 if(location.source==='MAP_PICK')return '지도에서 직접 선택한 출발 위치';
 if(location.kind==='gps')return location.fallbackUsed||location.quality==='APPROXIMATE'?'대략적인 위치예요. 지도에서 출발지를 확인할 수 있어요.':'현재 위치에서 출발';
 if(location.kind==='tesla'||location.kind==='pleos')return '차량 위치에서 출발';
 if(location.kind==='demo')return '서울에서 체험하기';
 if(location.kind==='manual'&&location.quality==='APPROXIMATE')return location.label+' 중심에서 출발 · 대략적인 위치';
 return location.label+'에서 출발';
}
function publishLocationStatus(message){
 $('#locationStatus').textContent=message;
 $('#mainLocationStatus').textContent=message;
}
function paintLocation(location){
 const label=location.addressLabel||(location.kind==='manual'&&location.source!=='MAP_PICK'?location.label:'현재 위치');
 $('#locationLabel').textContent=label;$('#locationLabel').title=label;
 const observed=Number.isFinite(location.observedAt)?new Intl.DateTimeFormat('ko-KR',{timeStyle:'short'}).format(new Date(location.observedAt)):'';
 publishLocationStatus([describeOrigin(location),location.addressLabel,location.kind==='gps'&&Number.isFinite(location.accuracy)?'오차 약 '+Math.round(location.accuracy)+'m':'',observed&&observed+' 확인'].filter(Boolean).join(' · '));
}
const naverMapView=createNaverMapView({container:$('#naverMap'),status:$('#naverMapStatus'),confirmButton:$('#confirmMapLocation'),onAvailability({search,error}){
 $('#naverAddressForm').hidden=!search;$('#mapRetry').hidden=!error;
}});
let naverMapOrigin=null;
let addressSearchRevision=0,addressResults=[],lastAddressQuery='',pendingAddressQuery='';
function openManualDeparture(savedId=state.savedDepartureCourse){
 if(state.drivingPreview)return;
 cancelLocationRequest();
 state.awaitingTeslaLocation=false;clearTeslaLocationIntent();state.savedDepartureCourse=typeof savedId==='string'?savedId:null;
 naverMapOrigin=state.location;
 addressSearchRevision++;lastAddressQuery='';pendingAddressQuery='';addressResults=[];
 $('#naverAddressStatus').textContent='';$('#naverAddressResults').replaceChildren();$('#naverAddressQuery').value='';
 openDialog($('#naverMapDialog'));
 void naverMapView.show(state.pendingBrowserFix||state.location);
}
$('#naverMapButton').addEventListener('click',()=>openManualDeparture());
$('#mapRetry').addEventListener('click',()=>void naverMapView.show(state.pendingBrowserFix||state.location));
$('#mapCityFallback').addEventListener('click',()=>{
 showDeparturePicker(state.savedDepartureCourse);
 $('#cityFallback').open=true;
});
$('#naverAddressForm').addEventListener('submit',async event=>{
 event.preventDefault();
 const query=$('#naverAddressQuery').value.trim();
 if(!query||query===pendingAddressQuery||query===lastAddressQuery)return;
 const revision=++addressSearchRevision;pendingAddressQuery=query;
 const status=$('#naverAddressStatus'),results=$('#naverAddressResults');
 status.textContent='주소를 찾고 있어요…';results.replaceChildren();
 try{
  const found=await naverMapView.search(query);
  if(revision!==addressSearchRevision||!$('#naverMapDialog').open)return;
  lastAddressQuery=query;addressResults=found;
  status.textContent=found.length?'출발할 주소를 선택해 주세요.':'일치하는 주소가 없어요. 검색어를 바꾸거나 지도에서 선택해 주세요.';
  results.innerHTML=found.map((item,index)=>`<button type="button" class="button-secondary" data-address-result="${index}">${safeText(item.label)}</button>`).join('');
 }catch{if(revision===addressSearchRevision)status.textContent='주소를 조회하지 못했어요. 다시 검색하거나 지도에서 직접 선택해 주세요.';}
 finally{if(revision===addressSearchRevision)pendingAddressQuery='';}
});
$('#naverAddressQuery').addEventListener('input',()=>{
 if(!pendingAddressQuery||$('#naverAddressQuery').value.trim()===pendingAddressQuery)return;
 addressSearchRevision++;pendingAddressQuery='';$('#naverAddressStatus').textContent='';
});
$('#naverAddressResults').addEventListener('click',event=>{
 const button=event.target.closest('[data-address-result]');if(!button)return;
 const result=addressResults[Number(button.dataset.addressResult)];if(!result)return;
 naverMapView.selectAddress(result);$('#naverAddressStatus').textContent=result.label+' · 출발지로 사용하려면 아래에서 확인해 주세요.';
});
function applyMapLocation(){
 const selected=naverMapView.getSelection();
 if(!selected||state.drivingPreview||state.locating)return;
 if(naverMapOrigin!==state.location){toast('출발 위치가 바뀌었어요. 지도를 다시 열어 선택해 주세요.');return;}
 state.settingsDirty=false;
 $('#naverMapDialog').close();$('#settingsDialog').close();
 applyLocation({...selected,kind:'manual',source:'MAP_PICK',label:'지도에서 선택한 출발지'});
}
$('#confirmMapLocation').addEventListener('click',applyMapLocation);
$('#naverMapDialog').addEventListener('close',()=>{
 if($('#naverMapDialog').open)return;
 addressSearchRevision++;naverMapView.close();
 if(!$('#locationDialog').open)state.savedDepartureCourse=null;
});
$('#locationDialog').addEventListener('close',()=>{
 if(!$('#locationDialog').open&&!$('#naverMapDialog').open&&!state.locating&&!state.awaitingTeslaLocation)state.savedDepartureCourse=null;
});
window.addEventListener('pagehide',()=>naverMapView.close());
async function lookupLocationAddress(location){
 const revision=locationRevision;
 const controller=new AbortController();
 addressAbort=controller;
 const timeout=setTimeout(()=>controller.abort(),4000);
 let label=null,status='주소를 확인하지 못했어요. 좌표로 코스를 추천합니다.';
 try{
  const response=await fetch('./api/location/address',{
   method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,
   body:JSON.stringify({latitude:location.lat,longitude:location.lng})
  });
  if(response.status===204)status='등록된 주소가 없어요. 좌표로 코스를 추천합니다.';
  else if(response.status===503){
   const reason=response.headers.get('X-Flowad-Status');
   status=({JUSO_NOT_CONFIGURED:'도로명주소 서비스 승인키가 설정되지 않았어요.',JUSO_KEY_REJECTED:'도로명주소 서비스 승인키를 확인해 주세요.',JUSO_REQUEST_REJECTED:'도로명주소 서비스에서 조회 요청을 거부했어요.',JUSO_TIMEOUT:'도로명주소 조회 시간이 초과됐어요.'})[reason]||'도로명주소 서비스를 사용할 수 없어요.';
   status+=' 좌표로 코스를 추천합니다.';
  }else if(response.ok){
   const match=await response.json();
   if(typeof match.label==='string'&&match.label.trim()){
    if(match.type==='BUILDING'||match.type==='ROAD_ADDRESS')label=(location.quality==='APPROXIMATE'||location.fallbackUsed?'가까운 주소 · ':'')+match.label;
    if(match.type==='NEARBY_ADDRESS')label='가까운 주소 · '+match.label;
    if(label)status=match.source==='JUSO_MAP'?'도로명주소 서비스 조회 결과':'주소 확인됨';
   }
  }
 }catch{
  // Location and recommendations are usable even when address lookup fails.
 }finally{
  clearTimeout(timeout);
  if(addressAbort===controller)addressAbort=null;
 }
 if(revision!==locationRevision||state.location!==location)return;
 location.addressLabel=label;
 location.addressStatus=status;
 paintLocation(location);
}
function applyLocation(location){
 const savedCourse=state.savedDepartureCourse&&bookmarks.get(state.savedDepartureCourse);
 const previousCourse=!savedCourse&&state.tab==='all'&&state.explicitCourseSelection&&recommendations.find(course=>course.id===state.selected);
 state.savedDepartureCourse=null;
 state.teslaLocationNeedsAuth=false;
 $('#locationEnvironment').value=originSource(location)??'device';
 const currentCourse=recommendations.find(course=>course.id===state.selected)??recommendations[0];
 if(!savedCourse&&!state.settingsDirty&&sameOrigin(state.location,location)&&currentCourse&&
    (!currentCourse.selectionExpiresAt||currentCourse.selectionExpiresAt*1000>Date.now())){
  Object.assign(state.location,{observedAt:location.observedAt??state.location.observedAt});
  setLocating(false);paintLocation(state.location);paintLocationEnvironment();syncSelection(false);
  $('#resultStatus').textContent=state.previousLocationResultStatus||'같은 출발지의 기존 추천을 유지했어요.';
  return;
 }
 invalidateLocationWork();
 setLocating(false);
 state.location=location;state.savedRoute=null;state.lastRecommendationKey=null;routes=[];state.courseForecastLoaded=false;state.forecastIds=[];
 state.explicitCourseSelection=false;state.pendingForecastResults=null;state.reviewedForecastCourse=null;$('#refreshRecommendations').textContent='주변 코스 다시 찾기';
 state.originSevere=false;
 state.forecasts=[];
 state.weatherError=null;state.weatherWarning=null;
 state.temp=22;
 state.wind=2;
 state.weather='sunny';
 recommendations=[];
 const lookupAddress=(['gps','tesla','pleos'].includes(location.kind)||location.source==='MAP_PICK')&&!location.addressLabel&&Number.isFinite(location.lat)&&Number.isFinite(location.lng);
 location.addressStatus=lookupAddress?'주소 확인 중…':location.addressLabel?(location.source==='MAP_PICK'?'지도에서 선택한 주소':'차량에서 제공한 주소'):null;
 state.weatherSource=location.kind==='demo'?'demo':'loading';
 paintLocation(location);
 if(savedCourse){
  state.tab='saved';state.selected=savedCourse.id;render();
  loadWeather({recommend:false}).then(()=>{
   if(state.location===location&&state.tab==='saved'&&state.selected===savedCourse.id&&bookmarks.has(savedCourse.id)){
    openSavedCourse(savedCourse);
   }
  });
 }else if(previousCourse?.waypoints?.length&&location.kind!=='demo'){
  state.tab='all';render();$('#noMatch').hidden=true;
  $('#resultStatus').textContent='새 출발지에서 선택한 코스를 다시 확인하고 있어요…';
  const revision=locationRevision;
  loadWeather({recommend:false}).then(async()=>{
   if(state.location!==location||revision!==locationRevision)return;
   const result=await updateResults({savedCourse:previousCourse});
   if(state.location!==location||revision!==locationRevision)return;
   if(result?.course){
    applyRecommendationResponse({status:result.course.route.status},[result.course]);
    $('#resultStatus').textContent='새 출발지에서 같은 방문 순서로 계산했어요.';
   }else{
    await updateResults();
    if(state.location===location&&revision===locationRevision&&state.tab==='all'){
     $('#resultStatus').textContent='선택한 코스를 새 출발지에서 준비하지 못했어요. '+$('#resultStatus').textContent;
    }
   }
  });
 }else if(location.kind==='demo'){
  paintWeather();
  updateResults();
 }else{
  state.tab='all';
  render();
  $('#noMatch').hidden=true;
  $('#resultStatus').textContent='출발 위치 확인 · 주변 예보 조회 중…';
  loadWeather();
  // Forecast success/failure schedules one recommendation; no catalog estimates.
 }
 if(lookupAddress)lookupLocationAddress(location);
}
function cancelLocationRequest(){
 if(!state.locating)return;
 invalidateLocationWork();
 setLocating(false);
 if(state.location)paintLocation(state.location);
 else $('#locationLabel').textContent='현재 위치 미확인';
 publishLocationStatus('위치 확인을 취소했어요.'+(state.location?' 기존 출발지와 추천을 유지합니다.':''));
 $('#resultStatus').textContent=state.location?state.previousLocationResultStatus:'위치 확인을 취소했어요.';
}
async function requestLocation(){
 if(locationEnvironment.vehicle)return requestPreferredLocation();
 if(state.locating&&state.locationRequestKind==='browser')return;
 state.awaitingTeslaLocation=false;
 $('#locationEnvironment').value='device';
 invalidateLocationWork();
 const revision=locationRevision;
 state.previousLocationResultStatus=$('#resultStatus').textContent;
 state.locationRequestKind='browser';
 if(!state.location){$('#locationLabel').textContent='브라우저 위치 확인 중';$('#locationLabel').title='';}
 setLocating(true);
 publishLocationStatus('현재 위치를 최대 5초 동안 확인해요.'+(state.location?' 기존 출발지와 추천을 유지합니다.':''));
 if($('#locationDialog').open)$('#locationRecovery').textContent=$('#locationStatus').textContent;
 try{
  const fix=await locationService.request({onProgress:({fix,unstable})=>{
   if(revision!==locationRevision||!state.locating)return;
   const message=unstable?'출발 위치를 다시 확인하고 있어요…':fix?'더 정확한 출발 위치를 확인하고 있어요…':'현재 위치를 확인하고 있어요…';
   publishLocationStatus(message+(state.location?' · 기존 출발지와 추천 유지':''));
   if($('#locationDialog').open)$('#locationRecovery').textContent=$('#locationStatus').textContent;
  }});
  if(revision!==locationRevision)return;
  if(fix.fallbackUsed||fix.accuracyAccepted===false){
   const recent=Date.now()-fix.observedAt<=60000&&validCoordinates(fix.lat,fix.lng);
   throw Object.assign(Error(fix.source==='BROWSER_CACHE'?'STALE':'LOW_ACCURACY'),{code:fix.source==='BROWSER_CACHE'?'STALE':'LOW_ACCURACY',fix:recent?fix:null});
  }
  applyLocation({...fix,label:'현재 위치',kind:'gps'});
  if($('#locationDialog').open)$('#locationDialog').close();
 }catch(error){
  if(revision!==locationRevision)return;
  setLocating(false);
  const message=({
   DENIED:'위치 권한이 거부됐어요. 브라우저 권한을 확인하거나 지도에서 출발지를 선택해 주세요.',
   TIMEOUT:'5초 안에 기기 위치를 받지 못했어요. 다시 측정하거나 지도에서 선택해 주세요.',
   UNSUPPORTED:'이 브라우저는 위치 조회를 지원하지 않아요. 지도에서 출발지를 선택해 주세요.',
   UNAVAILABLE:'위치 서비스를 사용할 수 없어요. 기기 위치 설정을 확인하거나 지도에서 선택해 주세요.',
   LOW_ACCURACY:'정확한 출발 위치를 확인하지 못했어요. 대략적인 위치를 확인하거나 지도에서 선택해 주세요.',
   UNSTABLE:'측정 좌표의 변동이 커서 위치를 확정하지 않았어요. 후보 출발지를 확인하거나 다시 측정해 주세요.',
   STALE:'이전에 측정한 위치만 확인됐어요. 다시 측정하거나 지도에서 선택해 주세요.',
   INSECURE:'위치 확인은 HTTPS를 지원하는 브라우저에서 사용할 수 있어요.',
   CANCELLED:'위치 확인을 취소했어요.'
  })[error.code]||'위치를 확인하지 못했어요.';
  const guidance='브라우저 위치: '+message;
  if(state.location)paintLocation(state.location);
  else $('#locationLabel').textContent='현재 위치 미확인';
  publishLocationStatus(guidance+(state.location?' 기존 출발지와 추천을 유지합니다.':''));
  $('#resultStatus').textContent=state.location?state.previousLocationResultStatus:'추천에 사용할 출발 위치를 선택해 주세요.';
  if(error.code!=='CANCELLED')showLocationRecovery(guidance);
  if(['LOW_ACCURACY','UNSTABLE','STALE'].includes(error.code)&&error.fix){
   state.pendingBrowserFix=error.fix;
   if(Number.isFinite(error.fix.accuracy))$('#locationRecovery').textContent+=' · 예상 오차 약 '+Math.round(error.fix.accuracy)+'m';
   if(Number.isFinite(error.fix.observedAt))$('#locationRecovery').textContent+=' · 마지막 측정 '+new Intl.DateTimeFormat('ko-KR',{timeStyle:'short'}).format(new Date(error.fix.observedAt));
   $('#locationRecovery').textContent+=' 지도를 열어 출발 위치를 직접 조정할 수 있어요.';
   $('#useApproximateLocation').hidden=false;
   $('#useApproximateLocation').textContent='대략적인 위치로 코스 보기';
  }
 }
}
function teslaLocationFromReading(reading,maxAge){
 const age=Date.now()-reading.observedAt;
 if(reading.stale||!Number.isFinite(reading.observedAt)||age< -1000||age>maxAge)throw Error('TESLA_LOCATION_STALE');
 if(reading.status!=='LIVE'||!validCoordinates(reading.latitude,reading.longitude))throw Error('LOCATION_UNAVAILABLE');
 return {lat:reading.latitude,lng:reading.longitude,observedAt:reading.observedAt,label:'차량 위치',kind:'tesla',vehicleName:state.teslaVehicleName};
}
window.addEventListener('pagehide',cancelLocationRequest);
document.addEventListener('visibilitychange',()=>{if(document.hidden)cancelLocationRequest()});
$('#locationDialog').addEventListener('close',cancelLocationRequest);
function applyOriginWeather(){if(!state.forecasts.length)return;const w=weatherAt(state.forecasts[0],departureTimestamp($('#departure').value));if(w){state.temp=w.temp;state.wind=w.wind;state.weather=w.weather;state.originSevere=w.severe}}
async function loadWeather({recommend=true,background=false}={}){
 if(!state.location)return;
 if(state.weatherSource==='loading'&&weatherAbort&&!weatherAbort.signal.aborted)return;
 const previous=state.weatherSource==='live'?{forecasts:state.forecasts,ids:state.forecastIds}:null;
 const token=++weatherRequest;weatherAbort?.abort();weatherAbort=new AbortController();
 const controller=weatherAbort,timeout=setTimeout(()=>controller.abort(),14000);
 state.weatherSource='loading';state.weatherError=null;state.weatherWarning=null;paintWeather();
 const locations=[{lat:Math.round(state.location.lat*100)/100,lng:Math.round(state.location.lng*100)/100},...routes];
 const params=new URLSearchParams({latitude:locations.map(p=>p.lat).join(','),longitude:locations.map(p=>p.lng).join(','),hourly:'temperature_2m,wind_speed_10m,weather_code',wind_speed_unit:'ms',timeformat:'unixtime',timezone:'Asia/Seoul',forecast_days:'2'});
 try{
  const payload=await requestWeather('https://api.open-meteo.com/v1/forecast?'+params,{signal:controller.signal});
  if(token!==weatherRequest)return;
  const forecasts=Array.isArray(payload)?payload:[payload];
  let valid=false;try{valid=forecasts.length===locations.length&&forecasts.every(s=>weatherAt(s,Date.now()));}catch{/* malformed provider arrays */}
  if(!valid)throw Object.assign(new Error('Invalid forecast'),{code:'WEATHER_INVALID'});
  state.forecasts=forecasts;state.forecastIds=locations.slice(1).map(p=>p.id);state.weatherSource='live';
  applyOriginWeather();paintWeather();if(recommend)updateResults({background});paintLocation(state.location);
 }catch(error){
  if(token!==weatherRequest)return;
  state.weatherError=weatherFailureMessage(error);
  const origin=previous&&weatherAt(previous.forecasts[0],Date.now());
  if(origin&&Math.abs(origin.time-Date.now())<=90*60000){
   state.forecasts=previous.forecasts;state.forecastIds=previous.ids;state.weatherSource='live';
   state.weatherWarning='코스 예보 조회 실패 · 출발지 예보 적용';applyOriginWeather();
  }else{state.weatherSource='error';state.forecasts=[];state.forecastIds=[];state.originSevere=false;}
  paintWeather();if(recommend)updateResults({background});paintLocation(state.location);
  paintWeatherNotice();
 }finally{clearTimeout(timeout);if(weatherAbort===controller)weatherAbort=null;}
}
function requestPreferredLocation(){
 const provider=locationProvider(locationEnvironment,$('#locationEnvironment').value);
 if(provider==='manual')return openManualDeparture();
 if(provider==='native')return requestNativeLocation();
 if(provider==='tesla'){
  if(state.integration!=='tesla')setIntegration('tesla',{restore:false});
  return $('#teslaLocation').click();
 }
 return requestLocation();
}
function showLocationRecovery(message){
 $('#locationRecovery').textContent=message;
 renderCities();
 if(!$('#locationDialog').open)openDialog($('#locationDialog'));
}
function showDeparturePicker(savedId=null){
 cancelLocationRequest();state.savedDepartureCourse=typeof savedId==='string'?savedId:null;
 $('#locationRecovery').textContent=state.savedDepartureCourse?'출발 위치를 선택하면 저장한 코스를 이어서 계산해요.':state.location?'현재 출발지는 '+state.location.label+'입니다. 새 위치를 확인하면 교체합니다.':'';
 renderCities();openDialog($('#locationDialog'));
}
async function requestNativeLocation(){
 if(state.locating)return;
 invalidateLocationWork();
 const revision=locationRevision;
 state.previousLocationResultStatus=$('#resultStatus').textContent;
 const controller=new AbortController();teslaLocationAbort=controller;
 state.locationRequestKind='vehicle';setLocating(true);
 $('#locationLabel').textContent='차량 위치 확인 중';
 publishLocationStatus('현재 접속한 차량의 위치를 확인하고 있어요…');
 try{
  const reading=await nativeLocationService.request({signal:controller.signal});
  if(revision!==locationRevision)return;
  const location=teslaLocationFromReading(reading,15000);
  applyLocation({...location,kind:'pleos',addressLabel:typeof reading.address==='string'?reading.address.trim()||undefined:undefined});
  if($('#locationDialog').open)$('#locationDialog').close();
 }catch(error){
  if(revision!==locationRevision)return;
  setLocating(false);
  if(state.location)paintLocation(state.location);else $('#locationLabel').textContent='차량 위치 미확인';
  const message='Pleos 차량 위치를 확인하지 못했어요. 다시 조회하거나 지도에서 선택해 주세요.';
  publishLocationStatus(message+(state.location?' 기존 출발지와 추천을 유지합니다.':''));
  showLocationRecovery(message);
 }finally{if(teslaLocationAbort===controller)teslaLocationAbort=null;}
}
function paintLocationEnvironment(){
 const choice=$('#locationEnvironment').value,applied=originSource(state.location);
 const action={device:'기기 위치 조회',vehicle:'차량 위치 조회',manual:'지도에서 출발지 설정'}[choice];
 const planned={device:'현재 기기 위치',vehicle:'차량 위치',manual:'지도에서 직접 선택'}[choice];
 $('#locationSourceNote').textContent=applied&&applied!==choice?'조회 예정 · '+planned+' · 아직 적용되지 않았어요.':'조회할 출발지 · '+planned;
 $('#locateBtn').setAttribute('aria-label',action);
 $('#emptyLocateLabel').textContent=action;
 $('#retryLocation').hidden=choice==='manual'||state.teslaLocationNeedsAuth;
 $('#retryLocation').textContent=action+' 다시 시도';
 $('#recoveryTeslaLocation').hidden=!state.teslaLocationNeedsAuth;
 $('#recoveryTeslaLocation').textContent=state.teslaConnected?'Tesla 위치 권한 연결':'Tesla 로그인 후 위치 조회';
 $('#mainActionText').textContent=state.locating?'위치 확인 중…':applied===choice?'주변 코스 다시 찾기':action;
}
function initLocationControls(){
 const source=$('#locationEnvironment');
 const choices=locationEnvironment.vehicle?['vehicle','manual']:['device','vehicle','manual'];
 let preferred;try{preferred=localStorage.getItem('flowad-origin-source');}catch{}
 source.value=choices.includes(preferred)?preferred:choices[0];
 source.querySelector('option[value="device"]').hidden=locationEnvironment.vehicle;
 source.addEventListener('change',()=>{
  cancelLocationRequest();state.awaitingTeslaLocation=false;
  clearTeslaLocationIntent();
  state.teslaLocationNeedsAuth=false;
  try{localStorage.setItem('flowad-origin-source',source.value);}catch{}
  paintLocationEnvironment();syncSelection(false);
 });
 ['locateBtn','emptyLocate','retryLocation'].forEach(id=>$('#'+id).addEventListener('click',()=>requestPreferredLocation()));
 $('#cancelBrowserLocation').addEventListener('click',cancelLocationRequest);
 $('#recoveryTeslaLocation').addEventListener('click',event=>authorizeTeslaLocation(event.currentTarget));
 $('#useApproximateLocation').addEventListener('click',()=>{
  const fix=state.pendingBrowserFix;
  if(!fix||Date.now()-fix.observedAt>60000){$('#locationRecovery').textContent='측정한 기기 위치가 오래됐어요. 다시 측정해 주세요.';$('#useApproximateLocation').hidden=true;return;}
  applyLocation({...fix,quality:'APPROXIMATE',userConfirmed:true,label:'대략적인 기기 위치',kind:'gps'});
  $('#locationDialog').close();
 });
 $('#manualLocation').addEventListener('click',()=>openManualDeparture());$('#citySearch').addEventListener('input',renderCities);$('#cityChoices').addEventListener('click',e=>{const b=e.target.closest('[data-city]');if(!b)return;const c=departureCities().find(c=>c.name===b.dataset.city);if(!c)return;applyLocation({lat:c.lat,lng:c.lng,label:c.name,kind:'manual',quality:'APPROXIMATE'});$('#locationDialog').close();});$('#demoBtn').addEventListener('click',()=>openManualDeparture());$('#restoreWeather').addEventListener('click',()=>{if(!state.location){toast('먼저 출발 위치를 알려주세요.');return}if(state.forecasts.length&&!state.weatherError){state.weatherSource='live';applyOriginWeather();paintWeather();updateResults()}else loadWeather()});renderCities();paintLocationEnvironment();
}

// Tesla: explicit user actions only; no polling or automatic wake.
let teslaCsrf='',teslaStatusRequest;
function renderConnectedVehicle(){
 const native=locationEnvironment.provider==='native'&&state.nativeVehicleName;
 const name=native||state.teslaVehicleName;
 const button=$('#connectedVehicle');button.hidden=!name;button.disabled=!!native||state.teslaVehicleCount===1;
 button.textContent=name?'연결 차량 · '+name:'';
 button.title=name||'';
 document.body.classList.toggle('has-connected-vehicle',!!name);
 paintRecommendationVehicle();
}
if(window.FlowadVehicle?.postMessage){
 window.FlowadVehicle.onmessage=event=>{
  let data;try{data=JSON.parse(event.data);}catch{return;}
  if(typeof data?.connected!=='boolean')return;
  state.nativeVehicleName=data.connected?((typeof data.name==='string'?data.name.trim():'')||(typeof data.model==='string'?data.model.trim():'')||'Pleos 차량').slice(0,120):null;
  renderConnectedVehicle();
 };
 try{window.FlowadVehicle.postMessage('VEHICLE_CONNECTION');}catch{}
}
function teslaStatus(){
 if(!teslaStatusRequest)teslaStatusRequest=readTeslaStatus().finally(()=>{teslaStatusRequest=null;});
 return teslaStatusRequest;
}
async function readTeslaStatus(){
 const button=$('#teslaConnect');button.disabled=true;
 try{
  const r=await fetch('./api/tesla/status',{cache:'no-store'});if(!r.ok)throw Error('STATUS_UNAVAILABLE');
  const d=await r.json();teslaCsrf=d.csrf;
  const connected=d.connection==='CONNECTED',multiEnabled=d.multiNavigation?.featureEnabled===true,commands=d.commandsGranted===true;
  const changed=state.teslaConnected!==connected||state.teslaMultiEnabled!==multiEnabled||state.teslaNavigationGranted!==commands;
  state.teslaConnected=connected;state.teslaMultiEnabled=multiEnabled;state.teslaNavigationGranted=commands;
  $('#teslaWaypointsTrial').hidden=d.waypointsTrialAvailable!==true;
  state.teslaLocationGranted=d.locationGranted===true;
  state.teslaVehicleName=connected&&d.selectedVehicle?(d.vehicleName||'Tesla'):null;
  state.teslaVehicleCount=d.vehicleCount;
  $('#teslaStatus').textContent=!d.secure?'HTTPS 환경과 Tesla 앱 설정이 필요합니다.':state.teslaVehicleName?'Tesla 연결됨 · '+state.teslaVehicleName:connected?'Tesla 로그인 완료 · 차량 선택 필요':'Tesla 연결 전';
  button.hidden=connected;$('#teslaList').hidden=!connected||d.vehicleCount===1;$('#teslaDisconnect').hidden=!connected;$('#teslaLocation').hidden=!connected;$('#teslaReading').hidden=!state.teslaVehicleName;
  $('#teslaLocation').textContent=state.teslaLocationGranted?'차량 위치 조회':'차량 위치 권한 연결';
  renderConnectedVehicle();
  if(connected&&d.selectedVehicle){
   try{
    const curRes=await fetch('./api/tesla/navigation/relay/current',{cache:'no-store'});
    if(curRes.ok){
     const curData=await curRes.json();
     if(curData?.active)syncActiveRelayFromServer(curData);
     else clearActiveRelay();
    }else if(d.activeRelay)syncActiveRelayFromServer(d.activeRelay);
    else renderRelayResumeBanner();
   }catch{
    if(d.activeRelay)syncActiveRelayFromServer(d.activeRelay);
    else renderRelayResumeBanner();
   }
  }else if(d.activeRelay)syncActiveRelayFromServer(d.activeRelay);
  else renderRelayResumeBanner();
  if(changed&&!navigationBusy&&!navigationPlan&&state.integration==='tesla'&&detailId&&$('#detailDialog').open)renderDetail(detailId);
  return d;
 }catch{$('#teslaStatus').textContent='Tesla 연결 상태를 확인할 수 없습니다.';return null;}
 finally{button.disabled=false;}
}
async function teslaPost(path,body,{csrf=teslaCsrf,signal}={}){const r=await fetch('./api/tesla/'+path,{method:'POST',headers:{'X-CSRF-Token':csrf,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,cache:'no-store',signal});if(!r.ok){let code='REQUEST_FAILED';try{code=(await r.json()).error||code}catch{}throw Error(code)}return r.status===204?null:r.json()}
function teslaError(e){const messages={NOT_CONNECTED:'Tesla에 로그인한 뒤 차량 위치를 조회해 주세요.',NO_VEHICLE_SELECTED:'위치 조회에 사용할 차량을 선택해 주세요.',INVALID_CSRF:'Tesla 연결 상태를 새로 확인한 뒤 다시 시도해 주세요.',REGION_ENDPOINT_UNAVAILABLE:'Tesla 계정 지역 조회에 실패했습니다 (응답 없음 또는 미지원). 차량 목록은 아직 조회하지 않았습니다.',REGION_PERMISSION_DENIED:'Tesla 계정 지역 조회 권한이 부족합니다.',REGION_SERVICE_UNAVAILABLE:'Tesla 계정 지역 조회 서비스에 응답이 없습니다.',REGION_REQUEST_FAILED:'Tesla 계정 지역 조회 요청이 실패했습니다.',VEHICLE_LIST_ENDPOINT_UNAVAILABLE:'계정 지역 확인 후 차량 목록 조회에 실패했습니다. 차량이 없다는 뜻은 아닙니다.',VEHICLE_LIST_PERMISSION_DENIED:'Tesla 차량 목록 조회 권한이 부족합니다.',VEHICLE_LIST_SERVICE_UNAVAILABLE:'Tesla 차량 목록 조회 서비스에 응답이 없습니다.',VEHICLE_LIST_REQUEST_FAILED:'Tesla 차량 목록 조회 요청이 실패했습니다.',INVALID_RESPONSE:'Tesla 차량 목록 응답 형식을 확인할 수 없습니다.',REGION_MISMATCH_OR_UNCONFIRMED:'계정 지역을 확인하지 못했거나 이 지역과 다릅니다.',HTTPS_REQUIRED:'Tesla 연결에는 HTTPS가 필요합니다.',NOT_CONFIGURED:'Tesla 앱 설정이 필요합니다.',PERMISSION_DENIED:'차량 정보 또는 위치 권한이 부족합니다.',REAUTH_REQUIRED:'인증이 만료되었거나 철회되었습니다. 다시 로그인해 주세요.',OFFLINE_OR_ASLEEP:'차량이 오프라인 또는 절전 상태입니다. 자동으로 깨우지 않습니다.',NO_DATA:'저장된 차량 상태가 없습니다.',LOCATION_UNAVAILABLE:'차량 위치 정보를 사용할 수 없습니다.',SERVICE_UNAVAILABLE:'Tesla 응답이 없거나 서비스가 일시적으로 불가합니다.'};$('#teslaData').textContent=messages[e.message]||'요청을 처리하지 못했습니다. 설정과 권한을 확인해 주세요.'}
function authorizeTeslaFeature(button,{location=false,commands=false}={}){
  const scope=new URLSearchParams({location:String(location),commands:String(commands)});
  startTeslaLogin(
    button,
    signal => teslaPost(
      'authorize?'+scope,
      state.teslaWork?.selectionToken?{work:state.teslaWork}:undefined,
      { signal }
    ),
    e => {
      if(location)clearTeslaLocationIntent();
      if (e.message === 'LOGIN_TIMEOUT') $('#teslaData').textContent = '로그인 페이지 연결이 지연되고 있어요. 다시 시도해 주세요.';
      else teslaError(e);
      toast($('#teslaData').textContent);
    }
  )
}
function clearTeslaLocationIntent(){
 try{sessionStorage.removeItem('flowad-tesla-location-intent');}catch{}
}
async function authorizeTeslaLocation(button){
 const revision=locationRevision;
 const status=await teslaStatus();
 if(revision!==locationRevision||!$('#locationDialog').open||$('#locationEnvironment').value!=='vehicle')return;
 if(!status){toast('Tesla 연결 상태를 확인할 수 없어요. 지도에서 출발지를 선택할 수 있어요.');return;}
 if(status.locationGranted){$('#teslaLocation').click();return;}
 try{sessionStorage.setItem('flowad-tesla-location-intent',JSON.stringify({until:Date.now()+300000,savedId:state.savedDepartureCourse??null}));}catch{}
 state.teslaWork=null;
 authorizeTeslaFeature(button,{location:true});
}
function restoreTeslaLocationIntent(status){
 if(!status?.locationGranted)return;
 let intent;try{intent=JSON.parse(sessionStorage.getItem('flowad-tesla-location-intent'));}catch{}
 clearTeslaLocationIntent();
 if(!intent||intent.until<=Date.now())return;
 state.savedDepartureCourse=bookmarks.has(intent.savedId)?intent.savedId:null;
 $('#locationEnvironment').value='vehicle';
 paintLocationEnvironment();
 state.awaitingTeslaLocation=true;
}
function resumeTeslaLocation(){
 const button=$('#teslaLocation');
 if(!state.awaitingTeslaLocation||!state.teslaVehicleName||button.disabled)return;
 state.awaitingTeslaLocation=false;
 button.click();
}
$('#teslaConnect').addEventListener('click',e=>authorizeTeslaFeature(e.currentTarget));
async function chooseTeslaVehicle(id){
 if(state.teslaSelecting)return;
 state.teslaSelecting=true;
 try{
  await teslaPost('select',{id});
  teslaBatteryReading=null;
  if($('#teslaVehicleDialog').open)$('#teslaVehicleDialog').close();
  await teslaStatus();
  if(state.awaitingTeslaLocation)resumeTeslaLocation();
  else reopenTeslaWork();
 }finally{state.teslaSelecting=false;}
}
async function loadTeslaVehicles({change=false}={}){
 if(state.teslaLoadingVehicles)return;
 state.teslaLoadingVehicles=true;
 const dialog=$('#teslaVehicleDialog'),status=$('#teslaVehicleStatus'),retry=$('#retryTeslaVehicles');
 try{
  if(change&&!dialog.open)openDialog(dialog);
  status.textContent='연결 가능한 차량을 확인하고 있어요…';retry.hidden=true;$('#teslaVehicles').replaceChildren();
  const vehicles=await teslaPost('vehicles');
  const current=await teslaStatus();
  if(vehicles.length===1){
   if(!current?.selectedVehicle)await chooseTeslaVehicle(vehicles[0].id);
   else{
    if(dialog.open)dialog.close();
    resumeTeslaLocation();
   }
   reopenTeslaWork();return;
  }
  if(current?.selectedVehicle&&!change){
   if(state.awaitingTeslaLocation)resumeTeslaLocation();
   else reopenTeslaWork();
   return;
  }
  if(!dialog.open)openDialog(dialog);
  status.textContent=vehicles.length?'Flowad에서 사용할 차량을 선택해 주세요.':'연결 가능한 Tesla 차량이 없습니다.';
  $('#teslaVehicles').innerHTML=vehicles.map(car=>`<button class="button-secondary" data-tesla-car="${safeText(car.id)}">${safeText(car.name)} · ${safeText(({online:'온라인',asleep:'절전',offline:'오프라인'})[car.state]||'상태 미확인')}</button>`).join('');
  retry.hidden=vehicles.length>0;
 }catch(error){
  teslaError(error);if(!dialog.open)openDialog(dialog);
  status.textContent=$('#teslaData').textContent;retry.hidden=false;
 }finally{state.teslaLoadingVehicles=false;}
}
function rememberTeslaWork(course,intent){
 if(!course?.selectionToken)return;
 state.teslaWork={selectionToken:course.selectionToken,name:course.name,intent,km:course.km,minutes:courseMinutes(course)};
}
function reopenTeslaWork(){
 const work=state.teslaReturn;
 if(!work||state.location!==work.origin||navigationBusy)return;
 state.teslaReturn=null;
 showDetail(work.courseId,{transfer:work.intent==='transfer'});
}
async function restoreTeslaConnection(){
 const revision=locationRevision;
 try{
  const status=await teslaStatus();
  if(status?.connection!=='CONNECTED'||revision!==locationRevision)return;
  restoreTeslaLocationIntent(status);
  const work=status.workReady?await teslaPost('resume'):null;
  if(revision!==locationRevision)return;
  if(work?.points?.length){
   const [first]=work.points;
   const origin={lat:first.latitude,lng:first.longitude,label:first.name,kind:'manual'};
   const stops=work.points.filter(p=>['SCENIC_WAYPOINT','DESTINATION'].includes(p.type));
   const course=courseFromApi({id:work.courseId,name:work.name,estimatedMinutes:work.minutes,estimatedRoundTripKm:work.km,
    selectionToken:work.selectionToken,waypoints:stops.map(p=>({...p,id:p.poiId})),
    route:{status:'ESTIMATED_NOT_ROAD_ROUTED',points:work.points,legs:[]}});
   state.location=origin;state.tab='all';state.selected=course.id;routes=[course];recommendations=routes;
   state.teslaReturn={origin,courseId:course.id,intent:work.intent};
   paintLocation(origin);render();
  }
  if(status.selectedVehicle&&status.vehicleNameCached!==false){
   if(state.awaitingTeslaLocation)resumeTeslaLocation();
   else reopenTeslaWork();
   return;
  }
  await loadTeslaVehicles();
 }catch(error){teslaError(error);}
}
$('#teslaList').addEventListener('click',()=>loadTeslaVehicles({change:true}));
$('#useTeslaRecommendation').addEventListener('click',()=>setRecommendationVehicle('ev'));
$('#connectedVehicle').addEventListener('click',()=>loadTeslaVehicles({change:true}));
$('#retryTeslaVehicles').addEventListener('click',()=>loadTeslaVehicles({change:true}));
$('#teslaVehicles').addEventListener('click',async e=>{
 const b=e.target.closest('[data-tesla-car]');if(!b)return;
 b.disabled=true;
 try{
  await chooseTeslaVehicle(b.dataset.teslaCar);
 }catch(err){teslaError(err);$('#teslaVehicleStatus').textContent=$('#teslaData').textContent;}finally{b.disabled=false;}
});
$('#teslaReading').addEventListener('click',async()=>{try{const d=await teslaPost('reading');teslaBatteryReading=d.status==='CACHED'?d:null;syncFooter();if(state.vehicle==='ev'&&state.location)updateResults();$('#teslaData').textContent=d.status==='NO_DATA'?'저장된 배터리 정보가 없습니다.':`Tesla 캐시 배터리 ${d.batteryPercent??'미제공'}% · 잔여 주행 가능 ${d.estimatedRangeKm??'미제공'}km · ${d.observedAt?new Date(d.observedAt).toLocaleString('ko-KR'):'시각 미제공'}${d.stale?' · 오래된 정보':''}`;}catch(e){teslaError(e)}});
$('#teslaLocation').addEventListener('click',async()=>{
 if(locationEnvironment.provider==='native')return requestNativeLocation();
 if(state.locating&&state.locationRequestKind==='tesla')return;
 state.awaitingTeslaLocation=false;
 $('#locationEnvironment').value='vehicle';
 invalidateLocationWork();
 const revision=locationRevision;
 state.previousLocationResultStatus=$('#resultStatus').textContent;
 state.locationRequestKind='tesla';
 setLocating(true);
 render();
 $('#locationLabel').textContent='차량 위치 확인 중';
 publishLocationStatus('연결한 차량의 위치를 확인하고 있어요…');
 $('#resultStatus').textContent='차량 위치 확인 후 코스를 추천합니다.';
 const button=$('#teslaLocation');
 button.disabled=true;
 const controller=new AbortController();
 teslaLocationAbort=controller;
 const timer=setTimeout(()=>controller.abort(),35000);
 try{
  if(!teslaCsrf){
   const status=await teslaStatus();if(revision!==locationRevision)return;
   if(!status||status.connection!=='CONNECTED')throw Error('NOT_CONNECTED');
  }
  if(state.teslaConnected===false)throw Error('NOT_CONNECTED');
  if(state.teslaLocationGranted===false)throw Error('PERMISSION_DENIED');
  const d=await teslaPost('location',undefined,{signal:controller.signal});
  if(revision!==locationRevision)return;
  const location=teslaLocationFromReading(d,15*60*1000);
  $('#teslaData').textContent='차량 위치 확인 · '+new Date(d.observedAt).toLocaleString('ko-KR');
  if(d.navigationConfirmation?.confirmationSource==='VEHICLE_DATA'){
   const result=d.navigationConfirmation;
   $('#teslaData').textContent+=' · 새 활성 목적지 확인';
   const output=$('#teslaNavigationPreview');
   if(output&&navigationPlan?.planId===result.planId)renderTeslaCommand(output,result);
   toast('차량 데이터에서 활성 목적지가 '+result.destination+'(으)로 바뀐 것을 확인했어요.');
  }
  applyLocation(location);
  if($('#settingsDialog').open)$('#settingsDialog').close();
  if($('#locationDialog').open)$('#locationDialog').close();
 }catch(e){
  if(revision!==locationRevision)return;
  if(e.message==='NO_VEHICLE_SELECTED'){
   setLocating(false);state.awaitingTeslaLocation=true;
   state.teslaVehicleName=null;renderConnectedVehicle();
   if(state.location)paintLocation(state.location);else $('#locationLabel').textContent='차량 선택 필요';
   publishLocationStatus('이 위치 조회에 사용할 Tesla 차량을 선택해 주세요.'+(state.location?' 기존 출발지와 추천은 유지합니다.':''));
   $('#resultStatus').textContent='차량을 선택하면 해당 차량 위치로 추천을 계속합니다.';
   try{await loadTeslaVehicles();}catch(failure){if(revision===locationRevision)teslaError(failure);}
   return;
  }
  if(e.message==='PERMISSION_DENIED')$('#teslaData').textContent='차량 위치 접근 권한이 부족합니다.';
  else if(e.message==='TESLA_LOCATION_STALE')$('#teslaData').textContent='차량 위치가 오래됐거나 시각을 확인할 수 없습니다.';
  else teslaError(e);
  setLocating(false);
  if(state.location)paintLocation(state.location);else $('#locationLabel').textContent='차량 위치 미확인';
  const guidance=e.name==='AbortError'?'차량 위치 조회 시간이 초과됐어요. 다시 시도해 주세요.':$('#teslaData').textContent;
  publishLocationStatus(guidance+(state.location?' 기존 출발지와 추천을 유지합니다.':''));
  $('#resultStatus').textContent=state.location?state.previousLocationResultStatus:locationEnvironment.vehicle?'차량 연결 상태를 확인하고 차량 위치를 다시 조회해 주세요.':'기기 위치나 출발 지역을 선택할 수 있습니다.';
  state.teslaLocationNeedsAuth=['NOT_CONNECTED','REAUTH_REQUIRED','INVALID_CSRF'].includes(e.message)||e.message==='PERMISSION_DENIED'&&!state.teslaLocationGranted;
  paintLocationEnvironment();
  showLocationRecovery(guidance);
 }finally{
  clearTimeout(timer);
  if(teslaLocationAbort===controller)teslaLocationAbort=null;
  button.disabled=false;
  if(state.teslaVehicleName&&state.awaitingTeslaLocation)resumeTeslaLocation();
 }
});
$('#teslaDisconnect').addEventListener('click',async()=>{try{await teslaPost('disconnect');cancelLocationRequest();locationRevision++;teslaBatteryReading=null;$('#teslaVehicles').textContent='';$('#teslaData').textContent='서버 세션의 연결 정보를 삭제했습니다. Tesla 권한 철회는 Tesla 계정에서 별도로 진행하세요.';$('#teslaReading').hidden=true;$('#teslaLocation').hidden=true;await teslaStatus()}catch(e){teslaError(e)}});
if(state.integration==='tesla')restoreTeslaConnection();
window.addEventListener('pageshow',event=>{if(event.persisted&&(state.integration==='tesla'||state.teslaConnected))restoreTeslaConnection();});

function paintIntegration(){
 $('#vehicleIntegration').value=state.integration;$('#teslaIntegrationPanel').hidden=state.integration!=='tesla';
 $('#integrationNotice').textContent=state.integration==='pleos'?(window.FlowadNative?.postMessage?'차량 앱과 연결할 수 있어요. 별도 Tesla 로그인은 필요하지 않아요.':'Pleos 지원 차량의 전용 앱에서 연결할 수 있어요.'):state.integration==='other'?'경유지 이름을 복사해 차량 내비게이션에서 검색할 수 있어요.':state.integration==='tesla'?'필요한 권한을 선택하고 Tesla 계정을 연결해 주세요.':'차량 연결 없이 코스를 고르고 저장할 수 있어요.';
}
function setIntegration(value,{restore=true}={}){
 if(!integrations.includes(value))return;state.integration=value;try{localStorage.setItem('flowad-integration',value);}catch{}paintIntegration();render();if(value==='tesla'){if(restore)restoreTeslaConnection();}else state.teslaWork=null;
}
$('#vehicleIntegration').addEventListener('change',e=>setIntegration(e.target.value));
$('#detailDialog').addEventListener('click',async e=>{
 const permission=e.target.closest('[data-tesla-command-permission]');
 if(permission){
  rememberTeslaWork(routeForDetail(detailId),'transfer');
  authorizeTeslaFeature(permission,{commands:true});return;
 }
 if(e.target.closest('[data-open-vehicle]')){
  if(state.integration==='tesla')rememberTeslaWork(routeForDetail(detailId),'details');
  showSettings('vehicle');return;
 }
 const button=e.target.closest('[data-copy-stops]');if(!button)return;const r=routeForDetail(button.dataset.copyStops);if(!r)return;
 try{await navigator.clipboard.writeText((r.route?.points??[]).map((p,i)=>(i+1)+'. '+(({ORIGIN:'출발',DESTINATION:'최종 목적지',RETURN:'복귀'})[p.type]||'경유')+' · '+p.name).join('\n'));toast('전체 방문 순서를 복사했어요. 차량 내비에서 순서대로 검색해 주세요.');}catch{toast('복사하지 못했어요. 경유지 이름을 직접 확인해 주세요.');}
});
paintIntegration();

// Share only the public app address, never the current URL or session data.
const publicAppUrl='https://ravirgo.com/flowad/';
async function copyAppLink(){try{if(!navigator.clipboard?.writeText)throw new Error('unavailable');await navigator.clipboard.writeText(publicAppUrl);$('#accessStatus').textContent='주소를 복사했습니다. 차량 브라우저에 입력하거나 붙여넣어 주세요.';}catch{$('#accessStatus').textContent='복사할 수 없습니다. 위 주소를 직접 입력해 주세요.';}}
$('#copyAppLink').addEventListener('click',copyAppLink);
$('#shareAppLink').addEventListener('click',async()=>{if(!navigator.share){$('#accessStatus').textContent='이 브라우저는 공유 메뉴를 지원하지 않습니다. 주소 복사를 사용해 주세요.';return}try{await navigator.share({title:'결론 DRIVE',url:publicAppUrl});$('#accessStatus').textContent='공유 메뉴를 열었습니다. 차량에서 열렸는지는 직접 확인해 주세요.';}catch(e){if(e.name!=='AbortError')$('#accessStatus').textContent='공유할 수 없습니다. 주소 복사를 사용해 주세요.';}});

async function showMockChargers(id){const r=recommendations.find(x=>x.id===id), output=$('#mockChargingResult');if(!output)return;if(!r?.route){output.textContent='추천 경로를 먼저 선택해 주세요.';return}try{const geometry=r.route.legs.flatMap(l=>l.geometry||[]);const response=await fetch('./api/charging/recommendations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({routeStatus:r.route.status,geometry})});if(!response.ok)throw 0;const data=await response.json();output.textContent=data.note+(data.stations.length?' '+data.stations.map(x=>`${x.name}: ${x.straightLineProximity} · 호환성·상태 미확인`).join(' / '):'');}catch{output.textContent='모의 충전소 조회에 실패했습니다.'}}

// The server owns each preview and issues at most one destination replacement.
function vehicleRecommendationConditions(){
 const input=state.vehicle==='ev'?energyInputs():null;
 return {vehicleType:state.vehicle,batteryPercent:input?.batteryPercent??null,estimatedRangeKm:input?.estimatedRangeKm??null,reservePercent:input?.reservePercent};
}
function navigationConditions(){return {...vehicleRecommendationConditions(),walking:$('#walking').checked,availableMinutes:+$('#duration').value};}
function verifiedRoadHtml(result,r){const line=actualRoadLegs({...r,route:result.route}).length>0;const battery={NOT_APPLICABLE:'일반 차량',INSUFFICIENT_INPUT:'배터리 입력 부족',ESTIMATED_SUFFICIENT:'입력값 기준 주행 가능 범위',CHARGING_MAY_BE_NEEDED:'충전이 필요할 수 있음'}[result.batteryStatus]||'별도 확인 필요';return '<p>실제 도로 연결을 확인했어요. '+(line?'제공된 도로선을 표시할 수 있어요.':'도로선은 코스 미리보기에서 별도로 불러와요.')+'</p><p>'+result.route.distanceKm+'km · '+timeText(Math.ceil(result.route.totalSeconds/60))+'</p><p>'+battery+(result.withinAvailableMinutes===false?' · 설정한 시간을 초과해요.':'')+' · 현재 통행과 주차는 별도 확인해 주세요.</p>';}
function showRoadFailure(r,output,error){
 const expired=['INVALID_TICKET','TICKET_EXPIRED','INVALID_SELECTION','SELECTION_EXPIRED'].includes(error.message);
 if(expired){r.navigationTicket=null;r.selectionToken=null;r.vehicleTransferAllowed=false;}
 const names=(error.waypointOrders??[]).map(i=>r.route?.points?.[i]?.name).filter(Boolean);
 const message=navigationErrors[error.message]||'도로 정보를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.';
 const roadButton=$('#detailContent [data-road-verify]');
 const existing=roadButton&&!output.contains(roadButton)?roadButton:null;
 if(existing&&expired)existing.hidden=true;
 output.innerHTML=`<p>${safeText(message)}${names.length?' 확인이 필요한 지점: '+names.map(safeText).join(', '):''}</p>`+
  (expired?`<button class="button-secondary" data-renew-navigation="${safeText(r.id)}">이 코스 다시 준비</button>`:existing?'':`<button class="button-secondary" data-road-verify="${safeText(r.id)}">도로 확인 다시 시도</button>`);
 const retry=existing||output.querySelector('[data-road-verify]');
 if(!retry||expired)return;
 retry.textContent='도로 확인 다시 시도';
 if(error.message!=='ROAD_PROVIDER_RATE_LIMIT')return;
 const notice=output.querySelector('p');
 const update=()=>{
  if(!notice.isConnected)return;
  const waiting=roadRetryMessage(roadRetryAt);
  notice.textContent=message+waiting;
  retry.disabled=!!waiting;
  if(waiting)setTimeout(update,1000);
 };
 update();
}
const failedRoadAttempts=new WeakSet();
function transferWeatherBlock(course){
 if(state.originSevere||course&&weatherFor(course).severe)return 'WEATHER_UNSAFE';
 if(course&&state.pendingForecastResults&&state.reviewedForecastCourse!==course.id&&!state.pendingForecastResults.next.some(r=>r.id===course.id))return 'FORECAST_REVIEW_REQUIRED';
 return null;
}
function paintTransferWeather(){
 const output=$('#transferWeatherStatus');
 if(output)output.textContent=navigationErrors[transferWeatherBlock(routeForDetail(detailId))]||'';
}
async function verifyRoad(r,output){
 const origin=state.location,controller=new AbortController(),timer=setTimeout(()=>controller.abort(),35000);
 const roadOutput=$('#roadVerificationResult');
 if(output)output.textContent='선택한 코스의 실제 도로 연결을 확인하고 있어요…';
 let requested=false;
 try{
  if(!origin||origin.kind==='demo'||state.locating)throw Error('REAL_ORIGIN_REQUIRED');
  if(Date.now()<roadRetryAt)throw Error('ROAD_PROVIDER_RATE_LIMIT');
  requested=true;
  const data=await requestRoadVerification({...roadVerificationCredential(r),...navigationConditions(),...(failedRoadAttempts.has(r)?{manualRetry:true}:{})},{signal:controller.signal});
  requested=false;
  failedRoadAttempts.delete(r);
  if(origin!==state.location||routeForDetail(r.id)!==r)return null;
  Object.assign(r,applyVerifiedRoute(r,data));render();syncSelection();
  r.roadTicketUntil=Number.isSafeInteger(data.expiresAt)?data.expiresAt*1000-5000:0;
  if(roadOutput)roadOutput.innerHTML=verifiedRoadHtml(data,r);
  const retry=$('#detailContent [data-road-verify]');
  if(retry)retry.textContent='차량 전송 전 도로 확인';
  if(detailId===r.id&&$('#detailDialog').open){
   const metrics=$$('#detailContent .detail-metrics strong');
   if(metrics[0])metrics[0].textContent=timeText(courseMinutes(r));
   if(metrics[1])metrics[1].textContent=r.km+'km · 도로 경로';
   const arrivals=arrivalTimes(r,departureTimestamp($('#departure').value));
   $$('#detailContent .timeline small').forEach((node,i)=>{const type=r.route.points[i]?.type,label=({ORIGIN:'출발',RETURN:'복귀',DESTINATION:'최종 목적지'})[type]||'경유 '+i;node.textContent=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(arrivals[i]))+' · '+label;});
   const notice=$('#detailContent .detail-notice');if(notice)notice.textContent='실제 도로 연결을 확인했어요. 현재 통행·명소 진입·주차와 소요 시간은 달라질 수 있어요. 미리보기에서 전체 코스와 방문 순서를 확인할 수 있어요.';
  }
  return data;
 }catch(e){
  if(requested)failedRoadAttempts.add(r);
  if(e.message==='ROAD_PROVIDER_RATE_LIMIT'&&e.retryAfterSeconds)roadRetryAt=Date.now()+e.retryAfterSeconds*1000;
  if(origin!==state.location||routeForDetail(r.id)!==r)return null;
  if(output&&output!==roadOutput)output.textContent='';
  if(roadOutput)showRoadFailure(r,roadOutput,e);
  return null;
 }finally{clearTimeout(timer);}
}
function isCustomAddressCourse(course){
 if(!course?.id?.startsWith('dyn-custom-')||!course.navigationTicket)return false;
 const targets=(course.route?.points??[]).filter(p=>p.type==='SCENIC_WAYPOINT'||p.type==='DESTINATION');
 return targets.length>0&&targets.every(p=>typeof p.roadAddress==='string'&&p.roadAddress.trim().length>0);
}
async function verifiedRoadTicket(course,output){
 if(!course)throw Error('INVALID_TICKET');
 const block=transferWeatherBlock(course);
 if(block==='WEATHER_UNSAFE'){if(output)output.textContent=navigationErrors[block];return null;}
 if(!roadVerificationCredential(course)||block==='FORECAST_REVIEW_REQUIRED'){
  const result=await updateResults({savedCourse:course});
  if(!result?.course||routeForDetail(course.id)!==course){
   if(output)output.textContent='같은 방문 순서로 경로를 준비하지 못했어요. 출발지나 여정 시간을 확인해 주세요.';
   return null;
  }
  course.selectionToken=result.course.selectionToken;
  course.selectionExpiresAt=result.course.selectionExpiresAt;
  course.navigationTicket=result.course.navigationTicket;
  course.roadTicketUntil=0;
  if(block==='FORECAST_REVIEW_REQUIRED'){state.reviewedForecastCourse=course.id;paintTransferWeather();}
 }
 if(hasFreshRoadProof(course))return course.navigationTicket;
 const verified=await verifyRoad(course,output);
 return verified?.navigationTicket??null;
}
async function sendPleosRoute(button){
 if(navigationBusy){toast('도로 정보를 확인하고 있어요. 잠시만 기다려 주세요.');return;}
 const course=routeForDetail(button.dataset.nativeRoute),origin=state.location;
 navigationBusy=true;button.disabled=true;
 try{
  const ticket=await verifiedRoadTicket(course,$('#roadVerificationResult'));
  if(!ticket||origin!==state.location||state.integration!=='pleos'||routeForDetail(course.id)!==course)return;
  window.FlowadNative.postMessage(JSON.stringify({ticket}));
  toast('차량 앱에 코스 확인을 요청했어요. 차량 화면에서 결과를 확인해 주세요.');
 }catch(error){toast(navigationErrors[error.message]||'차량 앱에 코스를 보내지 못했어요. 다시 시도해 주세요.');}
 finally{button.disabled=false;navigationBusy=false;}
}
$('#detailDialog').addEventListener('click',async e=>{
 const button=e.target.closest('[data-renew-navigation]');if(!button||navigationBusy)return;
 const course=routeForDetail(button.dataset.renewNavigation||detailId);if(!course)return;
 navigationBusy=true;button.disabled=true;
 try{
  const output=$('#roadVerificationResult');const ticket=await verifiedRoadTicket(course,output);
  if(ticket&&$('#detailDialog').open)renderDetail(course.id);
 }finally{button.disabled=false;navigationBusy=false;}
});
$('#detailDialog').addEventListener('click',async e=>{const button=e.target.closest('[data-road-verify]');if(!button||navigationBusy)return;const r=routeForDetail(button.dataset.roadVerify);if(!r)return;navigationBusy=true;button.disabled=true;try{await verifiedRoadTicket(r,$('#roadVerificationResult'));}finally{button.disabled=Date.now()<roadRetryAt;navigationBusy=false}});
let navigationPlan=null, navigationOrigin=null, navigationBusy=false, roadRetryAt=0;
const navigationErrors={
 REAL_ORIGIN_REQUIRED:'현재 위치를 확인하거나 출발 지역을 직접 선택하세요.',
 WEATHER_UNSAFE:'현재 예보 때문에 차량으로 보낼 수 없어요.',
 FORECAST_REVIEW_REQUIRED:'새 예보로 같은 코스를 다시 확인해 주세요.',
 COMMAND_PERMISSION_REQUIRED:'Tesla에서 내비 전송 권한을 승인해 주세요.',
 REAUTH_REQUIRED:'Tesla 인증이 만료됐습니다. 다시 로그인하세요.',
 COMMAND_NOT_CONFIGURED:'Tesla 앱의 서버 설정이 필요합니다.',
 NOT_CONNECTED:'Tesla에 연결되지 않았습니다. 설정 → 차량에서 먼저 로그인하세요.',
 NO_VEHICLE_SELECTED:'Tesla 연결 후 차량 선택이 필요합니다. 설정 → 차량에서 차량을 선택하세요.',
 ROAD_ROUTE_REQUIRED:'실제 도로 경로를 확인해야 합니다.',
 ROAD_VERIFICATION_REQUIRED:'도로 검증 완료 전에는 차량으로 보낼 수 없습니다. 다시 도로를 확인하세요.',
 INVALID_TICKET:'추천 정보를 확인할 수 없어요. 코스를 다시 추천받아 주세요.',
 TICKET_EXPIRED:'추천의 유효 시간이 지났어요. 새 코스를 추천받은 뒤 확인해 주세요.',
 SELECTION_EXPIRED:'추천의 유효 시간이 지났어요. 코스를 다시 추천받아 주세요.',
 INVALID_SELECTION:'선택한 코스 정보를 확인할 수 없어요. 코스를 다시 추천받아 주세요.',
 INVALID_REQUEST:'설정값을 확인하고 코스를 다시 추천받아 주세요.',
 ROAD_PROVIDER_TIMEOUT:'도로 응답이 늦어요. 서버 준비 또는 혼잡 상태일 수 있으니 잠시 후 직접 다시 확인해 주세요.',
 ROAD_VERIFICATION_BUSY:'도로 확인 요청이 많아요. 잠시 후 직접 다시 시도해 주세요.',
 INVALID_CSRF:'Tesla 연결 전이거나 세션이 만료됐습니다. 설정 → 차량에서 로그인 상태를 확인하세요.',
 PROVIDER_UNAVAILABLE:'도로 서버가 기동 중이거나 응답하지 않습니다. 잠시 후 직접 다시 시도해 주세요.',
 RATE_LIMIT:'도로 제공자의 요청 제한 상태입니다. 잠시 후 직접 다시 확인해 주세요.',
 ROAD_PROVIDER_RATE_LIMIT:'도로 정보를 일시적으로 확인할 수 없어요. 잠시 후 다시 시도해 주세요.',
 ROAD_PROVIDER_CHALLENGE:'도로 서버의 보안 확인으로 검증이 차단됐습니다. 추천 코스는 유지됩니다.',
 PROVIDER_PERMISSION_DENIED:'도로 서버가 요청을 거부했습니다. 추천 코스는 유지됩니다.',
 WAYPOINT_TOO_FAR_FROM_ROAD:'도로와 연결할 수 없는 경유지가 있습니다. 이 코스는 차량으로 보낼 수 없습니다.',
 NO_ROAD_ROUTE:'경유지 사이의 도로가 연결되지 않습니다. 다른 코스를 선택하세요.',
 PLAN_EXPIRED:'전송 계획이 만료되었거나 차량이 바뀌었습니다. 다시 확인하세요.',
 MULTI_STOP_UNSUPPORTED:'전체 경유지 일괄 전송은 지원하지 않습니다.',
 DUPLICATE_OR_UNCONFIRMED_COMMAND:'이미 요청한 명령입니다. 차량 화면을 먼저 확인하세요.',
 OFFLINE_OR_ASLEEP:'차량이 오프라인 또는 절전 상태입니다.',
 COMMAND_REJECTED:'Tesla API가 명령을 거부했습니다.',
 UNSUPPORTED_COMMAND:'현재 Tesla 전송 경로에서 GPS 목적지 명령을 지원하지 않습니다.',
 COMMAND_PROTOCOL_REQUIRED:'이 차량의 GPS 명령에는 Tesla 차량 명령 프로토콜과 가상 키가 필요합니다.',
 INVALID_DESTINATION:'검증된 목적지 좌표를 확인할 수 없습니다.',
 MULTI_STOP_FEATURE_DISABLED:'전체 코스 점검 기능이 꺼져 있어요. 단일 목적지 전송을 선택할 수 있어요.',
 MULTI_STOP_SEND_DISABLED:'전체 코스의 실제 차량 전송은 비활성화돼 있어요.',
 COMMAND_SCHEMA_UNCONFIRMED:'전체 코스의 명령 규격과 지원 조건을 아직 확인 중이에요.',
 COMMAND_TRANSPORT_UNVERIFIED:'전체 코스 명령의 차량 연결 지원을 아직 확인 중이에요. 실제 전송은 제한돼 있어요.',
 GOOGLE_PLACE_IDS_REQUIRED:'모든 지점의 Google 장소 ID를 확인해 주세요.',
 WAYPOINT_LIMIT_EXCEEDED:'전송 가능한 지점 수를 넘었어요. 일부 지점을 생략해 보내지 않아요.',
 INVALID_NAVIGATION_ITINERARY:'방문 순서를 확인할 수 없어요. 코스를 다시 추천받아 주세요.',
 INCOMPLETE_ROUTE_CONFIRMATION:'차량 화면에서 전체 경유지와 방문 순서를 확인해 주세요.',
 DRY_RUN_REQUIRED:'먼저 경유지·보안 조건 점검을 진행해 주세요.',
 WRONG_NAVIGATION_MODE:'전송 방식이 바뀌었어요. 원하는 전송 방식을 다시 준비해 주세요.',
 COMMAND_TIMEOUT:'Tesla API 응답 시간이 초과됐습니다. 차량 화면을 확인하세요.',
 COMMAND_RESULT_UNKNOWN:'전송 결과가 불명확합니다. 차량 화면을 확인하세요.',
 /* Archived GPS trial messages.
 GPS_TRIAL_IN_PROGRESS:'GPS 단계별 실차 검증을 먼저 완료하거나 중단하세요.',
 GPS_TRIAL_DISABLED:'이 환경에서는 GPS 단계별 실차 검증 전송이 꺼져 있습니다.',
 GPS_TRIAL_STEP_BLOCKED:'현재 단계의 차량 화면 결과를 먼저 확인하세요.',
 GPS_TRIAL_OBSERVATION_REQUIRED:'선택 차량, API 수락 여부, 현재 단계의 관찰 결과를 확인하세요.',
 GPS_TRIAL_NOT_FOUND:'테스트 계획을 찾을 수 없습니다. 세션 상태를 확인하세요.',
 GPS_TRIAL_STOP_REQUIRED:'테스트를 중단한 뒤 초기화하세요.',
 GPS_TRIAL_COPY_FAILED:'자동 복사가 제한됩니다. 결과 JSON 입력란에서 직접 복사하세요.'
 */
};
/* Archived GPS trial event binding.
bindGpsTrial($('#detailDialog'),{
 post:teslaPost,course:routeForDetail,origin:()=>state.location,verifiedTicket:verifiedRoadTicket,
 weatherBlock:transferWeatherBlock,locationGranted:()=>state.teslaLocationGranted,
 blocked:()=>navigationBusy||state.drivingPreview||state.integration!=='tesla',
 setBusy:value=>{navigationBusy=value;},
 error:code=>navigationErrors[code],
 copy:async value=>{try{await navigator.clipboard.writeText(value);}catch{throw Error('GPS_TRIAL_COPY_FAILED');}}
});
*/
function renderTeslaCommand(output,result){
 if(result.mode==='MULTI_STOP'){navigationPlan=result;output.innerHTML=multiResultMarkup(result);return;}
 navigationPlan=result;
 const messages={NOT_SENT:'명령 미전송',SENDING:'명령 전송 중',API_ACCEPTED:'Tesla API가 GPS 명령을 수락했습니다.',API_FAILED:'Tesla 명령 전송 실패'};
 const message=navigationErrors[result.error]||messages[result.status]||'명령 처리 결과를 확인할 수 없습니다.';
 const verification=result.vehicleStatus==='VEHICLE_CONFIRMED'
  ?result.confirmationSource==='VEHICLE_DATA'?'차량 데이터에서 새 활성 목적지를 확인했습니다.':'사용자가 차량 화면에서 새 경로 안내를 확인했습니다.'
  :'실제 차량 내비게이션 설정 미확인';
 const instructions=result.destinationAlreadyActive?'전송 전에 이미 같은 목적지가 설정되어 있었습니다.':
  '차량 화면에 장소 정보만 표시되면 목적지를 선택하고 내비게이션 시작 버튼을 직접 누르세요. 새 경로 안내가 시작됐을 때만 확인을 선택하세요.';
 output.innerHTML=`<p>${safeText(result.destination)} · ${message}</p><p>${verification}</p>${result.requiresVehicleCheck?
  `<p>${instructions}</p>${result.destinationAlreadyActive?'':'<button class="button-secondary" data-tesla-confirm="true">새 경로 안내 시작을 확인함</button> '}<button class="button-secondary" data-tesla-confirm="false">새 경로 안내를 확인하지 못함</button>`:''}`;
}
$('#detailDialog').addEventListener('click',async e=>{
 const preview=e.target.closest('[data-tesla-preview]');
 const send=e.target.closest('[data-tesla-send]');
 const confirm=e.target.closest('[data-tesla-confirm]');
 if((!preview&&!send&&!confirm)||navigationBusy||state.integration!=='tesla')return;
 const output=$('#teslaNavigationPreview'),button=preview||send||confirm;
 navigationBusy=true;
 button.disabled=true;
 try{
  if(preview){
   const renewal=preview.hasAttribute('data-renew-plan')?state.teslaRenewal:null;
   state.teslaRenewal=null;
   navigationPlan=null;navigationOrigin=null;
   const origin=state.location;
   if(!origin||origin.kind==='demo'||state.locating)throw Error('REAL_ORIGIN_REQUIRED');
   output.textContent='출발 위치와 경유지의 도로 경로를 확인하고 있습니다…';
   const selectedCourse=routeForDetail(preview.dataset.teslaPreview);
   const ticket=await verifiedRoadTicket(selectedCourse,output);
   if(!ticket)return;
   if(origin!==state.location||routeForDetail(selectedCourse.id)!==selectedCourse)return;
   const plan=await teslaPost('navigation/preview',{ticket,...navigationConditions()});
   if(plan.requiresVehicleCheck){renderTeslaCommand(output,plan);return}
   if(origin!==state.location||routeForDetail(selectedCourse.id)!==selectedCourse)return;
   if(plan.roadVerified!==true)throw Error('ROAD_VERIFICATION_REQUIRED');
   navigationPlan={...plan,courseId:selectedCourse.id};
   navigationOrigin=origin;
   const retained=renewal?.courseId===selectedCourse.id&&plan.stops.find(p=>p.order===renewal.stop?.order&&p.name===renewal.stop.name&&p.latitude===renewal.stop.latitude&&p.longitude===renewal.stop.longitude);
   const defaultStop=retained||plan.stops.find(p=>p.kind==='DESTINATION');
   output.innerHTML=`<label>보낼 목적지 <select id="teslaStopChoice">${plan.stops.map(p=>`<option value="${p.order}" ${p===defaultStop?'selected':''}>${p.order}. ${safeText(p.name)}</option>`).join('')}</select></label>
    <p>선택한 한 지점을 보내면 차량의 기존 목적지가 바뀔 수 있어요.</p>
    <label><input type="checkbox" id="teslaReplaceDestination"> 정차 중이며 기존 목적지 변경에 동의합니다.</label>
    <button class="button-primary" data-tesla-send disabled>차량으로 보내기</button>`;
   const consent=output.querySelector('#teslaReplaceDestination');
   consent.addEventListener('change',()=>{output.querySelector('[data-tesla-send]').disabled=!(navigationPlan?.roadVerified===true&&consent.checked)});
  }else if(send){
   if(!navigationPlan||navigationPlan.roadVerified!==true||navigationOrigin!==state.location||!$('#teslaReplaceDestination').checked)throw Error('PLAN_EXPIRED');
   const weatherBlock=transferWeatherBlock(routeForDetail(navigationPlan.courseId));
   if(weatherBlock==='FORECAST_REVIEW_REQUIRED'){showPlanRenewal(output,navigationPlan);return;}
   if(weatherBlock)throw Error(weatherBlock);
   const order=Number($('#teslaStopChoice').value);
   const plan=navigationPlan;
   state.teslaRenewal={courseId:plan.courseId,stop:plan.stops.find(p=>p.order===order)};
   output.textContent='Tesla로 전송 중입니다…';
   const result=await teslaPost('navigation/send',{planId:plan.planId,order,replaceDestination:true});
   if(result.error==='PLAN_EXPIRED'&&!result.requiresVehicleCheck){showPlanRenewal(output,plan);return;}
   state.teslaRenewal=null;renderTeslaCommand(output,result);
  }else{
   const result=await teslaPost('navigation/confirm',{planId:navigationPlan.planId,order:navigationPlan.order,matched:confirm.dataset.teslaConfirm==='true'});
   renderTeslaCommand(output,result);
  }
 }catch(error){
  if(send&&error.message==='PLAN_EXPIRED'&&navigationPlan?.courseId){showPlanRenewal(output,navigationPlan);return;}
  if(preview&&error.message==='NO_VEHICLE_SELECTED'){
   const course=routeForDetail(preview.dataset.teslaPreview);
   state.teslaReturn={origin:state.location,courseId:course.id,intent:'transfer'};
   try{await loadTeslaVehicles();}catch(e){teslaError(e);}
   return;
  }
  output.textContent=send&&(error instanceof TypeError||error instanceof SyntaxError||['REQUEST_FAILED','INTERNAL_ERROR','SESSION_BUSY'].includes(error.message))
   ?navigationErrors.COMMAND_RESULT_UNKNOWN
   :navigationErrors[error.message]||'요청을 완료하지 못했습니다. 전송을 시도했다면 차량 화면을 먼저 확인하세요.';
  if(preview&&['INVALID_TICKET','TICKET_EXPIRED'].includes(error.message)){
   const course=routeForDetail(preview.dataset.teslaPreview);
   if(course)course.navigationTicket=null;
   if(course)showPlanRenewal(output,{courseId:course.id});
  }
 }finally{
  navigationBusy=false;
  button.disabled=false;
  reopenTeslaWork();
 }
});
function showPlanRenewal(output,plan){
 const action=plan.mode==='MULTI_STOP'?`data-tesla-multi-preview="${safeText(plan.courseId)}" data-strategy="${safeText(plan.strategy)}"`:`data-tesla-preview="${safeText(plan.courseId)}"`;
 output.innerHTML=`<p>전송 계획을 같은 코스로 다시 준비할 수 있어요. 차량과 목적지를 다시 확인해 주세요.</p><button class="button-secondary" data-renew-plan ${action}>이 코스 다시 준비</button>`;
}
const RELAY_STORAGE_KEY='flowad-active-relay-v1';
let savedRelayUi={busy:false,asleepOrder:null,message:''};
function loadActiveRelay(){
 try{
  const raw=localStorage.getItem(RELAY_STORAGE_KEY);
  if(!raw)return null;
  const parsed=JSON.parse(raw);
  if(!parsed||!parsed.planId||!Array.isArray(parsed.stops)||!parsed.stops.length)return null;
  if(parsed.expiresAt&&parsed.expiresAt*1000<=Date.now()){localStorage.removeItem(RELAY_STORAGE_KEY);return null;}
  return parsed;
 }catch{return null;}
}
function saveActiveRelay(data){
 try{
  if(!data||!data.planId)return;
  localStorage.setItem(RELAY_STORAGE_KEY,JSON.stringify({
   planId:data.planId,
   courseName:data.courseName||(data.stops??[]).map(s=>s.name).join(' · '),
   stops:data.stops,
   currentOrder:data.currentOrder??data.relay?.currentOrder??0,
   completedOrders:data.completedOrders??data.relay?.completedOrders??[],
   autoRelayEnabled:data.autoRelayEnabled!==false,
   expiresAt:data.expiresAt??Math.floor(Date.now()/1000)+12*3600
  }));
 }catch{}
 renderRelayResumeBanner();
}
function clearActiveRelay(){
 try{localStorage.removeItem(RELAY_STORAGE_KEY);}catch{}
 savedRelayUi={busy:false,asleepOrder:null,message:''};
 renderRelayResumeBanner();
}
function syncActiveRelayFromServer(active){
 if(!active?.planId||!Array.isArray(active.stops)||!active.stops.length)return;
 saveActiveRelay({planId:active.planId,courseName:active.courseName,stops:active.stops,relay:active.relay,autoRelayEnabled:active.autoRelayEnabled,expiresAt:active.expiresAt});
}
function renderRelayResumeBanner(){
 const banner=$('#relayResumeBanner');
 if(!banner)return;
 const saved=loadActiveRelay();
 const html=saved?relayResumeBannerMarkup(saved,savedRelayUi):'';
 banner.hidden=!html;
 banner.innerHTML=html;
}
$('#relayResumeBanner')?.addEventListener('click',async e=>{
 const clearBtn=e.target.closest('[data-resume-relay-clear]');
 if(clearBtn){
  if(savedRelayUi.busy)return;
  savedRelayUi={...savedRelayUi,busy:true};
  renderRelayResumeBanner();
  try{
   if(!teslaCsrf)await teslaStatus();
   await fetch('./api/tesla/navigation/relay/clear',{method:'POST',headers:{'X-CSRF-Token':teslaCsrf},cache:'no-store'}).catch(()=>{});
  }finally{
   clearActiveRelay();
  }
  return;
 }
 const toggleAutoBtn=e.target.closest('[data-resume-relay-toggle-auto]');
 if(toggleAutoBtn){
  if(savedRelayUi.busy)return;
  const saved=loadActiveRelay();
  if(!saved)return;
  const nextEnabled=saved.autoRelayEnabled===false;
  savedRelayUi={...savedRelayUi,busy:true,message:'설정 변경 중…'};
  renderRelayResumeBanner();
  try{
   if(!teslaCsrf)await teslaStatus();
   const r=await fetch('./api/tesla/navigation/relay/toggle-auto',{
    method:'POST',
    headers:{'X-CSRF-Token':teslaCsrf,'Content-Type':'application/json'},
    body:JSON.stringify({enabled:nextEnabled}),
    cache:'no-store'
   });
   if(r.ok){
    savedRelayUi={busy:false,asleepOrder:null,message:nextEnabled?'백그라운드 자동 전환을 켰어요.':'백그라운드 자동 전환을 껐어요.'};
    saveActiveRelay({...saved,autoRelayEnabled:nextEnabled});
   }else{
    savedRelayUi={busy:false,asleepOrder:null,message:'자동 전환 설정을 변경하지 못했어요.'};
    renderRelayResumeBanner();
   }
  }catch{
   savedRelayUi={busy:false,asleepOrder:null,message:'네트워크 오류로 설정을 변경하지 못했어요.'};
   renderRelayResumeBanner();
  }
  return;
 }
 const sendBtn=e.target.closest('[data-resume-relay-send]');
 const wakeBtn=e.target.closest('[data-resume-relay-wake]');
 if((!sendBtn&&!wakeBtn)||savedRelayUi.busy)return;
 const saved=loadActiveRelay();
 if(!saved)return;
 const order=Number(wakeBtn?wakeBtn.dataset.resumeRelayWake:sendBtn.dataset.resumeRelaySend);
 savedRelayUi={busy:true,asleepOrder:null,message:'전송 중…'};
 renderRelayResumeBanner();
 try{
  if(!teslaCsrf)await teslaStatus();
  const response=await fetch('./api/tesla/navigation/relay/send',{
   method:'POST',
   headers:{'X-CSRF-Token':teslaCsrf,'Content-Type':'application/json'},
   body:JSON.stringify({planId:saved.planId,order,...(wakeBtn?{wakeIfAsleep:true}:{})}),
   cache:'no-store'
  });
  const data=await response.json().catch(()=>null);
  if(response.status===409&&data?.code==='VEHICLE_ASLEEP'){
   savedRelayUi={busy:false,asleepOrder:order,message:''};
   renderRelayResumeBanner();
   return;
  }
  if(!response.ok){
   const code=data?.code||data?.error||'REQUEST_FAILED';
   savedRelayUi={busy:false,asleepOrder:null,message:signedWaypointMessages[code]||navigationErrors[code]||'전송에 실패했습니다.'};
   if(code==='PLAN_EXPIRED')clearActiveRelay();
   else renderRelayResumeBanner();
   return;
  }
  const updated={...saved,currentOrder:data.relay?.currentOrder??order,completedOrders:data.relay?.completedOrders??saved.completedOrders};
  if(!data.nextOrder){clearActiveRelay();toast('마지막 경유지까지 전송했습니다.');}
  else{
   savedRelayUi={busy:false,asleepOrder:null,message:data.method==='C01_GPS'?'좌표로 전송했습니다. 차량 화면에서 [시작]을 눌러주세요.':'경유지를 차량으로 보냈습니다.'};
   saveActiveRelay(updated);
   toast(order+'번 경유지를 차량으로 보냈어요.');
  }
 }catch{
  savedRelayUi={busy:false,asleepOrder:null,message:'네트워크 오류로 전송하지 못했습니다.'};
  renderRelayResumeBanner();
 }
});
renderRelayResumeBanner();
$('#detailDialog').addEventListener('click',async e=>{
 const preview=e.target.closest('[data-tesla-multi-preview]'),dry=e.target.closest('[data-tesla-multi-dry-run]'),confirm=e.target.closest('[data-tesla-multi-confirm]');
 const map=e.target.closest('[data-map-places]'),send=e.target.closest('[data-multi-send]');
 const relaySendBtn=e.target.closest('[data-relay-send]'),relayWakeBtn=e.target.closest('[data-relay-wake-send]');
 if((!preview&&!dry&&!confirm&&!map&&!send&&!relaySendBtn&&!relayWakeBtn)||navigationBusy||state.integration!=='tesla')return;
 const output=$('#teslaNavigationPreview'),button=preview||dry||confirm||map||send||relaySendBtn||relayWakeBtn,origin=state.location;
 navigationBusy=true;button.disabled=true;
 const isTeslaBrowser=(typeof locationEnvironment!=='undefined'&&locationEnvironment?.provider==='tesla')||(typeof navigator!=='undefined'&&/\bTesla\b/i.test(navigator.userAgent||''));
 const relayState=(navigationPlan?.strategy==='KR_RELAY'&&navigationPlan._relayUi)
  ?navigationPlan._relayUi
  :{sendingOrder:null,autoEnabled:false,autoSentOrders:new Set(),alert:null,lastPollText:'',watchId:null,wakeLock:null,dwellSince:null,dwellOrder:null,isTeslaBrowser};
 relayState.isTeslaBrowser=isTeslaBrowser;
 function stopRelayTracking(){
  if(relayState.watchId!=null&&typeof navigator!=='undefined'&&navigator.geolocation?.clearWatch){
   try{navigator.geolocation.clearWatch(relayState.watchId);}catch{}
   relayState.watchId=null;
  }
  if(relayState.wakeLock){
   try{void relayState.wakeLock.release();}catch{}
   relayState.wakeLock=null;
  }
  relayState.dwellSince=null;
  relayState.dwellOrder=null;
 }
 function persistRelay(plan){
  if(plan?.strategy!=='KR_RELAY'||typeof saveActiveRelay!=='function')return;
  if(plan.relay?.currentOrder>0&&!(plan.stops??[]).find(s=>s.order>plan.relay.currentOrder)){
   clearActiveRelay();
   return;
  }
  saveActiveRelay({
   planId:plan.planId,
   courseName:plan.courseName||(plan.stops??[]).map(s=>s.name).join(' · '),
   stops:plan.stops,
   relay:plan.relay,
   expiresAt:plan.expiresAt
  });
 }
 function renderRelay(){
  if(!navigationPlan||navigationPlan.strategy!=='KR_RELAY'||!output)return;
  navigationPlan._relayUi=relayState;
  output.innerHTML=relayPanelMarkup(navigationPlan,relayState);
  const toggle=output.querySelector('#relayAutoToggle');
  if(toggle)toggle.addEventListener('change',()=>{
   relayState.autoEnabled=toggle.checked;
   if(toggle.checked)startRelayTracking();
   else stopRelayTracking();
  });
 }
 async function executeRelaySend(targetOrder,wakeIfAsleep=false){
  const current=navigationPlan;
  if(!current||current.strategy!=='KR_RELAY'||origin!==state.location)return;
  relayState.sendingOrder=targetOrder;
  relayState.alert=null;
  renderRelay();
  try{
   const response=await fetch('./api/tesla/navigation/relay/send',{
    method:'POST',
    headers:{'X-CSRF-Token':teslaCsrf,'Content-Type':'application/json'},
    body:JSON.stringify({planId:current.planId,order:targetOrder,...(wakeIfAsleep?{wakeIfAsleep:true}:{})}),
    cache:'no-store'
   });
   const data=await response.json().catch(()=>null);
   if(origin!==state.location||navigationPlan!==current)return;
   if(response.status===409&&data?.code==='VEHICLE_ASLEEP'){
    relayState.sendingOrder=null;
    relayState.alert={type:'VEHICLE_ASLEEP',order:targetOrder};
    renderRelay();
    return;
   }
   if(!response.ok){
    const code=data?.code||data?.error||'REQUEST_FAILED';
    throw Error(code);
   }
   current.relay=data.relay;
   relayState.sendingOrder=null;
   relayState.dwellSince=null;
   relayState.dwellOrder=null;
   if(data.warningCode==='ROUTE_NOT_CONFIRMED')relayState.alert={type:'ROUTE_NOT_CONFIRMED',order:targetOrder};
   else if(data.method==='C01_GPS')relayState.alert={type:'C01_GPS',order:targetOrder};
   else relayState.alert=null;
   persistRelay(current);
   renderRelay();
   if(typeof toast==='function'){
    if(data.routeVerified)toast(targetOrder+'번 경유지 안내를 시작했어요.');
    else if(data.method==='C01_GPS')toast(targetOrder+'번 경유지를 좌표로 전송했어요. 차량 화면에서 [시작]을 눌러주세요.');
   }
   if(!data.nextOrder)stopRelayTracking();
  }catch(err){
   relayState.sendingOrder=null;
   relayState.alert={type:'ERROR',message:signedWaypointMessages[err.message]||navigationErrors[err.message]||'경유지 전송에 실패했습니다. 잠시 후 다시 시도해 주세요.'};
   renderRelay();
  }
 }
 function onGpsPosition(pos){
  const current=navigationPlan;
  if(!relayState.autoEnabled||isTeslaBrowser||!current||current.strategy!=='KR_RELAY'||origin!==state.location||navigationBusy)return;
  const accuracy=pos?.coords?.accuracy;
  const lat=pos?.coords?.latitude;
  const lon=pos?.coords?.longitude;
  if(typeof lat!=='number'||typeof lon!=='number')return;
  if(typeof accuracy==='number'&&accuracy>50){
   relayState.lastPollText='GPS 오차 큼 ('+Math.round(accuracy)+'m) · 위치 안정화 대기 중';
   relayState.dwellSince=null;
   return;
  }
  const curOrder=current.relay?.currentOrder||0;
  if(curOrder<=0)return;
  const curStop=(current.stops??[]).find(s=>s.order===curOrder);
  const nextStop=(current.stops??[]).find(s=>s.order>curOrder);
  if(!curStop||!nextStop){stopRelayTracking();return;}
  if(relayState.autoSentOrders.has(nextStop.order))return;
  const dist=haversineMeters(lat,lon,curStop.latitude,curStop.longitude);
  const nowMs=Date.now();
  if(dist<=250){
   if(relayState.dwellOrder!==nextStop.order||!relayState.dwellSince){
    relayState.dwellOrder=nextStop.order;
    relayState.dwellSince=nowMs;
   }
   const elapsed=nowMs-relayState.dwellSince;
   relayState.lastPollText='도착 반경 진입: '+curStop.name+'까지 '+Math.round(dist)+'m ('+Math.min(3,(elapsed/1000)).toFixed(1)+'/3.0초)';
   if(elapsed>=3000&&!relayState.autoSentOrders.has(nextStop.order)&&!navigationBusy){
    relayState.autoSentOrders.add(nextStop.order);
    relayState.dwellSince=null;
    navigationBusy=true;
    void executeRelaySend(nextStop.order,false).finally(()=>{navigationBusy=false;});
    if(typeof toast==='function')toast('도착 감지(250m·3초) · '+nextStop.name+' 자동 전송');
   }
  }else{
   relayState.dwellSince=null;
   relayState.dwellOrder=null;
   relayState.lastPollText='추적 중: '+curStop.name+'까지 약 '+Math.round(dist)+'m (오차 '+Math.round(accuracy??0)+'m)';
  }
  const note=output?.querySelector?.('.relay-poll-note');
  if(note)note.textContent=relayState.lastPollText;
 }
 function startRelayTracking(){
  stopRelayTracking();
  if(isTeslaBrowser||!relayState.autoEnabled||typeof navigator==='undefined'||!navigator.geolocation?.watchPosition)return;
  relayState.watchId=navigator.geolocation.watchPosition(onGpsPosition,()=>{
   relayState.lastPollText='휴대폰 GPS 위치를 읽지 못했습니다. 위치 권한을 확인해 주세요.';
  },{enableHighAccuracy:true,maximumAge:1000,timeout:10000});
  if(navigator.wakeLock?.request){
   navigator.wakeLock.request('screen').then(lock=>{
    if(relayState.autoEnabled)relayState.wakeLock=lock;
    else try{void lock.release();}catch{}
   }).catch(()=>{});
  }
  if(typeof window!=='undefined'&&window.addEventListener&&!relayState._pagehideBound){
   relayState._pagehideBound=true;
   window.addEventListener('pagehide',()=>stopRelayTracking());
  }
 }
 async function checkMultiPlan(){
  const current=navigationPlan,target=output.querySelector('#teslaMultiResult');
  target.textContent='방문 순서와 차량 전송 조건을 확인하고 있어요…';
  const result=await teslaPost('navigation/multi/dry-run',{planId:current.planId});
  if(origin!==state.location||navigationPlan!==current)return;
  navigationPlan={...current,...result};target.innerHTML=multiResultMarkup(result);
  const consent=target.querySelector('#multiConsent'),sendButton=target.querySelector('[data-multi-send]');
  if(consent&&sendButton)consent.addEventListener('change',()=>{sendButton.disabled=!consent.checked;});
 }
 async function lookupPlaces(){
    const current=navigationPlan;
    output.querySelector('#teslaMultiResult').textContent='Google Maps에서 경유지 위치를 확인하고 있어요…';
    const deadline=Date.now()+45000;
    let updated=current;
    for(const stop of current.googlePlaceCoverage.missing){
     if(Date.now()>=deadline)break;
     const result=await teslaPost('navigation/multi/map-places',{planId:current.planId,order:stop.order});
     if(origin!==state.location||navigationPlan!==current)return;
     updated=result;
    }
    navigationPlan={...current,...updated};output.innerHTML=multiPreviewMarkup(navigationPlan,current.courseId);
 }
 try{
  if(relaySendBtn||relayWakeBtn){
   if(navigationPlan?.strategy!=='KR_RELAY'||navigationOrigin!==state.location)throw Error('PLAN_EXPIRED');
   const order=Number(relayWakeBtn?relayWakeBtn.dataset.relayWakeSend:relaySendBtn.dataset.relaySend);
   await executeRelaySend(order,!!relayWakeBtn);
  }else if(preview){
   stopRelayTracking();
   navigationPlan=null;navigationOrigin=null;
   const course=routeForDetail(preview.dataset.teslaMultiPreview),explicitStrategy=preview.dataset.strategy;
   let ticket=await verifiedRoadTicket(course,output);
   if(!ticket&&origin===state.location&&routeForDetail(course.id)===course&&isCustomAddressCourse(course)&&transferWeatherBlock(course)!=='WEATHER_UNSAFE'){
    ticket=course.navigationTicket;
    const roadOutput=$('#roadVerificationResult');
    if(roadOutput)roadOutput.innerHTML='<p>일부 지점이 차량 도로와 떨어져 있어 도로 연결 검증을 건너뛰고, 확인된 주소로 차량 전송을 준비합니다.</p>';
   }
   if(!ticket||origin!==state.location||routeForDetail(course.id)!==course)return;
   output.textContent='검증된 전체 방문 순서를 준비하고 있어요…';
   const result=await teslaPost('navigation/multi/preview',{ticket,...(explicitStrategy?{strategy:explicitStrategy}:{})});
   if(origin!==state.location||routeForDetail(course.id)!==course)return;
   navigationPlan={...result,courseId:course.id,courseName:course.name};navigationOrigin=origin;
   if(result.strategy==='KR_RELAY'&&!result.requiresVehicleCheck){
    relayState.sendingOrder=null;relayState.autoEnabled=false;relayState.autoSentOrders=new Set();relayState.alert=null;relayState.lastPollText='';
    persistRelay(navigationPlan);
    renderRelay();
   }else{
    output.innerHTML=result.requiresVehicleCheck?multiResultMarkup(result):multiPreviewMarkup(result,course.id);
    if(!result.requiresVehicleCheck){
     if(result.strategy==='WAYPOINTS'&&result.mappingConfigured&&result.googlePlaceCoverage?.missing.length)await lookupPlaces();
     if(origin===state.location)await checkMultiPlan();
    }
   }
  }else{
   if(navigationPlan?.mode!=='MULTI_STOP'||navigationOrigin!==state.location)throw Error('PLAN_EXPIRED');
   if(map){
    await lookupPlaces();if(origin===state.location)await checkMultiPlan();
   }else if(send){
    if(!$('#multiConsent')?.checked)return;
    const weatherBlock=transferWeatherBlock(routeForDetail(navigationPlan.courseId));
    if(weatherBlock==='FORECAST_REVIEW_REQUIRED'){showPlanRenewal(output,navigationPlan);return;}
    if(weatherBlock)throw Error(weatherBlock);
    const result=await teslaPost('navigation/multi/send',{planId:navigationPlan.planId,confirmAllStops:true,replaceNavigation:true,confirmMappedPlaces:true});
    if(origin!==state.location)return;
    navigationPlan=result;output.innerHTML=multiResultMarkup(result);
   }else if(dry){
    await checkMultiPlan();
   }else{
    const matched=confirm.dataset.teslaMultiConfirm==='true',checked=!!$('#teslaMultiOrderConfirmed')?.checked;
    if(matched&&!checked)throw Error('INCOMPLETE_ROUTE_CONFIRMATION');
    const result=await teslaPost('navigation/multi/confirm',{planId:navigationPlan.planId,matched,confirmedStopCount:matched?navigationPlan.stops.length:0,confirmedVisitOrder:matched&&checked});
    if(origin!==state.location)return;
    navigationPlan=result;output.innerHTML=multiResultMarkup(result);
   }
  }
 }catch(error){
  if((send||dry||map)&&error.message==='PLAN_EXPIRED'&&navigationPlan?.courseId){showPlanRenewal(output,navigationPlan);return;}
  const expired=['INVALID_TICKET','TICKET_EXPIRED'].includes(error.message);
  const course=preview&&routeForDetail(preview.dataset.teslaMultiPreview);
  if(expired&&course)course.navigationTicket=null;
  const target=$('#teslaMultiResult')||output;target.textContent=(signedWaypointMessages[error.message]||navigationErrors[error.message]||'전체 코스 점검을 완료하지 못했어요.')+' 차량 명령은 자동으로 다시 보내지 않아요.';
  if(expired&&course)showPlanRenewal(output,{mode:'MULTI_STOP',courseId:course.id,strategy:preview.dataset.strategy||'WAYPOINTS'});
 }finally{navigationBusy=false;button.disabled=false;reopenTeslaWork();}
});
