import { describe, expect, it } from 'vitest';
import { authenticated, call, config, external, json } from './helpers';
import { DEFAULT_STOPS, detectRouteChange, LAB_CASES } from '../src/lab/navMatrix';
import { bytes, from64, url64 } from '../src/utils';

const proxySecret = 'B'.repeat(43);
const proxyOrigin = 'https://waypoints-proxy.test';
const proxyInstance = 'I'.repeat(43);
const testVin = 'LRW3E1EA0RC000001';

async function signCapability(nonceValue: string) {
  const key = await crypto.subtle.importKey('raw', from64(proxySecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const proof = ['capability-v1', nonceValue, proxyInstance, 'flowad-vcp-1', '281b3a70caaef258e2f7dfe0136a2a192b8cb017', 'navigation_waypoints_request', 'READY'].join('\n');
  const sig = url64(await crypto.subtle.sign('HMAC', key, bytes(proof)));
  return {
    protocol: 'flowad-waypoints-v1',
    instance: proxyInstance,
    build: 'flowad-vcp-1',
    sdkCommit: '281b3a70caaef258e2f7dfe0136a2a192b8cb017',
    command: 'navigation_waypoints_request',
    keyStatus: 'READY',
    signature: sig
  };
}

describe('/api/lab/nav-matrix', () => {
  it('detects route change accurately from drive_state snapshots', () => {
    const before = {
      active_route_destination: null,
      active_route_latitude: null,
      active_route_longitude: null,
      active_route_miles_to_arrival: null,
      active_route_minutes_to_arrival: null,
      active_route_energy_at_arrival: null,
      latitude: 37.5,
      longitude: 127.0,
      shift_state: 'P',
      timestamp: 1000
    };
    const after = {
      ...before,
      active_route_destination: '서울역',
      active_route_latitude: 37.554599,
      active_route_longitude: 126.971647,
      timestamp: 4000
    };
    const changed = detectRouteChange(before, after, DEFAULT_STOPS, null);
    expect(changed.routeChanged).toBe(true);
    expect(changed.destinationChanged).toBe(true);
    expect(changed.coordinatesChanged).toBe(true);
    expect(changed.matchedStop).toBe('STOP1');

    const unchanged = detectRouteChange(after, after, DEFAULT_STOPS, null);
    expect(unchanged.routeChanged).toBe(false);
    expect(unchanged.checkStatus).toBe('CHECKED');
  });

  it('rejects unauthenticated, invalid CSRF, and disallowed methods', async () => {
    const unauth = await call('/api/lab/nav-matrix');
    expect(unauth.status).toBe(401);

    const session = await authenticated({ vehicles: { car: testVin }, selected: 'car' });
    const badCsrf = await call('/api/lab/nav-matrix', { action: 'snapshot' }, {
      headers: { Cookie: session.headers.Cookie, 'X-CSRF-Token': 'wrong' },
      env: session.env
    });
    expect(badCsrf.status).toBe(403);

    const badMethod = await call('/api/lab/nav-matrix', undefined, { method: 'DELETE', headers: session.headers, env: session.env });
    expect(badMethod.status).toBe(405);
  });

  it('returns vehicle environment snapshot from fleet_status and vehicle_data', async () => {
    const env = config({
      TESLA_WAYPOINTS_PROXY_ENABLED: 'true',
      TESLA_WAYPOINTS_PROXY_URL: proxyOrigin,
      TESLA_WAYPOINTS_PROXY_AUTH_SECRET: proxySecret
    });
    const session = await authenticated({ vehicles: { car: testVin }, vehicleNames: { car: 'My Model 3' }, selected: 'car' }, env);

    external(async url => {
      if (url.endsWith('/api/1/vehicles/fleet_status')) {
        return json({
          response: {
            key_paired_vins: [testVin],
            unpaired_vins: [],
            vehicle_info: {
              [testVin]: {
                firmware_version: '2025.8.7 1234abcd',
                vehicle_command_protocol_required: true
              }
            }
          }
        });
      }
      if (url.includes('/vehicle_data?')) {
        return json({
          response: {
            state: 'online',
            display_name: 'My Model 3',
            vehicle_state: { car_version: '2025.8.7 1234abcd' },
            vehicle_config: { car_type: 'model3', trim_badging: '74d' },
            drive_state: {
              active_route_destination: '서울역',
              active_route_latitude: 37.554599,
              active_route_longitude: 126.971647,
              shift_state: 'P',
              timestamp: Date.now()
            }
          }
        });
      }
      return json({ error: 'not_found' }, 404);
    });

    const res = await call('/api/lab/nav-matrix', undefined, { headers: session.headers, env });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      authenticated: boolean;
      proxyConfigured: boolean;
      cases: typeof LAB_CASES;
      snapshot: {
        model: string;
        modelYear: number;
        factory: string;
        firmwareVersion: string;
        vcpRequired: boolean;
        keyPaired: boolean;
        driveState: { active_route_destination: string };
      };
    };
    expect(body.authenticated).toBe(true);
    expect(body.proxyConfigured).toBe(true);
    expect(body.cases).toHaveLength(12);
    expect(body.snapshot.modelYear).toBe(2024);
    expect(body.snapshot.factory).toContain('Shanghai');
    expect(body.snapshot.firmwareVersion).toBe('2025.8.7 1234abcd');
    expect(body.snapshot.vcpRequired).toBe(true);
    expect(body.snapshot.keyPaired).toBe(true);
    expect(body.snapshot.driveState.active_route_destination).toBe('서울역');
  });

  it('executes REST (C01, C02, C04, C06) and VCP (C08, C09, C12) cases and detects drive_state change', async () => {
    const env = config({
      TESLA_WAYPOINTS_PROXY_ENABLED: 'true',
      TESLA_WAYPOINTS_PROXY_URL: proxyOrigin,
      TESLA_WAYPOINTS_PROXY_AUTH_SECRET: proxySecret
    });
    const session = await authenticated({ vehicles: { car: testVin }, selected: 'car' }, env);

    let driveReadCount = 0;
    const seen: Array<{ url: string; body: unknown }> = [];

    external(async (url, init) => {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
      seen.push({ url, body: parsedBody });

      if (url.includes('/vehicle_data?')) {
        driveReadCount++;
        const isAfter = driveReadCount % 2 === 0;
        return json({
          response: {
            state: 'online',
            drive_state: isAfter
              ? { active_route_destination: '서울역', active_route_latitude: 37.554599, active_route_longitude: 126.971647, timestamp: Date.now() }
              : { active_route_destination: null, active_route_latitude: null, active_route_longitude: null, timestamp: Date.now() }
          }
        });
      }
      if (url === `${proxyOrigin}/capabilities`) {
        const hdrs = new Headers(init?.headers);
        return json(await signCapability(hdrs.get('X-Flowad-Nonce')!));
      }
      if (url.startsWith(`${proxyOrigin}/api/1/vehicles/`)) {
        return json({
          teslaHttpStatus: 200,
          signedCommandAttempted: true,
          response: { result: true },
          vcpDiagnostics: {
            sessionRequests: 1,
            signedActions: 1,
            authMethod: 'HMAC',
            commandBytes: 64,
            responseBytes: 32,
            responseFault: 0,
            operationStatus: 'OPERATIONSTATUS_OK',
            messageFault: 'MESSAGEFAULT_ERROR_NONE',
            actionStatus: 'OPERATIONSTATUS_OK'
          }
        });
      }
      if (url.includes('/command/')) {
        return json({ response: { result: true, reason: '' } });
      }
      return json({ error: 'unexpected' }, 404);
    });

    const stops = DEFAULT_STOPS.map(s => ({ label: s.label, lat: s.lat, lon: s.lon, placeId: s.placeId }));

    // C02 reverse queueing (3 REST calls)
    const c02Res = await call('/api/lab/nav-matrix', {
      action: 'execute',
      caseId: 'C02',
      stops,
      waitAfterMs: 0,
      c02DelayMs: 0
    }, { headers: session.headers, env });
    expect(c02Res.status).toBe(200);
    const c02 = await c02Res.json() as { steps: Array<{ body: { order: number; lat: number } }>; routeDetection: { routeChanged: boolean } };
    expect(c02.steps).toHaveLength(3);
    expect(c02.steps[0].body).toMatchObject({ lat: DEFAULT_STOPS[2].lat, order: 0 });
    expect(c02.steps[1].body).toMatchObject({ lat: DEFAULT_STOPS[0].lat, order: 2 });
    expect(c02.steps[2].body).toMatchObject({ lat: DEFAULT_STOPS[1].lat, order: 2 });
    expect(c02.routeDetection.routeChanged).toBe(true);

    // C09 VCP 90 + TripPlanOptions
    const c09Res = await call('/api/lab/nav-matrix', {
      action: 'execute',
      caseId: 'C09',
      stops,
      tripPlanOptions: { destination_start_soe: 85, destination_arrival_soe: 40 },
      waitAfterMs: 0
    }, { headers: session.headers, env });
    expect(c09Res.status).toBe(200);
    const c09 = await c09Res.json() as {
      vcpStatus: { operationStatus: string; messageFault: string };
      requestPayload: { trip_plan_options: { destination_start_soe: number; destination_arrival_soe: number } };
      routeDetection: { routeChanged: boolean };
    };
    expect(c09.requestPayload.trip_plan_options).toEqual({ destination_start_soe: 85, destination_arrival_soe: 40 });
    expect(c09.vcpStatus.operationStatus).toBe('OPERATIONSTATUS_OK');
    expect(c09.vcpStatus.messageFault).toBe('MESSAGEFAULT_ERROR_NONE');
    expect(c09.routeDetection.routeChanged).toBe(true);

    // C12 VCP extension field 106
    const c12Res = await call('/api/lab/nav-matrix', {
      action: 'execute',
      caseId: 'C12',
      stops,
      c12FieldNumber: 106,
      waitAfterMs: 0
    }, { headers: session.headers, env });
    expect(c12Res.status).toBe(200);
    const c12 = await c12Res.json() as { requestPayload: { format: string; gps_extension: { field_number: number } } };
    expect(c12.requestPayload.format).toBe('VCP_GPS_EXT');
    expect(c12.requestPayload.gps_extension.field_number).toBe(106);

    // Verify C06 direct REST (no VCP proxy)
    const c06Res = await call('/api/lab/nav-matrix', {
      action: 'execute',
      caseId: 'C06',
      stops,
      waitAfterMs: 0
    }, { headers: session.headers, env });
    expect(c06Res.status).toBe(200);
    expect(seen.some(item => item.url.includes('fleet-api.prd.na.vn.cloud.tesla.com/api/1/vehicles/') && item.url.endsWith('/command/navigation_waypoints_request'))).toBe(true);
  });
});
