# Sensoria Chiropractic website

Static copy of https://sensoriachiropractic.com, hosted on Cloudflare Pages (project `sensoria-website`, connected to this GitHub repo).

- `functions/api/contact.js` handles the contact form (Pages Function).
- `functions/_middleware.js` adds noindex on preview deployments only, and keeps the Google reviews badge and review panel up to date (see below).
- `functions/_lib/static-reviews.js` lists the 12 review cards baked into every page, so they are never shown twice.
- `wrangler.toml` declares the KV binding used by the review panel.
- `_redirects` holds legacy URL redirects.

Deploy: push to a branch for a preview at `<branch>.sensoria-website.pages.dev`; merging into `main` publishes to production.

## Google reviews badge and panel

The floating Google reviews badge in the bottom-left corner, and the slide-out panel it opens, used to be a frozen snapshot from the old WordPress plugin. `functions/_middleware.js` now updates them on every HTML page from Google Places API (New), for Place ID `ChIJSyx6RRBf7IgRiHHOm5zRJ1w` (Sensoria Chiropractic, Tallahassee), using one call (field mask `rating,userRatingCount,reviews`):

- **Badge and panel summary:** the rating, stars and review count are the live values.
- **Panel reviews:** Google reviews that have text are added as cards at the top of the panel, newest first. The 12 original cards stay below them. Google returns at most 5 reviews per call (its "most relevant" ones), so each review it returns is remembered in Workers KV and the list grows over time. A review matching one of the 12 original cards (same author and opening text) is not repeated.
- **Frequency:** Google is asked about once a day. The result is kept in KV (the daily gate, shared by the whole site) and in the Cloudflare edge cache for an hour, so page views don't call Google or read KV each time.
- **Cost:** that call is billed as a Place Details *Enterprise + Atmosphere* request. One call a day is about 30 a month, within Google's free monthly allowance for that tier at the time of writing; check Google Maps Platform pricing. Cloudflare KV usage here is far inside the free plan.
- **Known limitation (as of Dec 8, 2026):** for this listing, Places API (New) returns the rating and review count but **no `reviews` field at all** (checked with field masks `reviews` and `*`, and the legacy Place Details API is not enabled for the project). Until Google starts returning reviews, the panel stays at the 12 original cards. The last response is logged, without review text, under the `lastReturned` / `responseKeys` fields of the `state` key in KV.
- **Fallback:** if the key is missing or Google, KV or the rewrite fails, the original static markup is served unchanged. If Google fails after a good run, the last remembered numbers and reviews are kept. A failed lookup is retried after about 15 minutes.
- Reviews deleted on Google stay in KV until they are removed by hand; edits to a review's text are picked up when Google returns it again. At most 100 reviews are kept.

### Setup

- Secret `GOOGLE_PLACES_API_KEY`: a Google Maps Platform API key with **Places API (New)** enabled, added in Cloudflare Pages > sensoria-website > Settings > Variables and Secrets as an encrypted secret for both **Production** and **Preview**. Secrets only apply to new deployments, so redeploy after adding or changing one.
- KV binding `REVIEWS_KV`: declared in `wrangler.toml`. Production uses the `sensoria-reviews` namespace and branch previews use `sensoria-reviews-preview`. Because `wrangler.toml` is in the repo, Cloudflare treats it as the source of truth for bindings, so change bindings there rather than in the dashboard.
- Optional: `GOOGLE_PLACE_ID` overrides the Place ID.
- To reset the remembered reviews, delete the `state` key from the KV namespace in the Cloudflare dashboard (Storage & databases > KV).
