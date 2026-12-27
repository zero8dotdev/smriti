/**
 * learn/share-lessons.ts - Lessons through git: .smriti/lessons.jsonl
 *
 * One lesson a line, sorted by id, so two people adding lessons merge cleanly.
 * Use counts stay on each machine.
 */

import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLesson, listLessons, saveLesson, type LessonRecord } from "./lessons";

const FILE = "lessons.jsonl";

export function exportLessons(db: Database, smritiDir: string, project: string): number {
  const path = join(smritiDir, FILE);
  const all = new Map<string, Partial<LessonRecord>>();
  for (const l of read(path)) all.set(l.id!, l);
  for (const l of listLessons(db, { project, limit: 10_000 })) {
    if (l.project === null && l.source !== "person") continue;
    if (l.status === "candidate") continue;
    if (l.status === "retired" && !all.has(l.id)) continue;
    const { shown, helped, failed, updatedAt, ...rest } = l;
    // Session ids mean nothing on another machine
    all.set(l.id, { ...rest, evidence: l.evidence.map((e) => ({ ...e, sessionId: e.sessionId.slice(0, 8) })) });
  }
  if (all.size === 0) return 0;
  mkdirSync(smritiDir, { recursive: true });
  const lines = [...all.values()].sort((a, b) => (a.id! < b.id! ? -1 : 1)).map((l) => JSON.stringify(l));
  writeFileSync(path, lines.join("\n") + "\n");
  return all.size;
}

export function importLessons(db: Database, smritiDir: string): number {
  let added = 0;
  for (const l of read(join(smritiDir, FILE))) {
    const mine = getLesson(db, l.id!);
    if (mine && (mine.status === "retired" || mine.status === l.status)) continue;
    try {
      saveLesson(db, { ...(l as LessonRecord), source: mine?.source ?? "team" });
      added++;
    } catch { /* one bad line must not stop the rest */ }
  }
  return added;
}

function read(path: string): Partial<LessonRecord>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    try {
      const l = JSON.parse(line);
      return typeof l?.id === "string" && l.title && l.trigger && l.lesson ? [l] : [];
    } catch {
      return []; // merge markers, blank lines
    }
  });
}
