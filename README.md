# Sensoria Chiropractic website

Static copy of https://sensoriachiropractic.com, hosted on Cloudflare Pages (project `sensoria-website`, connected to this GitHub repo).

- `functions/api/contact.js` handles the contact form (Pages Function).
- `_routes.json` sends only `/api/*` to Functions, so every page and asset is served as a plain static file (no Function CPU per page view).
- `functions/api/reviews.js` (data in `functions/_lib/reviews-data.js`) returns live Google review data as JSON; `/reviews-live.js` (added to every page) fetches it and updates the page.
- `_headers` marks branch previews noindex; `_redirects` holds legacy URL redirects. Note: Pages `_redirects` cannot match on host, so the www -> apex redirect (previously done by the middleware) must be a Cloudflare Redirect Rule on the sensoriachiropractic.com zone.
- `functions/_lib/static-reviews.js` lists the 12 review cards baked into every page, so live reviews never repeat them.
- `_redirects` holds legacy URL redirects.

Deploy: push to a branch for a preview at `<branch>.sensoria-website.pages.dev`; merging into `main` publishes to production.

## Google reviews (badge, panel, testimonials)

The floating Google reviews badge (bottom-left), its slide-out panel, and the rating summary on /leave-a-review/ and /testimonials/ were a frozen snapshot from the old WordPress plugin (5.0, 89 reviews, 12 cards). `/reviews-live.js` (in the browser) now updates them on every page, using `GET /api/reviews`:

- **Source:** the Google Business Profile API, with the owner's OAuth access (account `accounts/106203884825733605108`, location `locations/17329106006868520342`). Each refresh trades the refresh token for a short-lived access token, then reads `v4/.../reviews` (newest 50, plus `averageRating` and `totalReviewCount`).
- **What changes:** the rating, stars and review count, everywhere they appear. Reviews posted after the 12 baked-in cards are added on top of the slide-out panel (every page) and of the /testimonials/ grid, newest first, up to 20. Only reviews with text and 4 or 5 stars are added. The reviewer's name is shown as Google gives it. A review that matches one of the 12 baked-in cards (same author and opening text) is never repeated.
- **Caching:** the result is stored in Workers KV (binding `REVIEWS_KV`, key `gbp-state-v2`) and refreshed about every 6 hours. Each data center also keeps a 10-minute copy, the API response is cacheable by the browser for 10 minutes, and the page script keeps it in sessionStorage for 10 minutes, so most page views make no Function call.
- **Dates:** the 12 baked-in cards carry `data-i` (their position in `functions/_lib/static-reviews.js`) and an empty date label; the script fills in Google's real dates.
- **Fallback:** if Google fails, the last good KV data (up to 30 days old) is used. Without it, or without the Business Profile secrets, the badge numbers come from Google Places API (New) if `GOOGLE_PLACES_API_KEY` is set. Otherwise, or on any error, the page keeps its baked-in badge numbers and cards. A failed refresh is retried after about 15 minutes.

### Configuration (Cloudflare Pages > sensoria-website > Settings)

Set for both **Production** and **Preview**:

- Secrets: `GBP_CLIENT_ID`, `GBP_CLIENT_SECRET`, `GBP_REFRESH_TOKEN` (OAuth client in Google Cloud project 449932584718, scope `business.manage`, granted by sensoriachiropracticllc@gmail.com).
- Secret: `GOOGLE_PLACES_API_KEY` (backup source for the badge numbers).
- KV binding `REVIEWS_KV`: production uses namespace `sensoria-reviews` (`1ad7c264c012441da76cc14f69e8f4cd`), preview uses `sensoria-reviews-preview` (`b862bc10e4ad403194b21b83553c4a70`).
- Optional overrides: `GBP_ACCOUNT`, `GBP_LOCATION`, `GOOGLE_PLACE_ID`.

Secrets and bindings only apply to new deployments, so redeploy after changing them. To force a refresh, delete the `gbp-state-v2` key from the KV namespace (the 10-minute edge copy expires on its own).
