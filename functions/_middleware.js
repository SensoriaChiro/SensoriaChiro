/**
 * Preview-only robots header. Production (apex pages.dev + custom domains)
 * is indexable. Branch previews and unique deployments stay noindex.
 *
 * Live Google reviews. The floating Google reviews badge (#cbxr-widget, bottom-left)
 * and its slide-out panel have a hardcoded rating, count and 12 review cards in the
 * static HTML. When the GOOGLE_PLACES_API_KEY secret is set, this middleware:
 *   1. rewrites the badge / panel rating, stars and review count with live values, and
 *   2. adds Google reviews published since the snapshot as cards at the top of the
 *      panel, keeping the 12 static ones below.
 * Both come from ONE Google Places API (New) call (field mask rating,userRatingCount,reviews).
 * Google returns at most 5 reviews per call, so every review seen is remembered in the
 * Workers KV namespace bound as REVIEWS_KV; that also limits Google to about one call a day
 * across the whole site. If the key, KV or Google fail, the original static markup is served.
 */
import { STATIC_REVIEWS } from "./_lib/static-reviews.js";

// Any subdomain of the pages.dev host is a branch preview or a unique deployment.
const PREVIEW_HOST = /^[a-z0-9-]+\.sensoria-website\.pages\.dev$/i;

// Sensoria Chiropractic, Tallahassee (from the "Review us on Google" link in the
// badge markup: search.google.com/local/writereview?placeid=...).
// Override with the GOOGLE_PLACE_ID environment variable if it ever changes.
const DEFAULT_PLACE_ID = "ChIJSyx6RRBf7IgRiHHOm5zRJ1w";

const REFRESH_MS = 24 * 60 * 60 * 1000; // ask Google at most about once a day
const EDGE_CACHE_SECONDS = 60 * 60; // per-data-center copy of the KV state, to spare KV reads
const NO_KV_CACHE_SECONDS = 24 * 60 * 60; // without KV, the edge cache is the only memory
const FAILURE_TTL_SECONDS = 15 * 60; // failed lookup: back off 15 min, keep static markup
const GOOGLE_TIMEOUT_MS = 9000;
const MAX_STORED_REVIEWS = 100;
const READ_MORE_CHARS = 200; // the plugin shows a "Read more" button on longer reviews
const KV_KEY = "state";
const CACHE_KEY_BASE = "https://sensoria-reviews-cache.invalid/google-place-data-v5/";

let inflight = null; // de-duplicates simultaneous Google calls in one isolate

export async function onRequest(context) {
  const res = await context.next();
  const host = (context.request.headers.get("Host") || "").split(":")[0];
  const isPreview = PREVIEW_HOST.test(host);

  let out = res;
  if (isHtmlResponse(context.request, res) && context.env && context.env.GOOGLE_PLACES_API_KEY) {
    try {
      const placeId = context.env.GOOGLE_PLACE_ID || DEFAULT_PLACE_ID;
      const data = await getReviewData(context, placeId);
      if (data) out = rewriteWidget(res, data, placeId);
    } catch (_) {
      out = res; // never let the reviews widget break a page
    }
  }

  if (!isPreview) return out;
  const headers = new Headers(out.headers);
  headers.set("X-Robots-Tag", "noindex, nofollow");
  return new Response(out.body, {
    status: out.status,
    statusText: out.statusText,
    headers,
  });
}

function isHtmlResponse(request, res) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (res.status !== 200) return false;
  const type = res.headers.get("Content-Type") || "";
  return /text\/html/i.test(type);
}

/* ------------------------------------------------------------------ data */

/**
 * Returns { rating, count, reviews[] } or null.
 * Order of lookup: edge cache (1h) -> KV state (fresh for 24h) -> Google.
 */
async function getReviewData(context, placeId) {
  const env = context.env;
  const kv = env.REVIEWS_KV && typeof env.REVIEWS_KV.get === "function" ? env.REVIEWS_KV : null;
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(CACHE_KEY_BASE + encodeURIComponent(placeId));

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const data = await hit.json();
        return isValidData(data) ? data : null;
      }
    } catch (_) {
      // ignore cache read errors
    }
  }

  let state = null;
  if (kv) {
    try {
      const saved = await kv.get(KV_KEY, "json");
      if (isValidData(saved) && Number.isFinite(saved.fetchedAt)) state = saved;
    } catch (_) {
      state = null; // KV trouble: carry on without it
    }
  }

  let data;
  let ttl;
  if (state && Date.now() - state.fetchedAt < REFRESH_MS) {
    data = state;
    ttl = EDGE_CACHE_SECONDS;
  } else {
    const fresh = await fetchFromGoogleOnce(placeId, env.GOOGLE_PLACES_API_KEY);
    if (fresh) {
      data = mergeState(state, fresh);
      ttl = kv ? EDGE_CACHE_SECONDS : NO_KV_CACHE_SECONDS;
      if (kv) {
        const put = kv.put(KV_KEY, JSON.stringify(data)).catch(() => {});
        if (typeof context.waitUntil === "function") context.waitUntil(put);
        else await put;
      }
    } else {
      data = state; // Google failed: keep showing what we last knew (or the static page)
      ttl = FAILURE_TTL_SECONDS;
    }
  }

  if (cache) {
    const stored = new Response(JSON.stringify(data || { error: true }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + ttl },
    });
    const put = cache.put(cacheKey, stored).catch(() => {});
    if (typeof context.waitUntil === "function") context.waitUntil(put);
    else await put;
  }
  return data || null;
}

function fetchFromGoogleOnce(placeId, apiKey) {
  if (!inflight) {
    inflight = fetchFromGoogle(placeId, apiKey).finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

async function fetchFromGoogle(placeId, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GOOGLE_TIMEOUT_MS);
  try {
    const r = await fetch(
      "https://places.googleapis.com/v1/places/" + encodeURIComponent(placeId),
      {
        headers: {
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "rating,userRatingCount,reviews",
        },
        signal: controller.signal,
      }
    );
    if (!r.ok) return null;
    const body = await r.json();
    let diag;
    if (!Array.isArray(body.reviews)) {
      // TEMPORARY diagnostics: why did Google send no reviews?
      diag = {};
      try {
        const r2 = await fetch("https://places.googleapis.com/v1/places/" + encodeURIComponent(placeId) + "?languageCode=en&regionCode=US", {
          headers: { "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": "reviews,reviewSummary,displayName,id" },
          signal: controller.signal,
        });
        const b2 = await r2.json();
        diag.en = { status: r2.status, keys: Object.keys(b2 || {}), nReviews: Array.isArray(b2.reviews) ? b2.reviews.length : null, err: b2.error ? String(b2.error.message).slice(0, 200) : undefined, name: b2.displayName && b2.displayName.text };
      } catch (e) { diag.en = String(e).slice(0, 100); }
      try {
        const r3 = await fetch("https://maps.googleapis.com/maps/api/place/details/json?place_id=" + encodeURIComponent(placeId) + "&fields=reviews,rating,user_ratings_total&reviews_sort=newest&key=" + encodeURIComponent(apiKey), { signal: controller.signal });
        const b3 = await r3.json();
        diag.legacy = { status: r3.status, apiStatus: b3.status, err: b3.error_message ? String(b3.error_message).slice(0, 200) : undefined, nReviews: b3.result && Array.isArray(b3.result.reviews) ? b3.result.reviews.length : null };
      } catch (e) { diag.legacy = String(e).slice(0, 100); }
    }
    const data = {
      diag,
      rating: Number(body.rating),
      count: Number(body.userRatingCount),
      reviews: normalizeReviews(body.reviews),
      returnedTotal: Array.isArray(body.reviews) ? body.reviews.length : 0,
      responseKeys: Object.keys(body || {}),
    };
    return isValidData(data) ? data : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeReviews(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const r of list) {
    try {
      const a = (r && r.authorAttribution) || {};
      const text = String((r.originalText && r.originalText.text) || (r.text && r.text.text) || "").trim();
      const author = String(a.displayName || "").trim();
      const publishTime = String(r.publishTime || "");
      const rating = Math.round(Number(r.rating));
      if (!text || !author || !(rating >= 1 && rating <= 5) || !Number.isFinite(Date.parse(publishTime))) continue;
      out.push({
        id: String(r.name || author + "|" + publishTime),
        author,
        authorUri: String(a.uri || ""),
        photoUri: String(a.photoUri || ""),
        rating,
        text: text.slice(0, 4000),
        publishTime,
      });
    } catch (_) {
      // skip a malformed review
    }
  }
  return out;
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

/** Adds the reviews Google just returned to what we already remember (newest first). */
function mergeState(prev, fresh) {
  const byId = new Map();
  for (const r of (prev && prev.reviews) || []) byId.set(r.id, r);
  for (const r of fresh.reviews || []) {
    if (isStaticReview(r)) continue; // already one of the 12 baked-in cards
    byId.set(r.id, r); // new, or an edited review we already had
  }
  const reviews = [...byId.values()]
    .sort((a, b) => Date.parse(b.publishTime) - Date.parse(a.publishTime))
    .slice(0, MAX_STORED_REVIEWS);
  // lastReturned is a text-free log of what Google sent last time, handy for debugging.
  const lastReturned = (fresh.reviews || []).map((r) => ({
    id: r.id.slice(-10),
    author: r.author,
    rating: r.rating,
    publishTime: r.publishTime,
    textChars: r.text.length,
    alreadyStatic: isStaticReview(r),
  }));
  return { v: 1, fetchedAt: Date.now(), rating: fresh.rating, count: fresh.count, reviews, lastReturned, lastReturnedTotal: fresh.returnedTotal, responseKeys: fresh.responseKeys, diag: fresh.diag };
}

function norm(t) {
  return String(t).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Same author and same opening text as one of the 12 static cards. */
function isStaticReview(r) {
  const author = r.author.trim().toLowerCase();
  const text = norm(r.text).slice(0, 120);
  return STATIC_REVIEWS.some(
    (s) => s.author.trim().toLowerCase() === author && (s.text === text || s.text.startsWith(text) || text.startsWith(s.text))
  );
}

/* --------------------------------------------------------------- render */

// Star markup copied from the plugin's own badge markup.
function starSvg(kind, size) {
  if (kind === "half") {
    return (
      '<svg class="cbxr-star cbxr-star-half" width="' + size + '" height="' + size +
      '" viewBox="0 0 24 24"><use href="#cbxr-sym-star-half"/></svg>'
    );
  }
  if (kind === "empty") {
    return (
      '<svg class="cbxr-star cbxr-star-empty" width="' + size + '" height="' + size +
      '" viewBox="0 0 24 24" fill="#DAD9D6"><use href="#cbxr-sym-star-empty"/></svg>'
    );
  }
  return (
    '<svg class="cbxr-star cbxr-star-full" width="' + size + '" height="' + size +
    '" viewBox="0 0 24 24" fill="#F4B400"><use href="#cbxr-sym-star"/></svg>'
  );
}

// Five stars, each full / half / empty, rounded to the nearest half star.
function renderStars(rating, size) {
  const halves = Math.round(Math.max(0, Math.min(5, rating)) * 2) / 2;
  let html = "";
  for (let i = 1; i <= 5; i++) {
    const kind = halves >= i ? "full" : halves >= i - 0.5 ? "half" : "empty";
    html += starSvg(kind, size);
  }
  return html;
}

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hash12(s) {
  let h1 = 0xdeadbeef ^ 0;
  let h2 = 0x41c6ce57 ^ 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return ((h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0")).slice(0, 12);
}

// "in the last week", "3 weeks ago", "2 months ago", "a year ago"
function relativeTime(iso, now) {
  const days = Math.max(0, Math.floor((now - Date.parse(iso)) / 86400000));
  if (days < 7) return "in the last week";
  if (days < 30) {
    const w = Math.floor(days / 7);
    return w === 1 ? "a week ago" : w + " weeks ago";
  }
  if (days < 365) {
    const m = Math.floor(days / 30);
    return m === 1 ? "a month ago" : m + " months ago";
  }
  const y = Math.floor(days / 365);
  return y === 1 ? "a year ago" : y + " years ago";
}

const PHOTO_URL = /^https:\/\/lh3\.googleusercontent\.com\/[A-Za-z0-9_\-\/=.]+$/;
const AUTHOR_URL = /^https:\/\/www\.google\.com\/maps\/contrib\/\d+(\/reviews)?\/?(\?[A-Za-z0-9=&_.\-]*)?$/;

// Same markup and classes as the plugin's own .cbxr-review-card.
function renderCard(r, now, placeId) {
  const author = esc(r.author);
  const photo = PHOTO_URL.test(r.photoUri) ? esc(r.photoUri) : "";
  const link = AUTHOR_URL.test(r.authorUri)
    ? esc(r.authorUri)
    : "https://search.google.com/local/reviews?placeid=" + encodeURIComponent(placeId);
  const avatar = photo
    ? '<img class="cbxr-review-avatar" src="' + photo + '"\n\t\t\t\t\t\t alt="' + author +
      '" referrerpolicy="no-referrer" data-lazy-src="' + photo +
      '" /><noscript><img class="cbxr-review-avatar" src="' + photo + '"\n\t\t\t\t\t\t alt="' + author +
      '" loading="lazy" referrerpolicy="no-referrer" /></noscript>'
    : "";
  const readMore = r.text.length > READ_MORE_CHARS ? '<button class="cbxr-read-more">Read more</button>' : "";
  return (
    '<div class="cbxr-review-card" data-k="' + hash12("live:" + r.id) + '">\n' +
    '\t\t\t<div class="cbxr-review-header">\n\t\t\t\t\t\t\t\t\t' + avatar + '\n' +
    '\t\t\t\t<div class="cbxr-review-meta">\n' +
    '\t\t\t\t\t<strong class="cbxr-review-author">' + author + '</strong>\n' +
    '\t\t\t\t\t<span class="cbxr-review-time">' + esc(relativeTime(r.publishTime, now)) + '</span>\n' +
    '\t\t\t\t</div>\n\t\t\t</div>\n' +
    '\t\t\t<div class="cbxr-review-stars">' + renderStars(r.rating, 18) + '</div>\n' +
    '\t\t\t<p class="cbxr-review-text">' + esc(r.text) + '</p>\n' +
    '\t\t\t\t\t\t' + readMore + '\n' +
    '\t\t\t<div class="cbxr-review-source">\n' +
    '\t\t\t\t<svg class="cbxr-google-icon" width="16" height="16" viewBox="0 0 48 48"><use href="#cbxr-sym-google"/></svg>\n' +
    '\t\t\t\t<span class="cbxr-source-label">Posted on</span>\n' +
    '\t\t\t\t<a href="' + link + '" class="cbxr-source-link" target="_blank" rel="noopener noreferrer">Google</a>\n' +
    '\t\t\t</div>\n\t\t</div>\n'
  );
}

// Handler objects must not have a property named "text": HTMLRewriter treats a
// "text" property as a text-node handler and requires it to be a function.
class ReplaceText {
  constructor(value) {
    this.value = value;
  }
  element(el) {
    el.setInnerContent(this.value);
  }
}

class ReplaceHtml {
  constructor(html) {
    this.html = html;
  }
  element(el) {
    el.setInnerContent(this.html, { html: true });
  }
}

class PrependHtml {
  constructor(html) {
    this.html = html;
  }
  element(el) {
    el.prepend(this.html, { html: true });
  }
}

function rewriteWidget(res, data, placeId) {
  const { rating, count } = data;
  const ratingText = rating.toFixed(1);
  const badgeCount = count + (count === 1 ? " review" : " reviews");
  const summaryCount = "(" + count + ")";
  const rw = new HTMLRewriter()
    .on("#cbxr-widget .cbxr-badge-rating", new ReplaceText(ratingText))
    .on("#cbxr-widget .cbxr-badge-count", new ReplaceText(badgeCount))
    .on("#cbxr-widget .cbxr-badge-stars", new ReplaceHtml(renderStars(rating, 22)))
    .on("#cbxr-widget .cbxr-summary-number", new ReplaceText(ratingText))
    .on("#cbxr-widget .cbxr-summary-count", new ReplaceText(summaryCount))
    .on("#cbxr-widget .cbxr-summary-stars", new ReplaceHtml(renderStars(rating, 18)));

  try {
    const now = Date.now();
    const cards = (data.reviews || [])
      .filter((r) => r && r.text && r.author && !isStaticReview(r))
      .sort((a, b) => Date.parse(b.publishTime) - Date.parse(a.publishTime))
      .map((r) => renderCard(r, now, placeId))
      .join("");
    if (cards) rw.on("#cbxr-widget .cbxr-reviews-list", new PrependHtml(cards));
  } catch (_) {
    // if the cards can't be built, the panel keeps its 12 static ones
  }
  return rw.transform(res);
}
