// Vercel serverless function: proxies a prompt to the Claude API with the API key kept
// server-side (set as the ANTHROPIC_API_KEY environment variable in the Vercel project,
// never in this file or in the front-end). The client only ever sends plain text; the
// model and token cap are fixed here so a visitor can't request an expensive model or a
// huge response against your key.
//
// Model choice: Haiku, deliberately - this endpoint has no auth and anyone visiting the
// public site can call it, so cost-per-request is kept low by design. Swap MODEL below
// if you want higher-quality answers and are comfortable with the cost tradeoff.
//
// Abuse protection (the endpoint is public, so this is what stands between a script and
// your Anthropic bill):
// 1. Origin check on the server. The CORS header alone only stops other websites'
//    browser code; a script (curl, Python) ignores CORS entirely. Requests whose Origin
//    or Referer isn't an allowed origin are now rejected before any spend.
//    A determined attacker can forge these headers, so this is a speed bump, not a lock.
// 2. Rate limits: per IP (RATE_PER_IP requests per RATE_WINDOW_MS) and a daily cap per
//    server instance (DAILY_CAP). These counters live in the function's memory, so they
//    reset when Vercel starts a fresh instance and are not shared between instances.
//    For a hard guarantee, also set a monthly spend limit in the Anthropic Console and,
//    if traffic grows, move the counters to a shared store or Vercel's firewall rate
//    limiting.

const MODEL = 'claude-haiku-4-5-20251001';
const MAX_TOKENS = 500;
const MAX_PROMPT_CHARS = 4000;

// Restrict to your deployed GitHub Pages origin (plus local development). Update this if
// you fork/rename the repo or host the front-end elsewhere.
const ALLOWED_ORIGINS = [
  'https://basusrinjal-arch.github.io',
  'http://localhost:8931',
  'http://localhost:8000',
  'http://127.0.0.1:8931',
  'http://127.0.0.1:8000'
];

const RATE_PER_IP = 10;                 // requests...
const RATE_WINDOW_MS = 10 * 60 * 1000;  // ...per 10 minutes, per IP
const DAILY_CAP = 300;                  // requests per instance per UTC day

const limiter = { ips: new Map(), day: '', dayCount: 0 };

function requestOrigin(req) {
  const h = (req && req.headers) || {};
  if (h.origin) return String(h.origin);
  if (h.referer) { try { return new URL(String(h.referer)).origin; } catch (e) { return ''; } }
  return '';
}

function clientIP(req) {
  const h = (req && req.headers) || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(h['x-real-ip'] || '') || 'unknown';
}

// Returns null if allowed, or { status, error, retryAfter } if not. Records the request.
function checkRate(ip, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (limiter.day !== day) { limiter.day = day; limiter.dayCount = 0; }
  if (limiter.dayCount >= DAILY_CAP) {
    return { status: 429, error: 'The AI feature has reached its daily limit. Please try again tomorrow.', retryAfter: 3600 };
  }
  const recent = (limiter.ips.get(ip) || []).filter(function (t) { return now - t < RATE_WINDOW_MS; });
  if (recent.length >= RATE_PER_IP) {
    const retryAfter = Math.ceil((RATE_WINDOW_MS - (now - recent[0])) / 1000);
    limiter.ips.set(ip, recent);
    return { status: 429, error: 'Too many AI requests from your network. Try again in ' + Math.ceil(retryAfter / 60) + ' minute(s).', retryAfter: retryAfter };
  }
  recent.push(now);
  limiter.ips.set(ip, recent);
  limiter.dayCount++;
  if (limiter.ips.size > 5000) { // keep memory bounded
    for (const [k, v] of limiter.ips) { if (!v.length || now - v[v.length - 1] >= RATE_WINDOW_MS) limiter.ips.delete(k); }
  }
  return null;
}

function resetLimiter() { limiter.ips.clear(); limiter.day = ''; limiter.dayCount = 0; }

function getEnv(name) {
  return (typeof process !== 'undefined' && process.env) ? process.env[name] : undefined;
}

async function handler(req, res) {
  const origin = requestOrigin(req);
  const allowed = ALLOWED_ORIGINS.indexOf(origin) !== -1;
  res.setHeader('Access-Control-Allow-Origin', allowed ? origin : ALLOWED_ORIGINS[0]);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  if (!allowed) { res.status(403).json({ error: 'Requests are only accepted from the FINTERM INDIA site.' }); return; }

  const apiKey = getEnv('ANTHROPIC_API_KEY');
  if (!apiKey) { res.status(500).json({ error: 'Server misconfigured: ANTHROPIC_API_KEY is not set in the Vercel project.' }); return; }

  const prompt = req.body && req.body.prompt;
  if (!prompt || typeof prompt !== 'string' || prompt.length > MAX_PROMPT_CHARS) {
    res.status(400).json({ error: 'Missing or invalid "prompt" (must be a string under ' + MAX_PROMPT_CHARS + ' chars).' });
    return;
  }

  const limited = checkRate(clientIP(req), Date.now());
  if (limited) {
    res.setHeader('Retry-After', String(limited.retryAfter));
    res.status(limited.status).json({ error: limited.error });
    return;
  }

  try {
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    const data = await upstream.json();
    if (!upstream.ok) {
      // Don't echo upstream error details (account/billing info) to the public.
      res.status(upstream.status === 429 || upstream.status === 529 ? 503 : 502)
        .json({ error: 'The AI service is unavailable right now (upstream ' + upstream.status + '). Please try again later.' });
      return;
    }
    res.status(200).json({ content: data.content });
  } catch (e) {
    res.status(502).json({ error: 'Upstream request to Claude API failed.' });
  }
}

handler._test = { checkRate: checkRate, resetLimiter: resetLimiter, requestOrigin: requestOrigin, clientIP: clientIP,
  RATE_PER_IP: RATE_PER_IP, DAILY_CAP: DAILY_CAP, ALLOWED_ORIGINS: ALLOWED_ORIGINS };

if (typeof module !== 'undefined' && module.exports) module.exports = handler;
