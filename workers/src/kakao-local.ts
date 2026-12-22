import type { Coordinate } from './types';
import { distance } from './utils';

export type KakaoSearchItem = {
  id: string;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  source: 'KAKAO_ADDRESS' | 'KAKAO_KEYWORD';
};

export type KakaoReverseMatch = {
  label: string;
  type: 'ROAD_ADDRESS' | 'NEARBY_ADDRESS';
  source: 'KAKAO_LOCAL';
};

const addressPattern = /(길|로|동|읍|면|리)\s*\d/;

async function fetchKakaoJson(url: string, apiKey: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `KakaoAK ${apiKey}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: controller.signal
    });
    if (!response.ok) return null;
    const data: unknown = await response.json().catch(() => null);
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseAddressDocs(data: Record<string, unknown> | null): KakaoSearchItem[] {
  const docs = Array.isArray(data?.documents) ? data.documents : [];
  const results: KakaoSearchItem[] = [];
  for (const raw of docs) {
    if (!raw || typeof raw !== 'object') continue;
    const d = raw as Record<string, unknown>;
    const lat = Number(d.y);
    const lon = Number(d.x);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const roadObj = d.road_address && typeof d.road_address === 'object' ? (d.road_address as Record<string, unknown>) : null;
    const addrObj = d.address && typeof d.address === 'object' ? (d.address as Record<string, unknown>) : null;
    const roadName = typeof roadObj?.address_name === 'string' ? roadObj.address_name.trim() : '';
    const buildingName = typeof roadObj?.building_name === 'string' ? roadObj.building_name.trim() : '';
    const jibunName = typeof addrObj?.address_name === 'string' ? addrObj.address_name.trim() : '';
    const fallbackName = typeof d.address_name === 'string' ? d.address_name.trim() : '';
    const address = roadName || jibunName || fallbackName;
    if (!address) continue;
    const name = buildingName || address;
    results.push({
      id: `kakao-addr-${lat.toFixed(6)}-${lon.toFixed(6)}`,
      name,
      address,
      latitude: lat,
      longitude: lon,
      source: 'KAKAO_ADDRESS'
    });
  }
  return results;
}

function parseKeywordDocs(data: Record<string, unknown> | null): KakaoSearchItem[] {
  const docs = Array.isArray(data?.documents) ? data.documents : [];
  const results: KakaoSearchItem[] = [];
  for (const raw of docs) {
    if (!raw || typeof raw !== 'object') continue;
    const d = raw as Record<string, unknown>;
    const lat = Number(d.y);
    const lon = Number(d.x);
    const placeName = typeof d.place_name === 'string' ? d.place_name.trim() : '';
    if (!placeName || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const road = typeof d.road_address_name === 'string' ? d.road_address_name.trim() : '';
    const jibun = typeof d.address_name === 'string' ? d.address_name.trim() : '';
    const id = typeof d.id === 'string' && d.id ? `kakao-poi-${d.id}` : `kakao-kw-${lat.toFixed(6)}-${lon.toFixed(6)}`;
    results.push({
      id,
      name: placeName,
      address: road || jibun,
      latitude: lat,
      longitude: lon,
      source: 'KAKAO_KEYWORD'
    });
  }
  return results;
}

export async function searchKakaoLocal(query: string, apiKey: string, bias?: Coordinate): Promise<KakaoSearchItem[]> {
  const q = query.trim();
  if (!q || !apiKey) return [];
  const addrParams = new URLSearchParams({ query: q, size: '5' });
  const kwParams = new URLSearchParams({ query: q, size: '5' });
  if (bias && Number.isFinite(bias.latitude) && Number.isFinite(bias.longitude)) {
    kwParams.set('y', String(bias.latitude));
    kwParams.set('x', String(bias.longitude));
  }
  const [addrData, kwData] = await Promise.all([
    fetchKakaoJson(`https://dapi.kakao.com/v2/local/search/address.json?${addrParams.toString()}`, apiKey, 3500),
    fetchKakaoJson(`https://dapi.kakao.com/v2/local/search/keyword.json?${kwParams.toString()}`, apiKey, 3500)
  ]);
  const addrResults = parseAddressDocs(addrData);
  const kwResults = parseKeywordDocs(kwData);
  const ordered = addressPattern.test(q) ? [...addrResults, ...kwResults] : [...kwResults, ...addrResults];
  const deduped: KakaoSearchItem[] = [];
  for (const item of ordered) {
    const dup = deduped.some(
      existing =>
        existing.name.replace(/\s+/g, '') === item.name.replace(/\s+/g, '') &&
        distance(existing.latitude, existing.longitude, item.latitude, item.longitude) <= 0.05
    );
    if (!dup) deduped.push(item);
  }
  return deduped.slice(0, 8);
}

export async function reverseGeocodeKakao(
  latitude: number,
  longitude: number,
  apiKey: string
): Promise<KakaoReverseMatch | null> {
  if (!apiKey || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const params = new URLSearchParams({ x: String(longitude), y: String(latitude) });
  const data = await fetchKakaoJson(`https://dapi.kakao.com/v2/local/geo/coord2address.json?${params.toString()}`, apiKey, 2500);
  const doc = Array.isArray(data?.documents) ? (data.documents[0] as Record<string, unknown> | undefined) : undefined;
  if (!doc) return null;
  const roadObj = doc.road_address && typeof doc.road_address === 'object' ? (doc.road_address as Record<string, unknown>) : null;
  const jibunObj = doc.address && typeof doc.address === 'object' ? (doc.address as Record<string, unknown>) : null;
  const roadLabel = typeof roadObj?.address_name === 'string' ? roadObj.address_name.trim() : '';
  if (roadLabel) return { label: roadLabel, type: 'ROAD_ADDRESS', source: 'KAKAO_LOCAL' };
  const jibunLabel = typeof jibunObj?.address_name === 'string' ? jibunObj.address_name.trim() : '';
  if (jibunLabel) return { label: jibunLabel, type: 'NEARBY_ADDRESS', source: 'KAKAO_LOCAL' };
  return null;
}
