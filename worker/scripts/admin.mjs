// Tagesquiz verwalten (gegen den Live-Worker). Aufruf im Ordner worker/:
//   node scripts/admin.mjs show [YYYY-MM-DD]          Fragen anzeigen (mit IDs)
//   node scripts/admin.mjs generate [YYYY-MM-DD]      Tagesquiz neu erzeugen (überschreibt!)
//   node scripts/admin.mjs remove <id> [YYYY-MM-DD]   einzelne Frage löschen
// Ohne Datum gilt heute (deutsche Zeit). ADMIN_TOKEN kommt aus worker/.dev.vars.

import { readFileSync } from "node:fs";

const API = "https://deinquiz-api.marcus-gisa1.workers.dev";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date());
const vars = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
const token = (vars.match(/^ADMIN_TOKEN=(.+)$/m) || [])[1]?.trim();

const [cmd, a, b] = process.argv.slice(2);

function print(rec) {
  console.log(`Tagesquiz ${rec.date}: ${rec.questions.length} Fragen`);
  for (const q of rec.questions) {
    console.log(`\n[${q.id}] ${q.question}`);
    q.answers.forEach((ans, i) => console.log(`   ${"ABC"[i]}) ${ans}${i + 1 === q.correctPosition ? "   ✓" : ""}`));
    console.log(`   Quelle: ${q.sourceName || "–"}`);
  }
}

async function admin(path, date, extra = "") {
  if (!token) throw new Error("ADMIN_TOKEN fehlt in worker/.dev.vars");
  const res = await fetch(`${API}${path}?date=${date}${extra}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

try {
  if (cmd === "show") {
    const res = await fetch(`${API}/daily?date=${a || today}`, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    print(data);
  } else if (cmd === "generate") {
    console.log("Erzeuge Tagesquiz … (ca. 1 Minute)");
    const rec = await admin("/admin/daily/generate", a || today);
    print(rec);
    console.log(`\nVerworfen: ${rec.rejected.length} · Tokens ${rec.usage.input} rein / ${rec.usage.output} raus`);
  } else if (cmd === "remove" && a) {
    const r = await admin("/admin/daily/remove", b || today, `&id=${encodeURIComponent(a)}`);
    console.log(`Gelöscht: ${r.removed} – noch ${r.remaining} Fragen.`);
  } else {
    console.log("Aufruf: node scripts/admin.mjs show|generate [Datum]  oder  remove <id> [Datum]");
  }
} catch (e) {
  console.error("Fehler:", e.message);
  process.exit(1);
}
