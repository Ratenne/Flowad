import type { Env, RelayLastResult, Stop } from './types';
import { now } from './utils';

export type ActiveRelayStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';

export interface ActiveRelayRecord {
  vin: string;
  sessionKey: string;
  planId: string;
  courseName: string;
  stops: Stop[];
  currentOrder: number;
  sentOrders: number[];
  completedOrders: number[];
  autoRelayEnabled: boolean;
  status: ActiveRelayStatus;
  lastResult: RelayLastResult | null;
  arrivalStreak: number;
  nextPollAt?: number;
  consecutiveErrors?: number;
  updatedAt: number;
}

type ActiveRelayRow = {
  vin: string;
  session_key: string;
  plan_id: string;
  course_name: string;
  stops_json: string;
  current_order: number;
  sent_orders_json: string;
  completed_orders_json: string;
  auto_relay_enabled: number;
  status: string;
  last_result_json: string | null;
  arrival_streak: number;
  next_poll_at: number;
  consecutive_errors: number;
  updated_at: number;
};

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function rowToRecord(row: ActiveRelayRow): ActiveRelayRecord {
  const status: ActiveRelayStatus =
    row.status === 'COMPLETED' || row.status === 'CANCELLED' ? row.status : 'ACTIVE';
  return {
    vin: row.vin,
    sessionKey: row.session_key,
    planId: row.plan_id,
    courseName: row.course_name,
    stops: parseJson<Stop[]>(row.stops_json, []),
    currentOrder: row.current_order,
    sentOrders: parseJson<number[]>(row.sent_orders_json, []),
    completedOrders: parseJson<number[]>(row.completed_orders_json, []),
    autoRelayEnabled: row.auto_relay_enabled === 1,
    status,
    lastResult: parseJson<RelayLastResult | null>(row.last_result_json, null),
    arrivalStreak: row.arrival_streak,
    nextPollAt: row.next_poll_at ?? 0,
    consecutiveErrors: row.consecutive_errors ?? 0,
    updatedAt: row.updated_at
  };
}

export async function upsertActiveRelay(env: Env, record: ActiveRelayRecord): Promise<void> {
  const updatedAt = record.updatedAt || now();
  await env.DB.prepare(
    `INSERT INTO active_relays (
      vin, session_key, plan_id, course_name, stops_json,
      current_order, sent_orders_json, completed_orders_json,
      auto_relay_enabled, status, last_result_json, arrival_streak,
      next_poll_at, consecutive_errors, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(vin) DO UPDATE SET
      session_key = excluded.session_key,
      plan_id = excluded.plan_id,
      course_name = excluded.course_name,
      stops_json = excluded.stops_json,
      current_order = excluded.current_order,
      sent_orders_json = excluded.sent_orders_json,
      completed_orders_json = excluded.completed_orders_json,
      auto_relay_enabled = excluded.auto_relay_enabled,
      status = excluded.status,
      last_result_json = excluded.last_result_json,
      arrival_streak = excluded.arrival_streak,
      next_poll_at = excluded.next_poll_at,
      consecutive_errors = excluded.consecutive_errors,
      updated_at = excluded.updated_at`
  )
    .bind(
      record.vin,
      record.sessionKey,
      record.planId,
      record.courseName,
      JSON.stringify(record.stops),
      record.currentOrder,
      JSON.stringify(record.sentOrders),
      JSON.stringify(record.completedOrders),
      record.autoRelayEnabled ? 1 : 0,
      record.status,
      record.lastResult ? JSON.stringify(record.lastResult) : null,
      record.arrivalStreak,
      record.nextPollAt ?? 0,
      record.consecutiveErrors ?? 0,
      updatedAt
    )
    .run();
}

export async function getActiveRelayByVin(env: Env, vin: string): Promise<ActiveRelayRecord | null> {
  const row = await env.DB.prepare(
    `SELECT vin, session_key, plan_id, course_name, stops_json,
            current_order, sent_orders_json, completed_orders_json,
            auto_relay_enabled, status, last_result_json, arrival_streak,
            next_poll_at, consecutive_errors, updated_at
     FROM active_relays
     WHERE vin = ? AND status = 'ACTIVE'`
  )
    .bind(vin)
    .first<ActiveRelayRow>();
  return row ? rowToRecord(row) : null;
}

export async function listDueActiveRelays(db: D1Database, nowMs: number, limit = 10): Promise<ActiveRelayRecord[]> {
  const rows = await db.prepare(
    `SELECT vin, session_key, plan_id, course_name, stops_json,
            current_order, sent_orders_json, completed_orders_json,
            auto_relay_enabled, status, last_result_json, arrival_streak,
            next_poll_at, consecutive_errors, updated_at
     FROM active_relays
     WHERE status = 'ACTIVE' AND auto_relay_enabled = 1 AND next_poll_at <= ?
     ORDER BY next_poll_at ASC
     LIMIT ?`
  )
    .bind(nowMs, limit)
    .all<ActiveRelayRow>();
  return (rows.results ?? []).map(rowToRecord);
}

export async function updateRelayPollSchedule(
  db: D1Database,
  vin: string,
  nextPollAt: number,
  consecutiveErrors: number
): Promise<void> {
  await db.prepare(
    `UPDATE active_relays
     SET next_poll_at = ?, consecutive_errors = ?
     WHERE vin = ? AND status = 'ACTIVE'`
  )
    .bind(nextPollAt, consecutiveErrors, vin)
    .run();
}

export async function setActiveRelayAuto(env: Env, vin: string, enabled: boolean): Promise<boolean> {
  const r = enabled
    ? await env.DB.prepare(
        `UPDATE active_relays
         SET auto_relay_enabled = 1, next_poll_at = ?, consecutive_errors = 0, updated_at = ?
         WHERE vin = ? AND status = 'ACTIVE'`
      )
        .bind(Date.now() + 15_000, now(), vin)
        .run()
    : await env.DB.prepare(
        `UPDATE active_relays SET auto_relay_enabled = 0, updated_at = ? WHERE vin = ? AND status = 'ACTIVE'`
      )
        .bind(now(), vin)
        .run();
  return (r.meta.changes ?? 0) > 0;
}

export async function updateActiveRelayProgress(
  env: Env,
  vin: string,
  patch: {
    currentOrder: number;
    sentOrders: number[];
    completedOrders: number[];
    lastResult?: RelayLastResult | null;
    arrivalStreak: number;
    status?: ActiveRelayStatus;
  }
): Promise<void> {
  await env.DB.prepare(
    `UPDATE active_relays
     SET current_order = ?,
         sent_orders_json = ?,
         completed_orders_json = ?,
         last_result_json = ?,
         arrival_streak = ?,
         status = COALESCE(?, status),
         updated_at = ?
     WHERE vin = ?`
  )
    .bind(
      patch.currentOrder,
      JSON.stringify(patch.sentOrders),
      JSON.stringify(patch.completedOrders),
      patch.lastResult ? JSON.stringify(patch.lastResult) : null,
      patch.arrivalStreak,
      patch.status ?? null,
      now(),
      vin
    )
    .run();
}

export async function updateActiveRelayStreak(env: Env, vin: string, arrivalStreak: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE active_relays SET arrival_streak = ?, updated_at = ? WHERE vin = ? AND status = 'ACTIVE'`
  )
    .bind(arrivalStreak, now(), vin)
    .run();
}

export async function clearActiveRelay(
  env: Env,
  vin: string,
  status: 'CANCELLED' | 'COMPLETED' = 'CANCELLED'
): Promise<void> {
  await env.DB.prepare(
    `UPDATE active_relays SET status = ?, auto_relay_enabled = 0, arrival_streak = 0, updated_at = ? WHERE vin = ?`
  )
    .bind(status, now(), vin)
    .run();
}
