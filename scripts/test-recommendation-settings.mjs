import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {courseFromApi} from '../dist/dynamic-courses.js';
import {originSource} from '../dist/location-environment.js';
const source=readFileSync(new URL('../dist/app.js',import.meta.url),'utf8'),nodes=new Map(),requests=[];
const get=selector=>{if(!nodes.has(selector))nodes.set(selector,{value:'180',checked:false,open:false,textContent:'',addEventListener(type,handler){this[type==='close'?'onclose':type]=handler;},close(){this.open=false;}});return nodes.get(selector);};
get('#tripMode').value='round';get('#departure').value='now';
const context=vm.createContext({
 state:{tab:'all',location:{lat:37.5,lng:127,label:'테스트 출발지',kind:'manual'},mood:'all',vehicle:'ice',weather:'sunny',temp:20,wind:2,weatherSource:'demo'},
 recommendations:[],routes:[],recommendationRequest:0,recommendationAbort:null,sceneAPI:null,
 $:get,render(){},syncSelection(){},setDrivingPreview(){},renderCities(){},openDialog(){},toast(){},effectiveRoutes:()=>[],weatherFor:()=>({}),
 courseFromApi,crypto:globalThis.crypto,AbortController,setTimeout:()=>0,clearTimeout(){},
 originSource,vehicleRecommendationConditions:()=>({vehicleType:'ice'}),
 fetch(url,init){assert.equal(url,'./api/recommendations');return new Promise(resolve=>requests.push({body:JSON.parse(init.body),resolve}));}
});
vm.runInContext(source.slice(source.indexOf('function applyRecommendationResponse('),source.indexOf('function saveRoute(')),context);
const binding=source.indexOf("$('#applySettings').addEventListener");vm.runInContext(source.slice(binding,source.indexOf(';',binding)),context);
get('#settingsDialog').open=true;
await context.updateResults();context.state.mood='forest';await context.updateResults();
assert.equal(requests.length,0,'Editing a sheet must not send road requests');
const first=get('#applySettings').click();assert.equal(requests.length,1);assert.equal(requests[0].body.scenery,'forest');get('#settingsDialog').onclose();assert.equal(requests.length,1,'The close event must not duplicate Apply');
await get('#applySettings').click();assert.equal(requests.length,1,'Repeated apply must not duplicate a pending request');
requests[0].resolve({ok:false,headers:{get:()=> '15'},json:async()=>({error:'ROAD_PROVIDER_RATE_LIMIT'})});await first;
assert.match(get('#resultStatus').textContent,/도로 정보/);assert.equal(context.state.recommendationLoading,false);
await get('#applySettings').click();assert.equal(requests.length,1,'Retry-After must not cause automatic or premature retries');
context.state.recommendationRetryAt=0;
const retry=get('#applySettings').click();assert.equal(requests.length,2);
requests[1].resolve({ok:true,json:async()=>({courses:[{id:'dyn-settings-test',name:'동적 테스트',estimatedMinutes:30,estimatedRoundTripKm:10,route:{status:'ROAD_ROUTED',points:[{name:'출발',type:'ORIGIN',latitude:37.5,longitude:127},{name:'복귀',type:'RETURN',latitude:37.5,longitude:127}]}}]})});await retry;
assert.equal(context.recommendations.length,1);await get('#applySettings').click();assert.equal(requests.length,2,'Unchanged successful settings need no extra request');
context.state.mood='coast';context.state.settingsDirty=true;const challenged=get('#applySettings').click();assert.equal(requests.length,3);
const retained=context.recommendations;assert.equal(retained.length,1,'Keep the previous cards while refreshing');await context.updateResults();assert.equal(requests.length,3,'Identical pending conditions share a request');
requests[2].resolve({ok:false,json:async()=>({error:'ROAD_PROVIDER_CHALLENGE'})});await challenged;
assert.match(get('#resultStatus').textContent,/기존 코스는 유지/);assert.equal(context.recommendations.length,1);assert.doesNotMatch(get('#resultStatus').textContent,/ROAD_|Provider|API/);assert.equal(context.state.recommendationRetryAt,0);
assert.equal(context.recommendations,retained,'A failed refresh must keep the actual previous objects and tickets');
let lookups=0;context.requestPreferredLocation=()=>lookups++;context.setTab=tab=>{context.state.tab=tab;};
const heroBinding=source.indexOf("$('#heroLocate').addEventListener");vm.runInContext(source.slice(heroBinding,source.indexOf('});',heroBinding)+3),context);
context.state.location.kind='gps';get('#locationEnvironment').value='device';get('#heroLocate').click();assert.equal(lookups,0,'Retrying courses must not restart GPS');assert.equal(requests.length,4);
requests[3].resolve({ok:true,json:async()=>({courses:[]})});await new Promise(setImmediate);
context.state.tab='saved';
const savedCourse={roundTrip:true,waypoints:[{id:'public-poi'}]};
const savedRequest=context.updateResults({savedCourse});
assert.deepEqual(requests[4].body.poiIds,['public-poi']);
requests[4].resolve({ok:true,json:async()=>({courses:[{id:'dyn-saved',name:'저장한 길',estimatedMinutes:40,estimatedRoundTripKm:12,waypoints:[{id:'public-poi',latitude:37.5,longitude:127}],route:{points:[{type:'ORIGIN',name:'출발',latitude:37.5,longitude:127},{type:'RETURN',name:'복귀',latitude:37.5,longitude:127}]}}]})});
assert.equal((await savedRequest).course.id,'dyn-saved');assert.equal(context.state.tab,'saved');assert.equal(context.recommendations.length,0);
const general=context.refreshRecommendations();assert.equal(requests[5].body.poiIds,undefined,'Saved waypoints must not leak into a general refresh');
requests[5].resolve({ok:true,json:async()=>({courses:[]})});await general;
get('#locationEnvironment').value='vehicle';get('#heroLocate').click();assert.equal(lookups,1,'Changing source requires a direct lookup');
context.state.location=null;get('#heroLocate').click();assert.equal(lookups,2,'The first request checks the chosen source directly');
console.log('PASS: deferred settings, explicit apply, pending-click deduplication, rate-limit cooldown, explicit retry and provider challenge feedback.');
