import { Hono } from 'hono';
import { z } from 'zod';
import type { Bindings } from './types';
import { evaluateRelayPosition } from './relay-engine';

const telemetryPayload = z.object({
  vin: z.string().trim().min(5).max(32),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  accuracyMeters: z.number().nonnegative(),
  gpsState: z.boolean(),
  timestampMs: z.number().finite()
});

function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim().replace(/^sha256=/i, '');
  if (!/^[0-9a-f]{64}$/i.test(clean)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function verifyHmacHex(rawBody: string, signatureHeader: string | undefined, secret: string): Promise<boolean> {
  if (!signatureHeader) return false;
  const expected = hexToBytes(signatureHeader);
  if (!expected) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(rawBody)));
  return timingSafeEqual(sig, expected);
}

export const teslaTelemetry = new Hono<Bindings>();

teslaTelemetry.post('/', async c => {
  const secret = c.env.TELEMETRY_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return c.json({ ok: false, error: 'TELEMETRY_NOT_CONFIGURED' }, 503);
  }
  const rawBody = await c.req.text();
  const valid = await verifyHmacHex(rawBody, c.req.header('X-Flowad-Telemetry-Signature'), secret);
  if (!valid) {
    return c.json({ ok: false, error: 'INVALID_SIGNATURE' }, 401);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return c.json({ ok: false, error: 'INVALID_REQUEST' }, 400);
  }
  const parsed = telemetryPayload.safeParse(parsedJson);
  if (!parsed.success) {
    return c.json({ ok: false, error: 'INVALID_REQUEST' }, 400);
  }
  if (parsed.data.gpsState !== true) {
    return c.json({ ok: true, action: 'IGNORED', reason: 'GPS_STATE_INACTIVE' });
  }
  const result = await evaluateRelayPosition(c.env, parsed.data.vin, {
    lat: parsed.data.lat,
    lon: parsed.data.lon,
    accuracyMeters: parsed.data.accuracyMeters,
    timestampMs: parsed.data.timestampMs
  });
  return c.json({ ok: true, ...result });
});
