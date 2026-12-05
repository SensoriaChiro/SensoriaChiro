# Sensoria Chiropractic website

Static copy of https://sensoriachiropractic.com, hosted on Cloudflare Pages (project `sensoria-chiropractic`).

- `functions/api/contact.js` handles the contact form (Pages Function).
- `functions/_middleware.js` adds noindex on preview deployments only.
- `_redirects` holds legacy URL redirects.

Deploy: `npx wrangler pages deploy . --project-name sensoria-chiropractic`
