import { generateDaily, berlinDate } from "./daily.js";

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS_HEADERS, ...extraHeaders } });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Admin-Aufrufe (Tagesquiz neu erzeugen / Frage löschen) brauchen das Secret ADMIN_TOKEN.
function isAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  return Boolean(env.ADMIN_TOKEN) && auth === `Bearer ${env.ADMIN_TOKEN}`;
}

async function handleDaily(url, env) {
  const date = url.searchParams.get('date') || berlinDate();
  if (!DATE_RE.test(date)) return json({ error: 'Ungültiges Datum' }, 400);
  const record = await env.QUESTIONS_KV.get(`daily:${date}`, 'json');
  if (!record) return json({ error: 'Noch kein Tagesquiz für dieses Datum' }, 404, { 'Cache-Control': 'max-age=60' });
  return json({ date: record.date, questions: record.questions }, 200, { 'Cache-Control': 'max-age=300' });
}

async function handleAdmin(request, url, env) {
  if (!isAdmin(request, env)) return json({ error: 'Nicht erlaubt' }, 403);
  if (request.method !== 'POST') return json({ error: 'Nur POST' }, 405);
  const date = url.searchParams.get('date') || berlinDate();
  if (!DATE_RE.test(date)) return json({ error: 'Ungültiges Datum' }, 400);

  if (url.pathname === '/admin/daily/generate') {
    try {
      const record = await generateDaily(env, date);
      return json(record);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  }

  if (url.pathname === '/admin/daily/remove') {
    const id = url.searchParams.get('id');
    const record = await env.QUESTIONS_KV.get(`daily:${date}`, 'json');
    if (!record) return json({ error: 'Kein Tagesquiz für dieses Datum' }, 404);
    const before = record.questions.length;
    record.questions = record.questions.filter(q => q.id !== id);
    if (record.questions.length === before) return json({ error: `Frage ${id} nicht gefunden` }, 404);
    await env.QUESTIONS_KV.put(`daily:${date}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 24 * 60 });
    return json({ removed: id, remaining: record.questions.length });
  }

  return json({ error: 'Unbekannter Admin-Aufruf' }, 404);
}

async function handleQuestions(url, env) {
  const all = url.searchParams.get('all') === '1';
  const count = all ? Infinity : Math.min(parseInt(url.searchParams.get('count') || '20'), 50);
  const level = url.searchParams.get('level'); // optional filter

  const raw = await env.QUESTIONS_KV.get('questions', 'json');
  if (!raw) return json({ error: 'No questions found' }, 500);

  let pool = raw;
  if (level) {
    pool = pool.filter(q => String(q.level) === level);
  }

  if (all) {
    // Deterministic sort by ID for full-pool browsing
    pool.sort((a, b) => a.id - b.id);
  } else {
    // Fisher-Yates shuffle for random quiz batches
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
  }

  return json(all ? pool : pool.slice(0, count));
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    if (url.pathname === '/daily') return handleDaily(url, env);
    if (url.pathname.startsWith('/admin/')) return handleAdmin(request, url, env);
    return handleQuestions(url, env);
  },

  // Cron (siehe wrangler.toml): erzeugt das Tagesquiz frühmorgens, falls es
  // für heute noch keins gibt.
  async scheduled(event, env, ctx) {
    const date = berlinDate();
    const existing = await env.QUESTIONS_KV.get(`daily:${date}`);
    if (existing) return;
    ctx.waitUntil(generateDaily(env, date).then(
      r => console.log(`Tagesquiz ${date}: ${r.questions.length} Fragen, ${r.rejected.length} verworfen`),
      e => console.error(`Tagesquiz ${date} fehlgeschlagen:`, e.message || e)
    ));
  },
};
