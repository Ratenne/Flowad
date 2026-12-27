import type { Env, RelayLastResult } from './types';
import { Sessions } from './repository';
import { TeslaClient } from './tesla-client';
import { commandAcceptance } from './tesla-navigation';
import {
  getActiveRelayByVin,
  updateActiveRelayProgress,
  updateActiveRelayStreak
} from './relay-store';
import { distance } from './utils';

export interface TelemetryPosition {
  lat: number;
  lon: number;
  accuracyMeters?: number | null;
  timestampMs: number;
}

export interface RelayEvaluationResult {
  action: 'IGNORED' | 'WAITING' | 'ADVANCED' | 'COMPLETED';
  reason?: string;
  distanceMeters?: number;
  arrivalStreak?: number;
  order?: number;
  method?: 'C03_ADDRESS' | 'C01_GPS';
  nextOrder?: number | null;
}

const MAX_ACCURACY_METERS = 20;
const MAX_PACKET_AGE_MS = 60_000;
const ARRIVAL_RADIUS_METERS = 250;
const REQUIRED_STREAK = 2;

export async function evaluateRelayPosition(
  env: Env,
  vin: string,
  reading: TelemetryPosition
): Promise<RelayEvaluationResult> {
  const active = await getActiveRelayByVin(env, vin);
  if (!active || !active.autoRelayEnabled) {
    return { action: 'IGNORED', reason: 'NO_ACTIVE_AUTO_RELAY' };
  }
  if (typeof reading.accuracyMeters === 'number' && (!Number.isFinite(reading.accuracyMeters) || reading.accuracyMeters > MAX_ACCURACY_METERS)) {
    return { action: 'IGNORED', reason: 'ACCURACY_TOO_LOW' };
  }
  if (!Number.isFinite(reading.timestampMs) || Date.now() - reading.timestampMs > MAX_PACKET_AGE_MS) {
    return { action: 'IGNORED', reason: 'STALE_PACKET' };
  }

  const currentStop = active.stops.find(s => s.order === active.currentOrder);
  if (!currentStop) {
    return { action: 'IGNORED', reason: 'NO_CURRENT_STOP' };
  }

  const distanceMeters = distance(reading.lat, reading.lon, currentStop.latitude, currentStop.longitude) * 1000;
  if (distanceMeters > ARRIVAL_RADIUS_METERS) {
    if (active.arrivalStreak !== 0) {
      await updateActiveRelayStreak(env, vin, 0);
    }
    return { action: 'WAITING', distanceMeters: Math.round(distanceMeters), arrivalStreak: 0 };
  }

  const nextStreak = active.arrivalStreak + 1;
  if (nextStreak < REQUIRED_STREAK) {
    await updateActiveRelayStreak(env, vin, nextStreak);
    return { action: 'WAITING', distanceMeters: Math.round(distanceMeters), arrivalStreak: nextStreak };
  }

  const nextStop = active.stops.find(s => s.order > active.currentOrder);
  const completedOrders = active.completedOrders.includes(active.currentOrder)
    ? active.completedOrders
    : [...active.completedOrders, active.currentOrder];

  if (!nextStop) {
    await updateActiveRelayProgress(env, vin, {
      currentOrder: active.currentOrder,
      sentOrders: active.sentOrders,
      completedOrders,
      lastResult: active.lastResult,
      arrivalStreak: 0,
      status: 'COMPLETED'
    });
    if (env.TELEMETRY_HOSTNAME?.trim()) {
      try {
        const lease = await new Sessions(env).openByKey(active.sessionKey);
        try {
          await new TeslaClient(env, lease).deleteFleetTelemetry(vin).catch(() => null);
        } finally {
          await lease.save(true);
        }
      } catch {
        // Best-effort telemetry cleanup; never fail completion.
      }
    }
    return { action: 'COMPLETED', distanceMeters: Math.round(distanceMeters), arrivalStreak: 0 };
  }

  if (active.sentOrders.includes(nextStop.order)) {
    return { action: 'IGNORED', reason: 'ALREADY_SENT', order: nextStop.order };
  }

  const lease = await new Sessions(env).openByKey(active.sessionKey);
  try {
    const client = new TeslaClient(env, lease);
    await client.access();
    if (!lease.data.commands) {
      return { action: 'IGNORED', reason: 'COMMAND_PERMISSION_REQUIRED', distanceMeters: Math.round(distanceMeters) };
    }

    let method: 'C03_ADDRESS' | 'C01_GPS' = 'C01_GPS';
    let sent = false;
    if (nextStop.roadAddress) {
      try {
        const shareRes = await client.sendShareAddress(vin, nextStop.roadAddress, 'ko-KR');
        if (commandAcceptance(shareRes) === 'ACCEPTED') {
          method = 'C03_ADDRESS';
          sent = true;
        }
      } catch {
        // Fall back to C01 GPS when C03 share address fails.
      }
    }
    if (!sent) {
      const gpsRes = await client.sendGpsDestination(vin, nextStop.latitude, nextStop.longitude, 0);
      if (commandAcceptance(gpsRes) !== 'ACCEPTED') {
        return { action: 'IGNORED', reason: 'COMMAND_REJECTED', distanceMeters: Math.round(distanceMeters) };
      }
      method = 'C01_GPS';
    }

    const sentOrders = active.sentOrders.includes(nextStop.order)
      ? active.sentOrders
      : [...active.sentOrders, nextStop.order];
    const lastResult: RelayLastResult = {
      order: nextStop.order,
      method,
      routeVerified: method === 'C03_ADDRESS'
    };
    const followingOrder = active.stops.find(s => s.order > nextStop.order)?.order ?? null;

    await updateActiveRelayProgress(env, vin, {
      currentOrder: nextStop.order,
      sentOrders,
      completedOrders,
      lastResult,
      arrivalStreak: 0,
      status: 'ACTIVE'
    });

    const p = lease.data.plan;
    if (p && p.id === active.planId && p.mode === 'MULTI_STOP' && p.multi?.relay) {
      p.multi.relay.currentOrder = nextStop.order;
      p.multi.relay.sentOrders = sentOrders;
      p.multi.relay.completedOrders = completedOrders;
      p.multi.relay.lastResult = lastResult;
      p.attempted = nextStop.order;
      p.multi.attemptedCommands++;
      p.multi.acceptedCommands++;
    }

    return {
      action: 'ADVANCED',
      distanceMeters: Math.round(distanceMeters),
      arrivalStreak: 0,
      order: nextStop.order,
      method,
      nextOrder: followingOrder
    };
  } finally {
    await lease.save(true);
  }
}
