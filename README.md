# Sensoria Chiropractic website

Static copy of https://sensoriachiropractic.com, hosted on Cloudflare Pages (project `sensoria-website`, connected to this GitHub repo).

- `functions/api/contact.js` handles the contact form (Pages Function).
- `functions/_middleware.js` adds noindex on preview deployments only.
- `_redirects` holds legacy URL redirects.

Deploy: push to a branch for a preview at `<branch>.sensoria-website.pages.dev`; merging into `main` publishes to production.
