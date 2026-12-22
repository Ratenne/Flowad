import type { Hono } from 'hono';
import { z } from 'zod';
import type { Bindings, Env, Point, Route } from './types';
import { coordinate, distance, hash } from './utils';
import { finish, point } from './routing';
import { issueCourseCredentials } from './tickets';
import { battery } from './recommendations';
import { discoveryPolicy } from './dynamic-recommendations';
import { searchManualPlaces } from './google-places';
import { searchKakaoLocal } from './kakao-local';

const searchInput = z.object({
  query: z.string().trim().min(2).max(150),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional()
});

const customStopInput = z.object({
  name: z.string().trim().min(1).max(200),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  address: z.string().trim().max(300).optional(),
  placeId: z.string().trim().max(512).optional()
});

const customCourseInput = z.object({
  origin: coordinate.extend({ name: z.string().trim().min(1).max(120).optional() }),
  stops: z.array(customStopInput).min(1).max(15),
  roundTrip: z.boolean().optional(),
  walking: z.boolean().optional(),
  vehicleType: z.enum(['ice', 'ev']).optional(),
  batteryPercent: z.number().min(0).max(100).nullish(),
  estimatedRangeKm: z.number().positive().max(2000).nullish(),
  reservePercent: z.number().min(0).max(100).optional()
});

type SearchResultItem = {
  id: string;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  source: 'KAKAO_ADDRESS' | 'KAKAO_KEYWORD' | 'GOOGLE_PLACES' | 'OSM_POI';
};

async function searchD1Pois(env: Env, query: string, limit = 6): Promise<SearchResultItem[]> {
  const pattern = `%${query}%`;
  const rows: Array<{ id: string; name: string; address: string | null; region: string | null; latitude: number; longitude: number }> = [];
  try {
    const direct = await env.DB.prepare(
      `SELECT p.id, p.name, p.address, p.region, p.latitude, p.longitude
       FROM pois p
       JOIN poi_provider_state active ON active.active_dataset = p.dataset_id
       WHERE NOT EXISTS (SELECT 1 FROM poi_storage ps WHERE ps.dataset_id = p.dataset_id AND ps.format = 'CELLS')
         AND p.deleted_at IS NULL AND p.duplicate_of IS NULL
         AND p.name LIKE ?
       LIMIT ?`
    ).bind(pattern, limit).all<{ id: string; name: string; address: string | null; region: string | null; latitude: number; longitude: number }>();
    rows.push(...(direct.results ?? []));
  } catch {
    // Ignore if table unavailable or schema differs.
  }
  if (rows.length < limit) {
    try {
      const cells = await env.DB.prepare(
        `SELECT json_extract(j.value, '$.id') id,
                json_extract(j.value, '$.name') name,
                json_extract(j.value, '$.address') address,
                json_extract(j.value, '$.region') region,
                json_extract(j.value, '$.latitude') latitude,
                json_extract(j.value, '$.longitude') longitude
         FROM poi_cells c
         JOIN poi_provider_state s ON s.active_dataset = c.dataset_id,
              json_each(c.records_json) j
         WHERE json_extract(j.value, '$.deleted_at') IS NULL
           AND json_extract(j.value, '$.duplicate_of') IS NULL
           AND json_extract(j.value, '$.name') LIKE ?
         LIMIT ?`
      ).bind(pattern, limit - rows.length).all<{ id: string; name: string; address: string | null; region: string | null; latitude: number; longitude: number }>();
      rows.push(...(cells.results ?? []));
    } catch {
      // Ignore cell scan errors.
    }
  }
  return rows
    .filter(r => typeof r.name === 'string' && Number.isFinite(r.latitude) && Number.isFinite(r.longitude))
    .map(r => ({
      id: r.id,
      name: r.name,
      address: r.address?.trim() || r.region?.trim() || '',
      latitude: r.latitude,
      longitude: r.longitude,
      source: 'OSM_POI' as const
    }));
}

export function mountCustomCourseApi(app: Hono<Bindings>) {
  app.post('/api/places/search', async c => {
    const input = searchInput.parse(await c.req.json());
    const bias = input.latitude !== undefined && input.longitude !== undefined
      ? { latitude: input.latitude, longitude: input.longitude }
      : undefined;
    const providers: string[] = [];
    const merged: SearchResultItem[] = [];
    const appendUnique = (items: SearchResultItem[]) => {
      for (const item of items) {
        const duplicate = merged.some(existing =>
          existing.name.replace(/\s+/g, '') === item.name.replace(/\s+/g, '') &&
          distance(existing.latitude, existing.longitude, item.latitude, item.longitude) <= 0.15
        );
        if (!duplicate) merged.push(item);
      }
    };
    const kakaoKey = c.env.KAKAO_REST_API_KEY?.trim();
    if (kakaoKey) {
      const kakaoResults = await searchKakaoLocal(input.query, kakaoKey, bias).catch(() => []);
      if (kakaoResults.length) {
        providers.push('KAKAO_LOCAL');
        appendUnique(kakaoResults);
      }
    }
    if (merged.length < 3 && c.env.GOOGLE_PLACES_KEY) {
      try {
        const googleResults = await searchManualPlaces(input.query, c.env, bias);
        if (googleResults.length) {
          providers.push('GOOGLE_PLACES');
          appendUnique(googleResults);
        }
      } catch {
        // Gracefully fall back to D1 POI search if Google fails or hits quota.
      }
    }
    if (merged.length < 3) {
      const poiResults = await searchD1Pois(c.env, input.query, 6);
      if (poiResults.length) {
        providers.push('OSM_POI');
        appendUnique(poiResults);
      }
    }
    return c.json({ results: merged.slice(0, 8), providers });
  });

  app.post('/api/courses/custom', async c => {
    const input = customCourseInput.parse(await c.req.json());
    const roundTrip = input.roundTrip !== false;
    const originPoint = point(0, 'ORIGIN', input.origin.name ?? '출발지', input.origin.latitude, input.origin.longitude);
    const stopPoints: Point[] = input.stops.map((s, idx) => {
      const cleanedAddress = s.address?.replace(/^대한민국\s+/, '').trim();
      return {
        ...point(idx + 1, idx === input.stops.length - 1 ? 'DESTINATION' : 'SCENIC_WAYPOINT', s.name, s.latitude, s.longitude),
        source: s.placeId ? 'GOOGLE_PLACES' : 'USER_INPUT',
        verification: 'UNVERIFIED_ACCESS',
        ...(s.placeId ? { poiId: s.placeId } : {}),
        ...(cleanedAddress ? { roadAddress: cleanedAddress } : {})
      };
    });
    const routePoints: Point[] = [originPoint, ...stopPoints];
    if (roundTrip) {
      routePoints.push(point(routePoints.length, 'RETURN', '복귀 지점', input.origin.latitude, input.origin.longitude));
    }
    routePoints.forEach((p, i) => { p.order = i; });
    const legs = routePoints.slice(1).map((to, i) => {
      const from = routePoints[i];
      const km = distance(from.latitude, from.longitude, to.latitude, to.longitude) * discoveryPolicy.distanceFactor;
      return {
        fromOrder: i,
        toOrder: i + 1,
        distanceKm: km,
        durationSeconds: Math.max(1, Math.ceil(km / discoveryPolicy.speedKmh * 3600)),
        geometry: null
      };
    });
    const stopSeconds = input.stops.length * (input.walking === false ? 600 : 1200);
    const route: Route = finish(
      routePoints,
      { legs, status: 'ESTIMATED_NOT_ROAD_ROUTED', provider: 'GEOGRAPHIC_ESTIMATE', geometryStatus: 'NOT_AVAILABLE' },
      stopSeconds,
      'UNAVAILABLE',
      [
        '직접 구성한 코스입니다. 거리·시간은 직선거리 보정 기반 추정이며 도로 확인 후 실제 경로를 확인할 수 있습니다.'
      ]
    );
    const id = 'dyn-custom-' + (await hash(JSON.stringify([
      input.origin.latitude, input.origin.longitude,
      input.stops.map(s => [s.name, s.latitude, s.longitude]),
      roundTrip
    ]))).slice(0, 24);
    const batteryStatus = battery({
      vehicleType: input.vehicleType ?? 'ice',
      batteryPercent: input.batteryPercent,
      estimatedRangeKm: input.estimatedRangeKm,
      reservePercent: input.reservePercent
    }, route.distanceKm);
    const credentials = await issueCourseCredentials(id, route, c.env.NAVIGATION_TICKET_SECRET);
    const course = {
      id,
      name: input.stops.map(s => s.name).join(' · '),
      description: `${input.stops.length}개 직접 선택 장소를 잇는 ${roundTrip ? '왕복' : '편도'} 코스`,
      scenery: 'open',
      region: '직접 구성',
      latitude: input.stops[0].latitude,
      longitude: input.stops[0].longitude,
      score: 100,
      scoreStatus: 'USER_SELECTED',
      reasons: ['직접 검색해서 선택한 장소로 구성한 코스입니다.', `정차 ${route.stopSeconds / 60}분을 별도로 반영했어요.`],
      estimatedRoundTripKm: route.distanceKm,
      estimatedMinutes: Math.ceil(route.totalSeconds / 60),
      drivingMinutes: Math.ceil(route.drivingSeconds / 60),
      stopMinutes: route.stopSeconds / 60,
      waypoints: input.stops.map((s, idx) => ({
        id: s.placeId ?? `custom-${idx + 1}`,
        name: s.name,
        latitude: s.latitude,
        longitude: s.longitude,
        accessLatitude: s.latitude,
        accessLongitude: s.longitude,
        accessStatus: 'UNVERIFIED_ACCESS',
        accessKind: 'USER_SELECTED',
        description: s.address ?? '',
        source: s.placeId ? 'GOOGLE_PLACES' : 'USER_INPUT',
        sourceUpdatedAt: route.generatedAt
      })),
      origin: routePoints[0],
      scenicWaypoints: routePoints.filter(p => p.type === 'SCENIC_WAYPOINT'),
      destination: routePoints.find(p => p.type === 'DESTINATION'),
      returnPoint: roundTrip ? routePoints.at(-1) : null,
      distanceTimeStatus: route.status,
      batteryStatus,
      vehicleTransferAllowed: false,
      vehicleTransferCondition: 'ROAD_VERIFICATION_THEN_EXPLICIT_USER_APPROVAL_REQUIRED',
      dataSource: {
        course: '사용자 직접 구성',
        distanceTime: route.provider,
        weather: '미조회',
        weatherObservedAt: null,
        generatedAt: route.generatedAt,
        attribution: '사용자 선택 좌표 · Google Maps / OSM'
      },
      route,
      ...credentials
    };
    return c.json({ course });
  });
}
