const safe=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const reports={
 GUIDANCE_STARTED:'길 안내 시작 확인',
 STOP_ADDED:'기존 목적지가 유지되고 새 경유지가 추가됨',
 DESTINATION_REPLACED:'기존 목적지가 새 목적지로 대체됨',
 PLACE_ONLY:'새로운 장소 정보만 표시됨',
 ARROW_REQUIRED:'추가 내비게이션 화살표 조작이 필요함',
 NO_CHANGE:'차량 화면에 변화가 없음',
 ERROR:'명령 실패 또는 기타 오류'
};
const acceptance={ACCEPTED:'Tesla API 명령 수락',REJECTED:'명령 실패',UNKNOWN:'명령 처리 결과 불명확'};
const validation={NOT_CHECKED:'조회 전',CONFIRMED:'새 활성 목적지 확인',UNCONFIRMED:'활성 목적지 미확인'};
const kinds={SCENIC_WAYPOINT:'경유지',CHARGING_STOP:'충전 경유지',DESTINATION:'목적지',RETURN:'복귀'};
const action=(name,label,attrs='')=>`<button type="button" class="button-secondary" data-gps-trial-action="${name}" ${attrs}>${label}</button>`;
export function gpsTrialEntry(courseId){
 return `<details id="gpsTrialPanel" data-course-id="${safe(courseId)}">
 <summary>GPS 단계별 실차 검증</summary>
 <p>정차 후 선택한 차량에서 테스트하세요. 각 전송으로 기존 경로가 바뀔 수 있습니다.</p>
 ${action('open','단계별 테스트 준비 또는 이어 보기')}
 <p data-gps-trial-status role="status"></p><div data-gps-trial-content></div></details>`;
}
export function gpsTrialExport(trial){
 return JSON.stringify({testSessionId:trial.planId,phase:trial.phase,commands:trial.entries},null,2);
}
function historyMarkup(trial){
 if(!trial.entries.length)return '';
 return `<h4>명령 이력</h4><ol>${trial.entries.map(entry=>`<li>
  <strong>방문 ${entry.visitOrder} · ${safe(acceptance[entry.acceptance])}</strong>
  <div>${safe(entry.command)} · order ${entry.gpsOrder} · ${safe(new Date(entry.sentAt).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'}))}</div>
  <div>HTTP ${safe(entry.httpStatus??'미확인')} · result ${safe(entry.result??'미확인')} · reason ${safe(entry.reason||'없음')} · ${entry.elapsedMs==null?'소요 시간 미확인':safe(entry.elapsedMs)+'ms'}</div>
  ${entry.error?`<div>${safe(entry.error)}</div>`:''}
  <div>차량 데이터 · ${safe(validation[entry.activeDestination])} / 사용자 관찰 · ${safe(reports[entry.report]||'미기록')}</div>
 </li>`).join('')}</ol><label>결과 JSON<textarea data-gps-trial-export readonly rows="5">${safe(gpsTrialExport(trial))}</textarea></label>
 ${action('copy','결과 JSON 복사')}`;
}
export function gpsTrialMarkup(trial,courseId,locationGranted){
 const sameCourse=trial.courseId===courseId,last=trial.entries.at(-1),first=last?.visitOrder===1;
 const next=trial.next,target=next&&trial.stops.find(stop=>stop.visitOrder===next.visitOrder);
 const waiting=trial.phase==='REVIEW'&&last,isAccepted=last?.acceptance==='ACCEPTED';
 const locationCheck=locationGranted&&trial.vehicleReady&&!trial.expired&&
  (trial.phase==='READY'&&!last||waiting&&first&&isAccepted);
 const ended=['STOPPED','COMPLETED'].includes(trial.phase);
 const title=trial.phase==='COMPLETED'?'모든 단계의 사용자 관찰 기록 완료':trial.phase==='STOPPED'?'테스트 중단':trial.expired?'전송 계획 만료':!trial.vehicleReady?'선택 차량 또는 내비 권한 확인 필요':'';
 const progress=waiting?`<p>방문 ${last.visitOrder} · ${safe(trial.stops.find(stop=>stop.visitOrder===last.visitOrder)?.name)}</p>
  <p>${safe(acceptance[last.acceptance])}</p>
  ${first&&isAccepted?'<p>차량 화면에서 내비게이션 화살표를 눌러 길 안내를 시작한 후 아래 확인 버튼을 눌러 주세요.</p>':''}
  ${first&&isAccepted?action('start','길 안내 시작 확인'):''}
  <label>차량 화면에서 본 결과 <select data-gps-trial-report>
   <option value="">결과 선택</option>${Object.entries(reports).filter(([code])=>code!=='GUIDANCE_STARTED'&&(code!=='STOP_ADDED'||!first&&isAccepted)).map(([code,label])=>`<option value="${code}">${label}</option>`).join('')}
  </select></label> ${action('report','관찰 결과 기록','disabled')}
  ${last.visitOrder<trial.stops.length?action('send','다음 경유지 전송','disabled'):''}`:'';
 const send=next&&sameCourse?`<h4>방문 ${next.visitOrder} · ${safe(target?.name)}</h4>
  <label>GPS order (실험값) <select data-gps-trial-order>${[0,1,2].map(order=>`<option value="${order}"${order===next.body.order?' selected':''}>${order}</option>`).join('')}</select></label>
  <p>전송할 Tesla JSON</p><pre data-gps-trial-wire>${safe(JSON.stringify(next.body,null,2))}</pre>
  <label><input type="checkbox" data-gps-trial-parked> 정차 중이며 기존 경로가 바뀔 수 있음을 확인했습니다.</label>
  ${action('send',next.visitOrder===1?'첫 목적지 전송':'다음 경유지 전송','disabled')}`:'';
 return `<p>선택 차량 · ${safe(trial.vehicleName)}</p><p>선택 코스 · ${safe(trial.courseName)}</p>
  <p>테스트 ID · ${safe(trial.planId)}</p>
  <p>전송 가능 시각 · ${safe(new Date(trial.expiresAt*1000).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul'}))}까지</p>
  <ol>${trial.stops.map(stop=>`<li>${safe(kinds[stop.kind]||'지점')} · ${safe(stop.name)}</li>`).join('')}</ol>
  ${title?`<p>${title}</p>`:''}
  ${!sameCourse?'<p>전송을 계속하려면 이 테스트에 사용한 코스 상세를 여세요.</p>':''}
  ${progress}${send}
  ${locationCheck?action('check',last?'활성 목적지 보조 확인':'전송 전 활성 목적지 확인'):''}
  ${action('refresh','상태 새로고침')}
  ${ended?action('reset','테스트 초기화'):action('stop','테스트 중단')}
  ${historyMarkup(trial)}`;
}

export function bindGpsTrial(dialog,deps){
 let trial=null,originAtOpen=null,busy=false;
 const path='navigation/gps-trial/';
 const show=(panel,value)=>{
  trial=value;
  panel.querySelector('[data-gps-trial-content]').innerHTML=value?gpsTrialMarkup(value,panel.dataset.courseId,deps.locationGranted()):'';
 };
 dialog.addEventListener('change',event=>{
  const panel=event.target.closest('#gpsTrialPanel');
  if(!panel||!trial||busy)return;
  if(event.target.matches('[data-gps-trial-order]')&&trial.next)
   panel.querySelector('[data-gps-trial-wire]').textContent=JSON.stringify({...trial.next.body,order:Number(event.target.value)},null,2);
  if(event.target.matches('[data-gps-trial-parked]'))
   panel.querySelector('[data-gps-trial-action="send"]').disabled=!event.target.checked;
  if(event.target.matches('[data-gps-trial-report]'))
   panel.querySelector('[data-gps-trial-action="report"]').disabled=!event.target.value;
 });
 dialog.addEventListener('click',async event=>{
  const button=event.target.closest('[data-gps-trial-action]'),panel=button?.closest('#gpsTrialPanel');
  if(!panel||busy||deps.blocked())return;
  const status=panel.querySelector('[data-gps-trial-status]'),name=button.dataset.gpsTrialAction;
  busy=true;deps.setBusy(true);button.disabled=true;status.textContent='';
  try{
   if(name==='open'||name==='refresh'){
    const origin=deps.origin();
    const {trial:current}=await deps.post(path+'status',{});
    originAtOpen=origin;
    if(current||name==='refresh'){show(panel,current);return;}
    const course=deps.course(panel.dataset.courseId);
    const ticket=await deps.verifiedTicket(course,status);
    if(ticket&&panel.isConnected&&origin===deps.origin()&&deps.course(course.id)===course){
     show(panel,await deps.post(path+'prepare',{ticket,courseName:course.name}));
     status.textContent='';
    }
    return;
   }
   if(!trial)return;
   const planId=trial.planId;
   if(name==='copy'){
    await deps.copy(gpsTrialExport(trial));status.textContent='결과 JSON을 복사했습니다.';return;
   }
   if(name==='send'){
    if(!trial.next||trial.courseId!==panel.dataset.courseId||!panel.querySelector('[data-gps-trial-parked]').checked)return;
    if(originAtOpen!==deps.origin())throw Error('PLAN_EXPIRED');
    const course=deps.course(trial.courseId);
    if(!course)throw Error('PLAN_EXPIRED');
    const blocked=deps.weatherBlock(course);
    if(blocked)throw Error(blocked);
    status.textContent='Tesla GPS 명령 전송 중…';
    const gpsOrder=Number(panel.querySelector('[data-gps-trial-order]').value);
    const result=await deps.post(path+'send',{planId,visitOrder:trial.next.visitOrder,gpsOrder,parked:true,acceptRouteReplacement:true});
    show(panel,result);status.textContent='';return;
   }
   if(name==='check'){
    await deps.post('location');
    show(panel,(await deps.post(path+'status',{})).trial);
    status.textContent=trial?.entries.length?'보조 확인 결과를 명령 이력에 표시했습니다. 차량 화면에서 본 결과를 기록하세요.':'전송 전 차량 데이터를 조회했습니다.';
    return;
   }
   if(name==='start'||name==='report'){
    const report=name==='start'?'GUIDANCE_STARTED':panel.querySelector('[data-gps-trial-report]').value;
    show(panel,await deps.post(path+'report',{planId,visitOrder:trial.entries.at(-1).visitOrder,report}));return;
   }
   if(name==='stop')show(panel,await deps.post(path+'stop',{planId}));
   if(name==='reset'){await deps.post(path+'reset',{planId});show(panel,null);}
  }catch(error){
   status.textContent=deps.error(error.message)||'요청을 완료하지 못했습니다.';
   if(name==='send'){
    status.textContent+=' 상태 새로고침으로 제출 결과를 확인하세요.';
    panel.querySelector('[data-gps-trial-content]').innerHTML=action('refresh','상태 새로고침');
   }
  }finally{busy=false;deps.setBusy(false);button.disabled=false;}
 });
}
