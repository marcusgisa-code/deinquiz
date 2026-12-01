// Lokaler Testlauf des Tagesquiz: holt die aktuellen Schlagzeilen, lässt Claude
// die Fragen erzeugen und zeigt sie an. Speichert nichts in Cloudflare.
// Aufruf (im Ordner worker/):  node scripts/test-daily.mjs
// Den API-Schlüssel liest das Skript aus ANTHROPIC_API_KEY oder, falls nicht
// gesetzt, aus worker/.dev.vars (gitignored).

import { readFileSync, existsSync } from "node:fs";
import { generateDaily, berlinDate } from "../src/daily.js";

let key = process.env.ANTHROPIC_API_KEY;
const devVarsFiles = [
  new URL("../.dev.vars", import.meta.url).pathname,                 // worker/.dev.vars (DeinQuiz)
  `${process.env.HOME}/ClaudeCode/Quiz/worker/.dev.vars`,            // alter Hilfe-Chat
];
for (const f of devVarsFiles) {
  if (key) break;
  if (existsSync(f)) key = (readFileSync(f, "utf8").match(/^ANTHROPIC_API_KEY=(.+)$/m) || [])[1]?.trim();
}
if (!key) {
  console.error("Kein API-Schlüssel gefunden (ANTHROPIC_API_KEY oder .dev.vars).");
  process.exit(1);
}

const store = {};
const env = {
  ANTHROPIC_API_KEY: key,
  QUESTIONS_KV: { put: async (k, v) => { store[k] = v; }, get: async k => store[k] ?? null },
};

const t0 = Date.now();
const rec = await generateDaily(env, berlinDate());
const cost = (rec.usage.input * 4 + rec.usage.output * 20) / 1e6;
console.log(`Dauer ${((Date.now() - t0) / 1000).toFixed(0)} s | Modell ${rec.model} | Tokens ${rec.usage.input} rein / ${rec.usage.output} raus | ca. ${cost.toFixed(3)} $ | Kandidaten: ${rec.candidates} | verworfen: ${rec.rejected.length}`);
for (const [i, q] of rec.questions.entries()) {
  console.log(`\n${i + 1}. [${q.category} · ${["", "leicht", "mittel", "schwer"][q.difficulty]}] ${q.question}`);
  q.answers.forEach((a, j) => console.log(`   ${"ABC"[j]}) ${a}${j + 1 === q.correctPosition ? "   ✓" : ""}`));
  console.log(`   Quelle: ${q.sourceTitle} (${q.sourceName})`);
}
if (rec.rejected.length) console.log("\nVerworfen:", rec.rejected);
