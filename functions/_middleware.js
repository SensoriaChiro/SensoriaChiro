/**
 * Preview-only robots header. Production (apex pages.dev + custom domains)
 * is indexable. Branch previews and unique deployments stay noindex.
 */
// Any subdomain of the pages.dev host is a branch preview or a unique deployment.
const PREVIEW_HOST = /^[a-z0-9-]+\.sensoria-website\.pages\.dev$/i;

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
