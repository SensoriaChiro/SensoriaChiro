/**
 * GET /api/reviews: live Google review data for the badge, slide-out panel and the rating
 * summaries (/leave-a-review/, /testimonials/). Read by /reviews-live.js in the browser.
 *
 * Pages themselves are plain static files (no Function runs for them, see _routes.json); this is
 * the only Function the review widgets touch, and the browser keeps the answer for a while.
 *
 * Response: { rating, count, reviews[], staticTimes[] } or { live: false } when no live data
 * is available (the page then keeps its baked-in badge numbers and cards).
 */
import { getReviewData } from "../_lib/reviews-data.js";

const BROWSER_SECONDS = 10 * 60;

function json(body, seconds) {
  return new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=" + seconds,
      "X-Robots-Tag": "noindex",
    },
  });
}

export async function onRequestGet(context) {
  try {
    const data = await getReviewData(context);
    if (!data) return json({ live: false }, 60);
    const reviews = (data.reviews || [])
      .filter((r) => r && r.text && r.author && r.rating >= 4)
      .map((r) => ({
        id: r.id,
        author: r.author,
        photoUri: r.photoUri || "",
        rating: r.rating,
        text: r.text,
        createTime: r.createTime,
      }));
    return json(
      {
        live: true,
        rating: data.rating,
        count: data.count,
        reviews,
        staticTimes: Array.isArray(data.staticTimes) ? data.staticTimes : [],
      },
      BROWSER_SECONDS
    );
  } catch (_) {
    return json({ live: false }, 60);
  }
}
