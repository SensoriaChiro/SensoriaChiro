# Sensoria Chiropractic website

Static copy of https://sensoriachiropractic.com, hosted on Cloudflare Pages (project `sensoria-website`, connected to this GitHub repo).

- `functions/api/contact.js` handles the contact form (Pages Function).
- `functions/_middleware.js` adds noindex on preview deployments only, and keeps the Google reviews badge up to date (see below).
- `_redirects` holds legacy URL redirects.

Deploy: push to a branch for a preview at `<branch>.sensoria-website.pages.dev`; merging into `main` publishes to production.

## Google reviews badge

The floating Google reviews badge in the bottom-left corner (and the summary at the top of its slide-out panel) used to have a hardcoded rating and review count. `functions/_middleware.js` now replaces those numbers in every HTML page with the live values from Google Places API (New), for Place ID `ChIJSyx6RRBf7IgRiHHOm5zRJ1w` (Sensoria Chiropractic, Tallahassee). The result is cached for about 24 hours in the Cloudflare cache, so Google is called roughly once a day.

- Secret: `GOOGLE_PLACES_API_KEY`, a Google Maps Platform API key with **Places API (New)** enabled. Add it in Cloudflare Pages > sensoria-website > Settings > Variables and Secrets, as an encrypted secret, for both **Production** and **Preview** if you want to see live numbers on previews.
- Optional: `GOOGLE_PLACE_ID` overrides the Place ID.
- If the key is missing, or Google returns an error, the original static markup (5.0, 89 reviews) is served unchanged. A failed lookup is retried after about 15 minutes.
- The individual review cards inside the slide-out panel are still the static snapshot from the old WordPress plugin; only the overall rating, stars and review count update automatically.
- Secrets only apply to new deployments, so redeploy after adding the key.
