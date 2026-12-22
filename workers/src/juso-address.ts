import proj4 from 'proj4';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

// Coordinate search used by the official Juso map SDK (checked 2026-11-16).
// This is the map service's JSONP/XML protocol, not addrLinkApi's keyword search.
export const jusoAddressUrl='https://business.juso.go.kr/addrlink/addrMapData.do';
const limit=262144;
export class JusoFailure extends Error {}
export function jusoForm(key:string,latitude:number,longitude:number){
  const [x,y]=proj4('+proj=longlat +datum=WGS84 +no_defs','+proj=tmerc +lat_0=38 +lon_0=127.5 +k=0.9996 +x_0=1000000 +y_0=2000000 +ellps=GRS80 +units=m +no_defs',[longitude,latitude]);
  return new URLSearchParams({confmKey:key,searchType:'1',pointX:String(x),pointY:String(y),encryptYn:'Y',encodingType:'UTF-8',resultType:'2',currentPage:'1',countPerPage:'5',callback:'flowadJuso'});
}
export function parseJusoAddress(raw:string){
  if(raw.length>limit)throw new JusoFailure('JUSO_INVALID_RESPONSE');
  // The official service returns a single-quoted JS string, not JSON. Decode
  // only that string; never evaluate JSONP or execute provider content.
  const wrapper=/^\s*flowadJuso\(\{'returnXml':'([\s\S]*)'\}\)\s*;?\s*$/.exec(raw);
  if(!wrapper)throw new JusoFailure('JUSO_INVALID_RESPONSE');
  const escapes:Record<string,string>={"'":"'",'"':'"','\\':'\\',n:'\n',r:'\r',t:'\t',b:'\b',f:'\f','/':'/'};
  const xml=wrapper[1].replace(/\\(u[\da-fA-F]{4}|x[\da-fA-F]{2}|[\s\S])/g,(_,escape:string)=>{
    if(escape[0]==='u'||escape[0]==='x')return String.fromCharCode(parseInt(escape.slice(1),16));
    if(Object.hasOwn(escapes,escape))return escapes[escape];
    throw new JusoFailure('JUSO_INVALID_RESPONSE');
  });
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||XMLValidator.validate(xml)!==true)throw new JusoFailure('JUSO_INVALID_RESPONSE');
  const data=new XMLParser({parseTagValue:false,ignoreAttributes:true,isArray:name=>name==='juso'}).parse(xml);
  const common=data?.results?.common;
  if(!common||typeof common.errorCode!=='string')throw new JusoFailure('JUSO_INVALID_RESPONSE');
  if(common.errorCode!=='0')throw new JusoFailure(common.errorCode==='E0001'?'JUSO_KEY_REJECTED':'JUSO_REQUEST_REJECTED');
  if(!/^\d+$/.test(common.totalCount))throw new JusoFailure('JUSO_INVALID_RESPONSE');
  if(Number(common.totalCount)===0)return null;
  const first=data.results.juso?.[0];
  const label=first?.roadAddrPart1||first?.roadAddr;
  if(typeof label!=='string'||!label.trim()||label.length>500)throw new JusoFailure('JUSO_INVALID_RESPONSE');
  // A coordinate search is an address match, not proof of building occupancy.
  return {label:label.trim(),type:'ROAD_ADDRESS',source:'JUSO_MAP'};
}
export async function lookupJusoAddress(key:string,latitude:number,longitude:number){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),3000);
  try{
    const response=await fetch(jusoAddressUrl,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:jusoForm(key,latitude,longitude),redirect:'manual',signal:controller.signal});
    if(!response.ok)throw new JusoFailure('JUSO_UNAVAILABLE');
    if(Number(response.headers.get('Content-Length'))>limit)throw new JusoFailure('JUSO_INVALID_RESPONSE');
    const reader=response.body?.getReader(),chunks:Uint8Array[]=[];let size=0;
    if(!reader)throw new JusoFailure('JUSO_INVALID_RESPONSE');
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>limit){await reader.cancel();throw new JusoFailure('JUSO_INVALID_RESPONSE');}chunks.push(value);}
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    return parseJusoAddress(new TextDecoder().decode(bytes));
  }catch(e){if(e instanceof JusoFailure)throw e;throw new JusoFailure(controller.signal.aborted?'JUSO_TIMEOUT':'JUSO_UNAVAILABLE');}
  finally{clearTimeout(timer);}
}

export type AddressMatch = { label: string; type: 'ROAD_ADDRESS' | 'NEARBY_ADDRESS'; source: 'JUSO_MAP' | 'OSM_NOMINATIM' };

function formatNominatimKoreanAddress(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const addr = (data as { address?: Record<string, unknown> }).address;
  if (!addr || typeof addr !== 'object') return null;
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = addr[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };
  const top = pick('province', 'state', 'city');
  const mid = pick('borough', 'county', 'city_district', 'municipality');
  const road = pick('road');
  const house = pick('house_number');
  const detail = road ? [road, house].filter(Boolean).join(' ') : pick('suburb', 'town', 'village', 'neighbourhood', 'quarter');
  const parts: string[] = [];
  for (const p of [top, mid, detail]) {
    if (p && !parts.includes(p)) parts.push(p);
  }
  const label = parts.join(' ').trim();
  return label && label.length <= 500 ? label : null;
}

export async function lookupNominatimAddress(latitude: number, longitude: number): Promise<AddressMatch | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(latitude)}&lon=${encodeURIComponent(longitude)}&accept-language=ko&addressdetails=1`;
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Flowad/1.0 (https://ravirgo.com/flowad/)', Accept: 'application/json' },
      redirect: 'manual',
      signal: controller.signal
    });
    if (!response.ok) return null;
    const data: unknown = await response.json().catch(() => null);
    const label = formatNominatimKoreanAddress(data);
    return label ? { label, type: 'NEARBY_ADDRESS', source: 'OSM_NOMINATIM' } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const nearbyOffsets: ReadonlyArray<[number, number]> = [
  [0.00045, 0],
  [-0.00045, 0],
  [0, 0.00056],
  [0, -0.00056]
];

export async function lookupBestKoreanAddress(key: string, latitude: number, longitude: number): Promise<AddressMatch | null> {
  const exact = await lookupJusoAddress(key, latitude, longitude);
  if (exact) return { label: exact.label, type: 'ROAD_ADDRESS', source: 'JUSO_MAP' };
  const nearby = await Promise.all(
    nearbyOffsets.map(([dLat, dLon]) =>
      lookupJusoAddress(key, latitude + dLat, longitude + dLon).catch(() => null)
    )
  );
  const found = nearby.find(Boolean);
  if (found) return { label: found.label, type: 'NEARBY_ADDRESS', source: 'JUSO_MAP' };
  return lookupNominatimAddress(latitude, longitude);
}
