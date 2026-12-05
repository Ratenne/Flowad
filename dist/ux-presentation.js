const safe=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function teslaWaypointsHref(course){
 const stops=(course.route?.points??[]).filter(p=>['SCENIC_WAYPOINT','DESTINATION'].includes(p.type)&&
  /^osm:(node|way|relation):\d+$/.test(p.poiId??''));
 const queries=new URLSearchParams();
 for(const p of stops.slice(0,16))if(p.name)queries.append('stop',[p.name,p.region].filter(Boolean).join(' ').slice(0,150));
 return './tesla-waypoints.html'+(queries.size?'#'+queries:'');
}
export const integrations=['none','tesla','pleos','other'];
export function connectionSection(course,integration,nativeSupported,teslaConnected=false,teslaCommands=true,vehicleName){
 const id=safe(course.id);
 const road='<button class="button-secondary" data-road-verify="'+id+'">차량 전송 전 도로 확인</button>';
 let action='<p>차량 연결은 선택 사항이에요. 코스 탐색과 저장은 그대로 사용할 수 있어요.</p><button class="button-primary" data-open-vehicle>내 차량 연결 방식 선택</button>';
 if(integration==='tesla'){
  const connect=teslaConnected&&teslaCommands?'경유지 선택 및 Tesla 전송':'Tesla 연결 및 경유지 선택';
  action='<a class="button-primary" data-tesla-waypoints href="'+safe(teslaWaypointsHref(course))+'">'+connect+'</a>'+
   '<div id="teslaNavigationPreview" role="status"></div>';
 }
 if(integration==='pleos')action=nativeSupported?'<p>도로 확인 후 차량 화면에서 경유지와 순서를 확인해 주세요.</p><button class="button-primary" data-native-route="'+id+'">차량 내비로 연결</button>':'<p>Pleos 지원 차량의 전용 앱에서 연결할 수 있어요. 현재 브라우저에서는 코스와 경유지를 확인해 주세요.</p><button class="button-primary" disabled>차량 앱에서 연결 가능</button>';
 if(integration==='other')action='<p>경유지를 차량 내비게이션에서 순서대로 검색해 주세요. 이 차량으로 자동 전송하는 기능은 제공하지 않습니다.</p><button class="button-primary" data-copy-stops="'+id+'">경유지 이름 복사</button>';
 return '<section class="vehicle-access navigation-panel"><h3>차량 내비로 연결</h3>'+(vehicleName?'<p>연결 차량 · '+safe(vehicleName)+'</p>':'')+'<p id="transferWeatherStatus" role="status"></p>'+(integration==='tesla'||integration==='pleos'&&nativeSupported?'':road)+'<div id="roadVerificationResult" role="status">'+(integration==='tesla'?'':course.route?.status==='ROAD_ROUTED'?'차량 전송 전 도로 연결을 확인했어요. 현재 통행과 주차는 별도 확인해 주세요.':'지도에 보이는 도로선과 별도로 차량 전송 전에 도로 연결을 확인해요.')+'</div>'+action+'</section>';
}
