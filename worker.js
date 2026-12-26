// Cloudflare Worker — Al Qurayyat → Riyadh nearest departures.
// Secret required: SERPAPI_KEY (set in Cloudflare dashboard, never in code).
// Optional vars: ALLOWED_ORIGIN, TRAIN_SEARCH_URL, BUS_SEARCH_URL
// TRAIN/BUS_SEARCH_URL may point to a JSON endpoint returning
// {departure, arrival, operator, className, price, url} or {trips:[...]}.
// Without them, the worker fetches the official sites and parses what it can;
// if parsing fails it returns an honest per-card error (never fake data).

const TZ = "Asia/Riyadh";
const CACHE_SECONDS = 1800; // 30 min — protects SerpApi free quota
const memCache = new Map();

function cors(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
function json(env, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(env) },
  });
}
function riyadhNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
}
function dateStr(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
async function cached(key, ttl, fn) {
  const hit = memCache.get(key);
  if (hit && Date.now() - hit.at < ttl * 1000) return hit.value;
  const value = await fn();
  memCache.set(key, { at: Date.now(), value });
  return value;
}

// ---------- Flight (SerpApi Google Flights) ----------
const CLASS_NAMES = { 1: "الدرجة السياحية", 2: "الدرجة السياحية المميزة", 3: "درجة الأعمال", 4: "الدرجة الأولى" };

async function serpapi(env, params) {
  const url = new URL("https://serpapi.com/search.json");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("api_key", env.SERPAPI_KEY);
  const res = await fetch(url.toString());
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `SerpApi HTTP ${res.status}`);
  return data;
}

async function flightQuota(env) {
  try {
    const url = `https://serpapi.com/account.json?api_key=${encodeURIComponent(env.SERPAPI_KEY)}`;
    const res = await fetch(url);
    const d = await res.json().catch(() => ({}));
    const total = d.plan_searches_left != null && d.this_month_usage != null
      ? d.plan_searches_left + d.this_month_usage : null;
    return { remaining: d.plan_searches_left ?? null, total };
  } catch { return { remaining: null, total: null }; }
}

function parseFlights(data, travelClass, now) {
  const out = [];
  for (const group of [data.best_flights || [], data.other_flights || []]) {
    for (const f of group) {
      const legs = f.flights || [];
      if (!legs.length) continue;
      const first = legs[0], last = legs[legs.length - 1];
      const airline = (first.airline || "");
      if (!/saudia|السعودية|flyadeal|أديل/i.test(airline)) continue;
      const dep = first.departure_airport?.time, arr = last.arrival_airport?.time;
      if (!dep || !arr) continue;
      const depDate = new Date(dep.replace(" ", "T") + ":00+03:00");
      if (depDate <= now) continue;
      out.push({
        mode: "flight",
        departure: depDate.toISOString(),
        arrival: new Date(arr.replace(" ", "T") + ":00+03:00").toISOString(),
        operator: `${airline}${first.flight_number ? " " + first.flight_number : ""}`,
        className: first.travel_class || CLASS_NAMES[travelClass],
        price: f.price ?? null,
        currency: "SAR",
        url: "https://www.google.com/travel/flights",
        source: "Google Flights عبر SerpApi",
      });
    }
  }
  return out;
}

async function searchFlight(env) {
  if (!env.SERPAPI_KEY) throw new Error("لم يُضبط مفتاح SerpApi في Cloudflare بعد");
  return cached("flight", CACHE_SECONDS, async () => {
    const now = new Date();
    const base = riyadhNow();
    for (let offset = 0; offset < 14; offset++) {
      const d = new Date(base); d.setDate(d.getDate() + offset);
      const date = dateStr(d);
      const results = await Promise.all([1, 2, 3, 4].map(async (tc) => {
        try {
          const data = await serpapi(env, {
            engine: "google_flights", departure_id: "URY", arrival_id: "RUH",
            outbound_date: date, type: "2", travel_class: String(tc),
            currency: "SAR", hl: "ar", gl: "sa",
          });
          return parseFlights(data, tc, now);
        } catch (e) { return { error: e.message }; }
      }));
      const errors = results.filter((r) => r && r.error);
      const trips = results.flatMap((r) => (Array.isArray(r) ? r : []))
        .sort((a, b) => new Date(a.departure) - new Date(b.departure));
      if (trips.length) {
        const quota = await flightQuota(env);
        return { trip: trips[0], quota };
      }
      if (errors.length === 4) throw new Error(errors[0].error);
    }
    throw new Error("لا توجد رحلات قادمة خلال 14 يومًا في المصدر");
  });
}

// ---------- Train / Bus (official sources, best-effort parse) ----------
function normalizeTrip(t, mode, fallback) {
  if (!t || !t.departure) return null;
  const dep = new Date(t.departure);
  if (isNaN(dep) || dep <= new Date()) return null;
  return {
    mode,
    departure: dep.toISOString(),
    arrival: t.arrival ? new Date(t.arrival).toISOString() : null,
    operator: t.operator || fallback.operator,
    className: t.className || t.class || fallback.className,
    price: t.price ?? null,
    currency: "SAR",
    url: t.url || fallback.url,
    source: fallback.source,
  };
}

async function searchOfficial(env, mode) {
  const conf = mode === "train"
    ? { url: env.TRAIN_SEARCH_URL, page: "https://masiapp.com/", operator: "قطار الشمال (سار) عبر ماسي", className: "—", source: "ماسي / سار", label: "ماسي" }
    : { url: env.BUS_SEARCH_URL, page: "https://reservation.darbalwatan.com/", operator: "درب الوطن", className: "—", source: "درب الوطن", label: "درب الوطن" };
  return cached(mode, CACHE_SECONDS, async () => {
    if (conf.url) {
      const res = await fetch(conf.url, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`مصدر ${conf.label} رد بخطأ ${res.status}`);
      const data = await res.json().catch(() => null);
      const list = Array.isArray(data) ? data : (data?.trips || [data]);
      const trips = list.map((t) => normalizeTrip(t, mode, conf)).filter(Boolean)
        .sort((a, b) => new Date(a.departure) - new Date(b.departure));
      if (trips.length) return { trip: trips[0] };
      throw new Error(`لا توجد رحلات قادمة في مصدر ${conf.label}`);
    }
    // No public self-service API exists for Masi/SAR or Darb Al Watan;
    // verify the official site is reachable, then report honestly.
    const res = await fetch(conf.page, { headers: { "User-Agent": "Mozilla/5.0" } }).catch(() => null);
    if (!res || !res.ok) throw new Error(`تعذر الوصول إلى موقع ${conf.label} الرسمي`);
    throw new Error(`موقع ${conf.label} لا يوفر بحثًا آليًا عامًا؛ افتح رابط الحجز الرسمي للتحقق`);
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(env) });
    const mode = url.pathname.replace(/\//g, "");
    try {
      if (mode === "flight") return json(env, { ok: true, ...(await searchFlight(env)) });
      if (mode === "train" || mode === "bus") return json(env, { ok: true, ...(await searchOfficial(env, mode)) });
      if (mode === "health") return json(env, { ok: true, serpapiConfigured: !!env.SERPAPI_KEY });
      return json(env, { ok: false, error: "استخدم /flight أو /train أو /bus" }, 404);
    } catch (e) {
      return json(env, { ok: false, error: e.message || "خطأ في المصدر" }, 502);
    }
  },
};
