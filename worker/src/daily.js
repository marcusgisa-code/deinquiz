// Tagesquiz: holt jeden Morgen die Top-Meldungen (tagesschau-API, dazu Google
// News, sofern es aus Cloudflare erreichbar ist), lässt Claude
// daraus 10 Quizfragen erzeugen, prüft sie und legt sie in KV unter
// "daily:YYYY-MM-DD" ab. Der API-Schlüssel liegt als Cloudflare-Secret
// ANTHROPIC_API_KEY im Worker.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import * as z from "zod/v4";

const MODEL = "claude-opus-5-5";
const QUESTIONS_PER_DAY = 5;
const CANDIDATES = 9; // mehr anfordern, damit nach der Prüfung (u. a. Beleg-Check) 5 übrig bleiben

const FEED_BASE = "https://news.google.com/rss";
const FEED_PARAMS = "hl=de&gl=DE&ceid=DE:de";
const TS_BASE = "https://www.tagesschau.de/api2u";
// Reihenfolge = Wichtigkeit: zuerst die tagesschau-Startseite, dann Rubriken.
// Google News blockiert Anfragen aus Cloudflare-Rechenzentren teilweise – dann
// fallen diese Feeds einfach weg.
const FEEDS = [
  { topic: "Top", type: "tagesschau", url: `${TS_BASE}/homepage/`, take: 12 },
  { topic: "Inland", type: "tagesschau", url: `${TS_BASE}/news/?ressort=inland`, take: 6 },
  { topic: "Ausland", type: "tagesschau", url: `${TS_BASE}/news/?ressort=ausland`, take: 6 },
  { topic: "Wirtschaft", type: "tagesschau", url: `${TS_BASE}/news/?ressort=wirtschaft`, take: 6 },
  { topic: "Sport", type: "tagesschau", url: `${TS_BASE}/news/?ressort=sport`, take: 8 },
  { topic: "Wissenschaft", type: "tagesschau", url: `${TS_BASE}/news/?ressort=wissen`, take: 6 },
  { topic: "Top", url: `${FEED_BASE}?${FEED_PARAMS}`, take: 30 },
  { topic: "Wirtschaft", url: `${FEED_BASE}/headlines/section/topic/BUSINESS?${FEED_PARAMS}`, take: 6 },
  { topic: "Sport", url: `${FEED_BASE}/headlines/section/topic/SPORTS?${FEED_PARAMS}`, take: 10 },
  { topic: "Unterhaltung", url: `${FEED_BASE}/headlines/section/topic/ENTERTAINMENT?${FEED_PARAMS}`, take: 10 },
  { topic: "Wissenschaft", url: `${FEED_BASE}/headlines/section/topic/SCIENCE?${FEED_PARAMS}`, take: 5 },
  { topic: "Technik", url: `${FEED_BASE}/headlines/section/topic/TECHNOLOGY?${FEED_PARAMS}`, take: 5 },
];

const CATEGORIES = ["Lokales", "Politik", "Wirtschaft", "Sport", "Kultur & Unterhaltung", "Wissenschaft & Technik", "Gesellschaft", "Welt"];

/** Heutiges Datum in deutscher Zeit als YYYY-MM-DD. */
export function berlinDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(d);
}

// ── RSS lesen (Workers haben keinen DOMParser) ──────────────────────────
function decodeEntities(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
}

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decodeEntities(m[1]).trim() : "";
}

function parseRss(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const body = m[1];
    const source = tag(body, "source");
    let title = tag(body, "title");
    // Google hängt " - Quelle" an den Titel an
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
    // Beschreibung enthält verwandte Schlagzeilen anderer Medien – nützlicher Kontext
    const related = [...tag(body, "description").matchAll(/<a [^>]*>([\s\S]*?)<\/a>/g)]
      .map(r => decodeEntities(r[1]).replace(/<[^>]+>/g, "").trim())
      .filter(t => t && t !== title)
      .slice(0, 3);
    items.push({ title, source, link: tag(body, "link"), pubDate: tag(body, "pubDate"), related });
  }
  return items;
}

// tagesschau-API: Dachzeile + Titel als Schlagzeile, erster Satz als Kontext.
function parseTagesschau(data) {
  return (Array.isArray(data?.news) ? data.news : [])
    .filter(n => n && n.type === "story" && n.title && !n.breakingNews)
    .map(n => ({
      title: n.topline ? `${n.topline}: ${n.title}` : n.title,
      source: "tagesschau.de",
      link: n.shareURL || n.detailsweb || "",
      pubDate: n.date || "",
      related: n.firstSentence ? [String(n.firstSentence).trim()] : [],
    }));
}

export async function fetchHeadlines() {
  const seen = new Set();
  const out = [];
  const errors = [];
  const results = await Promise.allSettled(FEEDS.map(async f => {
    const res = await fetch(f.url, {
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; DeinQuiz-Tagesquiz; +https://deinquiz.lol)", "Accept-Language": "de-DE,de;q=0.9" },
    });
    if (!res.ok) throw new Error(`${f.type || "google"} ${f.topic}: HTTP ${res.status}`);
    const items = f.type === "tagesschau" ? parseTagesschau(await res.json()) : parseRss(await res.text());
    if (!items.length) throw new Error(`${f.type || "google"} ${f.topic}: keine Meldungen (Antwort ${res.url})`);
    return { feed: f, items: items.slice(0, f.take) };
  }));
  for (const r of results) {
    if (r.status !== "fulfilled") { errors.push(r.reason?.message || String(r.reason)); continue; }
    for (const it of r.value.items) {
      const key = it.title.toLowerCase();
      if (!it.title || seen.has(key)) continue;
      seen.add(key);
      out.push({ ...it, topic: r.value.feed.topic });
    }
  }
  if (errors.length) console.warn("Feeds fehlgeschlagen:", errors.join(" | "));
  out.errors = errors;
  return out;
}

// ── Claude ──────────────────────────────────────────────────────────────
const QuestionSchema = z.object({
  headline: z.number().int().describe("Nummer der Meldung aus der Liste, auf der die Frage beruht"),
  evidence: z.string().describe("Wörtliches Zitat aus der Schlagzeile oder einer Zusatz-Schlagzeile dieser Meldung, das die richtige Antwort enthält"),
  question: z.string(),
  answer_a: z.string(),
  answer_b: z.string(),
  answer_c: z.string(),
  correct: z.enum(["A", "B", "C"]),
  difficulty: z.enum(["leicht", "mittel", "schwer"]),
  category: z.enum(CATEGORIES),
});
const OutputSchema = z.object({ questions: z.array(QuestionSchema) });

const DEFAULT_BRAND = "„DeinQuiz“, ein kostenloses, verspieltes Wissensquiz im Browser";

// Systemprompt; "brand" und "extraRules" erlauben eigene Varianten, z. B. für
// das Tagesquiz einer Lokalzeitung.
function systemPrompt(brand = DEFAULT_BRAND, extraRules = "") {
  return SYSTEM_PROMPT_TEMPLATE.replace("{BRAND}", brand) + (extraRules ? `\n\nZusätzlich für dieses Quiz:\n${extraRules}` : "");
}

const SYSTEM_PROMPT_TEMPLATE = `Du schreibst das tägliche Nachrichten-Quiz für {BRAND}. Aus einer Liste aktueller Schlagzeilen machst du Multiple-Choice-Fragen mit je drei Antworten, von denen genau eine richtig ist.

Faktentreue geht vor allem anderen. Die Fragen werden ohne menschliche Prüfung veröffentlicht, deshalb:
- Frag nur nach Fakten, die in der jeweiligen Schlagzeile oder den zugehörigen Zusatz-Schlagzeilen ausdrücklich stehen. Ergänze nichts aus eigenem Wissen, was dort nicht steht, und rechne nichts hoch.
- Die beiden falschen Antworten müssen eindeutig falsch sein – auch in der Wirklichkeit, nicht nur laut Schlagzeile. Wähle keine Ablenker, die ebenfalls zutreffen könnten (Beispiel: Wenn Estland seine Grenze zu Russland schließt, ist „Finnland“ kein guter Ablenker, weil Finnland das schon getan hat).
- Ist eine Meldung unklar, widersprüchlich oder nur als Gerücht formuliert („offenbar“, „Bericht:“), lass sie weg.
- Gib zu jeder Frage im Feld „evidence“ ein wörtliches Zitat aus der Schlagzeile oder einer Zusatz-Schlagzeile an (exakt so geschrieben wie dort), in dem die richtige Antwort vorkommt. Frag nur, was sich so belegen lässt. Das gilt auch für den Fragetext selbst: Er darf keine Fakten enthalten, die nicht in der Meldung stehen – also keine ergänzten Länder, Orte, Wettbewerbe (z. B. „DFB-Pokal“), Ämter oder Anlässe (z. B. „nach der Wahl“). Fragen ohne passenden Beleg werden automatisch verworfen.
- Achte auf korrektes Deutsch (z. B. „zugunsten von“ bzw. „zugunsten wessen“, nicht „zugunsten wem“).

Themenwahl:
- Bevorzuge die wichtigsten Meldungen: In der Rubrik „Top“ stehen die wichtigsten zuerst.
- Mische die Themen: höchstens 3 Fragen zu Politik und Welt zusammen, außerdem je mindestens eine zu Sport, Kultur & Unterhaltung, Wirtschaft sowie Wissenschaft & Technik, sofern die Liste passende Meldungen enthält. Pro Ereignis höchstens eine Frage – manche Ereignisse stehen mehrfach in der Liste (z. B. in „Top“ und in einer Rubrik).
- Lass Meldungen über Tote, Verletzte, Gewalt, Verbrechen, Unfälle, Katastrophen, Kriegsopfer, Terror oder Krankheitsschicksale weg. Ein Spaß-Quiz darf kein Leid abfragen. Politische oder diplomatische Fakten zu Konflikten sind in Ordnung, solange sie ohne Opfer auskommen.
- Keine Fragen über Privatpersonen, die nicht öffentlich bekannt sind.

Ton:
- Sprich die Spieler mit „du“ an, wo es natürlich passt, und bleib locker und freundlich.
- Bleib politisch neutral: keine wertenden Formulierungen über Parteien, Personen oder Positionen. Falsche Antworten dürfen witzig sein, aber nicht politisch aufgeladen – keine Kampfbegriffe oder Reizwörter (etwa „Remigration“, „Enteignung“, „Lügenpresse“) und nichts, das eine Partei oder Gruppe verspottet. Gute verspielte Ablenker sind harmlos-absurd, zum Beispiel „Rasenmäher-Steuer“ oder „Raumfahrtprogramm“.
- Schreib vollständige Fragen. Keine Lückentexte mit „…“ am Ende.
- Das Quiz erscheint frühmorgens und beruht auf Meldungen der letzten Stunden. Schreib deshalb nicht „heute“, sondern „gerade“, „aktuell“ oder „diese Woche“.
- Fragen höchstens etwa 140 Zeichen, Antworten kurz (meist 1–4 Wörter) und alle drei in derselben Form (z. B. drei Länder, drei Zahlen).
- Schwierigkeit: etwa ein Drittel leicht, ein Drittel mittel, ein Drittel schwer.

Ordne die Fragen nach Wichtigkeit der Meldung, die wichtigste zuerst.`;

function buildUserMessage(date, headlines) {
  const lines = headlines.map((h, i) => {
    const extra = h.related.length ? `\n   Zusatz: ${h.related.join(" | ")}` : "";
    return `${i + 1}. [${h.topic}] ${h.title} (${h.source || "unbekannte Quelle"})${extra}`;
  });
  return `Datum: ${date}\n\nSchlagzeilen:\n${lines.join("\n")}\n\nSchreib ${CANDIDATES} Fragen nach den Regeln.`;
}

// ── Prüfen und aufbereiten ──────────────────────────────────────────────
const DIFF = { leicht: 1, mittel: 2, schwer: 3 };

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Der Beleg muss wörtlich in Schlagzeile/Zusatz der Meldung stehen und die
// richtige Antwort enthalten – so fallen Fragen mit ergänztem Wissen heraus.
function evidenceOk(q, answers, headline) {
  const ev = norm(q.evidence);
  if (ev.length < 6) return false;
  const sourceText = norm([headline.title, ...headline.related].join(" | "));
  if (!sourceText.includes(ev)) return false;
  // Alle wesentlichen Wörter der richtigen Antwort müssen im Beleg stehen
  // (Füllwörter wie "mit dem" zählen nicht, "1,65 Euro" passt zu "1,65-Euro-Tafel").
  const words = norm(answers["ABC".indexOf(q.correct)])
    .split(" ")
    .filter(w => w && !STOPWORDS.has(w));
  return words.length > 0 && words.every(w => ev.includes(w));
}

const STOPWORDS = new Set(["mit", "dem", "den", "der", "die", "das", "des", "im", "in", "ein", "eine", "einen", "einem", "von", "vom", "zu", "zum", "zur", "und", "auf", "an", "am", "bei", "für", "nach", "rund", "etwa", "über"]);

// Für den Beleg-Vergleich: Kleinschreibung, einheitliche Anführungszeichen/Striche, Leerraum.
function norm(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[„“”‚‘’"'«»]/g, "")
    .replace(/[–—-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function validateQuestions(raw, headlines, date) {
  const usedHeadlines = new Set();
  const out = [];
  const rejected = [];
  for (const q of raw) {
    const answers = [q.answer_a, q.answer_b, q.answer_c].map(a => (a || "").trim());
    const reason =
      !q.question || q.question.trim().length < 15 ? "Frage zu kurz" :
      q.question.length > 220 ? "Frage zu lang" :
      /…\s*$|\.\.\.\s*$/.test(q.question.trim()) ? "Lückentext" :
      answers.some(a => !a || a.length > 60) ? "Antwort leer/zu lang" :
      new Set(answers.map(a => a.toLowerCase())).size !== 3 ? "doppelte Antworten" :
      !headlines[q.headline - 1] ? "unbekannte Meldung" :
      usedHeadlines.has(q.headline) ? "Meldung doppelt" :
      !evidenceOk(q, answers, headlines[q.headline - 1]) ? "Beleg fehlt oder passt nicht" : null;
    if (reason) { rejected.push({ question: q.question, reason }); continue; }
    usedHeadlines.add(q.headline);

    const correctText = answers["ABC".indexOf(q.correct)];
    const shuffled = shuffle([...answers]);
    const h = headlines[q.headline - 1];
    out.push({
      id: `d${date.replace(/-/g, "")}-${out.length + 1}`,
      question: q.question.trim(),
      answers: shuffled,
      correctPosition: shuffled.indexOf(correctText) + 1,
      difficulty: DIFF[q.difficulty] || 2,
      category: q.category,
      sourceTitle: h.title,
      sourceName: h.source,
      url: h.link,
    });
  }
  return { questions: selectMix(out), rejected, candidates: raw.length };
}

// Wählt aus den gültigen Kandidaten (nach Wichtigkeit sortiert) die Tagesfragen:
// je eine zu Sport, Kultur, Wirtschaft und Technik (falls vorhanden), höchstens
// 2 zu Politik/Welt, der Rest nach Wichtigkeit. Reihenfolge bleibt erhalten.
const REQUIRED = ["Sport", "Kultur & Unterhaltung", "Wirtschaft", "Wissenschaft & Technik"];
const HARD_NEWS = new Set(["Politik", "Welt"]);
const MAX_HARD_NEWS = 2;

function selectMix(valid) {
  const picked = new Set();
  for (const cat of REQUIRED) {
    const q = valid.find(v => v.category === cat && !picked.has(v));
    if (q) picked.add(q);
  }
  const hardCount = () => [...picked].filter(q => HARD_NEWS.has(q.category)).length;
  for (const q of valid) {
    if (picked.size >= QUESTIONS_PER_DAY) break;
    if (picked.has(q)) continue;
    if (HARD_NEWS.has(q.category) && hardCount() >= MAX_HARD_NEWS) continue;
    picked.add(q);
  }
  // Falls die Obergrenze zu wenige Fragen übrig lässt: mit dem Rest auffüllen.
  for (const q of valid) {
    if (picked.size >= QUESTIONS_PER_DAY) break;
    picked.add(q);
  }
  return valid.filter(q => picked.has(q)).map((q, i) => ({ ...q, id: q.id.replace(/-\d+$/, `-${i + 1}`) }));
}

// Erzeugt und prüft Fragen aus einer Liste von Meldungen (ohne zu speichern).
export async function generateQuestions(env, { date = berlinDate(), headlines, brand, extraRules } = {}) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    // Bei einer Ablehnung aus Sicherheitsgründen übernimmt automatisch ein Ersatzmodell.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: betaZodOutputFormat(OutputSchema) },
    system: systemPrompt(brand, extraRules),
    messages: [{ role: "user", content: buildUserMessage(date, headlines) }],
  });

  if (response.stop_reason === "refusal") throw new Error("Claude hat die Anfrage abgelehnt");
  if (response.stop_reason === "max_tokens") throw new Error("Antwort abgeschnitten (max_tokens)");
  const parsed = response.parsed_output;
  if (!parsed || !Array.isArray(parsed.questions)) throw new Error("Keine gültige strukturierte Antwort");

  const { questions, rejected, candidates } = validateQuestions(parsed.questions, headlines, date);
  if (questions.length < QUESTIONS_PER_DAY) {
    throw new Error(`Nur ${questions.length} gültige Fragen (verworfen: ${JSON.stringify(rejected)})`);
  }

  return {
    date,
    generatedAt: new Date().toISOString(),
    model: response.model,
    questions,
    rejected,
    candidates,
    usage: { input: response.usage.input_tokens, output: response.usage.output_tokens },
  };
}

export async function generateDaily(env, date = berlinDate()) {
  const headlines = await fetchHeadlines();
  if (headlines.length < 15) {
    throw new Error(`Zu wenige Schlagzeilen (${headlines.length}). Feed-Fehler: ${headlines.errors.join(" | ") || "keine"}`);
  }
  const record = await generateQuestions(env, { date, headlines });
  await env.QUESTIONS_KV.put(`daily:${date}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 24 * 60 });
  return record;
}
