/**
 * Preview-only robots header. Production (apex pages.dev + custom domains)
 * is indexable. Preview alias and unique preview deployments stay noindex.
 */
const PREVIEW_HOST = /^(preview|[a-f0-9]{8})\.sensoria-chiropractic-9ys\.pages\.dev$/i;

export async function onRequest(context) {
  const res = await context.next();
  const host = (context.request.headers.get("Host") || "").split(":")[0];
  if (!PREVIEW_HOST.test(host)) return res;
  const headers = new Headers(res.headers);
  headers.set("X-Robots-Tag", "noindex, nofollow");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
