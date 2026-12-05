import assert from 'node:assert/strict';
import fs from 'node:fs';
const code=fs.readFileSync(new URL('../dist/battery.js',import.meta.url),'utf8');
const {assessBattery,recommendationBatteryInputs}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
const now=Date.now(), input={routeStatus:'ROAD_ROUTED',distanceKm:100,batteryPercent:60,remainingRangeKm:250,reservePercent:15,observedAt:now,now};
assert.equal(assessBattery({...input,routeStatus:'ESTIMATED_NOT_ROAD_ROUTED'}).status,'ROAD_ROUTE_REQUIRED');
assert.equal(assessBattery(input).status,'ESTIMATED_SUFFICIENT');
assert.equal(assessBattery({...input,distanceKm:200}).status,'CHARGING_MAY_BE_NEEDED');
assert.equal(assessBattery({...input,remainingRangeKm:null}).status,'INSUFFICIENT_INPUT');
assert.equal(assessBattery({...input,observedAt:now-16*60*1000}).status,'STALE_DATA');
const manual={batteryPercent:70,estimatedRangeKm:400,reservePercent:20};
const reading={status:'CACHED',batteryPercent:60,estimatedRangeKm:240,observedAt:now};
assert.deepEqual(recommendationBatteryInputs(reading,manual,now),{batteryPercent:60,estimatedRangeKm:400,reservePercent:20,source:'Tesla 배터리 조회'});
for(const data of [{...reading,stale:true},{...reading,observedAt:now-16*60*1000},{...reading,batteryPercent:0}]){
 assert.deepEqual(recommendationBatteryInputs(data,manual,now),{...manual,source:'직접 입력 · 차량 캐시 미사용'});
}
console.log('PASS: road-only battery assessment, reserve, fresh Tesla normalization and stale or missing fallback.');
