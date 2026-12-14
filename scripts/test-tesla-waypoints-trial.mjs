import {signedWaypointMessages} from '../dist/tesla-multi.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('../dist/tesla-waypoints-trial.html',import.meta.url),'utf8');
const app=readFileSync(new URL('../dist/app.js',import.meta.url),'utf8');
const index=readFileSync(new URL('../dist/index.html',import.meta.url),'utf8');
assert.match(html,/type="module" src="\.\/tesla-waypoints-trial\.js"/);
assert.match(index,/id="teslaWaypointsTrial" href="\.\/tesla-waypoints-trial\.html" hidden/);
assert.doesNotMatch(app,/^import .*tesla-gps-trial/m);
assert.doesNotMatch(app.replace(/\/\* Archived GPS trial event binding\.[\s\S]*?\*\//,''),/^bindGpsTrial\(/m);

class Element {
 constructor(){this.children=[];this.options=[];this.elements=[];this.dataset={};this.checked=false;this.value='';}
 append(...children){this.children.push(...children);}
 replaceChildren(...children){this.children=children;this.options=children;}
 addEventListener(event,handler){this[event]=handler;}
 setAttribute(){}
 querySelectorAll(){return this.children.flatMap(p=>[...(p.type==='button'?[p]:[]),...(p.querySelectorAll?.()??[])]);}
 focus(){}
 reset(){}
}
const nodes=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
const calls=[],copied=[],downloads=[],confirmations=[];
let allowConfirmation=false;
const places=['fixture_place_aaa','fixture_place_bbb'].map((id,i)=>({
 id,name:i?'장소 B':'장소 A',address:'공개 주소',types:['tourist_attraction'],location:{latitude:37,longitude:127},
 access:{location:{latitude:37,longitude:127},meters:0},roadAccess:'OSRM_DRIVING_ROAD_WITHIN_100M'
}));
let serverPlan;
const response=data=>({ok:true,status:200,json:async()=>data});
const fetch=async(url,init)=>{
 if(url.endsWith('/tesla/status'))return response({csrf:'test-csrf',waypointsAvailable:true,waypointsTrialAvailable:true,connection:'CONNECTED',commandsGranted:true,selectedVehicle:true,vehicleName:'시험 차량'});
 const action=url.split('/').at(-1),body=JSON.parse(init.body);calls.push({action,body,csrf:init.headers['X-CSRF-Token'],path:url});
 const result=()=>{
  if(action==='status')return {savedPlaces:places,vehicleName:'시험 차량',plan:null,liveEnabled:true};
  if(action==='search')return {places};
  if(action==='verify')return {place:places.find(p=>p.id===body.placeId)};
  if(action==='road-check')return {roadResults:places.map(p=>({...p,access:undefined,roadAccess:'ROAD_ACCESS_UNAVAILABLE',roadAccessStatus:'NOT_VERIFIED'}))};
  if(action==='dry-run'){
   const bodyByCase={
    CASE_1_LANDMARK_SINGLE:{waypoints:'refId:'+places[0].id},
    CASE_2_WITH_TRIP_PLAN:{waypoints:'refId:'+places[0].id+',refId:'+places[1].id,
     trip_plan_options:{destination_start_soe:80,destination_arrival_soe:50}},
    CASE_3_COORDINATE_REFID:{waypoints:'refId:37.554599,126.971647,refId:37.460191,126.440696',format:'COORDINATE_REFIDS'}
   };
   serverPlan={planId:'test-plan',command:'navigation_waypoints_request',vehicleName:'시험 차량',apiStatus:'NOT_SENT',
    testCase:body.testCase,placeLabels:body.placeIds.map(id=>places.find(place=>place.id===id)?.name),
    vcpCase:body.vcpCase,attemptedCommands:0,canSend:true,expiresAt:Date.now()/1000+300,
    placeCount:body.placeIds.length,verifiedCount:body.placeIds.length,requestedOrder:body.placeIds,
    dryRun:{approval:'test-approval',plannedCommandCount:1,body:bodyByCase[body.vcpCase]??{waypoints:body.placeIds.map(id=>'refId:'+id).join(',')}}};
   return serverPlan;
  }
  if(action==='send'||action==='navigation_gps_request')return {...serverPlan,apiStatus:'ACCEPTED',attemptedCommands:1,canSend:false,pending:true};
  if(action==='report')return {...serverPlan,apiStatus:'ACCEPTED',attemptedCommands:1,canSend:false,observation:{source:'USER_REPORTED',...body.observation}};
  if(action==='reset')return {plan:null};
  if(action==='result')return {testRunId:body.planId,testCase:serverPlan.testCase,attemptedCommands:1};
  throw Error(action);
 };
 return response(result());
};
const context=vm.createContext({signedWaypointMessages,
 location:{pathname:'/flowad/tesla-waypoints-trial',hash:''},document:{body:new Element(),getElementById:id=>nodes[id],createElement:tag=>{
  const element=new Element();
  if(tag==='a'){element.click=()=>{downloads.at(-1).filename=element.download;};element.remove=()=>{};}
  return element;
 }},navigator:{clipboard:{writeText:async text=>copied.push(text)}},
 confirm:text=>{confirmations.push(text);return allowConfirmation;},
 Blob,URL:{createObjectURL:blob=>{downloads.push({blob});return 'blob:test';},revokeObjectURL:()=>{}},setTimeout:callback=>callback(),
 fetch,URLSearchParams,Option:class{constructor(label,value){this.label=label;this.value=value;}},
 FormData:class{constructor(form){this.data=form.data??{}}get(key){return this.data[key]??''}getAll(key){return this.get(key)}}
});
let script=readFileSync(new URL('../dist/tesla-waypoints-trial.js',import.meta.url),'utf8');
script=script.replace(/^import .*\n/gm,'');
vm.runInContext(script,context);
const settle=()=>new Promise(resolve=>setImmediate(resolve));
async function submit(id,data){
 nodes[id].data=data;
 nodes[id].submit({preventDefault(){},currentTarget:nodes[id]});
 await settle();
}
await settle();
assert.equal(nodes.unlock.hidden,false);
nodes.code.value='test-code';await submit('unlock');
nodes.query.value='공개 장소';await submit('search');
assert.equal(nodes.searchResults.children.length,2);
nodes.searchResults.children[0].children[0].onclick();await settle();
nodes.saved.value=places[1].id;await submit('reuse');
const up=nodes.places.children[1].children.find(e=>e.dataset?.action==='up');
nodes.places.click({target:{closest:()=>up}});await settle();
await nodes.dry.onclick();
assert.deepEqual(calls.at(-1).body.placeIds,[places[1].id,places[0].id]);
assert.match(nodes.wire.textContent,/refId:fixture_place_bbb,refId:fixture_place_aaa/);
assert.equal(nodes.send.disabled,true);
nodes.send.onclick();await settle();
assert.equal(calls.filter(c=>c.action==='send').length,0);
nodes.consent.checked=true;nodes.consent.onchange();
assert.equal(nodes.send.disabled,false);
nodes.send.onclick();nodes.send.onclick();await settle();
assert.deepEqual(calls.filter(c=>c.action==='send'),[{action:'send',csrf:'test-csrf',path:'./api/tesla/navigation/waypoints-trial/send',body:{
 planId:'test-plan',approval:'test-approval',parked:true,acceptRouteReplacement:true,accessCode:'test-code'
}}]);
await submit('observation',{scenario:'ADDRESS',behaviors:['START_REQUIRED','ROUTE_REPLACED'],observedCount:'2',totalActions:'1',startActions:'1'});
await nodes.copy.onclick();
const result=JSON.parse(copied[0]);
assert.deepEqual(result.observation.behaviors,['START_REQUIRED','ROUTE_REPLACED']);
assert.equal(result.observation.source,'USER_REPORTED');
assert.doesNotMatch(copied[0],/test-approval|test-code/);
await nodes.reset.onclick();
assert.equal(nodes.places.children.length,0);
assert.equal(nodes.send.disabled,true);
console.log('PASS: WAYPOINTS UI search, reuse, ordering, Dry Run, consent, single send, observation, JSON copy and reset.');

for(const place of places){
 nodes.placeId.value=place.id;await submit('verify');
}
assert.equal(calls.filter(c=>c.action==='road-check').length,0);
await nodes.roadCheck.onclick();
assert.equal(calls.at(-1).action,'road-check');
await nodes.dry.onclick();
assert.equal(calls.at(-1).action,'dry-run');
nodes.consent.checked=true;nodes.consent.onchange();
assert.equal(nodes.send.disabled,false);
nodes.send.onclick();await settle();
assert.equal(calls.filter(c=>c.action==='send').length,2);
assert.equal(calls.filter(c=>c.action==='road-check').length,1);
console.log('PASS: road lookup only runs on request and its failure does not block WAYPOINTS consent or send.');

await submit('observation',{scenario:'OTHER',behaviors:['NO_CHANGE']});
await nodes.reset.onclick();
nodes.vcpStation.value=places[0].id;
nodes.vcpAirport.value=places[1].id;
for(const [vcpCase,placeIds,preview] of [
 ['CASE_1_LANDMARK_SINGLE',[places[0].id],/refId:fixture_place_aaa/],
 ['CASE_2_WITH_TRIP_PLAN',places.map(p=>p.id),/"destination_arrival_soe": 50/],
 ['CASE_3_COORDINATE_REFID',[],/refId:37\.554599,126\.971647,refId:37\.460191,126\.440696/]
]){
 const initial=calls.length;
 nodes.vcpCase.value=vcpCase;nodes.vcpCase.change();
 assert.equal(nodes.vcpCases.hidden,false);
 assert.equal(nodes.verifiedPlaceSection.hidden,true);
 assert.equal(nodes.dry.disabled,false);
 await nodes.dry.onclick();
 assert.deepEqual(calls.slice(initial).filter(c=>c.action==='verify').map(c=>[c.body.placeId,c.body.refreshDetails]),placeIds.map(id=>[id,true]));
 assert.deepEqual(calls.at(-1).body,{accessCode:'test-code',vcpCase,placeIds});
 assert.match(nodes.wire.textContent,preview);
 assert.equal(nodes.send.disabled,true);
 nodes.consent.checked=true;nodes.consent.onchange();
 nodes.send.onclick();await settle();
 await submit('observation',{behaviors:['RECENT_DESTINATION']});
 assert.equal(calls.at(-1).body.observation.scenario,'OTHER');
 await nodes.copy.onclick();
 assert.equal(JSON.parse(copied.at(-1)).vcpCase,vcpCase);
 await nodes.reset.onclick();
}
console.log('PASS: VCP cases, Place ID refresh, consent, observation, JSON export and next case.');

nodes.vcpCase.value='T-02A';nodes.vcpCase.change();
assert.equal(nodes.dry.disabled,true);
for(const place of places){
 nodes.placeId.value=place.id;await submit('verify');
}
const initialMatrixSends=calls.filter(call=>call.action==='send').length;
await nodes.dry.onclick();
assert.deepEqual(calls.at(-1).body,{placeIds:places.map(place=>place.id),testCase:'T-02A',accessCode:'test-code'});
assert.equal(nodes.observation.hidden,true);
nodes.consent.checked=true;nodes.consent.onchange();
nodes.send.onclick();await settle();
assert.match(confirmations.at(-1),/시험 차량 · T-02A[\s\S]*navigation_waypoints_request[\s\S]*장소 A → 장소 B/);
assert.equal(calls.filter(call=>call.action==='send').length,initialMatrixSends);
allowConfirmation=true;
nodes.send.onclick();nodes.send.onclick();await settle();
assert.equal(calls.filter(call=>call.action==='send').length,initialMatrixSends+1);
await submit('observation',{behaviors:['FULL_NATIVE_ROUTE'],orderMatches:'yes',observedCount:'2'});
assert.equal(calls.at(-1).body.observation.orderMatches,true);
await nodes.download.onclick();
assert.equal(calls.at(-1).action,'result');
assert.equal(downloads[0].filename,'tesla-T-02A-test-plan.json');
assert.deepEqual(JSON.parse(await downloads[0].blob.text()),{testRunId:'test-plan',testCase:'T-02A',attemptedCommands:1});
console.log('PASS: matrix confirmation cancellation, one click dispatch and saved JSON download.');

await nodes.reset.onclick();
nodes.vcpCase.value='T-06E';nodes.vcpCase.change();
for(const place of places){
 nodes.placeId.value=place.id;await submit('verify');
}
assert.equal(nodes.dry.disabled,true);
const removeGPSPlace=nodes.places.children[1].children.find(e=>e.dataset?.action==='remove');
nodes.places.click({target:{closest:()=>removeGPSPlace}});await settle();
assert.equal(nodes.dry.disabled,false);
await nodes.dry.onclick();
assert.deepEqual(calls.at(-1).body,{placeIds:[places[0].id],testCase:'T-06E',accessCode:'test-code'});
nodes.consent.checked=true;nodes.consent.onchange();
nodes.send.onclick();nodes.send.onclick();await settle();
assert.equal(calls.filter(call=>call.action==='navigation_gps_request').length,1);
assert.equal(calls.at(-1).body.parked,true);
console.log('PASS: T-06E uses the dedicated endpoint for a single approved location.');

const normalNodes=Object.fromEntries(Object.keys(nodes).map(id=>[id,new Element()]));
const normal=vm.createContext({signedWaypointMessages,
 location:{pathname:'/flowad/tesla-waypoints.html',hash:'#stop=Sejong+Center&stop=DDP'},
 document:{getElementById:id=>normalNodes[id],createElement:()=>new Element()},
 fetch,URLSearchParams,Option:class{constructor(label,value){this.label=label;this.value=value;}},
 FormData:class{constructor(){}}
});
vm.runInContext(script,normal);
await settle();
assert.equal(normalNodes.unlock.hidden,true);
assert.equal(normalNodes.trial.hidden,false);
assert.equal(normalNodes.vcpCases.hidden,true);
assert.equal(normalNodes.heading.textContent,'Tesla 경유지 보내기');
assert.equal(normalNodes.courseSearchButtons.children.length,2);
for(const item of places){
 normalNodes.placeId.value=item.id;
 normalNodes.verify.submit({preventDefault(){},currentTarget:normalNodes.verify});
 await settle();
}
await normalNodes.dry.onclick();
assert.equal(calls.at(-1).path,'./api/tesla/navigation/waypoints/dry-run');
assert.equal(calls.at(-1).body.accessCode,undefined);
assert.equal(normalNodes.send.disabled,true);
normalNodes.consent.checked=true;normalNodes.consent.onchange();
normalNodes.send.onclick();await settle();
assert.equal(calls.at(-1).path,'./api/tesla/navigation/waypoints/send');
assert.equal(calls.at(-1).body.accessCode,undefined);
assert.equal(calls.at(-1).body.parked,true);
console.log('PASS: regular production composer uses WAYPOINTS and retains approval without a tester access code.');
