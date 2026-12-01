// Demo-Tagesquiz für einen Verlag aus dessen Google-News-Sitemap.
// Aufruf (im Ordner worker/):  node scripts/demo-publisher.mjs gea
// Speichert nichts in Cloudflare; schreibt das Ergebnis als Text und JSON nach demos/.

import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { generateQuestions, berlinDate } from "../src/daily.js";

const PUBLISHERS = {
  gea: {
    name: "Reutlinger General-Anzeiger",
    sitemapIndex: "https://www.gea.de/sitemap-index/4-gea_de_-_news-sitemap.xml",
    brand: "das „GEA-Tagesquiz“ des Reutlinger General-Anzeigers, der Lokalzeitung für Reutlingen und die Region Neckar-Alb (dies ist eine Demo)",
    // Rubrik aus der URL (gea.de/<rubrik>_artikel,...) -> Themenlabel; Reihenfolge = Priorität
    sections: [
      [/^reutlingen/, "Reutlingen"],
      [/^neckar-alb\/kultur/, "Kultur in der Region"],
      [/^neckar-alb\/wirtschaft/, "Wirtschaft in der Region"],
      [/^neckar-alb/, "Region Neckar-Alb"],
      [/^sport\/(?!ueberregional)/, "Sport aus der Region"],
      [/^land/, "Baden-Württemberg"],
    ],
    extraRules: `- Mindestens 3 der 5 Fragen handeln von Reutlingen und der Region (Rubriken „Reutlingen“, „Region Neckar-Alb“, „Kultur in der Region“, „Wirtschaft in der Region“, „Sport aus der Region“). Nutze für sie die Kategorie „Lokales“, außer bei Sport (dann „Sport“).
- Meldungen aus „Baden-Württemberg“ nur ergänzend.
- Falsche Antworten dürfen andere Orte, Vereine oder Einrichtungen aus der Region sein, müssen aber eindeutig falsch sein.`,
  },
};

const key = process.argv[2];
const pub = PUBLISHERS[key];
if (!pub) {
  console.error(`Unbekannter Verlag. Verfügbar: ${Object.keys(PUBLISHERS).join(", ")}`);
  process.exit(1);
}

// API-Schlüssel aus worker/.dev.vars
const devVars = new URL("../.dev.vars", import.meta.url).pathname;
const apiKey = process.env.ANTHROPIC_API_KEY
  || (existsSync(devVars) && (readFileSync(devVars, "utf8").match(/^ANTHROPIC_API_KEY=(.+)$/m) || [])[1]?.trim());
if (!apiKey) { console.error("Kein ANTHROPIC_API_KEY gefunden."); process.exit(1); }

const UA = { "User-Agent": "Mozilla/5.0 (compatible; DeinQuiz-Demo; +https://deinquiz.lol)" };
const decode = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").trim();

async function fetchText(url) {
  const res = await fetch(url, { headers: UA, redirect: "follow" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

// Sitemap-Index -> News-Sitemap(s) -> Einträge mit Titel, Link, Datum, Rubrik
const index = await fetchText(pub.sitemapIndex);
const sitemapUrls = [...index.matchAll(/<sitemap>[\s\S]*?<loc>([\s\S]*?)<\/loc>/g)].map(m => decode(m[1]));
const entries = [];
for (const url of (sitemapUrls.length ? sitemapUrls : [pub.sitemapIndex])) {
  const xml = await fetchText(url);
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const body = m[1];
    const loc = decode((body.match(/<loc>([\s\S]*?)<\/loc>/) || [])[1] || "");
    const title = decode((body.match(/<(?:\w+:)?title>([\s\S]*?)<\/(?:\w+:)?title>/) || [])[1] || "");
    const date = (body.match(/<(?:\w+:)?publication_date>([\s\S]*?)<\/(?:\w+:)?publication_date>/) || [])[1] || "";
    const section = decodeURIComponent((loc.match(/^https?:\/\/[^/]+\/(.+?)_artikel/) || [])[1] || "");
    if (title && loc) entries.push({ loc, title, date, section });
  }
}

// Nur die letzten 48 Stunden, nur gewünschte Rubriken, sortiert nach Priorität und Aktualität
const cutoff = Date.now() - 48 * 3600 * 1000;
const seen = new Set();
const headlines = [];
for (const [pattern, topic] of pub.sections) {
  const matching = entries
    .filter(e => pattern.test(e.section) && Date.parse(e.date) >= cutoff)
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  for (const e of matching) {
    const k = e.title.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    headlines.push({ title: e.title, source: pub.name, link: e.loc, pubDate: e.date, related: [], topic });
  }
}
console.log(`${entries.length} Artikel in der Sitemap, ${headlines.length} davon lokal/regional aus den letzten 48 Stunden.`);
if (headlines.length < 12) { console.error("Zu wenige passende Meldungen."); process.exit(1); }

const t0 = Date.now();
const rec = await generateQuestions({ ANTHROPIC_API_KEY: apiKey }, {
  date: berlinDate(), headlines: headlines.slice(0, 60), brand: pub.brand, extraRules: pub.extraRules,
});
const cost = (rec.usage.input * 4 + rec.usage.output * 20) / 1e6;
console.log(`Dauer ${((Date.now() - t0) / 1000).toFixed(0)} s | ca. ${cost.toFixed(3)} $ | Kandidaten ${rec.candidates}, verworfen ${rec.rejected.length}\n`);

const lines = [`Demo: Tagesquiz aus Artikeln des ${pub.name} (${rec.date})`, ""];
rec.questions.forEach((q, i) => {
  lines.push(`${i + 1}. ${q.question}`);
  q.answers.forEach((a, j) => lines.push(`   ${"ABC"[j]}) ${a}${j + 1 === q.correctPosition ? "   ✓" : ""}`));
  lines.push(`   Artikel: ${q.sourceTitle}`);
  lines.push(`   ${q.url}`, "");
});
const text = lines.join("\n");
console.log(text);

const dir = new URL("../demos/", import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}${key}-${rec.date}.txt`, text);
writeFileSync(`${dir}${key}-${rec.date}.json`, JSON.stringify(rec, null, 1));
console.log(`Gespeichert in worker/demos/${key}-${rec.date}.txt und .json`);
