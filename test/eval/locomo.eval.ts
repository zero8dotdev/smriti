/**
 * test/eval/locomo.eval.ts - Word-search quality on the public LoCoMo questions.
 *
 *   git clone --depth 1 https://github.com/snap-research/locomo /path/to/locomo
 *   bun run test/eval/locomo.eval.ts /path/to/locomo/data/locomo10.json
 *
 * Each conversation is its own memory. A question scores a hit when a session
 * holding its evidence is among the top ten sessions returned. LoCoMo is public
 * and already seen: use it to find search bugs, never as a final score.
 */
import { Database } from "bun:sqlite";
import { initializeMemoryTables, addMessage, searchMemoryFTS } from "../../src/memory";

const path = process.argv[2];
if (!path) {
  console.error("usage: bun run test/eval/locomo.eval.ts <locomo10.json>");
  process.exit(1);
}
const convs = (await Bun.file(path).json()) as any[];

let n = 0, hit10 = 0, hit1 = 0, empty = 0, msg10 = 0, msg20 = 0, mrr = 0, random = 0;
const ms: number[] = [];
for (const conv of convs) {
  const db = new Database(":memory:");
  initializeMemoryTables(db);
  const diaOf = new Map<number, string>();
  const c = conv.conversation;
  const sessions = Object.keys(c).filter((k) => /^session_\d+$/.test(k) && c[k].length);
  for (const key of sessions) {
    const sid = "D" + key.split("_")[1];
    for (const turn of c[key]) {
      const text = `${turn.speaker}: ${turn.text}${turn.blip_caption ? ` [image: ${turn.blip_caption}]` : ""}`;
      const m = await addMessage(db, sid, "user", text);
      diaOf.set(m.id, turn.dia_id);
    }
  }
  for (const qa of conv.qa) {
    if (qa.category === 5 || !qa.evidence?.length) continue;
    const ids = new Set<string>(qa.evidence.join(" ").match(/D\d+:\d+/g) ?? []);
    if (!ids.size) continue;
    const wantSessions = new Set([...ids].map((i) => i.split(":")[0]));
    const t = performance.now();
    const rows = searchMemoryFTS(db, qa.question, 400);
    ms.push(performance.now() - t);
    n++;
    if (!rows.length) empty++;
    const ranked = [...new Set(rows.map((r) => r.session_id))];
    const at = ranked.findIndex((s) => wantSessions.has(s));
    if (at >= 0 && at < 10) hit10++;
    if (at === 0) hit1++;
    if (at >= 0) mrr += 1 / (at + 1);
    const dias = rows.map((r) => diaOf.get(r.message_id)!);
    if (dias.slice(0, 10).some((d) => ids.has(d))) msg10++;
    if (dias.slice(0, 20).some((d) => ids.has(d))) msg20++;
    // chance that ten sessions picked at random include a right one
    let miss = 1;
    for (let i = 0; i < Math.min(10, sessions.length); i++)
      miss *= Math.max(0, sessions.length - wantSessions.size - i) / (sessions.length - i);
    random += 1 - miss;
  }
  db.close();
}
const pct = (x: number) => +((100 * x) / n).toFixed(1);
ms.sort((a, b) => a - b);
console.log(JSON.stringify({
  questions: n, sessionTop10: pct(hit10), sessionTop1: pct(hit1), mrr: +(mrr / n).toFixed(3),
  messageTop10: pct(msg10), messageTop20: pct(msg20), returnsNothing: pct(empty), randomTop10: pct(random),
  p50ms: +ms[ms.length >> 1].toFixed(2), p95ms: +ms[Math.floor(ms.length * 0.95)].toFixed(2),
}, null, 2));
