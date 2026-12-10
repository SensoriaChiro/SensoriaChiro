/**
 * Preview-only robots header. Production (apex pages.dev + custom domains)
 * is indexable. Branch previews and unique deployments stay noindex.
 *
 * Live Google review badge. The floating Google reviews badge
 * (#cbxr-widget, bottom-left) and its slide-out panel summary have their
 * rating, stars and review count hardcoded in the static HTML. When the
 * GOOGLE_PLACES_API_KEY secret is set, this middleware fetches the current
 * rating and review count from Google Places API (New), caches them for about
 * 24 hours, and rewrites those spots in HTML responses with HTMLRewriter.
 * If the key is missing, or Google errors or times out, the original static
 * markup is served unchanged.
 */
// Any subdomain of the pages.dev host is a branch preview or a unique deployment.
const PREVIEW_HOST = /^[a-z0-9-]+\.sensoria-website\.pages\.dev$/i;

// Sensoria Chiropractic, Tallahassee (from the "Review us on Google" link in the
// badge markup: search.google.com/local/writereview?placeid=...).
// Override with the GOOGLE_PLACE_ID environment variable if it ever changes.
const DEFAULT_PLACE_ID = "ChIJSyx6RRBf7IgRiHHOm5zRJ1w";

const REVIEWS_TTL_SECONDS = 24 * 60 * 60; // successful result: reuse for ~24h
const FAILURE_TTL_SECONDS = 15 * 60; // failed lookup: back off 15 min, keep static markup
const GOOGLE_TIMEOUT_MS = 3000;
const CACHE_KEY_BASE = "https://sensoria-reviews-cache.invalid/google-place-rating/";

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
  if (isHtmlResponse(context.request, res) && context.env && context.env.GOOGLE_PLACES_API_KEY) {
    const placeId = context.env.GOOGLE_PLACE_ID || DEFAULT_PLACE_ID;
    try {
      const reviews = await getReviews(context, placeId);
      if (reviews) out = rewriteBadge(res, reviews);
    } catch (_) {
      out = res; // never let the badge break a page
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

/**
 * Returns { rating, count } or null. Cached in the Cloudflare Cache API
 * (per data center) under a synthetic URL, so Google is called about once a
 * day per location. Failures are cached briefly so an outage doesn't make
 * every page view wait on Google.
 */
async function getReviews(context, placeId) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(CACHE_KEY_BASE + encodeURIComponent(placeId));

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const data = await hit.json();
        return isValidReviews(data) ? data : null;
      }
    } catch (_) {
      // ignore cache read errors
    }
  }

  const data = await fetchFromGoogle(placeId, context.env.GOOGLE_PLACES_API_KEY);
  if (cache) {
    const ttl = data ? REVIEWS_TTL_SECONDS : FAILURE_TTL_SECONDS;
    const stored = new Response(JSON.stringify(data || { error: true }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "max-age=" + ttl,
      },
    });
    const put = cache.put(cacheKey, stored).catch(() => {});
    if (typeof context.waitUntil === "function") context.waitUntil(put);
    else await put;
  }
  return data;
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
          "X-Goog-FieldMask": "rating,userRatingCount",
        },
        signal: controller.signal,
      }
    );
    if (!r.ok) return null;
    const body = await r.json();
    const data = { rating: Number(body.rating), count: Number(body.userRatingCount) };
    return isValidReviews(data) ? data : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isValidReviews(d) {
  return (
    !!d &&
    typeof d.rating === "number" &&
    Number.isFinite(d.rating) &&
    d.rating > 0 &&
    d.rating <= 5 &&
    typeof d.count === "number" &&
    Number.isInteger(d.count) &&
    d.count > 0
  );
}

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

// NOTE: handler objects must not have a property named "text" — HTMLRewriter
// treats a "text" property as a text-node handler and requires it to be a function.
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

class SetLabel {
  constructor(value) {
    this.value = value;
  }
  element(el) {
    el.setAttribute("aria-label", this.value);
  }
}

function rewriteBadge(res, { rating, count }) {
  const ratingText = rating.toFixed(1);
  const badgeCount = count + (count === 1 ? " review" : " reviews");
  const summaryCount = "(" + count + ")";
  return new HTMLRewriter()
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
    .on(".sensoria-rp-summary", new SetLabel("Google rating " + ratingText + " from " + count + " reviews"))
    .transform(res);
}
