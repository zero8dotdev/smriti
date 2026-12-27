/**
 * team-server/wire.ts - What may travel between a machine and the team server
 *
 * Both ends run every lesson through cleanLesson(): the client before anything
 * leaves the machine, the server because it cannot trust clients, and the
 * client again on what it pulls because agents will read it.
 */

import { lessonId, MAX_LESSON_CHARS, type LessonEvidence } from "../learn/lessons";
import { redact } from "../redact";

export const MAX_LESSONS_PER_PUSH = 50;
export const MAX_OUTCOMES_PER_REPORT = 500;
export const MAX_EVIDENCE = 5;
/** Anything longer than this in one field is not a lesson. Checked before redact() so a cut can never split a secret. */
const MAX_FIELD = 5000;

export type Redact = (text: string) => { text: string };

/** The parts of a lesson the team shares. Counts, author and status are decided by the server. */
export type SharedLesson = {
  id: string;
  project: string | null;
  title: string;
  trigger: string;
  lesson: string;
  errorSignature: string | null;
  command: string | null;
  files: string[];
  always: boolean;
  evidence: LessonEvidence[];
  createdAt: string;
};

export type Outcome = { lessonId: string; shown: number; helped: number; failed: number };

export class LessonRejected extends Error {}

/**
 * Remove what a reader cannot see but an agent or a terminal would obey:
 * control characters, direction overrides, zero-width and tag characters.
 */
export function visibleText(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/[\u{e0000}-\u{e007f}]/gu, "");
}

export const oneLine = (s: string, max: number) => visibleText(s).replace(/\s+/g, " ").trim().slice(0, max);

/** Check, shorten and remove secrets from a lesson that arrived from elsewhere. Unknown fields are dropped. */
export function cleanLesson(raw: unknown, remove: Redact = redact): SharedLesson {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new LessonRejected("Not a lesson.");
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, name: string, max = Infinity): string => {
    if (v === null || v === undefined) return "";
    if (typeof v !== "string") throw new LessonRejected(`"${name}" must be text.`);
    if (v.length > MAX_FIELD) throw new LessonRejected(`"${name}" is too long.`);
    return remove(visibleText(v)).text.trim().slice(0, max);
  };
  const line = (v: unknown, name: string, max: number) => text(v, name).replace(/\s+/g, " ").slice(0, max);
  const list = (v: unknown, name: string): unknown[] => {
    if (v === null || v === undefined) return [];
    if (!Array.isArray(v)) throw new LessonRejected(`"${name}" must be a list.`);
    return v;
  };

  const project = line(r.project, "project", 200) || null;
  const title = line(r.title, "title", 120);
  const trigger = line(r.trigger, "trigger", 400);
  const lesson = text(r.lesson, "lesson");
  if (!title || !trigger || !lesson) throw new LessonRejected("A lesson needs a title, a trigger and the lesson itself.");
  if ((r.lesson as string).trim().length > MAX_LESSON_CHARS || lesson.length > MAX_LESSON_CHARS)
    throw new LessonRejected(`The lesson is too long; keep it under ${MAX_LESSON_CHARS} characters.`);

  const evidence = list(r.evidence, "evidence").slice(-MAX_EVIDENCE).map((item): LessonEvidence => {
    if (!item || typeof item !== "object") throw new LessonRejected("Evidence must be a list of records.");
    const e = item as Record<string, unknown>;
    const out: LessonEvidence = { sessionId: safeSessionId(text(e.sessionId, "sessionId"), e.sessionId) };
    for (const k of ["failedCommand", "passedCommand", "error", "quote"] as const) {
      const v = text(e[k], k, 300);
      if (v) out[k] = v;
    }
    return out;
  });

  const created = typeof r.createdAt === "string" ? Date.parse(r.createdAt) : NaN;
  return {
    // Never the sender's id: that would let one lesson pose as another
    id: lessonId(project, trigger, lesson),
    project,
    title,
    trigger,
    lesson,
    errorSignature: line(r.errorSignature, "errorSignature", 200) || null,
    command: line(r.command, "command", 80) || null,
    files: list(r.files, "files").slice(0, 10).map((f) => line(f, "files", 200)).filter(Boolean),
    always: r.always === true,
    evidence,
    createdAt: new Date(Number.isNaN(created) ? Date.now() : created).toISOString(),
  };
}

/** Session ids are only used to tell two pieces of evidence apart, so an odd one can be replaced by its hash. */
function safeSessionId(clean: string, raw: unknown): string {
  if (clean === raw && /^[\w.:-]{1,100}$/.test(clean)) return clean;
  return "S" + new Bun.CryptoHasher("sha256").update(String(raw ?? "")).digest("hex").slice(0, 16);
}

/** Proof is a failure and the command that passed afterwards, not just a quote. */
export function hasProof(evidence: LessonEvidence[]): boolean {
  return evidence.some((e) => !!e.passedCommand && !!(e.failedCommand || e.error));
}
