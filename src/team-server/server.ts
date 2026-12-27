/**
 * team-server/server.ts - HTTP in front of the team store
 *
 * The API reads only the Authorization header and the page reads only the
 * cookie, so a page on another site cannot reach the API with someone's sign-in.
 */

import { parsePublicKey } from "./licence";
import { ApiError, TeamStore, type Member, type Role, type StoreOptions } from "./store";
import { handlePage } from "./web";
import { MAX_LESSONS_PER_PUSH, MAX_OUTCOMES_PER_REPORT } from "./wire";

const MAX_BODY = 2 * 1024 * 1024;
/** For requests from people who have not signed in yet */
const MAX_OPEN_BODY = 8 * 1024;

export type ServerOptions = {
  db: string;
  port?: number;
  /** Only this computer unless told otherwise */
  host?: string;
  /** Defaults to SMRITI_LICENCE_PUBLIC_KEY */
  publicKey?: string;
  /** Take the visitor's address and https from a reverse proxy's headers. Only safe when all traffic comes through it. */
  trustProxy?: boolean;
  /** Joins and sign-ins allowed per address in ten minutes */
  joinLimit?: number;
} & Pick<StoreOptions, "now" | "redact">;

export type TeamServer = { url: string; store: TeamStore; stop(): Promise<void> };

export type Ctx = {
  store: TeamStore;
  /** Counts a join or sign-in, and refuses when there were too many */
  limit(): void;
  https: boolean;
};

export function startTeamServer(opts: ServerOptions): TeamServer {
  const publicKey = parsePublicKey(opts.publicKey ?? Bun.env.SMRITI_LICENCE_PUBLIC_KEY);
  const store = new TeamStore(opts.db, { publicKey, now: opts.now, redact: opts.redact });
  const allow = rateLimit(opts.joinLimit ?? 20, 10 * 60_000, opts.now ?? Date.now);

  const server = Bun.serve({
    port: opts.port ?? 7420,
    hostname: opts.host ?? "127.0.0.1",
    maxRequestBodySize: MAX_BODY,
    async fetch(req, srv) {
      // The last entry is the one our own proxy added; earlier ones are whatever the visitor sent
      const forwarded = opts.trustProxy ? req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() : undefined;
      const address = forwarded || srv.requestIP(req)?.address || "unknown";
      const ctx: Ctx = {
        store,
        https: !!opts.trustProxy && req.headers.get("x-forwarded-proto") === "https",
        limit: () => {
          if (!allow(address)) throw new ApiError(429, "too_many_tries", "Too many tries. Wait ten minutes and try again.");
        },
      };
      const url = new URL(req.url);
      try {
        if (url.pathname === "/healthz") return json({ ok: true });
        if (url.pathname.startsWith("/v1/")) return json(await api(req, url, ctx));
        return await handlePage(req, url, ctx);
      } catch (e) {
        if (e instanceof ApiError) return json({ error: { code: e.code, message: e.message } }, e.status);
        console.error("Team server error:", e instanceof Error ? e.message : e);
        return json({ error: { code: "server_error", message: "Something went wrong on the server." } }, 500);
      }
    },
    error() {
      return json({ error: { code: "server_error", message: "Something went wrong on the server." } }, 500);
    },
  });

  return {
    url: server.url.origin,
    store,
    async stop() {
      await server.stop(true);
      store.close();
    },
  };
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

/** Read at most `max` bytes, whatever the length header claims. */
export async function readBody(req: Request, max: number): Promise<string> {
  const tooBig = () => new ApiError(413, "too_large", "The request is too large.");
  if (Number(req.headers.get("content-length") ?? 0) > max) throw tooBig();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of req.body ?? []) {
      size += chunk.length;
      if (size > max) throw tooBig();
      chunks.push(chunk);
    }
  } catch (e) {
    // Bun's own limit, or a sender that hung up half way
    if (e instanceof Error && /maxRequestBodySize/.test(e.message)) throw tooBig();
    throw e instanceof ApiError ? e : new ApiError(400, "bad_request", "The request did not arrive in full.");
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: Request, max = MAX_BODY): Promise<Record<string, unknown>> {
  const text = await readBody(req, max);
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {}
  throw new ApiError(400, "bad_request", "The request is not valid JSON.");
}

function listOf(body: Record<string, unknown>, key: string, max: number): unknown[] {
  const v = body[key];
  if (!Array.isArray(v)) throw new ApiError(400, "bad_request", `"${key}" must be a list.`);
  if (v.length > max) throw new ApiError(400, "too_many", `Send at most ${max} at a time.`);
  return v;
}

function whole(url: URL, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const v = url.searchParams.get(name);
  if (v === null) return fallback;
  if (!/^\d{1,16}$/.test(v)) throw new ApiError(400, "bad_request", `"${name}" must be a whole number.`);
  return Math.min(Number(v), max);
}

function signedIn(req: Request, store: TeamStore): Member {
  const token = req.headers.get("authorization")?.match(/^Bearer (\S{1,200})$/i)?.[1];
  const member = store.authenticate(token ?? "");
  if (!member) throw new ApiError(401, "not_signed_in", "This token is not valid. The member may have been removed.");
  return member;
}

async function api(req: Request, url: URL, { store, limit }: Ctx): Promise<unknown> {
  const parts = url.pathname.slice("/v1/".length).split("/");
  const [thing, id, verb] = parts;
  const route = `${req.method} ${thing}${id ? "/:id" : ""}${verb ? "/" + verb : ""}`;
  if (parts.length > 3) throw new ApiError(404, "not_found", "No such address.");

  if (route === "POST join") {
    limit();
    const b = await readJson(req, MAX_OPEN_BODY);
    return store.join(typeof b.invite === "string" ? b.invite : "", typeof b.name === "string" ? b.name : "");
  }

  // Sign-in comes before the body is read, so strangers cannot make the server hold large requests
  const me = signedIn(req, store);
  const ok = (_: void) => ({ ok: true });
  switch (route) {
    case "GET me": return { member: me, licence: store.licence(me.teamId), settings: store.settings(me) };
    case "DELETE me": return ok(store.removeMember(me, me.id));
    case "GET lessons": return store.changes(me, whole(url, "after", 0), Math.max(1, whole(url, "limit", 200, 200)));
    case "POST lessons": return { results: store.push(me, listOf(await readJson(req), "lessons", MAX_LESSONS_PER_PUSH)) };
    case "GET lessons/:id":
      if (id === "waiting") return { lessons: store.lessons(me, "waiting") };
      break;
    case "DELETE lessons/:id": return ok(store.erase(me, id!));
    case "POST lessons/:id/approve":
    case "POST lessons/:id/retire": {
      const { version } = await readJson(req, MAX_OPEN_BODY);
      if (version !== undefined && !Number.isInteger(version)) throw new ApiError(400, "bad_request", `"version" must be a whole number.`);
      return ok(store.review(me, id!, verb === "approve" ? "shared" : "retired", version as number | undefined));
    }
    case "POST outcomes": {
      const b = await readJson(req);
      return store.report(me, b.device, listOf(b, "outcomes", MAX_OUTCOMES_PER_REPORT));
    }
    case "GET members": return store.members(me);
    case "DELETE members/:id": return ok(store.removeMember(me, id!));
    case "POST members/:id/role": return ok(store.setRole(me, id!, (await readJson(req, MAX_OPEN_BODY)).role as Role));
    case "POST invites": return store.invite(me, ((await readJson(req, MAX_OPEN_BODY)).role ?? "member") as Role);
    case "DELETE invites/:id": return ok(store.cancelInvite(me, id!));
    case "GET audit": return { entries: store.audit(me, whole(url, "before", Number.MAX_SAFE_INTEGER)) };
    case "GET stats": return store.stats(me);
    case "PUT settings": {
      const { alwaysReview } = await readJson(req, MAX_OPEN_BODY);
      if (typeof alwaysReview !== "boolean") throw new ApiError(400, "bad_request", `"alwaysReview" must be true or false.`);
      store.setAlwaysReview(me, alwaysReview);
      return store.settings(me);
    }
    case "PUT licence": {
      const { licence } = await readJson(req, MAX_OPEN_BODY);
      if (typeof licence !== "string") throw new ApiError(400, "bad_request", `"licence" must be text.`);
      return store.setLicence(me, licence);
    }
  }
  throw new ApiError(404, "not_found", "No such address.");
}

/** At most `max` calls per key in each window. Kept in memory: a restart forgets it, which is fine for 256-bit tokens. */
function rateLimit(max: number, windowMs: number, now: () => number): (key: string) => boolean {
  const seen = new Map<string, { count: number; until: number }>();
  return (key) => {
    const t = now();
    if (seen.size > 10_000) {
      for (const [k, v] of seen) if (v.until <= t) seen.delete(k);
      // Still full of live entries: someone is using many addresses, so stop taking new ones
      if (seen.size > 10_000 && !seen.has(key)) return false;
    }
    let s = seen.get(key);
    if (!s || s.until <= t) seen.set(key, (s = { count: 0, until: t + windowMs }));
    return ++s.count <= max;
  };
}
