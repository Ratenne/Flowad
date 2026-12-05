export function assessBattery({routeStatus, distanceKm, batteryPercent, remainingRangeKm, reservePercent, observedAt, now=Date.now()}) {
 if(routeStatus!=='ROAD_ROUTED') return {status:'ROAD_ROUTE_REQUIRED'};
 if(![distanceKm,batteryPercent,remainingRangeKm,reservePercent].every(Number.isFinite)||distanceKm<0||batteryPercent<=0||batteryPercent>100||remainingRangeKm<=0||reservePercent<0||reservePercent>=batteryPercent||!Number.isFinite(observedAt)||observedAt>now+60000) return {status:'INSUFFICIENT_INPUT'};
 if(now-observedAt>15*60*1000)return {status:'STALE_DATA'};
 const usableKm=remainingRangeKm*(batteryPercent-reservePercent)/batteryPercent/1.2;
 return {status:usableKm>=distanceKm?'ESTIMATED_SUFFICIENT':'CHARGING_MAY_BE_NEEDED',usableKm:Math.round(usableKm),reservePercent};
}
export function recommendationBatteryInputs(reading, manual, now=Date.now()){
 const percent=reading?.batteryPercent,range=reading?.estimatedRangeKm,age=now-reading?.observedAt;
 const estimatedRangeKm=percent>0?range*100/percent:NaN;
 if(reading?.status==='CACHED'&&!reading.stale&&Number.isFinite(age)&&age>=-1000&&age<=15*60*1000&&
    Number.isFinite(percent)&&percent<=100&&Number.isFinite(estimatedRangeKm)&&estimatedRangeKm>0&&estimatedRangeKm<=2000){
  return {...manual,batteryPercent:percent,estimatedRangeKm,source:'Tesla 배터리 조회'};
 }
 return {...manual,source:reading?'직접 입력 · 차량 캐시 미사용':'직접 입력'};
}
