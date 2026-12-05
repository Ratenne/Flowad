import assert from 'node:assert/strict';
import {bindGpsTrial,gpsTrialEntry,gpsTrialExport,gpsTrialMarkup} from '../dist/tesla-gps-trial.js';

const first={visitOrder:1,gpsOrder:0,command:'navigation_gps_request',sentAt:1796218446000,
 httpStatus:200,result:true,reason:'',elapsedMs:40,acceptance:'ACCEPTED',activeDestination:'CONFIRMED'};
const prepared={planId:'test-id',courseId:'course-a',courseName:'<코스>',vehicleName:'<차량>',phase:'READY',vehicleReady:true,expired:false,expiresAt:1796218800,
 stops:[{visitOrder:1,name:'A',kind:'SCENIC_WAYPOINT'},{visitOrder:2,name:'B',kind:'DESTINATION'}],entries:[],
 next:{visitOrder:1,command:'navigation_gps_request',body:{lat:35.1,lon:128.1,order:0}}};
const reviewing={...prepared,phase:'REVIEW',entries:[first],next:null};
const next={...prepared,entries:[{...first,report:'GUIDANCE_STARTED'}],next:{visitOrder:2,body:{lat:35.2,lon:128.2,order:2}}};
const second={...next,phase:'REVIEW',entries:[...next.entries,{...first,visitOrder:2,gpsOrder:2,activeDestination:'NOT_CHECKED'}],next:null};
const stopped={...second,phase:'STOPPED',entries:[second.entries[0],{...second.entries[1],report:'DESTINATION_REPLACED'}]};

assert.match(gpsTrialEntry('literal"'),/literal&quot;/);
const initial=gpsTrialMarkup(prepared,'course-a',false);
assert.match(initial,/선택 차량 · &lt;차량&gt;/);
assert.match(initial,/첫 목적지 전송/);
assert.match(initial,/option value="0" selected/);
assert.match(initial,/data-gps-trial-action="send" disabled/);
assert.doesNotMatch(initial,/data-gps-trial-action="check"/);
assert.doesNotMatch(gpsTrialMarkup(prepared,'other',false),/data-gps-trial-action="send"/);
const review=gpsTrialMarkup(reviewing,'course-a',true);
assert.match(review,/길 안내 시작 확인/);
assert.match(review,/새 활성 목적지 확인/);
assert.match(review,/data-gps-trial-action="send" disabled>다음 경유지 전송/);
assert.doesNotMatch(review,/STOP_ADDED/);
assert.match(gpsTrialMarkup(next,'course-a',false),/option value="2" selected/);
assert.match(gpsTrialMarkup(second,'course-a',false),/STOP_ADDED/);
assert.doesNotMatch(gpsTrialMarkup(stopped,'course-a',false),/다음 경유지 전송/);
assert.deepEqual(Object.keys(JSON.parse(gpsTrialExport(second))),['testSessionId','phase','commands']);

const listeners={};
const dialog={addEventListener:(name,fn)=>{listeners[name]=fn;}};
const status={textContent:''},content={innerHTML:''},wire={textContent:''},order={value:'1'},parked={checked:true},report={value:'DESTINATION_REPLACED'};
const nodes={'[data-gps-trial-status]':status,'[data-gps-trial-content]':content,'[data-gps-trial-order]':order,
 '[data-gps-trial-wire]':wire,'[data-gps-trial-parked]':parked,'[data-gps-trial-report]':report};
const panel={querySelector:selector=>nodes[selector],dataset:{courseId:'course-a'},isConnected:true};
const origin={},course={id:'course-a',name:'Fixture'},calls=[],copied=[];
let current=null,locked=false;
bindGpsTrial(dialog,{
 origin:()=>origin,course:()=>course,verifiedTicket:async()=> 'signed-fixture',weatherBlock:()=>null,
 locationGranted:()=>false,blocked:()=>locked,setBusy:value=>{locked=value;},error:()=>null,
 copy:async value=>{copied.push(value);},
 post:async(path,body)=>{
  calls.push({path,body});
  if(path.endsWith('/status'))return {trial:current};
  if(path.endsWith('/prepare'))return current=prepared;
  if(path.endsWith('/send'))return current=current===prepared?reviewing:second;
  if(path.endsWith('/report'))return current=current===reviewing?next:stopped;
  if(path.endsWith('/reset')){current=null;return {trial:null};}
  throw Error('unexpected endpoint');
 }
});
const click=async name=>{
 const button={closest:()=>panel,dataset:{gpsTrialAction:name},disabled:false};
 await listeners.click({target:{closest:()=>button}});
};
await click('open');
assert.match(content.innerHTML,/첫 목적지 전송/);
listeners.change({target:{closest:()=>panel,matches:s=>s==='[data-gps-trial-order]',value:'1'}});
assert.equal(JSON.parse(wire.textContent).order,1);
await click('send');
assert.match(content.innerHTML,/길 안내 시작 확인/);
assert.deepEqual(calls.at(-1).body,{planId:'test-id',visitOrder:1,gpsOrder:1,parked:true,acceptRouteReplacement:true});
await click('start');
assert.equal(calls.filter(c=>c.path.endsWith('/send')).length,1);
assert.match(content.innerHTML,/다음 경유지 전송/);
order.value='2';
await click('send');
await click('report');
assert.equal(calls.at(-1).body.report,'DESTINATION_REPLACED');
assert.equal(calls.filter(c=>c.path.endsWith('/send')).length,2);
await click('copy');
assert.equal(JSON.parse(copied[0]).commands[1].report,'DESTINATION_REPLACED');
await click('reset');
assert.equal(content.innerHTML,'');
console.log('PASS: explicit GPS trial UI, numeric order, JSON preview, step gating, result history, copy and reset.');
