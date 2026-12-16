/**
 * Live Google reviews data (shared by functions/api/reviews.js).
 *
 *   - Primary source: Google Business Profile API (owner access), via the OAuth refresh token in
 *     GBP_CLIENT_ID / GBP_CLIENT_SECRET / GBP_REFRESH_TOKEN. Kept in Workers KV (binding
 *     REVIEWS_KV) and refreshed about every 6 hours, with a 10-minute per-data-center copy.
 *   - Secondary source (badge numbers only): Google Places API (New) with GOOGLE_PLACES_API_KEY.
 */
import { STATIC_REVIEWS } from "./static-reviews.js";

// Sensoria Chiropractic, Tallahassee.
const DEFAULT_PLACE_ID = "ChIJSyx6RRBf7IgRiHHOm5zRJ1w"; // Places API; also used for review links
const DEFAULT_GBP_ACCOUNT = "accounts/106203884825733605108";
const DEFAULT_GBP_LOCATION = "locations/17329106006868520342";

const GBP_REFRESH_MS = 6 * 60 * 60 * 1000; // ask Google about every 6 hours
const GBP_STALE_MAX_MS = 30 * 24 * 60 * 60 * 1000; // never show KV data older than 30 days
const EDGE_CACHE_SECONDS = 10 * 60; // per-data-center copy, spares KV reads
const FAILURE_TTL_SECONDS = 15 * 60; // after a failure, retry Google after ~15 min
const GOOGLE_TIMEOUT_MS = 4000;
const PLACES_TTL_SECONDS = 24 * 60 * 60;
const KV_KEY = "gbp-state-v2"; // v2 adds staticTimes (dates of the 12 baked-in cards)
const MAX_NEW_CARDS = 20;
const MAX_REVIEW_PAGES = 4;
const READ_MORE_CHARS = 200; // the plugin shows "Read more" on longer panel reviews
// Fallback if none of the API reviews can be matched to the 12 static cards:
// creation time of the newest static card (Mac Davison).
const DEFAULT_SNAPSHOT_CUTOFF = "2026-10-24T17:21:52Z";
const EDGE_KEY_GBP = "https://sensoria-reviews-cache.invalid/gbp-v2";
const EDGE_KEY_PLACES = "https://sensoria-reviews-cache.invalid/google-place-rating/";

/* ------------------------------------------------------------------ data */

function waitUntil(context, p) {
  if (typeof context.waitUntil === "function") context.waitUntil(p);
  return p;
}

async function edgeGet(key) {
  try {
    const cache = typeof caches !== "undefined" ? caches.default : null;
    if (!cache) return undefined;
    const hit = await cache.match(new Request(key));
    return hit ? await hit.json() : undefined;
  } catch (_) {
    return undefined;
  }
}

function edgePut(context, key, value, ttl) {
  try {
    const cache = typeof caches !== "undefined" ? caches.default : null;
    if (!cache) return;
    const resp = new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + ttl },
    });
    waitUntil(context, cache.put(new Request(key), resp).catch(() => {}));
  } catch (_) {
    // ignore
  }
}

function hasGbp(env) {
  return !!(env.GBP_CLIENT_ID && env.GBP_CLIENT_SECRET && env.GBP_REFRESH_TOKEN);
}

/** Returns { rating, count, reviews[], staticTimes? } or null for "leave static". */
export async function getReviewData(context) {
  const env = context.env;
  if (hasGbp(env)) {
    const gbp = await getGbpData(context);
    if (gbp) return gbp;
  }
  if (env.GOOGLE_PLACES_API_KEY) {
    const places = await getPlacesData(context, env.GOOGLE_PLACE_ID || DEFAULT_PLACE_ID);
    if (places) return { rating: places.rating, count: places.count, reviews: [] };
  }
  return null;
}

let gbpInflight = null; // de-duplicates simultaneous refreshes in one isolate

/** Business Profile data: edge cache (10 min) -> KV (fresh for 6h) -> Google -> stale KV. */
async function getGbpData(context) {
  const env = context.env;
  const kv = env.REVIEWS_KV && typeof env.REVIEWS_KV.get === "function" ? env.REVIEWS_KV : null;

  const edge = await edgeGet(EDGE_KEY_GBP);
  if (edge !== undefined) return isValidData(edge) ? edge : null;

  let state = null;
  if (kv) {
    try {
      const saved = await kv.get(KV_KEY, "json");
      if (isValidData(saved) && Number.isFinite(saved.fetchedAt)) state = saved;
    } catch (_) {
      state = null; // KV trouble: carry on without it
    }
  }
  const age = state ? Date.now() - state.fetchedAt : Infinity;
  if (state && age < GBP_REFRESH_MS) {
    edgePut(context, EDGE_KEY_GBP, state, EDGE_CACHE_SECONDS);
    return state;
  }

  if (!gbpInflight) {
    gbpInflight = fetchGbp(env).finally(() => {
      gbpInflight = null;
    });
  }
  const fresh = await gbpInflight;
  if (fresh) {
    if (kv) waitUntil(context, kv.put(KV_KEY, JSON.stringify(fresh)).catch(() => {}));
    edgePut(context, EDGE_KEY_GBP, fresh, EDGE_CACHE_SECONDS);
    return fresh;
  }
  // Google failed: keep the last good data if it isn't too old, else static markup.
  const fallback = state && age < GBP_STALE_MAX_MS ? state : null;
  edgePut(context, EDGE_KEY_GBP, fallback || { error: true }, FAILURE_TTL_SECONDS);
  return fallback;
}

async function fetchWithTimeout(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GOOGLE_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGbp(env) {
  try {
    // 1. Short-lived access token from the long-lived refresh token.
    const tokenRes = await fetchWithTimeout("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GBP_CLIENT_ID,
        client_secret: env.GBP_CLIENT_SECRET,
        refresh_token: env.GBP_REFRESH_TOKEN,
        grant_type: "refresh_token",
      }).toString(),
    });
    if (!tokenRes.ok) return null;
    const token = (await tokenRes.json()).access_token;
    if (!token) return null;

    // 2. All reviews (50 per page, follow nextPageToken; 94 today = 2 pages) plus the
    //    overall rating and count, so the 12 baked-in cards can be dated too.
    const account = env.GBP_ACCOUNT || DEFAULT_GBP_ACCOUNT;
    const location = env.GBP_LOCATION || DEFAULT_GBP_LOCATION;
    const base =
      "https://mybusiness.googleapis.com/v4/" + account + "/" + location +
      "/reviews?pageSize=50&orderBy=" + encodeURIComponent("updateTime desc");
    let body = null;
    const rawReviews = [];
    let pageToken = "";
    for (let page = 0; page < MAX_REVIEW_PAGES; page++) {
      const r = await fetchWithTimeout(
        base + (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : ""),
        { headers: { Authorization: "Bearer " + token } }
      );
      if (!r.ok) {
        if (page === 0) return null;
        break; // later page failed: use what we have
      }
      const b = await r.json();
      if (page === 0) body = b;
      if (Array.isArray(b.reviews)) rawReviews.push(...b.reviews);
      pageToken = typeof b.nextPageToken === "string" ? b.nextPageToken : "";
      if (!pageToken) break;
    }
    const all = normalizeGbpReviews(rawReviews);
    const data = {
      v: 1,
      source: "gbp",
      fetchedAt: Date.now(),
      rating: Number(body.averageRating),
      count: Number(body.totalReviewCount),
      returned: rawReviews.length,
      reviews: selectNewReviews(all),
      staticTimes: collectStaticTimes(all),
    };
    return isValidData(data) ? data : null;
  } catch (_) {
    return null;
  }
}

const STAR_WORDS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

// Google appends translations as "...(Translated by Google)...(Original)\n<original>".
function originalText(comment) {
  const s = String(comment || "");
  const i = s.indexOf("(Original)");
  if (i !== -1) return s.slice(i + "(Original)".length).trim();
  return s.replace(/^\(Translated by Google\)\s*/, "").trim();
}

function normalizeGbpReviews(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const r of list) {
    try {
      const reviewer = (r && r.reviewer) || {};
      const rating = STAR_WORDS[r.starRating] || 0;
      const text = originalText(r.comment).slice(0, 4000);
      const author = String(reviewer.displayName || "").trim();
      const createTime = String(r.createTime || "");
      if (!author || reviewer.isAnonymous || !Number.isFinite(Date.parse(createTime))) continue;
      out.push({
        id: String(r.reviewId || r.name || author + "|" + createTime),
        author,
        photoUri: String(reviewer.profilePhotoUrl || ""),
        rating,
        text,
        createTime,
      });
    } catch (_) {
      // skip a malformed review
    }
  }
  return out;
}

/**
 * Reviews worth adding above the 12 baked-in cards: 4-5 stars, with text, not one of the
 * 12, and posted after them (so the panel stays in date order). The cut-off is the newest
 * creation time among the API reviews that match a baked-in card.
 */
function selectNewReviews(all) {
  let cutoff = Date.parse(DEFAULT_SNAPSHOT_CUTOFF);
  const matched = all.filter((r) => r.text && isStaticReview(r)).map((r) => Date.parse(r.createTime));
  if (matched.length) cutoff = Math.max(...matched);
  return all
    .filter((r) => r.rating >= 4 && r.text && !isStaticReview(r) && Date.parse(r.createTime) > cutoff)
    .sort((a, b) => Date.parse(b.createTime) - Date.parse(a.createTime))
    .slice(0, MAX_NEW_CARDS);
}

/** Places API (New): badge numbers only. Cached ~24h per data center. */
async function getPlacesData(context, placeId) {
  const key = EDGE_KEY_PLACES + encodeURIComponent(placeId);
  const edge = await edgeGet(key);
  if (edge !== undefined) return isValidData(edge) ? edge : null;
  let data = null;
  try {
    const r = await fetchWithTimeout("https://places.googleapis.com/v1/places/" + encodeURIComponent(placeId), {
      headers: {
        "X-Goog-Api-Key": context.env.GOOGLE_PLACES_API_KEY,
        "X-Goog-FieldMask": "rating,userRatingCount",
      },
    });
    if (r.ok) {
      const body = await r.json();
      data = { rating: Number(body.rating), count: Number(body.userRatingCount) };
      if (!isValidData(data)) data = null;
    }
  } catch (_) {
    data = null;
  }
  edgePut(context, key, data || { error: true }, data ? PLACES_TTL_SECONDS : FAILURE_TTL_SECONDS);
  return data;
}

function isValidData(d) {
  return (
    !!d &&
    typeof d.rating === "number" &&
    Number.isFinite(d.rating) &&
    d.rating > 0 &&
    d.rating <= 5 &&
    typeof d.count === "number" &&
    Number.isInteger(d.count) &&
    d.count > 0 &&
    (d.reviews === undefined || Array.isArray(d.reviews))
  );
}

function norm(t) {
  return String(t).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Same author and same opening text as one of the 12 static cards. */
function isStaticReview(r) {
  const author = r.author.trim().toLowerCase();
  const text = norm(r.text).slice(0, 120);
  if (!text) return false;
  return STATIC_REVIEWS.some(
    (s) => s.author.trim().toLowerCase() === author && (s.text === text || s.text.startsWith(text) || text.startsWith(s.text))
  );
}

/** Creation times of the 12 baked-in cards, looked up in the API's reviews (same author + opening text). */
function collectStaticTimes(all) {
  return STATIC_REVIEWS.map((s) => {
    const hit = all.find((r) => r.text && matchesStatic(s, r));
    return hit ? hit.createTime : null;
  });
}

function matchesStatic(s, r) {
  const text = norm(r.text).slice(0, 120);
  if (!text) return false;
  return (
    s.author.trim().toLowerCase() === r.author.trim().toLowerCase() &&
    (s.text === text || s.text.startsWith(text) || text.startsWith(s.text))
  );
}

