import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { searchTrialPlaces } from '../google-places';
import { quota, Sessions, type Lease } from '../repository';
import { TeslaClient } from '../tesla-client';
import { liveTeslaConfiguration, teslaRequestHeaders, teslaUpstream, type TeslaConfiguration } from '../tesla-config';
import type { Bindings, Env, Session } from '../types';
import { bytes, distance, Failure, from64, hash, httpJson, httpsBase, nonce, now, url64 } from '../utils';

const sessionCookie = '__Host-flowad';
const opaquePattern = /^[A-Za-z0-9_-]{43}$/;
const placeIdPattern = /^[A-Za-z0-9_-]{10,512}$/;

export const LAB_CASES = [
  { id: 'C01', title: 'REST GPS 단일 기준선', transport: 'REST', endpoint: '/command/navigation_gps_request', description: 'navigation_gps_request (lat, lon, order: 0)' },
  { id: 'C02', title: 'REST GPS 역순 큐잉', transport: 'REST', endpoint: '/command/navigation_gps_request', description: '최종(order:0) → 2.5초 → 경유1(order:2) → 2.5초 → 경유2(order:2)' },
  { id: 'C03', title: 'REST Share 도로명 주소', transport: 'REST', endpoint: '/command/navigation_request', description: 'share_ext_content_raw (도로명 주소)' },
  { id: 'C04', title: 'REST Share Google 다중 경로 URL', transport: 'REST', endpoint: '/command/navigation_request', description: 'share_ext_content_raw (google.com/maps/dir/...)' },
  { id: 'C05', title: 'REST Share Google daddr 다중 URL', transport: 'REST', endpoint: '/command/navigation_request', description: 'share_ext_content_raw (maps.google.com/?saddr=...&daddr=...)' },
  { id: 'C06', title: 'REST Waypoints 직접 호출', transport: 'REST', endpoint: '/command/navigation_waypoints_request', description: 'VCP 미사용 REST (refId:ID1,refId:ID2,refId:ID3)' },
  { id: 'C07', title: 'VCP 90 단일 대형 PlaceID', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: refId:<ID1>' },
  { id: 'C08', title: 'VCP 90 다중 PlaceID', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: refId:<ID1>,refId:<ID2>,refId:<ID3>' },
  { id: 'C09', title: 'VCP 90 다중 PlaceID + TripPlanOptions', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints + trip_plan_options (start 85 / arrival 40)' },
  { id: 'C10', title: 'VCP 90 좌표형 refId', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: refId:lat,lon,refId:lat,lon,refId:lat,lon' },
  { id: 'C11', title: 'VCP 90 RAW 좌표열 (세미콜론)', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: lat,lon;lat,lon;lat,lon' },
  { id: 'C12', title: 'VCP 확장 필드 106/53', transport: 'VCP', endpoint: 'signed_command (field 106/53)', description: 'Go Proxy 비공식 GPS Destination 확장 명령' }
] as const;

export type LabCaseId = (typeof LAB_CASES)[number]['id'];

export const DEFAULT_STOPS = [
  { label: '경유1 · 서울역', lat: 37.554599, lon: 126.971647, placeId: 'ChIJW3vRz_yifDURz3Ww8c78c8E' },
  { label: '경유2 · 김포공항', lat: 37.558654, lon: 126.794473, placeId: 'ChIJ7VjS0FyleTURt4x6Zg4w5Y4' },
  { label: '최종 · 인천국제공항', lat: 37.460191, lon: 126.440696, placeId: 'ChIJU9w12M6dfDURJ2aQ8v3w4c8' }
] as const;

export const DEFAULT_ROAD_ADDRESS = '서울특별시 중구 한강대로 405';

const stopInputSchema = z.object({
  label: z.string().trim().max(80).optional(),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  placeId: z.string().trim().max(512).default('')
});

const caseIdSchema = z.enum(['C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C09', 'C10', 'C11', 'C12']);

const postBodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('snapshot') }),
  z.object({
    action: z.literal('resolve_places'),
    queries: z.array(z.string().trim().min(2).max(120)).min(1).max(3)
  }),
  z.object({
    action: z.literal('execute'),
    caseId: caseIdSchema,
    stops: z.tuple([stopInputSchema, stopInputSchema, stopInputSchema]),
    roadAddress: z.string().trim().min(1).max(300).optional(),
    tripPlanOptions: z.object({
      destination_start_soe: z.number().int().min(0).max(100),
      destination_arrival_soe: z.number().int().min(0).max(100)
    }).optional(),
    c12FieldNumber: z.union([z.literal(106), z.literal(53)]).optional(),
    waitAfterMs: z.number().int().min(0).max(10000).optional(),
    c02DelayMs: z.number().int().min(0).max(5000).optional()
  })
]);

export interface DriveStateSnapshot {
  active_route_destination: string | null;
  active_route_latitude: number | null;
  active_route_longitude: number | null;
  active_route_miles_to_arrival: number | null;
  active_route_minutes_to_arrival: number | null;
  active_route_energy_at_arrival: number | null;
  latitude: number | null;
  longitude: number | null;
  shift_state: string | null;
  timestamp: number | null;
}

export interface VehicleEnvSnapshot {
  vehicleName: string;
  model: string;
  modelYear: number | null;
  factory: string | null;
  maskedVin: string;
  state: string;
  firmwareVersion: string | null;
  vcpRequired: boolean | null;
  keyPaired: boolean | null;
  fleetStatusHttp: number | null;
  fleetStatusError: string | null;
  vehicleDataHttp: number | null;
  vehicleDataError: string | null;
  driveState: DriveStateSnapshot | null;
  capturedAt: string;
}

export interface VcpStatusReport {
  proxySupport: string;
  proxyBuild: string | null;
  signedCommandAttempted: boolean;
  failureStage: string | null;
  error: string | null;
  operationStatus: string | null;
  messageFault: string | null;
  responseFault: number | null;
  actionStatus: string | null;
  actionReason: string | null;
  sessionRequests: number | null;
  signedActions: number | null;
  commandBytes: number | null;
  responseBytes: number | null;
}

export interface StepExecutionReport {
  step: number;
  label: string;
  endpoint: string;
  body: Record<string, unknown>;
  httpStatus: number | null;
  result: boolean | null;
  reason: string | null;
  error: string | null;
  elapsedMs: number;
}

export interface RouteDetectionReport {
  routeChanged: boolean;
  destinationChanged: boolean;
  coordinatesChanged: boolean;
  matchedStop: 'STOP1' | 'STOP2' | 'STOP3' | null;
  before: DriveStateSnapshot | null;
  after: DriveStateSnapshot | null;
  summary: string;
  checkStatus: 'CHECKED' | 'UNAVAILABLE' | 'ERROR';
  checkError: string | null;
}

const vinModels: Record<string, string> = {
  S: 'Model S',
  '3': 'Model 3',
  X: 'Model X',
  Y: 'Model Y',
  C: 'Cybertruck',
  R: 'Roadster'
};

const vinYears: Record<string, number> = {
  C: 2012, D: 2013, E: 2014, F: 2015, G: 2016, H: 2017, J: 2018, K: 2019,
  L: 2020, M: 2021, N: 2022, P: 2023, R: 2024, S: 2025, T: 2026, V: 2027,
  W: 2028, X: 2029, Y: 2030
};

const vinFactories: Record<string, string> = {
  F: 'Fremont (US)',
  C: 'Shanghai (CN)',
  B: 'Berlin (DE)',
  A: 'Austin (US)',
  P: 'Palo Alto (US)'
};

function decodeVin(vin: string) {
  const upper = vin.toUpperCase();
  const valid = /^[A-HJ-NPR-Z0-9]{17}$/.test(upper);
  const model = valid ? vinModels[upper[3]] ?? 'Tesla' : 'Tesla';
  const modelYear = valid ? vinYears[upper[9]] ?? null : null;
  const factory = valid ? vinFactories[upper[10]] ?? null : null;
  const maskedVin = upper.length >= 8 ? `${upper.slice(0, 5)}••••••••${upper.slice(-4)}` : '••••';
  return { model, modelYear, factory, maskedVin };
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asBool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

function extractDriveState(raw: unknown): DriveStateSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  return {
    active_route_destination: asString(obj.active_route_destination),
    active_route_latitude: asNumber(obj.active_route_latitude),
    active_route_longitude: asNumber(obj.active_route_longitude),
    active_route_miles_to_arrival: asNumber(obj.active_route_miles_to_arrival),
    active_route_minutes_to_arrival: asNumber(obj.active_route_minutes_to_arrival),
    active_route_energy_at_arrival: asNumber(obj.active_route_energy_at_arrival),
    latitude: asNumber(obj.latitude),
    longitude: asNumber(obj.longitude),
    shift_state: asString(obj.shift_state),
    timestamp: asNumber(obj.timestamp)
  };
}

function formatRouteLabel(ds: DriveStateSnapshot | null): string {
  if (!ds) return '조회 불가';
  const hasDest = ds.active_route_destination !== null;
  const hasCoords = ds.active_route_latitude !== null && ds.active_route_longitude !== null;
  if (!hasDest && !hasCoords) return '활성 경로 없음';
  const coords = hasCoords ? `(${ds.active_route_latitude!.toFixed(5)}, ${ds.active_route_longitude!.toFixed(5)})` : '';
  return [ds.active_route_destination, coords].filter(Boolean).join(' ');
}

export function detectRouteChange(
  before: DriveStateSnapshot | null,
  after: DriveStateSnapshot | null,
  stops: ReadonlyArray<{ lat: number; lon: number }>,
  afterError: string | null
): RouteDetectionReport {
  if (afterError) {
    return {
      routeChanged: false,
      destinationChanged: false,
      coordinatesChanged: false,
      matchedStop: null,
      before,
      after,
      summary: `drive_state 재조회 실패 (${afterError})`,
      checkStatus: 'ERROR',
      checkError: afterError
    };
  }
  if (!after) {
    return {
      routeChanged: false,
      destinationChanged: false,
      coordinatesChanged: false,
      matchedStop: null,
      before,
      after,
      summary: 'drive_state 응답에 경로 정보 없음',
      checkStatus: 'UNAVAILABLE',
      checkError: null
    };
  }
  const destBefore = before?.active_route_destination ?? null;
  const destAfter = after.active_route_destination ?? null;
  const destinationChanged = destBefore !== destAfter;

  const hasBeforeCoords = before?.active_route_latitude !== null && before?.active_route_latitude !== undefined &&
    before?.active_route_longitude !== null && before?.active_route_longitude !== undefined;
  const hasAfterCoords = after.active_route_latitude !== null && after.active_route_longitude !== null;

  let coordinatesChanged = false;
  if (hasBeforeCoords !== hasAfterCoords) {
    coordinatesChanged = true;
  } else if (hasBeforeCoords && hasAfterCoords) {
    const deltaKm = distance(
      before!.active_route_latitude!,
      before!.active_route_longitude!,
      after.active_route_latitude!,
      after.active_route_longitude!
    );
    coordinatesChanged = deltaKm > 0.015;
  }

  let matchedStop: 'STOP1' | 'STOP2' | 'STOP3' | null = null;
  if (hasAfterCoords) {
    const names = ['STOP1', 'STOP2', 'STOP3'] as const;
    for (let i = 0; i < stops.length && i < names.length; i++) {
      if (distance(after.active_route_latitude!, after.active_route_longitude!, stops[i].lat, stops[i].lon) <= 0.25) {
        matchedStop = names[i];
        break;
      }
    }
  }

  const routeChanged = destinationChanged || coordinatesChanged;
  const summary = routeChanged
    ? `${formatRouteLabel(before)} → ${formatRouteLabel(after)}`
    : `변화 없음 (${formatRouteLabel(after)})`;

  return {
    routeChanged,
    destinationChanged,
    coordinatesChanged,
    matchedStop,
    before,
    after,
    summary,
    checkStatus: 'CHECKED',
    checkError: null
  };
}

function isProxyConfigured(env: Env, config: TeslaConfiguration): boolean {
  if (env.TESLA_WAYPOINTS_PROXY_ENABLED !== 'true' || !config.waypointsProxyOrigin || !env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET) {
    return false;
  }
  try {
    return new URL(httpsBase(config.waypointsProxyOrigin)).pathname === '/' &&
      opaquePattern.test(env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET) &&
      from64(env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET).length === 32;
  } catch {
    return false;
  }
}

async function openLabContext(c: import('hono').Context<Bindings>, requireCsrf: boolean) {
  if (new URL(c.req.url).protocol !== 'https:') {
    throw new Failure('HTTPS_REQUIRED', 403);
  }
  const id = getCookie(c, sessionCookie);
  if (!id) throw new Failure('NOT_CONNECTED', 401);
  const lease: Lease = await new Sessions(c.env).open(id);
  let accessToken = '';
  let vin = '';
  let vehicleName = 'Tesla';
  let commandsGranted = false;
  let locationGranted = false;
  let authenticated = false;
  let vehicleSelected = false;

  try {
    const s: Session = lease.data;
    if (requireCsrf) {
      if (!s.csrf || c.req.header('X-CSRF-Token') !== s.csrf) {
        throw new Failure('INVALID_CSRF', 403);
      }
    }
    await quota(c.env, `lab:${lease.key}`, 60);
    authenticated = !!s.tokens;
    commandsGranted = !!s.commands;
    locationGranted = !!s.locationGranted;
    if (s.tokens) {
      if (!s.selected && s.lastVehicle) {
        s.selected = Object.keys(s.vehicles).find(k => s.vehicles[k] === s.lastVehicle);
      }
      if (s.selected && Object.hasOwn(s.vehicles, s.selected)) {
        vehicleSelected = true;
        vin = s.vehicles[s.selected];
        vehicleName = s.vehicleNames?.[s.selected] ?? decodeVin(vin).model;
        accessToken = await new TeslaClient(c.env, lease).access();
        commandsGranted = !!s.commands;
        locationGranted = !!s.locationGranted;
      }
    }
  } finally {
    // Release D1 session lock immediately before multi-second Tesla HTTP calls / sleeps.
    await lease.save(true);
  }

  return { authenticated, vehicleSelected, vin, vehicleName, accessToken, commandsGranted, locationGranted };
}

async function fleetFetch(
  config: TeslaConfiguration,
  path: string,
  accessToken: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  timeoutMs?: number
): Promise<{ status: number | null; data: unknown; error: string | null; elapsedMs: number }> {
  const started = Date.now();
  const url = config.fleetApiOrigin + path;
  try {
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    };
    const r = await httpJson(
      teslaUpstream(config, url),
      teslaRequestHeaders(config, init),
      timeoutMs ?? config.fleetRequestTimeoutMs
    );
    return { status: r.status, data: r.data, error: null, elapsedMs: Date.now() - started };
  } catch (e) {
    const code = e instanceof Failure ? e.code : 'SERVICE_UNAVAILABLE';
    return { status: null, data: null, error: code, elapsedMs: Date.now() - started };
  }
}

async function fetchDriveStateOnly(
  config: TeslaConfiguration,
  vin: string,
  accessToken: string,
  locationGranted: boolean
): Promise<{ httpStatus: number | null; driveState: DriveStateSnapshot | null; vehicleData: Record<string, unknown> | null; error: string | null }> {
  const encodedVin = encodeURIComponent(vin);
  const endpoints = locationGranted
    ? 'location_data%3Bdrive_state%3Bvehicle_state%3Bvehicle_config'
    : 'drive_state%3Bvehicle_state%3Bvehicle_config';
  let res = await fleetFetch(config, `/api/1/vehicles/${encodedVin}/vehicle_data?endpoints=${endpoints}`, accessToken);
  if (locationGranted && res.status === 403) {
    res = await fleetFetch(config, `/api/1/vehicles/${encodedVin}/vehicle_data?endpoints=drive_state%3Bvehicle_state%3Bvehicle_config`, accessToken);
  }
  if (res.error) {
    return { httpStatus: res.status, driveState: null, vehicleData: null, error: res.error };
  }
  if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
    const errText = extractUpstreamError(res.data) ?? `HTTP_${res.status ?? 'UNKNOWN'}`;
    return { httpStatus: res.status, driveState: null, vehicleData: null, error: errText };
  }
  const resp = (res.data as { response?: unknown }).response;
  if (!resp || typeof resp !== 'object') {
    return { httpStatus: res.status, driveState: null, vehicleData: null, error: 'INVALID_RESPONSE' };
  }
  const vehicleData = resp as Record<string, unknown>;
  return {
    httpStatus: res.status,
    driveState: extractDriveState(vehicleData.drive_state),
    vehicleData,
    error: null
  };
}

function extractUpstreamError(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim().slice(0, 200);
  if (obj.response && typeof obj.response === 'object') {
    const r = obj.response as Record<string, unknown>;
    if (typeof r.reason === 'string' && r.reason.trim()) return r.reason.trim().slice(0, 200);
  }
  return null;
}

function extractCommandResult(data: unknown): { result: boolean | null; reason: string | null; error: string | null } {
  if (!data || typeof data !== 'object') return { result: null, reason: null, error: null };
  const obj = data as Record<string, unknown>;
  const err = typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim().slice(0, 200) : null;
  if (obj.response && typeof obj.response === 'object') {
    const r = obj.response as Record<string, unknown>;
    return {
      result: typeof r.result === 'boolean' ? r.result : null,
      reason: typeof r.reason === 'string' && r.reason.trim() ? r.reason.trim().slice(0, 200) : null,
      error: err
    };
  }
  return { result: null, reason: null, error: err };
}

async function fetchVehicleSnapshot(
  config: TeslaConfiguration,
  vin: string,
  vehicleName: string,
  accessToken: string,
  locationGranted: boolean
): Promise<VehicleEnvSnapshot> {
  const decoded = decodeVin(vin);
  const [fleetRes, dataRes] = await Promise.all([
    fleetFetch(config, '/api/1/vehicles/fleet_status', accessToken, 'POST', { vins: [vin] }),
    fetchDriveStateOnly(config, vin, accessToken, locationGranted)
  ]);

  let firmwareVersion: string | null = null;
  let vcpRequired: boolean | null = null;
  let keyPaired: boolean | null = null;
  let fleetStatusError: string | null = fleetRes.error;

  if (!fleetRes.error && fleetRes.status === 200 && fleetRes.data && typeof fleetRes.data === 'object') {
    const resp = (fleetRes.data as { response?: unknown }).response;
    if (resp && typeof resp === 'object') {
      const r = resp as Record<string, unknown>;
      if (Array.isArray(r.key_paired_vins) && r.key_paired_vins.includes(vin)) {
        keyPaired = true;
      } else if (Array.isArray(r.unpaired_vins) && r.unpaired_vins.includes(vin)) {
        keyPaired = false;
      }
      if (r.vehicle_info && typeof r.vehicle_info === 'object') {
        const info = (r.vehicle_info as Record<string, unknown>)[vin];
        if (info && typeof info === 'object') {
          const vi = info as Record<string, unknown>;
          firmwareVersion = asString(vi.firmware_version);
          vcpRequired = asBool(vi.vehicle_command_protocol_required);
        }
      }
    }
  } else if (!fleetStatusError && fleetRes.status !== 200) {
    fleetStatusError = extractUpstreamError(fleetRes.data) ?? `HTTP_${fleetRes.status ?? 'UNKNOWN'}`;
  }

  let state = 'unknown';
  let displayName = vehicleName;
  let model = decoded.model;
  if (dataRes.vehicleData) {
    state = asString(dataRes.vehicleData.state) ?? 'online';
    displayName = asString(dataRes.vehicleData.display_name) ?? vehicleName;
    const vs = dataRes.vehicleData.vehicle_state as Record<string, unknown> | undefined;
    if (!firmwareVersion && vs && typeof vs === 'object') {
      firmwareVersion = asString(vs.car_version);
    }
    const vc = dataRes.vehicleData.vehicle_config as Record<string, unknown> | undefined;
    if (vc && typeof vc === 'object') {
      const carType = asString(vc.car_type);
      const trim = asString(vc.trim_badging);
      if (carType) {
        model = trim ? `${decoded.model} (${carType} ${trim})` : `${decoded.model} (${carType})`;
      }
    }
  } else if (dataRes.httpStatus === 408) {
    state = 'asleep_or_offline';
  }

  return {
    vehicleName: displayName,
    model,
    modelYear: decoded.modelYear,
    factory: decoded.factory,
    maskedVin: decoded.maskedVin,
    state,
    firmwareVersion,
    vcpRequired,
    keyPaired,
    fleetStatusHttp: fleetRes.status,
    fleetStatusError,
    vehicleDataHttp: dataRes.httpStatus,
    vehicleDataError: dataRes.error,
    driveState: dataRes.driveState,
    capturedAt: new Date().toISOString()
  };
}

async function signedProxyHeaders(
  key: CryptoKey,
  method: string,
  path: string,
  instance: string,
  body: string,
  authorization: string,
  requestNonce: string
) {
  const timestamp = String(now());
  const material = ['v1', method, path, timestamp, requestNonce, instance, await hash(body), await hash(authorization)].join('\n');
  const signature = url64(await crypto.subtle.sign('HMAC', key, bytes(material)));
  return {
    'X-Flowad-Time': timestamp,
    'X-Flowad-Nonce': requestNonce,
    'X-Flowad-Instance': instance,
    'X-Flowad-Signature': signature,
    ...(authorization ? { Authorization: authorization, 'Content-Type': 'application/json' } : {})
  };
}

const labProxyReplySchema = z.object({
  error: z.string().optional(),
  failureStage: z.string().optional(),
  teslaHttpStatus: z.number().int().optional(),
  signedCommandAttempted: z.boolean().optional(),
  response: z.object({ result: z.boolean() }).optional(),
  vcpDiagnostics: z.object({
    sessionRequests: z.number().int().nonnegative().optional(),
    signedActions: z.number().int().nonnegative().optional(),
    authMethod: z.string().optional(),
    requestFlags: z.number().int().nonnegative().optional(),
    commandBytes: z.number().int().nonnegative().optional(),
    responseBytes: z.number().int().nonnegative().optional(),
    responseFault: z.number().int().optional(),
    operationStatus: z.string().optional(),
    messageFault: z.string().optional(),
    actionStatus: z.string().optional(),
    actionReason: z.string().optional()
  }).optional()
});

async function executeVcpProxyCommand(
  env: Env,
  config: TeslaConfiguration,
  vin: string,
  accessToken: string,
  body: Record<string, unknown>
): Promise<{ httpStatus: number | null; result: boolean | null; reason: string | null; error: string | null; vcpStatus: VcpStatusReport; elapsedMs: number }> {
  const started = Date.now();
  const baseVcp: VcpStatusReport = {
    proxySupport: 'NOT_CONFIGURED',
    proxyBuild: null,
    signedCommandAttempted: false,
    failureStage: 'PROXY',
    error: null,
    operationStatus: null,
    messageFault: null,
    responseFault: null,
    actionStatus: null,
    actionReason: null,
    sessionRequests: null,
    signedActions: null,
    commandBytes: null,
    responseBytes: null
  };

  if (!isProxyConfigured(env, config)) {
    return {
      httpStatus: null,
      result: null,
      reason: 'PROXY_NOT_CONFIGURED',
      error: 'PROXY_NOT_CONFIGURED',
      vcpStatus: { ...baseVcp, error: 'PROXY_NOT_CONFIGURED' },
      elapsedMs: Date.now() - started
    };
  }

  const origin = new URL(config.waypointsProxyOrigin!).origin;
  const key = await crypto.subtle.importKey('raw', from64(env.TESLA_WAYPOINTS_PROXY_AUTH_SECRET!), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const capPath = '/capabilities';
  const capNonce = nonce();

  let capResp;
  try {
    const headers = await signedProxyHeaders(key, 'GET', capPath, '', '', '', capNonce);
    capResp = await httpJson(origin + capPath, teslaRequestHeaders(config, { headers }), config.capabilityTimeoutMs, { maxBytes: 4000 });
  } catch (e) {
    const code = e instanceof Failure ? e.code : 'PROXY_UNAVAILABLE';
    return {
      httpStatus: null,
      result: null,
      reason: code,
      error: code,
      vcpStatus: { ...baseVcp, proxySupport: 'PROXY_UNAVAILABLE', error: code },
      elapsedMs: Date.now() - started
    };
  }

  const capSchema = z.object({
    protocol: z.literal('flowad-waypoints-v1'),
    instance: z.string().regex(opaquePattern),
    build: z.string().max(80),
    sdkCommit: z.string().max(64),
    command: z.string().max(80),
    keyStatus: z.string().max(64),
    environment: z.string().optional(),
    keyFingerprint: z.string().optional(),
    signature: z.string().regex(opaquePattern)
  });

  if (capResp.status !== 200) {
    const code = capResp.status === 401 || capResp.status === 403 ? 'PROXY_AUTH_FAILED' : 'PROXY_UNAVAILABLE';
    return {
      httpStatus: capResp.status,
      result: null,
      reason: code,
      error: code,
      vcpStatus: { ...baseVcp, proxySupport: code, error: code },
      elapsedMs: Date.now() - started
    };
  }
  const parsedCap = capSchema.safeParse(capResp.data);
  if (!parsedCap.success) {
    return {
      httpStatus: capResp.status,
      result: null,
      reason: 'PROXY_CAPABILITY_SCHEMA_INVALID',
      error: 'PROXY_CAPABILITY_SCHEMA_INVALID',
      vcpStatus: { ...baseVcp, proxySupport: 'PROXY_CAPABILITY_SCHEMA_INVALID', error: 'PROXY_CAPABILITY_SCHEMA_INVALID' },
      elapsedMs: Date.now() - started
    };
  }
  const cap = parsedCap.data;
  const proof = [
    cap.environment ? 'capability-v2' : 'capability-v1',
    capNonce,
    cap.instance,
    cap.build,
    cap.sdkCommit,
    cap.command,
    cap.keyStatus,
    ...(cap.environment ? [cap.environment, cap.keyFingerprint ?? ''] : [])
  ].join('\n');
  if (!(await crypto.subtle.verify('HMAC', key, from64(cap.signature), bytes(proof)))) {
    return {
      httpStatus: 403,
      result: null,
      reason: 'PROXY_AUTH_FAILED',
      error: 'PROXY_AUTH_FAILED',
      vcpStatus: { ...baseVcp, proxySupport: 'PROXY_AUTH_FAILED', proxyBuild: cap.build, error: 'PROXY_AUTH_FAILED' },
      elapsedMs: Date.now() - started
    };
  }
  if (cap.keyStatus !== 'READY') {
    return {
      httpStatus: 503,
      result: null,
      reason: cap.keyStatus,
      error: cap.keyStatus,
      vcpStatus: { ...baseVcp, proxySupport: cap.keyStatus, proxyBuild: cap.build, error: cap.keyStatus },
      elapsedMs: Date.now() - started
    };
  }

  const cmdPath = `/api/1/vehicles/${encodeURIComponent(vin)}/command/navigation_waypoints_request`;
  const text = JSON.stringify(body);
  let cmdResp;
  try {
    const headers = await signedProxyHeaders(key, 'POST', cmdPath, cap.instance, text, 'Bearer ' + accessToken, nonce());
    cmdResp = await httpJson(origin + cmdPath, teslaRequestHeaders(config, { method: 'POST', headers, body: text }), config.commandTimeoutMs, { maxBytes: 8000 });
  } catch (e) {
    const code = e instanceof Failure && e.code === 'UPSTREAM_TIMEOUT' ? 'COMMAND_TIMEOUT' : 'COMMAND_RESULT_UNKNOWN';
    return {
      httpStatus: null,
      result: null,
      reason: code,
      error: code,
      vcpStatus: { ...baseVcp, proxySupport: 'SUPPORTED', proxyBuild: cap.build, failureStage: 'TESLA_COMMAND', error: code },
      elapsedMs: Date.now() - started
    };
  }

  const parsedReply = labProxyReplySchema.safeParse(cmdResp.data);
  if (parsedReply.success) {
    const d = parsedReply.data;
    const diag = d.vcpDiagnostics;
    const vcpStatus: VcpStatusReport = {
      proxySupport: 'SUPPORTED',
      proxyBuild: cap.build,
      signedCommandAttempted: !!d.signedCommandAttempted,
      failureStage: d.failureStage ?? null,
      error: d.error ?? null,
      operationStatus: diag?.operationStatus ?? null,
      messageFault: diag?.messageFault ?? null,
      responseFault: diag?.responseFault ?? null,
      actionStatus: diag?.actionStatus ?? null,
      actionReason: diag?.actionReason ?? null,
      sessionRequests: diag?.sessionRequests ?? null,
      signedActions: diag?.signedActions ?? null,
      commandBytes: diag?.commandBytes ?? null,
      responseBytes: diag?.responseBytes ?? null
    };
    return {
      httpStatus: d.teslaHttpStatus ?? cmdResp.status,
      result: d.response?.result ?? (d.error ? false : null),
      reason: diag?.actionReason ?? diag?.messageFault ?? d.error ?? null,
      error: d.error ?? null,
      vcpStatus,
      elapsedMs: Date.now() - started
    };
  }

  const fallbackError = `PROXY_HTTP_${cmdResp.status}`;
  return {
    httpStatus: cmdResp.status,
    result: false,
    reason: fallbackError,
    error: fallbackError,
    vcpStatus: { ...baseVcp, proxySupport: 'SUPPORTED', proxyBuild: cap.build, error: fallbackError },
    elapsedMs: Date.now() - started
  };
}

function sleep(ms: number) {
  return ms > 0 ? new Promise<void>(resolve => setTimeout(resolve, ms)) : Promise.resolve();
}

function requirePlaceIds(ids: string[], count: number) {
  const subset = ids.slice(0, count);
  for (let i = 0; i < subset.length; i++) {
    if (!placeIdPattern.test(subset[i])) {
      throw new Failure(`INVALID_PLACE_ID_STOP_${i + 1}`, 400);
    }
  }
  return subset;
}

export const navMatrix = new Hono<Bindings>();

navMatrix.all('/', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'POST') {
    c.header('Allow', 'GET, POST');
    return c.json({ error: 'METHOD_NOT_ALLOWED' }, 405);
  }
  if (c.req.method === 'POST') {
    const contentType = (c.req.header('Content-Type') ?? '').split(';')[0].toLowerCase();
    if (contentType !== 'application/json' && !/^application\/[\w.+-]+\+json$/.test(contentType)) {
      return c.json({ error: 'UNSUPPORTED_MEDIA_TYPE' }, 415);
    }
  }
  await next();
});

navMatrix.get('/', async c => {
  const ctx = await openLabContext(c, false);
  const config = liveTeslaConfiguration(c.env);
  const proxyConfigured = isProxyConfigured(c.env, config);
  const googlePlacesConfigured = !!c.env.GOOGLE_PLACES_KEY;

  let snapshot: VehicleEnvSnapshot | null = null;
  if (ctx.authenticated && ctx.vehicleSelected && ctx.accessToken) {
    snapshot = await fetchVehicleSnapshot(config, ctx.vin, ctx.vehicleName, ctx.accessToken, ctx.locationGranted);
  }

  return c.json({
    authenticated: ctx.authenticated,
    vehicleSelected: ctx.vehicleSelected,
    commandsGranted: ctx.commandsGranted,
    locationGranted: ctx.locationGranted,
    proxyConfigured,
    googlePlacesConfigured,
    snapshot,
    defaults: {
      stops: DEFAULT_STOPS,
      roadAddress: DEFAULT_ROAD_ADDRESS,
      tripPlanOptions: { destination_start_soe: 85, destination_arrival_soe: 40 },
      c12FieldNumber: 106
    },
    cases: LAB_CASES
  });
});

navMatrix.post('/', async c => {
  const raw = await c.req.json();
  const parsed = postBodySchema.parse(raw);
  const ctx = await openLabContext(c, true);
  const config = liveTeslaConfiguration(c.env);
  const proxyConfigured = isProxyConfigured(c.env, config);

  if (parsed.action === 'snapshot') {
    const snapshot = ctx.authenticated && ctx.vehicleSelected && ctx.accessToken
      ? await fetchVehicleSnapshot(config, ctx.vin, ctx.vehicleName, ctx.accessToken, ctx.locationGranted)
      : null;
    return c.json({
      authenticated: ctx.authenticated,
      vehicleSelected: ctx.vehicleSelected,
      commandsGranted: ctx.commandsGranted,
      locationGranted: ctx.locationGranted,
      proxyConfigured,
      googlePlacesConfigured: !!c.env.GOOGLE_PLACES_KEY,
      snapshot
    });
  }

  if (parsed.action === 'resolve_places') {
    const results = [];
    for (const query of parsed.queries) {
      try {
        const places = await searchTrialPlaces(query, c.env);
        const top = places[0];
        results.push(top
          ? { query, ok: true, placeId: top.id, name: top.name, address: top.address, location: top.location }
          : { query, ok: false, error: 'NO_RESULTS' });
      } catch (e) {
        results.push({ query, ok: false, error: e instanceof Failure ? e.code : 'SEARCH_FAILED' });
      }
    }
    return c.json({ results });
  }

  // action === 'execute'
  if (!ctx.authenticated) throw new Failure('NOT_CONNECTED', 401);
  if (!ctx.vehicleSelected || !ctx.vin) throw new Failure('NO_VEHICLE_SELECTED', 400);
  if (!ctx.commandsGranted) throw new Failure('COMMAND_PERMISSION_REQUIRED', 403);

  const meta = LAB_CASES.find(item => item.id === parsed.caseId)!;
  const [s1, s2, s3] = parsed.stops;
  const roadAddress = parsed.roadAddress ?? DEFAULT_ROAD_ADDRESS;
  const tripOpts = parsed.tripPlanOptions ?? { destination_start_soe: 85, destination_arrival_soe: 40 };
  const c12FieldNumber = parsed.c12FieldNumber ?? 106;
  const waitAfterMs = parsed.waitAfterMs ?? 3000;
  const c02DelayMs = parsed.c02DelayMs ?? 2500;
  const encodedVin = encodeURIComponent(ctx.vin);

  const startedAt = Date.now();
  const beforeRes = await fetchDriveStateOnly(config, ctx.vin, ctx.accessToken, ctx.locationGranted);

  const steps: StepExecutionReport[] = [];
  let requestPayload: unknown = null;
  let httpStatus: number | null = null;
  let teslaResult: boolean | null = null;
  let teslaReason: string | null = null;
  let teslaError: string | null = null;
  let vcpStatus: VcpStatusReport | null = null;
  let endpointUsed: string = meta.endpoint;

  const runRestStep = async (stepNum: number, label: string, commandPath: string, body: Record<string, unknown>) => {
    const path = `/api/1/vehicles/${encodedVin}${commandPath}`;
    const r = await fleetFetch(config, path, ctx.accessToken, 'POST', body, config.commandTimeoutMs);
    const extracted = extractCommandResult(r.data);
    const stepReport: StepExecutionReport = {
      step: stepNum,
      label,
      endpoint: commandPath,
      body,
      httpStatus: r.status,
      result: extracted.result,
      reason: extracted.reason,
      error: r.error ?? extracted.error,
      elapsedMs: r.elapsedMs
    };
    steps.push(stepReport);
    return stepReport;
  };

  switch (parsed.caseId) {
    case 'C01': {
      const body = { lat: s1.lat, lon: s1.lon, order: 0 };
      requestPayload = body;
      const step = await runRestStep(1, '단일 GPS (order:0)', '/command/navigation_gps_request', body);
      httpStatus = step.httpStatus;
      teslaResult = step.result;
      teslaReason = step.reason;
      teslaError = step.error;
      break;
    }
    case 'C02': {
      const b1 = { lat: s3.lat, lon: s3.lon, order: 0 };
      const b2 = { lat: s1.lat, lon: s1.lon, order: 2 };
      const b3 = { lat: s2.lat, lon: s2.lon, order: 2 };
      requestPayload = { sequence: [b1, b2, b3], delayMs: c02DelayMs };
      const step1 = await runRestStep(1, '최종 목적지 (order:0)', '/command/navigation_gps_request', b1);
      await sleep(c02DelayMs);
      const step2 = await runRestStep(2, '경유1 추가 (order:2)', '/command/navigation_gps_request', b2);
      await sleep(c02DelayMs);
      const step3 = await runRestStep(3, '경유2 추가 (order:2)', '/command/navigation_gps_request', b3);
      httpStatus = step3.httpStatus ?? step2.httpStatus ?? step1.httpStatus;
      teslaResult = [step1, step2, step3].every(st => st.result === true);
      teslaReason = [step1, step2, step3].map(st => `#${st.step}:${st.httpStatus ?? 'ERR'}${st.reason ? `(${st.reason})` : ''}`).join(' / ');
      teslaError = step3.error ?? step2.error ?? step1.error;
      break;
    }
    case 'C03': {
      const body = {
        type: 'share_ext_content_raw',
        value: { 'android.intent.extra.TEXT': roadAddress },
        locale: 'ko-KR',
        timestamp_ms: String(Date.now())
      };
      requestPayload = body;
      const step = await runRestStep(1, '도로명 주소 Share', '/command/navigation_request', body);
      httpStatus = step.httpStatus;
      teslaResult = step.result;
      teslaReason = step.reason;
      teslaError = step.error;
      break;
    }
    case 'C04': {
      const url = `https://www.google.com/maps/dir/${s1.lat},${s1.lon}/${s2.lat},${s2.lon}/${s3.lat},${s3.lon}`;
      const body = {
        type: 'share_ext_content_raw',
        value: { 'android.intent.extra.TEXT': url },
        locale: 'ko-KR',
        timestamp_ms: String(Date.now())
      };
      requestPayload = body;
      const step = await runRestStep(1, 'Google Maps /dir URL', '/command/navigation_request', body);
      httpStatus = step.httpStatus;
      teslaResult = step.result;
      teslaReason = step.reason;
      teslaError = step.error;
      break;
    }
    case 'C05': {
      const url = `https://maps.google.com/?saddr=${s1.lat},${s1.lon}&daddr=${s2.lat},${s2.lon}+to:${s3.lat},${s3.lon}`;
      const body = {
        type: 'share_ext_content_raw',
        value: { 'android.intent.extra.TEXT': url },
        locale: 'ko-KR',
        timestamp_ms: String(Date.now())
      };
      requestPayload = body;
      const step = await runRestStep(1, 'Google Maps daddr+to URL', '/command/navigation_request', body);
      httpStatus = step.httpStatus;
      teslaResult = step.result;
      teslaReason = step.reason;
      teslaError = step.error;
      break;
    }
    case 'C06': {
      const [id1, id2, id3] = requirePlaceIds([s1.placeId, s2.placeId, s3.placeId], 3);
      const body = { waypoints: `refId:${id1},refId:${id2},refId:${id3}` };
      requestPayload = body;
      const step = await runRestStep(1, 'REST Waypoints (비서명)', '/command/navigation_waypoints_request', body);
      httpStatus = step.httpStatus;
      teslaResult = step.result;
      teslaReason = step.reason;
      teslaError = step.error;
      break;
    }
    case 'C07': {
      const [id1] = requirePlaceIds([s1.placeId], 1);
      const body = { waypoints: `refId:${id1}` };
      requestPayload = body;
      const r = await executeVcpProxyCommand(c.env, config, ctx.vin, ctx.accessToken, body);
      httpStatus = r.httpStatus;
      teslaResult = r.result;
      teslaReason = r.reason;
      teslaError = r.error;
      vcpStatus = r.vcpStatus;
      steps.push({ step: 1, label: 'VCP 90 단일 PlaceID', endpoint: meta.endpoint, body, httpStatus: r.httpStatus, result: r.result, reason: r.reason, error: r.error, elapsedMs: r.elapsedMs });
      break;
    }
    case 'C08': {
      const [id1, id2, id3] = requirePlaceIds([s1.placeId, s2.placeId, s3.placeId], 3);
      const body = { waypoints: `refId:${id1},refId:${id2},refId:${id3}` };
      requestPayload = body;
      const r = await executeVcpProxyCommand(c.env, config, ctx.vin, ctx.accessToken, body);
      httpStatus = r.httpStatus;
      teslaResult = r.result;
      teslaReason = r.reason;
      teslaError = r.error;
      vcpStatus = r.vcpStatus;
      steps.push({ step: 1, label: 'VCP 90 다중 PlaceID', endpoint: meta.endpoint, body, httpStatus: r.httpStatus, result: r.result, reason: r.reason, error: r.error, elapsedMs: r.elapsedMs });
      break;
    }
    case 'C09': {
      const [id1, id2, id3] = requirePlaceIds([s1.placeId, s2.placeId, s3.placeId], 3);
      const body = {
        waypoints: `refId:${id1},refId:${id2},refId:${id3}`,
        trip_plan_options: tripOpts
      };
      requestPayload = body;
      const r = await executeVcpProxyCommand(c.env, config, ctx.vin, ctx.accessToken, body);
      httpStatus = r.httpStatus;
      teslaResult = r.result;
      teslaReason = r.reason;
      teslaError = r.error;
      vcpStatus = r.vcpStatus;
      steps.push({ step: 1, label: 'VCP 90 다중 + TripPlanOptions', endpoint: meta.endpoint, body, httpStatus: r.httpStatus, result: r.result, reason: r.reason, error: r.error, elapsedMs: r.elapsedMs });
      break;
    }
    case 'C10': {
      const body = {
        waypoints: `refId:${s1.lat},${s1.lon},refId:${s2.lat},${s2.lon},refId:${s3.lat},${s3.lon}`,
        format: 'RAW_WAYPOINTS'
      };
      requestPayload = body;
      const r = await executeVcpProxyCommand(c.env, config, ctx.vin, ctx.accessToken, body);
      httpStatus = r.httpStatus;
      teslaResult = r.result;
      teslaReason = r.reason;
      teslaError = r.error;
      vcpStatus = r.vcpStatus;
      steps.push({ step: 1, label: 'VCP 90 좌표형 refId', endpoint: meta.endpoint, body, httpStatus: r.httpStatus, result: r.result, reason: r.reason, error: r.error, elapsedMs: r.elapsedMs });
      break;
    }
    case 'C11': {
      const body = {
        waypoints: `${s1.lat},${s1.lon};${s2.lat},${s2.lon};${s3.lat},${s3.lon}`,
        format: 'RAW_COORDINATES'
      };
      requestPayload = body;
      const r = await executeVcpProxyCommand(c.env, config, ctx.vin, ctx.accessToken, body);
      httpStatus = r.httpStatus;
      teslaResult = r.result;
      teslaReason = r.reason;
      teslaError = r.error;
      vcpStatus = r.vcpStatus;
      steps.push({ step: 1, label: 'VCP 90 RAW 좌표열 (;)', endpoint: meta.endpoint, body, httpStatus: r.httpStatus, result: r.result, reason: r.reason, error: r.error, elapsedMs: r.elapsedMs });
      break;
    }
    case 'C12': {
      endpointUsed = `signed_command (field ${c12FieldNumber})`;
      const body = {
        waypoints: `${s1.lat},${s1.lon}`,
        format: 'VCP_GPS_EXT',
        gps_extension: {
          field_number: c12FieldNumber,
          lat: s1.lat,
          lon: s1.lon,
          order: 0
        }
      };
      requestPayload = body;
      const r = await executeVcpProxyCommand(c.env, config, ctx.vin, ctx.accessToken, body);
      httpStatus = r.httpStatus;
      teslaResult = r.result;
      teslaReason = r.reason;
      teslaError = r.error;
      vcpStatus = r.vcpStatus;
      steps.push({ step: 1, label: `VCP 확장 필드 ${c12FieldNumber}`, endpoint: endpointUsed, body, httpStatus: r.httpStatus, result: r.result, reason: r.reason, error: r.error, elapsedMs: r.elapsedMs });
      break;
    }
  }

  // Wait 3 seconds (default) after command dispatch, then re-read drive_state
  await sleep(waitAfterMs);
  const afterRes = await fetchDriveStateOnly(config, ctx.vin, ctx.accessToken, ctx.locationGranted);
  const routeDetection = detectRouteChange(beforeRes.driveState, afterRes.driveState, parsed.stops, afterRes.error);

  return c.json({
    caseId: meta.id,
    title: meta.title,
    transport: meta.transport,
    endpoint: endpointUsed,
    requestPayload,
    httpStatus,
    teslaResponse: {
      result: teslaResult,
      reason: teslaReason,
      error: teslaError
    },
    vcpStatus,
    steps,
    routeDetection,
    elapsedMs: Date.now() - startedAt,
    executedAt: new Date().toISOString()
  });
});
