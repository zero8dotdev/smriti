/**
 * team-server/licence.ts - Seats, checked offline
 *
 * A licence is `<payload>.<signature>`, both base64url. The payload is the JSON
 * {team, seats, expires}; the signature is Ed25519 over the payload text as sent.
 * Nothing here talks to the network.
 */

import { createPublicKey, verify, type KeyObject } from "node:crypto";

export const FREE_SEATS = 3;
export const GRACE_DAYS = 14;
const DAY = 86_400_000;

export type Licence = { team: string; seats: number; expires: string };

export type LicenceState = {
  /** free: none needed or none given. grace: expired under 14 days ago. invalid: stored but cannot be checked here. */
  kind: "free" | "active" | "grace" | "expired" | "invalid";
  /** People the team may have right now */
  seats: number;
  expires: string | null;
  graceEnds: string | null;
};

/** Accepts the 32 raw bytes in base64 or base64url, or a PEM public key. */
export function parsePublicKey(text: string | undefined | null): KeyObject | null {
  const t = text?.trim();
  if (!t) return null;
  if (t.includes("BEGIN PUBLIC KEY")) {
    const key = createPublicKey(t.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("The licence public key must be an Ed25519 key.");
    return key;
  }
  const raw = Buffer.from(t, "base64url");
  if (raw.length !== 32) throw new Error("The licence public key must be 32 bytes in base64, or a PEM public key.");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
}

/** The licence if its signature is right and it is for this team, else null. Says nothing about dates. */
export function readLicence(token: string, key: KeyObject | null, team: string): Licence | null {
  if (!key || token.length > 4000) return null;
  const [body, sig, ...rest] = token.trim().split(".");
  if (!body || !sig || rest.length) return null;
  try {
    if (!verify(null, Buffer.from(body), key, Buffer.from(sig, "base64url"))) return null;
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (p.team !== team || !Number.isInteger(p.seats) || p.seats < 1) return null;
    if (typeof p.expires !== "string" || Number.isNaN(endOf(p.expires))) return null;
    return { team: p.team, seats: p.seats, expires: p.expires };
  } catch {
    return null;
  }
}

/** A bare date is good to the end of that day (UTC). */
function endOf(expires: string): number {
  const t = Date.parse(expires);
  return /^\d{4}-\d{2}-\d{2}$/.test(expires) ? t + DAY : t;
}

export function licenceState(token: string | null, key: KeyObject | null, team: string, now: number): LicenceState {
  if (!token) return { kind: "free", seats: FREE_SEATS, expires: null, graceEnds: null };
  const l = readLicence(token, key, team);
  if (!l) return { kind: "invalid", seats: FREE_SEATS, expires: null, graceEnds: null };
  const end = endOf(l.expires);
  const graceEnd = end + GRACE_DAYS * DAY;
  const kind = now < end ? "active" : now < graceEnd ? "grace" : "expired";
  return {
    kind,
    seats: kind === "expired" ? FREE_SEATS : Math.max(FREE_SEATS, l.seats),
    expires: l.expires,
    graceEnds: new Date(graceEnd).toISOString(),
  };
}
