/**
 * Sensoria site middleware (Cloudflare Pages Functions).
 *
 * 1. www.sensoriachiropractic.com -> apex redirect.
 * 2. Preview-only robots header: branch previews and unique deployments are noindex;
 *    production (apex pages.dev + custom domain) stays indexable.
 * 3. Live Google reviews. The floating badge (#cbxr-widget, bottom-left), its slide-out
 *    panel, and the rating summary on /leave-a-review/ and /testimonials/ have a hardcoded
 *    rating, count and 12 review cards (the old WordPress plugin snapshot). This middleware
 *    rewrites them with HTMLRewriter using live data:
 *      - Primary source: Google Business Profile API (owner access), via the OAuth refresh
 *        token in GBP_CLIENT_ID / GBP_CLIENT_SECRET / GBP_REFRESH_TOKEN. It returns the
 *        rating, total count and the reviews themselves, newest first.
 *        Result is kept in Workers KV (binding REVIEWS_KV) and refreshed about every 6 hours.
 *        Reviews posted after the 12 baked-in cards (4-5 stars, with text) are added on top of
 *        the panel and of the /testimonials/ grid.
 *      - Secondary source (badge numbers only): Google Places API (New) with
 *        GOOGLE_PLACES_API_KEY, used only if the Business Profile path is unavailable.
 *    Any failure leaves the original static markup in place.
 */
import { STATIC_REVIEWS } from "./_lib/static-reviews.js";

// Any subdomain of the pages.dev host is a branch preview or a unique deployment.
const PREVIEW_HOST = /^[a-z0-9-]+\.sensoria-website\.pages\.dev$/i;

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

// www.sensoriachiropractic.com -> sensoriachiropractic.com (permanent, path and
// query kept). Only that exact host is redirected, so *.pages.dev previews and the
// apex domain are never touched. GET/HEAD get a 301; other methods (e.g. the
// contact form POST) get a 308 so the method and body survive the redirect.
const WWW_HOST = "www.sensoriachiropractic.com";
const APEX_ORIGIN = "https://sensoriachiropractic.com";

function wwwRedirect(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return null;
  }
  if (url.hostname.toLowerCase() !== WWW_HOST) return null;
  const status = request.method === "GET" || request.method === "HEAD" ? 301 : 308;
  return new Response(null, {
    status,
    headers: { Location: APEX_ORIGIN + url.pathname + url.search },
  });
}

export async function onRequest(context) {
  const redirect = wwwRedirect(context.request);
  if (redirect) return redirect;

  const res = await context.next();
  const host = (context.request.headers.get("Host") || "").split(":")[0];
  const isPreview = PREVIEW_HOST.test(host);

  let out = res;
  if (isHtmlResponse(context.request, res) && context.env) {
    try {
      const data = await getReviewData(context);
      if (data) {
        out = rewriteReviews(res, data);
        out = await sortReviewCardsResponse(out, data); // newest first, undated cards last
      } else out = blankStaticTimes(res); // no live data: never show the frozen "in the last week"
    } catch (_) {
      // never let the reviews widget break a page, but still drop the frozen dates
      try { out = blankStaticTimes(res); } catch (_) { out = res; }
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
  // 200 pages and the branded 404 page both carry the review badge.
  if (res.status !== 200 && res.status !== 404) return false;
  const type = res.headers.get("Content-Type") || "";
  return /text\/html/i.test(type);
}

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

/** Returns { rating, count, reviews[] } (reviews may be empty) or null for "leave static". */
async function getReviewData(context) {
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

/**
 * Fixes the time label of the 12 review cards baked into each page (the old plugin snapshot,
 * frozen at "in the last week" or a raw timestamp). Each card is matched to its entry in
 * STATIC_REVIEWS by author name plus opening text, and its .cbxr-review-time becomes the real
 * relative date from Google (staticTimes, same order as STATIC_REVIEWS). If the date is unknown
 * the label is blanked rather than showing a wrong one. Cards injected by this middleware
 * (data-gbp="1") already carry the right date and are left alone.
 * The author comes before the time label inside a card, so it is known by then.
 */
class StaticCardDates {
  constructor(staticTimes, now) {
    this.times = Array.isArray(staticTimes) ? staticTimes : [];
    this.now = now;
    this.card = null; // { injected, author, text, capture }
  }
  element(el) {
    const cls = (el.getAttribute("class") || "").split(/\s+/);
    if (el.tagName === "div" && cls.includes("cbxr-review-card")) {
      const card = { injected: el.getAttribute("data-gbp") === "1", author: "", text: "", capture: null };
      this.card = card;
      el.onEndTag(() => {
        if (this.card === card) this.card = null;
      });
      return;
    }
    const card = this.card;
    if (!card || card.injected) return; // outside a card, or a card this middleware added
    if (cls.includes("cbxr-review-author")) this.capture(el, card, "author");
    else if (cls.includes("cbxr-review-text")) this.capture(el, card, "text");
    else if (cls.includes("cbxr-review-time")) {
      const idx = this.findStatic(card);
      if (idx === -1) return; // not one of the baked-in cards
      const iso = this.times[idx];
      el.setInnerContent(iso && Number.isFinite(Date.parse(iso)) ? relativeTime(iso, this.now) : "");
    }
  }
  capture(el, card, field) {
    card.capture = field;
    el.onEndTag(() => {
      if (card.capture === field) card.capture = null;
    });
  }
  text(t) {
    if (this.card && this.card.capture) this.card[this.card.capture] += t.text;
  }
  findStatic(card) {
    const author = decodeEntities(card.author).trim().toLowerCase();
    if (!author) return -1;
    const text = norm(decodeEntities(card.text)).slice(0, 120);
    const sameAuthor = [];
    STATIC_REVIEWS.forEach((st, i) => {
      if (st.author.trim().toLowerCase() === author) sameAuthor.push(i);
    });
    if (!sameAuthor.length) return -1;
    if (text) {
      for (const i of sameAuthor) {
        if (matchesStatic(STATIC_REVIEWS[i], { author, text })) return i;
      }
    }
    // Text not seen yet (it follows the time label) or edited: fall back to the author
    // when that author has exactly one baked-in card.
    return sameAuthor.length === 1 ? sameAuthor[0] : -1;
  }
}

function decodeEntities(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function addStaticDateHandlers(rw, staticTimes, now) {
  const h = new StaticCardDates(staticTimes, now);
  // One selector list, so the handler sees each node once (registering it per
  // selector would deliver every text chunk once per matching selector).
  return rw.on(
    ".cbxr-review-card, .cbxr-review-card .cbxr-review-author, .cbxr-review-card .cbxr-review-text, .cbxr-review-card .cbxr-review-time",
    h
  );
}

function blankStaticTimes(res) {
  return addStaticDateHandlers(new HTMLRewriter(), [], Date.now()).transform(res);
}

/* ------------------------------------------------------- newest-first order */

// Sorts the review cards inside every .cbxr-reviews-list (slide-out panel) and
// .cbxr-inline-grid (/testimonials/ grid) newest-first by Google createTime. Cards with no
// known date go last, in their original order. Other children (the panel's .cbxr-more
// "See all reviews" line) keep their place after the cards. A string pass on the
// already-rewritten HTML, so it covers injected and baked-in cards alike.
const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

// Lower bound for the scan: the "<" that opens the earliest element whose class list can
// contain "cbxr-reviews-list" or "cbxr-inline-grid" (either quote style), or html.length if
// there is none. Everything before it is irrelevant to the sort, so it is never scanned.
const CONTAINER_CLASS = /cbxr-(?:reviews-list|inline-grid)/g;
function scanStart(html) {
  let best = html.length;
  CONTAINER_CLASS.lastIndex = 0;
  let m;
  while ((m = CONTAINER_CLASS.exec(html))) {
    const lt = html.lastIndexOf("<", m.index);
    if (lt === -1) continue;
    const tag = html.slice(lt, m.index);
    const dq = (tag.match(/"/g) || []).length;
    const sq = (tag.match(/'/g) || []).length;
    // the match must sit inside this tag and inside a quoted attribute value
    if (tag.includes(">") || (dq % 2 === 0 && sq % 2 === 0)) continue;
    if (lt < best) best = lt;
    break; // matches come in order, so the first valid one is the earliest
  }
  return best;
}

function scanDivs(html) {
  const tokens = [];
  const n = html.length;
  let i = scanStart(html);
  if (i >= n) return tokens;
  // Lower-cased once (same length as html on every site page) so raw-text end tags can be
  // found without re-lower-casing the rest of the page for every <script>/<style> tag.
  // Only the part from the scan start on is ever searched.
  const lower = html.slice(i).toLowerCase();
  const sameLength = lower.length === n - i;
  const scanFrom = i;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const e = html.indexOf("-->", lt + 4);
      i = e === -1 ? n : e + 3;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 20));
    if (!m) {
      i = lt + 1;
      continue;
    }
    let j = lt + m[0].length;
    let q = "";
    for (; j < n; j++) {
      const c = html[j];
      if (q) {
        if (c === q) q = "";
      } else if (c === '"' || c === "'") q = c;
      else if (c === ">") break;
    }
    const tag = m[2].toLowerCase();
    const closing = m[1] === "/";
    if (!closing && RAW_TEXT_TAGS.has(tag)) {
      let e;
      if (sameLength) {
        e = lower.indexOf("</" + tag, j + 1 - scanFrom);
        if (e !== -1) e += scanFrom;
      } else e = html.toLowerCase().indexOf("</" + tag, j + 1);
      i = e === -1 ? n : e;
      continue;
    }
    if (tag === "div") tokens.push({ start: lt, end: j + 1, closing });
    i = j + 1;
  }
  return tokens;
}

function classOf(openTag) {
  const cm = /\sclass\s*=\s*("([^"]*)"|'([^']*)')/i.exec(openTag);
  const cls = cm ? (cm[2] !== undefined ? cm[2] : cm[3]) : "";
  return cls.split(/\s+/);
}

function findContainers(html, tokens, className) {
  const out = [];
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.closing) continue;
    if (!classOf(html.slice(tok.start, tok.end)).includes(className)) continue;
    let depth = 0;
    for (let u = t; u < tokens.length; u++) {
      depth += tokens[u].closing ? -1 : 1;
      if (depth === 0) {
        out.push({ innerStart: tok.end, innerEnd: tokens[u].start });
        break;
      }
    }
  }
  return out;
}

function directChildren(html, tokens, innerStart, innerEnd) {
  const kids = [];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.start < innerStart) continue;
    if (tok.start >= innerEnd) break;
    if (!tok.closing) {
      if (depth === 0) kids.push({ start: tok.start, cls: classOf(html.slice(tok.start, tok.end)), end: null });
      depth++;
    } else {
      depth--;
      if (depth === 0 && kids.length && kids[kids.length - 1].end === null) kids[kids.length - 1].end = tok.end;
    }
  }
  return kids.filter((k) => k.end !== null);
}

function cardTime(cardHtml, dates) {
  const m = /class="cbxr-review-author"[^>]*>([^<]*)</.exec(cardHtml);
  if (!m) return null;
  const t = dates.get(decodeEntities(m[1]).trim().toLowerCase());
  return t === undefined ? null : t;
}

function reviewDateMap(data) {
  const dates = new Map();
  const st = data && Array.isArray(data.staticTimes) ? data.staticTimes : [];
  STATIC_REVIEWS.forEach((s, i) => {
    const t = Date.parse(st[i]);
    if (Number.isFinite(t)) dates.set(s.author.trim().toLowerCase(), t);
  });
  for (const r of (data && data.reviews) || []) {
    const t = Date.parse(r && r.createTime);
    if (r && r.author && Number.isFinite(t)) dates.set(r.author.trim().toLowerCase(), t);
  }
  return dates;
}

function sortReviewCards(html, data) {
  const dates = reviewDateMap(data);
  if (!dates.size) return html;
  const tokens = scanDivs(html);
  const containers = [
    ...findContainers(html, tokens, "cbxr-reviews-list"),
    ...findContainers(html, tokens, "cbxr-inline-grid"),
  ].sort((a, b) => b.innerStart - a.innerStart); // edit from the end so offsets stay valid
  for (const c of containers) {
    const kids = directChildren(html, tokens, c.innerStart, c.innerEnd);
    const cards = kids.filter((k) => k.cls.includes("cbxr-review-card"));
    if (cards.length < 2) continue;
    // only reorder when the cards form one run at the start of the container
    if (!cards.every((k, i) => kids[i] === k)) continue;
    const ranked = cards.map((k, i) => ({ i, t: cardTime(html.slice(k.start, k.end), dates) }));
    const sorted = ranked.slice().sort((a, b) => {
      if (a.t !== null && b.t !== null) return b.t - a.t || a.i - b.i;
      if (a.t !== null) return -1;
      if (b.t !== null) return 1;
      return a.i - b.i;
    });
    if (sorted.every((x, i) => x.i === i)) continue;
    const gaps = [];
    let cursor = c.innerStart;
    for (const k of cards) {
      gaps.push(html.slice(cursor, k.start));
      cursor = k.end;
    }
    let rebuilt = "";
    sorted.forEach((x, slot) => {
      rebuilt += gaps[slot] + html.slice(cards[x.i].start, cards[x.i].end);
    });
    html = html.slice(0, c.innerStart) + rebuilt + html.slice(cursor);
  }
  return html;
}

async function sortReviewCardsResponse(res, data) {
  const html = await res.text();
  let sorted = html;
  try {
    sorted = sortReviewCards(html, data);
  } catch (_) {
    sorted = html;
  }
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(sorted, { status: res.status, statusText: res.statusText, headers });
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

// "today", "yesterday", "4 days ago", "a week ago", "3 weeks ago", "2 months ago", "a year ago"
function relativeTime(iso, now) {
  const days = Math.max(0, Math.floor((now - Date.parse(iso)) / 86400000));
  // Under a week, Google Maps style: "today", "yesterday", "N days ago".
  if (days < 1) return "today";
  if (days < 2) return "yesterday";
  if (days < 7) return days + " days ago";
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

function reviewsLink() {
  return "https://search.google.com/local/reviews?placeid=" + encodeURIComponent(DEFAULT_PLACE_ID);
}

function sourceBlock() {
  return (
    '\t\t\t<div class="cbxr-review-source">\n' +
    '\t\t\t\t<svg class="cbxr-google-icon" width="16" height="16" viewBox="0 0 48 48"><use href="#cbxr-sym-google"/></svg>\n' +
    '\t\t\t\t<span class="cbxr-source-label">Posted on</span>\n' +
    '\t\t\t\t<a href="' + esc(reviewsLink()) + '" class="cbxr-source-link" target="_blank" rel="noopener noreferrer">Google</a>\n' +
    '\t\t\t</div>\n\t\t</div>\n'
  );
}

// Slide-out panel card: same markup and classes as the plugin's .cbxr-review-card.
function renderPanelCard(r, now) {
  const author = esc(r.author);
  const photo = PHOTO_URL.test(r.photoUri) ? esc(r.photoUri) : "";
  const avatar = photo
    ? '<img class="cbxr-review-avatar" src="' + photo + '"\n\t\t\t\t\t\t alt="' + author +
      '" referrerpolicy="no-referrer" data-lazy-src="' + photo +
      '" /><noscript><img class="cbxr-review-avatar" src="' + photo + '"\n\t\t\t\t\t\t alt="' + author +
      '" loading="lazy" referrerpolicy="no-referrer" /></noscript>'
    : "";
  const readMore = r.text.length > READ_MORE_CHARS ? '<button class="cbxr-read-more">Read more</button>' : "";
  return (
    '<div class="cbxr-review-card" data-k="' + hash12("gbp:" + r.id) + '" data-gbp="1">\n' +
    '\t\t\t<div class="cbxr-review-header">\n\t\t\t\t\t\t\t\t\t' + avatar + '\n' +
    '\t\t\t\t<div class="cbxr-review-meta">\n' +
    '\t\t\t\t\t<strong class="cbxr-review-author">' + author + '</strong>\n' +
    '\t\t\t\t\t<span class="cbxr-review-time">' + esc(relativeTime(r.createTime, now)) + '</span>\n' +
    '\t\t\t\t</div>\n\t\t\t</div>\n' +
    '\t\t\t<div class="cbxr-review-stars">' + renderStars(r.rating, 18) + '</div>\n' +
    '\t\t\t<p class="cbxr-review-text">' + esc(r.text) + '</p>\n' +
    '\t\t\t\t\t\t' + readMore + '\n' +
    sourceBlock()
  );
}

// /testimonials/ grid card: same markup as the page's existing inline cards
// (no time, no "Read more", full text).
function renderGridCard(r) {
  const author = esc(r.author);
  const photo = PHOTO_URL.test(r.photoUri) ? esc(r.photoUri) : "";
  const avatar = photo
    ? '<img class="cbxr-review-avatar" src="' + photo + '"\n\t\t\t\t\t\t alt="' + author + '" referrerpolicy="no-referrer" />'
    : "";
  return (
    '<div class="cbxr-review-card" data-k="' + hash12("gbp:" + r.id) + '" data-gbp="1">\n' +
    '\t\t\t<div class="cbxr-review-header">\n\t\t\t\t\t\t\t\t\t' + avatar + '\n' +
    '\t\t\t\t\t\t\t\t<div class="cbxr-review-meta">\n' +
    '\t\t\t\t\t<strong class="cbxr-review-author">' + author + '</strong>\n' +
    '\t\t\t\t</div>\n\t\t\t</div>\n' +
    '\t\t\t<div class="cbxr-review-stars">' + renderStars(r.rating, 18) + '</div>\n' +
    '\t\t\t<p class="cbxr-review-text">' + esc(r.text) + '</p>\n' +
    '\t\t\t\t\t\t' + sourceBlock()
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

class SetLabel {
  constructor(value) {
    this.value = value;
  }
  element(el) {
    el.setAttribute("aria-label", this.value);
  }
}

function rewriteReviews(res, data) {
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
    .on("#cbxr-widget .cbxr-summary-stars", new ReplaceHtml(renderStars(rating, 18)))
    // Google rating summary on /leave-a-review/ and /testimonials/ (static fallback
    // markup is replaced the same way as the floating badge above).
    .on(".sensoria-rp-summary .sensoria-rp-rating", new ReplaceText(ratingText))
    .on(".sensoria-rp-summary .sensoria-rp-count", new ReplaceText(count + " Google " + (count === 1 ? "review" : "reviews")))
    .on(".sensoria-rp-summary .sensoria-rp-stars", new ReplaceHtml(renderStars(rating, 22)))
    .on(".sensoria-rp-summary", new SetLabel("Google rating " + ratingText + " from " + count + " reviews"));

  try {
    const now = Date.now();
    const fresh = (data.reviews || []).filter(
      (r) => r && r.text && r.author && r.rating >= 4 && !isStaticReview(r)
    );
    if (fresh.length) {
      rw.on("#cbxr-widget .cbxr-reviews-list", new PrependHtml(fresh.map((r) => renderPanelCard(r, now)).join("")));
      rw.on(".sensoria-rp-grid-wrap .cbxr-inline-grid", new PrependHtml(fresh.map(renderGridCard).join("")));
    }
  } catch (_) {
    // if the cards can't be built, the panel keeps its 12 static ones
  }
  try {
    addStaticDateHandlers(rw, data.staticTimes, Date.now());
  } catch (_) {
    // leave static times as they are
  }
  return rw.transform(res);
}
