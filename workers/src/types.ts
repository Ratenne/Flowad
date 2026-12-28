import type {SimulatorRun} from './tesla-simulator';

export interface Env {
  ASSETS?: Fetcher;
  SAFE_UPSTREAM_DIAGNOSTICS?: string;
  FREE_PLAN_MODE?: string;
  DB: D1Database;
  TOKEN_ENCRYPTION_KEY: string;
  NAVIGATION_TICKET_SECRET: string;
  TESLA_SIMULATOR_DB?: D1Database;
  TESLA_SIMULATOR_ENABLED?: string;
  TESLA_SIMULATOR_GATEWAY_ORIGIN?:string;
  TESLA_SIMULATOR_GATEWAY_SECRET?:string;
  TESLA_SIMULATOR_FLEET_ORIGIN?: string;
  TESLA_SIMULATOR_PROXY_ORIGIN?: string;
  TESLA_SIMULATOR_REFERENCE_ORIGIN?: string;
  TESLA_SIMULATOR_PYTHON_ORIGIN?: string;
  TESLA_SIMULATOR_ALLOWED_ORIGINS?: string;
  TESLA_SIMULATOR_PROXY_SECRET?: string;
  TESLA_SIMULATOR_PUBLIC_KEY_SHA256?: string;
  TESLA_SIMULATOR_FLEET_SECRET?: string;
  TESLA_SIMULATOR_ACCESS_CODE?: string;
  TESLA_SIMULATOR_ENCRYPTION_KEY?: string;
  TESLA_CLIENT_ID?: string;
  TESLA_CLIENT_SECRET?: string;
  TESLA_REDIRECT_URI?: string;
  TESLA_COMMAND_PROXY_URL?: string;
  TESLA_WAYPOINTS_PROXY_URL?: string;
  TESLA_WAYPOINTS_EXTENDED_ENABLED?:string;
  TESLA_WAYPOINTS_REFERENCE_URL?:string;
  TESLA_WAYPOINTS_PYTHON_URL?:string;
  TESLA_WAYPOINTS_PROXY_ENABLED?: string;
  TESLA_WAYPOINTS_PROXY_AUTH_SECRET?: string;
  TESLA_MULTI_STOP_MODE?: string; // absent/off, dry-run, enabled (explicit consent still required)
  TESLA_MULTI_STOP_SEND_ENABLED?: string;
  TESLA_GPS_TRIAL_ENABLED?: string;
  TESLA_WAYPOINTS_TRIAL_ENABLED?: string;
  TESLA_WAYPOINTS_TRIAL_ACCESS_CODE?: string;
  GOOGLE_PLACES_KEY?: string;
  GOOGLE_PLACE_MAPPING_ENABLED?: string;
  GOOGLE_PLACES_SEARCH_DAILY_LIMIT?: string;
  GOOGLE_PLACES_DETAILS_DAILY_LIMIT?: string;
  ROAD_ROUTING_URL?: string;
  ROAD_KEEPALIVE_ENABLED?: string;
  ROAD_KEEPALIVE_MODE?: string;
  ROAD_KEEPALIVE_INTERVAL_MINUTES?: string;
  ROAD_KEEPALIVE_EXPERIMENT_DAYS?: string;
  ROAD_KEEPALIVE_START_AT?: string;
  ROAD_KEEPALIVE_REVIEW?: string;
  // Optional experiment only. No production config enables this adapter.
  OSRM_BATCH_URL?: string;
  OSRM_BATCH_TOKEN?: string;
  JUSO_MAP_API_KEY?: string;
  KAKAO_REST_API_KEY?: string;
  NAVER_MAP_KEY_ID?: string;
  NAVER_MAP_KEY_PARAMETER?: string;
  NAVER_MAP_GEOCODING_ENABLED?: string;
  TELEMETRY_WEBHOOK_SECRET?: string;
  TELEMETRY_HOSTNAME?: string;
  TELEMETRY_PORT?: string;
  TELEMETRY_CA_CERT?: string;
  ALLOWED_ORIGINS: string;
  FRONTEND_URL: string;
  API_PREFIX?: string;
}
export type Bindings = { Bindings: Env };
export interface Coordinate { latitude: number; longitude: number }
export interface GooglePlaceReference {
 id:string;source:'GOOGLE_PLACES';verifiedAt:string;identityConfirmed:true;
 location:Coordinate;matchedPoint:Coordinate&{name:string};
 verificationMethod?:'MANUAL_REVIEW'|'TEXT_QUERY_UNIQUE_LOCATION';nameVerified?:boolean;
}
export interface Point extends Coordinate {
  googlePlace?:GooglePlaceReference;
  googlePlaceMappingIssue?:'GOOGLE_PLACE_IDENTITY_UNVERIFIED';
  poiId?:string;region?:string;poiLocation?:Coordinate;
  order: number; type: string; name: string; source: string;
  verification: string; originalSnapDistanceMeters: number | null;
  roadAddress?: string;
  addressSource?: 'JUSO_MAP' | 'JUSO_SNAPPED' | 'KAKAO_LOCAL' | 'SEARCH' | 'USER_SELECTED' | 'NONE';
}
export interface Leg { fromOrder: number; toOrder: number; distanceKm: number; durationSeconds: number; geometry: Coordinate[] | null }
export interface Route {
  points: Point[]; legs: Leg[]; distanceKm: number; drivingSeconds: number; stopSeconds: number;
  totalSeconds: number; status: string; provider: string; generatedAt: string;
  geometryStatus: string; terrainStatus: string; warnings: string[];
}
export interface Stop extends Coordinate {
  order: number; kind: string; name: string; navigationText: string;
  googlePlace?:GooglePlaceReference;googlePlaceMappingIssue?:'GOOGLE_PLACE_IDENTITY_UNVERIFIED';
  roadAddress?:string|null; addressSource?:'JUSO_MAP'|'JUSO_SNAPPED'|'KAKAO_LOCAL'|'SEARCH'|'USER_SELECTED'|'NONE'; plannedMethod?:'C03_ADDRESS'|'C01_GPS';
}
export interface RelayLastResult {
  order: number;
  method: 'C03_ADDRESS' | 'C01_GPS';
  routeVerified: boolean;
  warningCode?: string;
}
export interface RelayState {
  currentOrder: number;
  sentOrders: number[];
  completedOrders: number[];
  lastResult?: RelayLastResult;
}
export const destinationBaselineMs=30_000;
export interface ActiveDestinationObservation {vehicle:string;observedAt:number;destination:Coordinate}
export type GpsTrialReport='GUIDANCE_STARTED'|'STOP_ADDED'|'DESTINATION_REPLACED'|'PLACE_ONLY'|'ARROW_REQUIRED'|'NO_CHANGE'|'ERROR';
export interface GpsTrialEntry {
  visitOrder:number; gpsOrder:0|1|2; command:'navigation_gps_request'; sentAt:number;
  httpStatus:number|null; result:boolean|null; reason:string|null; elapsedMs:number|null;
  acceptance:'ACCEPTED'|'REJECTED'|'UNKNOWN'; error?:string;
  activeDestination:'NOT_CHECKED'|'CONFIRMED'|'UNCONFIRMED';
  report?:GpsTrialReport; reportedAt?:number;
}
export type TrialRoadIssue='ROAD_ACCESS_NO_SEGMENT'|'ROAD_ACCESS_SNAP_TOO_FAR'|'ROAD_ACCESS_CONNECTION_UNCONFIRMED'|
 'OSRM_NEAREST_UNSUPPORTED'|'OSRM_ROUTE_UNSUPPORTED'|'ROAD_ACCESS_UNAVAILABLE'|'OSRM_INVALID_ROAD_RESPONSE'|
 'ROAD_PROVIDER_RATE_LIMIT'|'ROAD_ROUTE_REQUIRED';
export interface TrialPlaceEvidence {
  id:string; location:Coordinate; expires:number;
  access?:{location:Coordinate; meters:number; method?:'NEAREST'|'ROUTE'};
  roadIssue?:TrialRoadIssue; nearestUnsupported?:boolean;
}
export interface TrialPlace extends TrialPlaceEvidence {
  name:string; address:string; types:string[];
}
export interface WaypointsCommandDiagnostics {
  httpStatus:number|null; result:boolean|null; reason:string|null; elapsedMs:number|null;
  vcpDiagnostics?:import('./tesla-waypoints-proxy').VCPDiagnostics;
  signedCommandAttempted?:boolean; failureStage?:string;
}
export interface WaypointsTrial {
  placeIds:string[]; input?:import('./waypoints-formats').WaypointPoint[]; implementation?:import('./waypoints-formats').WaypointImplementation; pythonProfile?:import('./waypoints-formats').PythonProfile; vehicleName:string; dryRunApproval?:string; placeEvidenceHash?:string;
  diagnostics?:WaypointsCommandDiagnostics;
  proxyState?:import('./tesla-waypoints-proxy').ProxyState;
  observation?:import('./tesla-waypoints-trial').TrialObservation;
}
export interface Plan {
  mode?: 'MULTI_STOP'|'GPS_TRIAL'|'WAYPOINTS_TRIAL'|'WAYPOINTS';
  waypointsTrial?:WaypointsTrial;
  gpsTrial?: {
    courseId:string; courseName:string; vehicleName:string;
    phase:'READY'|'REVIEW'|'STOPPED'|'COMPLETED'; entries:GpsTrialEntry[];
  };
  multi?: {
    strategy: 'KR_RELAY' | 'WAYPOINTS' | 'GPS_ORDERED'; ticket: string; itineraryHash: string;
    dryRunValidated: boolean; attemptedCommands: number; acceptedCommands: number;
    mappingResults?:Array<{order:number;name:string;status:string;reason?:string;cached?:boolean;searchCalls:number;detailsCalls:number}>;
    totalCommands: number | null;
    proxyState?:import('./tesla-waypoints-proxy').ProxyState;
    diagnostics?:WaypointsCommandDiagnostics;
    relay?: RelayState;
  };
  roadVerified?: boolean;
  destinationBeforeSend?: 'MATCHED'|'DIFFERENT';
  acceptedAt?: number;
  confirmationSource?: 'VEHICLE_DATA'|'USER_REPORTED';
  id: string; vehicle: string; expires: number; stops: Stop[]; attempted: number;
  status: 'NOT_SENT' | 'SENDING' | 'API_ACCEPTED' | 'API_FAILED';
  vehicleStatus: 'VEHICLE_NOT_CONFIRMED' | 'VEHICLE_CONFIRMED'; pending: boolean; error?: string;
}
export interface Session {
  csrf: string; tokens?: { access: string; refresh: string; expires: number; refreshAttemptAt?: number; refreshRetryAt?: number };
  state?: string; requestedLocation?: boolean; requestedCommands?: boolean;
  locationGranted?: boolean; commands?: boolean; returnTo?: string;
  work?: { selectionToken:string; name:string; intent:'details'|'transfer'; km:number; minutes:number; expiresAt:number; ready:boolean };
  vehicles: Record<string, string>; vehicleNames?:Record<string,string>; selected?: string; lastVehicle?: string; plan?: Plan;
  activeDestination?: ActiveDestinationObservation;
  trialPlaces?:TrialPlaceEvidence[];
  simulatorRuns?:SimulatorRun[];
  simulatorResetAt?:number;
}
