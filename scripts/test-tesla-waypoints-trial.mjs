import {signedWaypointMessages} from '../dist/tesla-multi.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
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
const calls=[],copied=[];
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
  if(action==='capability')return {proxySupport:'SUPPORTED',proxyBuild:'flowad-vcp-reference-1'};
  if(action==='search')return {places};
  if(action==='verify')return {place:places.find(p=>p.id===body.placeId)};
  if(action==='road-check')return {roadResults:places.map(p=>({...p,access:undefined,roadAccess:'ROAD_ACCESS_UNAVAILABLE',roadAccessStatus:'NOT_VERIFIED'}))};
  if(action==='dry-run'){
   serverPlan={planId:'test-plan',command:'navigation_waypoints_request',vehicleName:'시험 차량',apiStatus:'NOT_SENT',
    attemptedCommands:0,canSend:true,expiresAt:Date.now()/1000+300,placeCount:2,verifiedCount:2,requestedOrder:body.placeIds,
    dryRun:{approval:'test-approval',plannedCommandCount:1,body:{waypoints:body.placeIds.map(id=>'refId:'+id).join(',')}}};
   return serverPlan;
  }
  if(action==='send')return {...serverPlan,apiStatus:'ACCEPTED',attemptedCommands:1,canSend:false,pending:true};
  if(action==='repeat')return {...serverPlan,planId:'next-plan',comparisonId:body.comparisonId,apiStatus:'ACCEPTED',
   attemptedCommands:1,awaitingObservation:true,canSend:false,roadResults:places,
   attempt:{attemptId:'next-attempt',planId:'next-plan',comparisonId:body.comparisonId,
    proxyImplementation:body.proxyImplementation,apiStatus:'ACCEPTED'}};
  if(action==='report')return {...serverPlan,apiStatus:'ACCEPTED',attemptedCommands:1,canSend:false,observation:{source:'USER_REPORTED',...body.observation}};
  if(action==='reset')return {plan:null};
  throw Error(action);
 };
 return response(result());
};
const context=vm.createContext({signedWaypointMessages,crypto:{randomUUID},
 location:{pathname:'/flowad/tesla-waypoints-trial',hash:''},document:{getElementById:id=>nodes[id],createElement:()=>new Element()},navigator:{clipboard:{writeText:async text=>copied.push(text)}},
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

const comparisonFixture={savedPlaces:places,vehicleName:'시험 차량',referenceEnabled:true,
 plan:{...serverPlan,proxyImplementation:'FLOWAD_CUSTOM',comparisonId:'same-conditions'},
 attempts:[
  {attemptId:'custom',comparisonId:'same-conditions',proxyImplementation:'FLOWAD_CUSTOM',proxyBuild:'flowad-vcp-2',
   apiStatus:'ACCEPTED',vcpDiagnostics:{successDecision:'ACTION_STATUS_DEFAULT_OK'}},
  {attemptId:'reference',comparisonId:'same-conditions',proxyImplementation:'TESLA_HTTP_REFERENCE',proxyBuild:'flowad-vcp-reference-1',
   apiStatus:'RESULT_UNKNOWN',vcpDiagnostics:{successDecision:'RESPONSE_AUTH_FAILED'}}
 ]};
Object.assign(context,{comparisonFixture});
vm.runInContext('readTrial(comparisonFixture); render()',context);
assert.equal(nodes.comparisonSetup.hidden,false);
assert.equal(nodes.comparisonResults.hidden,false);
const decision=nodes.comparisonRows.children.find(row=>row.children[0].textContent==='성공 판정 근거');
assert.deepEqual(decision.children.map(cell=>cell.textContent),['성공 판정 근거','ACTION_STATUS_DEFAULT_OK','RESPONSE_AUTH_FAILED']);
nodes.consent.checked=true;nodes.consent.onchange();
assert.equal(nodes.send.disabled,false);
nodes.proxyImplementation.value='TESLA_HTTP_REFERENCE';
nodes.proxyImplementation.onchange();await settle();
assert.equal(nodes.send.disabled,true);
assert.equal(calls.at(-1).action,'capability');
assert.equal(calls.at(-1).body.proxyImplementation,'TESLA_HTTP_REFERENCE');
await nodes.copyComparison.onclick();
assert.equal(JSON.parse(copied.at(-1)).length,2);
assert.doesNotMatch(copied.at(-1),/test-approval|test-code/);
assert.equal(normalNodes.comparisonSetup.hidden,true);
console.log('PASS: proxy selection invalidates the preview, both attempts render side by side, and export omits the approval.');

Object.assign(comparisonFixture,{formatsEnabled:true,pythonEnabled:true,plan:null});
vm.runInContext('readTrial(comparisonFixture); render()',context);
nodes.waypointsFormat.value='RAW_ADDRESS';
nodes.waypointsFormat.onchange();await settle();
assert.equal(nodes.placeEntry.hidden,true);
assert.equal(nodes.addressLabel.hidden,false);
nodes.addressEntries.value=' 대구 동구 동대구로 550\n대구 중구 국채보상로 670, 동문 ';
assert.equal(nodes.dry.disabled,false);
await nodes.dry.onclick();
assert.deepEqual(calls.at(-1).body.experiment,{format:'RAW_ADDRESS',addresses:[' 대구 동구 동대구로 550','대구 중구 국채보상로 670, 동문 ']});
assert.equal(calls.at(-1).body.placeIds,undefined);
nodes.proxyImplementation.value='TESLA_PYTHON_REFERENCE';
nodes.proxyImplementation.onchange();await settle();
assert.equal(nodes.placeEntry.hidden,false);
assert.equal(nodes.formatLabel.hidden,true);
assert.equal(nodes.addressLabel.hidden,true);
assert.equal(nodes.sdkLabel.hidden,false);
assert.equal(nodes.send.disabled,true);
assert.equal(calls.at(-1).body.pythonProfile,'1.24.0');
nodes.pythonProfile.value='1.25.0';nodes.pythonProfile.onchange();await settle();
assert.equal(calls.at(-1).body.pythonProfile,'1.25.0');
console.log('PASS: Go address preserves spaces and commas, Python shows Place ID only, and profile changes invalidate approval.');

Object.assign(comparisonFixture,{repeatEnabled:true,plan:{...serverPlan,requestedOrder:places.map(p=>p.id),
 apiStatus:'ACCEPTED',awaitingObservation:true,baseline:{navigation:'ACTIVE_ROUTE',firmware:'2026.44.25'},
 proxyImplementation:'FLOWAD_CUSTOM',comparisonId:'same-conditions'}});
vm.runInContext('readTrial(comparisonFixture); render()',context);
assert.equal(nodes.send.textContent,'WAYPOINTS 다시 전송');
assert.equal(nodes.duplicateLabel.hidden,false);
assert.equal(nodes.dry.disabled,true);
nodes.consent.checked=true;nodes.consent.onchange();
assert.equal(nodes.send.disabled,true);
nodes.duplicate.checked=true;nodes.duplicate.onchange();
assert.equal(nodes.send.disabled,false);
const before=calls.length;
nodes.send.onclick();nodes.send.onclick();
assert.equal(nodes.send.textContent,'차량 명령 전송 중');
await settle();
assert.deepEqual(calls.slice(before).map(c=>c.action),['repeat']);
assert.deepEqual(calls.at(-1).body.placeIds,places.map(p=>p.id));
assert.equal(calls.at(-1).body.baseline.firmware,'2026.44.25');
assert.equal(calls.at(-1).body.previousAttemptId,'custom');
assert.equal(calls.at(-1).body.acknowledgeDuplicate,true);
assert.match(calls.at(-1).body.requestId,/^[0-9a-f-]{36}$/);
assert.equal(nodes.places.children.length,2);
assert.equal(nodes.send.textContent,'WAYPOINTS 다시 전송');
assert.equal(nodes.send.disabled,true);
assert.equal(nodes.customAttempt.options.length,2);
nodes.proxyImplementation.value='TESLA_PYTHON_REFERENCE';
nodes.proxyImplementation.onchange();await settle();
nodes.pythonProfile.value='1.25.0';nodes.pythonProfile.onchange();await settle();
assert.equal(nodes.send.textContent,'변경된 설정으로 WAYPOINTS 전송');
console.log('PASS: repeat keeps the draft and comparison, requires duplicate confirmation, and blocks double clicks.');
