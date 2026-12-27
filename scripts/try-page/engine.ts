/**
 * The try-it page's engine: Smriti's own search, lesson and secret code on
 * SQLite in the browser. Nothing typed or dropped here leaves the page.
 *
 *   bun scripts/try-page/build.ts <out dir>
 */
import { buildMemoryFTS5Query, WEAK_MATCH_FLOOR } from "../../src/search/query";
import { initializeLessonTables, saveLesson, pickLessons, formatLessons, getLesson, type Moment } from "../../src/learn/lessons";
import { parseClaudeTranscript, commandLessons } from "../../src/learn/mine";
import { redact } from "../../src/redact";

// The two Bun built-ins the lesson code touches
(globalThis as any).Bun ??= {
  env: {},
  CryptoHasher: class {
    s = "";
    update(t: string) { this.s += t; }
    digest() {
      let a = 0xdeadbeef, b = 0x41c6ce57;
      for (let i = 0; i < this.s.length; i++) {
        const c = this.s.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677);
      }
      return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
    }
  },
};

/** The part of bun:sqlite's Database that Smriti uses, on sqlite-wasm. */
class Db {
  raw: any;
  constructor(sqlite3: any) { this.raw = new sqlite3.oo1.DB(":memory:"); }
  exec(sql: string) { this.raw.exec(sql); }
  prepare(sql: string) {
    const all = (...p: any[]) => {
      const rows: any[] = [];
      this.raw.exec({ sql, bind: p.length ? p : undefined, rowMode: "object", resultRows: rows });
      return rows;
    };
    return { all, get: (...p: any[]) => all(...p)[0] ?? null, run: (...p: any[]) => { all(...p); return { changes: this.raw.changes() }; } };
  }
  transaction(fn: () => void) { return fn; }
}

export type Hit = { session: string; title: string; role: string; text: string };

export async function start(init: any, wasmBinary: ArrayBuffer) {
  const sqlite3 = await init({ wasmBinary, print: () => {}, printErr: () => {} });
  const db = new Db(sqlite3) as any;
  db.exec(`CREATE VIRTUAL TABLE m USING fts5(title, role, content, session UNINDEXED, tokenize='porter unicode61')`);
  initializeLessonTables(db);

  const oldQuery = (q: string) => {
    const t = q.split(/[^\p{L}\p{N}']+/u).map((x) => x.toLowerCase()).filter(Boolean);
    return t.length ? t.map((x) => `"${x}"*`).join(" AND ") : null;
  };
  const search = (match: string | null, floor: number): Hit[] => {
    if (!match) return [];
    const rows = db.prepare(`SELECT title, role, content, session, bm25(m, 5, 1, 1) AS s FROM m WHERE m MATCH ? ORDER BY s LIMIT 60`).all(match);
    const seen = new Set<string>(), out: Hit[] = [];
    for (const r of rows) {
      if (Math.abs(r.s) < Math.abs(rows[0].s) * floor || seen.has(r.session)) continue;
      seen.add(r.session);
      out.push({ session: r.session, title: r.title, role: r.role, text: r.content });
    }
    return out;
  };
  return {
    addSession(id: string, title: string, messages: { role: string; text: string }[]) {
      const st = db.prepare(`INSERT INTO m (title, role, content, session) VALUES (?, ?, ?, ?)`);
      for (const x of messages) st.run(title, x.role, x.text, id);
    },
    before: (q: string) => search(oldQuery(q), 0),
    now: (q: string) => search(buildMemoryFTS5Query(q), WEAK_MATCH_FLOOR),
    addLesson: (l: any) => saveLesson(db, l),
    getLesson: (id: string) => getLesson(db, id),
    advise(moment: Moment, project: string) {
      const lessons = pickLessons(db, moment, { project });
      return { lessons, text: formatLessons(lessons, moment.kind) };
    },
    redact,
    /** A Claude Code transcript: its messages, and the command lessons in it */
    readTranscript(jsonl: string) {
      const s = parseClaudeTranscript(jsonl);
      return {
        id: s.id,
        commands: s.steps.filter((x) => x.kind === "command").length,
        failed: s.steps.filter((x) => x.kind === "command" && !x.ok).length,
        messages: s.steps.filter((x) => x.kind === "ask" || x.kind === "say").map((x) => ({ role: x.kind === "ask" ? "user" : "assistant", text: x.text })),
        lessons: commandLessons(s, null),
        removed: redact(jsonl).found,
      };
    },
  };
}
