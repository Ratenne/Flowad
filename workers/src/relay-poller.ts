import type { Env } from './types';
import { Sessions } from './repository';
import { TeslaClient } from './tesla-client';
import { evaluateRelayPosition, type RelayEvaluationResult } from './relay-engine';
import {
  listDueActiveRelays,
  setActiveRelayAuto,
  updateRelayPollSchedule,
  type ActiveRelayRecord
} from './relay-store';
import { distance } from './utils';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_ERRORS = 10;
const FAR_INTERVAL_MS = 180_000; // 3 min (> 10km)
const MID_INTERVAL_MS = 60_000;  // 1 min (2~10km)
const NEAR_RETRY_MS = 25_000;    // 25s (<= 2km)
const ERROR_BACKOFF_MS = 180_000; // 3 min on sleep/network/unavailable error
const MILES_TO_KM = 1.60934;

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function resolveUpdatedAtMs(updatedAt: number): number {
  return updatedAt < 1e12 ? updatedAt * 1000 : updatedAt;
}

async function pollRelayOnce(
  env: Env,
  relay: ActiveRelayRecord,
  currentNowMs: number
): Promise<{ result: RelayEvaluationResult; remainingKm: number }> {
  const lease = await new Sessions(env).openByKey(relay.sessionKey);
  let ds;
  try {
    const client = new TeslaClient(env, lease);
    ds = await client.getDriveState(relay.vin);
  } finally {
    // Always release the session lease before evaluateRelayPosition opens it to send.
    await lease.save(true);
  }

  const useNative =
    ds.nativeLocationSupported === 1 &&
    ds.nativeType === 'wgs' &&
    ds.nativeLatitude !== null &&
    ds.nativeLongitude !== null;

  const lat = useNative ? ds.nativeLatitude : ds.latitude;
  const lon = useNative ? ds.nativeLongitude : ds.longitude;
  if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error('LOCATION_UNAVAILABLE');
  }

  const timestampMs =
    typeof ds.gpsAsOf === 'number' && Number.isFinite(ds.gpsAsOf) && ds.gpsAsOf > 0
      ? ds.gpsAsOf * 1000
      : currentNowMs;

  const currentStop = relay.stops.find(s => s.order === relay.currentOrder);
  const remainingKm =
    typeof ds.activeRouteMilesToArrival === 'number' &&
    Number.isFinite(ds.activeRouteMilesToArrival) &&
    ds.activeRouteMilesToArrival >= 0
      ? ds.activeRouteMilesToArrival * MILES_TO_KM
      : currentStop
        ? distance(lat, lon, currentStop.latitude, currentStop.longitude)
        : Number.POSITIVE_INFINITY;

  const result = await evaluateRelayPosition(env, relay.vin, {
    lat,
    lon,
    accuracyMeters: null,
    timestampMs
  });
  return { result, remainingKm };
}

export async function runScheduledRelayPoller(
  env: Env,
  nowMs = Date.now(),
  options?: { sleep?: (ms: number) => Promise<void> }
): Promise<{ skipped?: boolean; processed: number }> {
  // Option B (Tesla Fleet Telemetry push) takes priority when configured.
  if (env.TELEMETRY_HOSTNAME?.trim()) {
    return { skipped: true, processed: 0 };
  }

  const due = await listDueActiveRelays(env.DB, nowMs, 10);
  if (!due.length) {
    return { processed: 0 };
  }

  const sleep = options?.sleep ?? defaultSleep;
  let processed = 0;

  for (const relay of due) {
    processed++;
    const updatedAtMs = resolveUpdatedAtMs(relay.updatedAt);
    if (nowMs - updatedAtMs > SIX_HOURS_MS) {
      await setActiveRelayAuto(env, relay.vin, false);
      continue;
    }
    const priorErrors = relay.consecutiveErrors ?? 0;
    if (priorErrors >= MAX_CONSECUTIVE_ERRORS) {
      await setActiveRelayAuto(env, relay.vin, false);
      continue;
    }

    let firstPoll: { result: RelayEvaluationResult; remainingKm: number };
    try {
      firstPoll = await pollRelayOnce(env, relay, nowMs);
    } catch {
      await updateRelayPollSchedule(env.DB, relay.vin, nowMs + ERROR_BACKOFF_MS, priorErrors + 1);
      continue;
    }

    if (firstPoll.result.action === 'COMPLETED') {
      continue;
    }
    if (firstPoll.result.action === 'ADVANCED') {
      await updateRelayPollSchedule(env.DB, relay.vin, nowMs + MID_INTERVAL_MS, 0);
      continue;
    }

    if (firstPoll.remainingKm > 10) {
      await updateRelayPollSchedule(env.DB, relay.vin, nowMs + FAR_INTERVAL_MS, 0);
    } else if (firstPoll.remainingKm > 2) {
      await updateRelayPollSchedule(env.DB, relay.vin, nowMs + MID_INTERVAL_MS, 0);
    } else {
      await sleep(NEAR_RETRY_MS);
      let secondPoll: { result: RelayEvaluationResult; remainingKm: number };
      try {
        secondPoll = await pollRelayOnce(env, relay, nowMs + NEAR_RETRY_MS);
      } catch {
        await updateRelayPollSchedule(
          env.DB,
          relay.vin,
          nowMs + NEAR_RETRY_MS + ERROR_BACKOFF_MS,
          priorErrors + 1
        );
        continue;
      }
      if (secondPoll.result.action === 'COMPLETED') {
        continue;
      }
      if (secondPoll.result.action === 'ADVANCED') {
        await updateRelayPollSchedule(env.DB, relay.vin, Date.now() + MID_INTERVAL_MS, 0);
      } else {
        await updateRelayPollSchedule(env.DB, relay.vin, Date.now() + NEAR_RETRY_MS, 0);
      }
    }
  }

  return { processed };
}
