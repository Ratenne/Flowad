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
const calls=[],copied=[];
const places=['fixture_place_aaa','fixture_place_bbb'].map((id,i)=>({
 id,name:i?'장소 B':'장소 A',address:'공개 주소',types:['tourist_attraction'],location:{latitude:37,longitude:127},
 access:{location:{latitude:37,longitude:127},meters:0},roadAccess:'OSRM_DRIVING_ROAD_WITHIN_100M'
}));
let serverPlan,manualReview=false;
const response=data=>({ok:true,status:200,json:async()=>data});
const fetch=async(url,init)=>{
 if(url.endsWith('/tesla/status'))return response({csrf:'test-csrf',waypointsTrialAvailable:true,connection:'CONNECTED',commandsGranted:true,selectedVehicle:true,vehicleName:'시험 차량'});
 const action=url.split('/').at(-1),body=JSON.parse(init.body);calls.push({action,body,csrf:init.headers['X-CSRF-Token']});
 const result=()=>{
  if(action==='status')return {savedPlaces:places,vehicleName:'시험 차량',plan:null,liveEnabled:true};
  if(action==='search')return {places};
  if(action==='verify')return {place:places.find(p=>p.id===body.placeId)};
  if(action==='dry-run'){
   serverPlan={planId:'test-plan',command:'navigation_waypoints_request',vehicleName:'시험 차량',apiStatus:'NOT_SENT',
    attemptedCommands:0,canSend:!manualReview,manualReviewRequired:manualReview,canSendWithManualReview:manualReview,expiresAt:Date.now()/1000+300,placeCount:2,verifiedCount:2,requestedOrder:body.placeIds,
    dryRun:{approval:'test-approval',plannedCommandCount:1,body:{waypoints:body.placeIds.map(id=>'refId:'+id).join(',')}}};
   return serverPlan;
  }
  if(action==='send')return {...serverPlan,apiStatus:'ACCEPTED',attemptedCommands:1,canSend:false,canSendWithManualReview:false,pending:true};
  if(action==='report')return {...serverPlan,apiStatus:'ACCEPTED',attemptedCommands:1,canSend:false,observation:{source:'USER_REPORTED',...body.observation}};
  if(action==='reset')return {plan:null};
  throw Error(action);
 };
 return response(result());
};
const context=vm.createContext({
 document:{getElementById:id=>nodes[id],createElement:()=>new Element()},navigator:{clipboard:{writeText:async text=>copied.push(text)}},
 fetch,URLSearchParams,Option:class{constructor(label,value){this.label=label;this.value=value;}},
 FormData:class{constructor(form){this.data=form.data??{}}get(key){return this.data[key]??''}getAll(key){return this.get(key)}}
});
let script=readFileSync(new URL('../dist/tesla-waypoints-trial.js',import.meta.url),'utf8');
script=script.replace(/^import .*\n/,'');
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
assert.deepEqual(calls.filter(c=>c.action==='send'),[{action:'send',csrf:'test-csrf',body:{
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

manualReview=true;
for(const place of places){
 nodes.placeId.value=place.id;await submit('verify');
}
await nodes.dry.onclick();
assert.equal(nodes.roadReviewLabel.hidden,false);
nodes.consent.checked=true;nodes.consent.onchange();
assert.equal(nodes.send.disabled,true);
nodes.send.onclick();await settle();
assert.equal(calls.filter(c=>c.action==='send').length,1);
nodes.roadReview.checked=true;nodes.roadReview.onchange();
assert.equal(nodes.send.disabled,false);
nodes.send.onclick();await settle();
assert.equal(calls.filter(c=>c.action==='send').length,2);
assert.equal(calls.at(-1).body.confirmUnverifiedRoadAccess,true);
console.log('PASS: separate UI approval is required for unavailable OSRM road evidence.');
