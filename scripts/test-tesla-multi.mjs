import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {haversineMeters,multiEntryMarkup,multiPreviewMarkup,multiResultMarkup,relayPanelMarkup,relayResumeBannerMarkup,signedWaypointMessages} from '../dist/tesla-multi.js';
import {hasFreshRoadProof,roadVerificationCredential} from '../dist/navigation-readiness.js';
const fixture={planId:'MOCK_PLAN',mode:'MULTI_STOP',status:'PREVIEW_READY',commandStatus:'COMMAND_NOT_SENT',roundTrip:true,origin:{name:'합성 출발',latitude:35.18,longitude:129.07},stops:[{order:1,kind:'SCENIC_WAYPOINT',name:'합성 풍경',latitude:35.2,longitude:129.2},{order:2,kind:'DESTINATION',name:'합성 목적지',latitude:35.3,longitude:129.3},{order:3,kind:'RETURN',name:'합성 복귀',latitude:35.18,longitude:129.07}]};
assert.equal(multiEntryMarkup('dyn-test',false),'');assert.match(multiEntryMarkup('dyn-test',true),/data-tesla-multi-preview/);assert.doesNotMatch(multiEntryMarkup('dyn-test',true),/GPS_ORDERED/);
const relayMarkup=relayPanelMarkup({...fixture,strategy:'KR_RELAY',stops:[{order:1,name:'서울역',latitude:37.5546,longitude:126.9716,roadAddress:'서울특별시 중구 한강대로 405',plannedMethod:'C03_ADDRESS'},{order:2,name:'김포공항',latitude:37.5587,longitude:126.7945,roadAddress:null,plannedMethod:'C01_GPS'}],relay:{currentOrder:0,sentOrders:[],completedOrders:[]}});
assert.match(relayMarkup,/1번 경유지 보내고 코스 시작/);
assert.match(relayMarkup,/주소 즉시안내\(C03\)/);
assert.match(relayMarkup,/좌표 전송\(C01\)/);
assert.match(relayMarkup,/id="relayAutoToggle"/);
assert.match(relayMarkup,/min-height:52px/);
const teslaRelayMarkup=relayPanelMarkup({...fixture,strategy:'KR_RELAY',stops:[{order:1,name:'서울역',latitude:37.5546,longitude:126.9716,roadAddress:'서울특별시 중구 한강대로 405',plannedMethod:'C03_ADDRESS'}],relay:{currentOrder:0,sentOrders:[],completedOrders:[]}},{isTeslaBrowser:true});
assert.doesNotMatch(teslaRelayMarkup,/id="relayAutoToggle"/);
assert.match(teslaRelayMarkup,/차량 브라우저에서는 경유지 도착 후/);
const resumeMarkup=relayResumeBannerMarkup({planId:'P1',courseName:'서울 드라이브',stops:[{order:1,name:'서울역'},{order:2,name:'김포공항'}],currentOrder:1});
assert.match(resumeMarkup,/진행 중인 코스 이어가기 · 다음: 2번 경유지 보내기 \(김포공항\)/);
assert.match(resumeMarkup,/min-height:52px/);
assert.ok(haversineMeters(37.5546,126.9716,37.5546,126.9716)<1);
assert.ok(haversineMeters(37.5546,126.9716,37.5568,126.9716)>200&&haversineMeters(37.5546,126.9716,37.5568,126.9716)<300);
assert.match(relayPanelMarkup({...fixture,strategy:'KR_RELAY',stops:[]},{alert:{type:'VEHICLE_ASLEEP',order:1}}),/차량 깨우고 바로 전송/);
assert.match(relayPanelMarkup({...fixture,strategy:'KR_RELAY',stops:[]},{alert:{type:'ROUTE_NOT_CONFIRMED',order:1}}),/FSD\/오토파일럿/);
assert.match(relayPanelMarkup({...fixture,strategy:'KR_RELAY',stops:[]},{alert:{type:'C01_GPS',order:1}}),/\[시작\]/);
const markup=multiPreviewMarkup(fixture,'dyn-test');
assert.ok(markup.indexOf('합성 풍경')<markup.indexOf('합성 목적지'));assert.ok(markup.indexOf('합성 목적지')<markup.indexOf('합성 복귀'));
assert.doesNotMatch(markup,/data-multi-send/);assert.doesNotMatch(markup,/35\.18|129\.07|HMAC|MOCK_PLAN/);
assert.match(multiPreviewMarkup({...fixture,origin:{name:'<script>test</script>'}},'dyn-test'),/&lt;script&gt;/);
assert.match(multiResultMarkup({status:'DRY_RUN_VALIDATED',commandStatus:'COMMAND_NOT_SENT'}),/차량 명령 미전송/);
const gpsReview=multiResultMarkup({...fixture,strategy:'GPS_ORDERED',status:'DRY_RUN_VALIDATED',canSend:false,blockers:['GPS_ORDERED_DISABLED']});
assert.doesNotMatch(gpsReview,/multiConsent|data-multi-send|query_place_id/);assert.match(gpsReview,/GPS 자동 일괄 전송/);
assert.match(multiResultMarkup({commandStatus:'COMMAND_API_ACCEPTED'}),/차량 내비 반영 미확인/);
assert.match(multiResultMarkup({commandStatus:'COMMAND_REJECTED',error:'PARTIAL_COMMAND_ACCEPTANCE'}),/전체 코스 전송 완료가 아니/);
assert.match(multiResultMarkup({commandStatus:'COMMAND_RESULT_UNKNOWN',requiresVehicleCheck:true}),/모든 경유지와 방문 순서/);

// Execute the actual delegated click handler against synthetic DOM/API ports.
// No browser, real location, OAuth or vehicle endpoint is used by this test.
const app=readFileSync(new URL('../dist/app.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
const marker="$('#detailDialog').addEventListener('click',async e=>{\n const preview=e.target.closest('[data-tesla-multi-preview]')";
const source=app.slice(app.indexOf(marker));assert(source.startsWith(marker));
let handler;const calls=[],origin={},course={id:'dyn-test',navigationTicket:'MOCK_ESTIMATED'},resultNode={textContent:'',innerHTML:'',insertAdjacentHTML(_position,value){this.innerHTML+=value;}};
const output={textContent:'',innerHTML:'',querySelector(){return resultNode;},insertAdjacentHTML(_position,value){this.innerHTML+=value;}};resultNode.querySelector=()=>null;
const state={integration:'none',location:origin},nodes={'#detailDialog':{addEventListener(_event,callback){handler=callback;}},'#teslaNavigationPreview':output,'#teslaMultiStrategy':{value:'GPS_ORDERED'},'#teslaMultiOrderConfirmed':{checked:true},'#teslaMultiResult':resultNode};
const context=vm.createContext({$:selector=>nodes[selector],state,navigationBusy:false,navigationPlan:null,navigationOrigin:null,recommendations:[course],navigationErrors:{TICKET_EXPIRED:'추천 유효 시간이 지났어요.'},haversineMeters,multiPreviewMarkup,multiResultMarkup,relayPanelMarkup,signedWaypointMessages,hasFreshRoadProof,roadVerificationCredential,teslaCsrf:'MOCK_CSRF',fetch:async()=>({ok:false,status:503,json:async()=>({})}),document:{visibilityState:'visible'},setInterval:()=>1,clearInterval(){},
 routeForDetail:id=>id===course.id?course:null,safeText:String,reopenTeslaWork(){},transferWeatherBlock:()=>null,
 verifyRoad:async r=>{calls.push('verify');r.navigationTicket='MOCK_VERIFIED';r.vehicleTransferAllowed=true;r.roadTicketUntil=Date.now()+295000;return {navigationTicket:'MOCK_VERIFIED'};},
 teslaPost:async(path,body)=>{calls.push({path,body});if(path.endsWith('/preview'))return {...fixture};if(path.endsWith('/dry-run'))return {status:'DRY_RUN_VALIDATED',commandStatus:'COMMAND_NOT_SENT'};throw Error('unexpected endpoint');}
});
vm.runInContext(app.slice(app.indexOf('async function verifiedRoadTicket('),app.indexOf("$('#detailDialog').addEventListener('click',async e=>{\n const button=e.target.closest('[data-renew-navigation]')")),context);
vm.runInContext(app.slice(app.indexOf('function showPlanRenewal('),app.indexOf(marker)),context);
vm.runInContext(source,context);
const click=async(selector,dataset={})=>{const button={dataset,disabled:false};await handler({target:{closest:key=>key===selector?button:null}});return button;};
await click('[data-tesla-multi-preview]',{teslaMultiPreview:'dyn-test'});assert.equal(calls.length,0,'Neutral/Pleos flows must not enter Tesla multi');
state.integration='tesla';await click('[data-tesla-multi-preview]',{teslaMultiPreview:'dyn-test'});
assert.equal(calls[0],'verify');assert.equal(calls[1].path,'navigation/multi/preview');assert.equal(calls[1].body.ticket,'MOCK_VERIFIED');assert.equal(calls[1].body.strategy,undefined);assert.equal(context.navigationBusy,false);
assert.equal(calls[2].path,'navigation/multi/dry-run');assert.deepEqual(Object.keys(calls[2].body),['planId']);assert.match(resultNode.innerHTML,/차량 명령 미전송/);
await click('[data-tesla-multi-preview]',{teslaMultiPreview:'dyn-test',strategy:'WAYPOINTS'});
assert.equal(calls.filter(c=>c==='verify').length,1);
assert.equal(calls[3].body.ticket,'MOCK_VERIFIED');assert.equal(calls[3].body.strategy,'WAYPOINTS');
course.roadTicketUntil=Date.now()-1;course.selectionToken='MOCK_SELECTION';
assert.deepEqual(roadVerificationCredential(course),{selectionToken:'MOCK_SELECTION'});
await click('[data-tesla-multi-preview]',{teslaMultiPreview:'dyn-test'});
assert.equal(calls[5],'verify');assert.equal(calls[6].body.ticket,'MOCK_VERIFIED');
assert.ok(calls.filter(c=>typeof c==='object').every(c=>!c.path.endsWith('/send')));
course.selectionToken=null;
context.teslaPost=async()=>{throw Error('TICKET_EXPIRED');};await click('[data-tesla-multi-preview]',{teslaMultiPreview:'dyn-test'});assert.equal(course.navigationTicket,null);assert.match(output.innerHTML,/이 코스 다시 준비/);
state.integration='pleos';course.roadTicketUntil=Date.now()-1;course.navigationTicket='MOCK_EXPIRED';course.selectionToken='MOCK_SELECTION';
const bridgeMessages=[];
context.window={FlowadNative:{postMessage:body=>bridgeMessages.push(JSON.parse(body))}};context.toast=()=>{};
const reverify=context.verifyRoad;
context.verifyRoad=async r=>{assert.deepEqual(roadVerificationCredential(r),{selectionToken:'MOCK_SELECTION'});return reverify(r);};
const nativeButton={dataset:{nativeRoute:course.id},disabled:false};
await context.sendPleosRoute(nativeButton);
assert.deepEqual(bridgeMessages,[{ticket:'MOCK_VERIFIED'}]);assert.equal(nativeButton.disabled,false);
course.roadTicketUntil=Date.now()-1;context.verifyRoad=async()=>null;
await context.sendPleosRoute(nativeButton);
assert.equal(bridgeMessages.length,1,'Pleos must not receive the old ticket when road verification fails');
console.log('PASS: Tesla-only multi UI, complete visit list, disabled live send, escaped labels, verified-ticket preview, dry-run without commands, expiry recovery and API/vehicle result separation.');
console.log('PASS: Pleos re-verifies the same selection after expiry and posts only the fresh proof.');
