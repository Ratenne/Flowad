export const signedWaypointMessages={
 DRY_RUN_ONLY:'현재 운영 설정은 Dry Run만 허용합니다.',
 GPS_ORDERED_DISABLED:'GPS 자동 일괄 전송은 비활성화되어 있습니다.',
 PROXY_NOT_CONFIGURED:'WAYPOINTS 서명 프록시가 아직 설정되지 않았습니다.',
 PROXY_UNAVAILABLE:'WAYPOINTS 서명 프록시가 응답하지 않습니다.',
 PROXY_AUTH_FAILED:'WAYPOINTS 서명 프록시 인증에 실패했습니다.',
 PROXY_VERSION_UNVERIFIED:'WAYPOINTS 서명 프록시의 버전을 확인할 수 없습니다.',
 PROXY_COMMAND_UNSUPPORTED:'설치된 프록시가 WAYPOINTS를 지원하지 않습니다.',
 PROXY_KEY_MISSING:'서명 프록시에 차량 명령 키가 설정되지 않았습니다.',
 PROXY_KEY_INVALID:'서명 프록시의 차량 명령 키를 읽을 수 없습니다.',
 PROXY_KEY_MISMATCH:'서명 프록시의 키가 등록된 공개키와 일치하지 않습니다.',
 PROXY_RATE_LIMIT:'프록시의 요청 한도에 도달했습니다.',
 TESLA_RATE_LIMIT:'Tesla API의 요청 한도에 도달했습니다.',
 VIRTUAL_KEY_REQUIRED:'Tesla 앱에서 Flowad 가상 키를 등록하세요.',
 PERMISSION_DENIED:'Tesla가 차량 명령 권한을 거부했습니다.'
};
const safe=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const names=stops=>'<ol>'+stops.map(p=>'<li>'+safe(({RETURN:'복귀',DESTINATION:'최종 목적지'})[p.kind]||'경유 '+p.order)+' · '+safe(p.name)+'</li>').join('')+'</ol>';
function coverageMarkup(coverage){
 if(!coverage||coverage.complete)return '';
 const reasons={GOOGLE_PLACE_ID_MISSING:'확인된 Google 장소 정보 없음',GOOGLE_PLACE_IDENTITY_UNVERIFIED:'같은 장소인지 확인 필요',MAPPING_TARGET_CHANGED:'현재 경유지와 매핑 정보가 다름',GOOGLE_PLACE_LOCATION_MISMATCH:'실제 위치가 일치하지 않음'};
 return '<p>모든 지점의 Google 장소 정보가 확인돼야 한 번에 등록할 수 있어요. 현재 다음 지점 때문에 단일 요청을 만들 수 없어요.</p><ul>'+coverage.missing.map(p=>'<li>'+safe(p.order)+'. '+safe(p.name)+' · '+safe(reasons[p.reason]||'장소 정보 확인 필요')+'</li>').join('')+'</ul><p>경유지를 빼거나 가까운 다른 장소로 바꾸지 않아요.</p>';
}
export function multiEntryMarkup(id,enabled){
 if(!enabled)return '';
 return '<section><button class="button-secondary" data-strategy="WAYPOINTS" data-tesla-multi-preview="'+safe(id)+'">추천 코스 전체 준비</button> <button class="button-secondary" data-copy-stops="'+safe(id)+'">전체 방문 순서 복사</button></section>';
}
export function multiPreviewMarkup(plan,courseId){
 const mapping=plan.strategy==='WAYPOINTS'&&!plan.googlePlaceCoverage?.complete&&plan.mappingConfigured?'<button class="button-secondary" data-map-places>확인하지 못한 장소 다시 확인</button>':'';
 const failures=(plan.mappingResults||[]).filter(r=>r.status==='UNMAPPED'||r.status==='PENDING');
 const reason=r=>({GOOGLE_PLACES_NOT_CONFIGURED:'장소 검색 연결 준비 중',PUBLIC_POI_REQUIRED:'공개 장소 정보 없음',GOOGLE_PLACE_LOCATION_MISMATCH:'장소와 경유지의 좌표 불일치',GOOGLE_PLACE_NOT_FOUND:'검색 결과 없음',GOOGLE_PLACE_MATCH_UNCERTAIN:'후보 구분 불가',GOOGLE_PLACES_CONFIGURATION_ERROR:'Google 인증 또는 요청 설정 확인 필요',GOOGLE_PLACES_UNAVAILABLE:'Google 요청 실패',GOOGLE_PLACES_DAILY_LIMIT:'오늘 검색 한도 도달',GOOGLE_PLACES_MONTHLY_LIMIT:'이번 달 검색 한도 도달'})[r.reason]||'위치 일치 확인 불가';
 const feedback=failures.length?'<ul>'+failures.map(r=>'<li>'+safe(r.name)+' · '+reason(r)+'</li>').join('')+'</ul><p>Google Place ID를 직접 선택하려면 경유지 선택 및 Tesla 전송을 사용하세요.</p>':'';
 return '<h4>전체 드라이브 코스</h4><p>출발 · '+safe(plan.origin?.name??'차량 현재 위치')+'</p>'+names(plan.stops??[])+
 '<p>차량은 현재 위치에서 전체 방문 순서를 기준으로 길을 계산해요.</p><div id="teslaMultiResult" role="status">보낼 수 있는지 확인하고 있어요…</div><details><summary>전송 방식 및 검증 세부 정보</summary><p>'+(plan.strategy==='GPS_ORDERED'?'좌표별 순차 전달':'장소 ID로 전체 코스 등록')+'</p>'+mapping+feedback+coverageMarkup(plan.googlePlaceCoverage&&plan.strategy==='WAYPOINTS'?plan.googlePlaceCoverage:null)+'<button class="button-secondary" data-tesla-multi-dry-run>전송 조건 다시 확인</button><button class="button-secondary" data-copy-stops="'+safe(courseId)+'">전체 방문 순서 복사</button></details>';
}
export function multiResultMarkup(result){
 const review=result.strategy==='WAYPOINTS'&&result.canSend&&result.status==='DRY_RUN_VALIDATED'?'<p>전송 차량 · 차대번호 끝 '+safe(result.vehicleSuffix)+'</p>'+(result.strategy==='WAYPOINTS'?'<details><summary>Google 지도에서 확인한 경유지</summary><ul>'+result.stops.map(s=>'<li><a target="_blank" rel="noopener noreferrer" href="https://www.google.com/maps/search/?api=1&amp;query='+encodeURIComponent(s.name)+'&amp;query_place_id='+encodeURIComponent(s.googlePlace.id)+'">'+safe(s.name)+'</a></li>').join('')+'</ul></details>':'')+'<label><input type="checkbox" id="multiConsent"> 정차 중이며 전체 방문 순서와 기존 내비 경로 변경에 동의합니다.</label><button class="button-primary" data-multi-send disabled>차량으로 보내기</button>':'';
 const limits=(result.blockers||[]).filter(key=>signedWaypointMessages[key]).map(key=>'<p>'+signedWaypointMessages[key]+'</p>').join('');
 const transport=result.transport==='SIGNED_WAYPOINTS_PROXY'?'<p>WAYPOINTS 서명 프록시'+(result.proxyBuild?' · '+safe(result.proxyBuild):'')+'</p>':'';
 if(result.commandStatus==='COMMAND_NOT_SENT')return review+(review?'':'<p>현재 이 코스 전체를 보낼 수 없어요.</p>')+'<p>차량 명령 미전송 · 차량 내비 반영 미확인</p><details><summary>검증 결과</summary>'+transport+limits+coverageMarkup(result.strategy==='WAYPOINTS'?result.googlePlaceCoverage:null)+'</details>';
 const progress=Number.isInteger(result.attemptedCommands)?'<p>시도 '+safe(result.attemptedCommands)+'건 · API 접수 '+safe(result.acceptedCommands)+'건</p>':'';
 const accepted=result.commandStatus==='COMMAND_API_ACCEPTED';
 return transport+progress+'<p>'+(accepted?'Tesla API가 요청을 접수했어요.':signedWaypointMessages[result.error]|| (result.error==='PARTIAL_COMMAND_ACCEPTANCE'?'일부 요청만 접수됐어요. 전체 코스 전송 완료가 아니에요.':result.error==='COMMAND_PROTOCOL_REQUIRED'?'차량에서 서명된 명령을 요구해 전송을 중단했어요.':result.error==='UNSUPPORTED_COMMAND'?'이 차량 또는 명령 경로에서 해당 방식을 지원하지 않아요.':result.error==='COMMAND_REJECTED'?'Tesla가 전체 코스 요청을 거부했어요.':'전송 결과를 확정할 수 없어요.'))+'</p><p>'+(result.vehicleNavigationStatus==='VEHICLE_NAVIGATION_CONFIRMED'?'사용자가 전체 방문 순서를 차량 화면에서 확인했어요.':'차량 내비 반영 미확인 · 다시 보내기 전에 차량 화면을 확인하세요.')+'</p>'+(result.requiresVehicleCheck?'<label><input type="checkbox" id="teslaMultiOrderConfirmed"> 차량 화면에서 모든 경유지와 방문 순서를 확인했습니다.</label><button class="button-secondary" data-tesla-multi-confirm="true">전체 목록 일치</button><button class="button-secondary" data-tesla-multi-confirm="false">일치하지 않음</button>':'');
}
