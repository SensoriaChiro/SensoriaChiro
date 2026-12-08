/**
 * Sensoria contact form — Cloudflare Pages Function.
 * Sends to info@sensoriachiro.com via Resend, from the verified
 * sensoriachiropractic.com sending domain (Sensoria's own Resend account).
 */
const TO_EMAIL = "info@sensoriachiro.com";
const FROM = "Sensoria Chiropractic <notifications@sensoriachiropractic.com>";
const PAGES_HOST = /(^|\.)sensoria-website\.pages\.dev$/i;
const CUSTOM_HOSTS = new Set([
  "sensoriachiropractic.com",
  "www.sensoriachiropractic.com",
]);

function hostAllowed(hostname) {
  return (
    PAGES_HOST.test(hostname) ||
    CUSTOM_HOSTS.has(hostname) ||
    hostname === "localhost" ||
    hostname === "127.0.0.1"
  );
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_DWELL_MS = 2500;
const recent = new Map(); // best-effort per-isolate rate limit

function text(value, max) {
  return String(value ?? "")
    .replace(/\r|\n/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function multiline(value, max) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, max);
}

function wantsJson(request) {
  const accept = request.headers.get("Accept") || "";
  const ctype = request.headers.get("Content-Type") || "";
  return accept.includes("application/json") || ctype.includes("application/json");
}

function originAllowed(request) {
  const origin = request.headers.get("Origin") || "";
  const referer = request.headers.get("Referer") || "";
  const candidates = [origin, referer];
  for (const c of candidates) {
    try {
      const u = new URL(c);
      if (u.protocol === "https:" && hostAllowed(u.hostname)) return true;
      if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return true;
    } catch {
      /* ignore */
    }
  }
  // Non-CORS form POST may omit Origin; allow when Host is our Pages project
  const host = (request.headers.get("Host") || "").split(":")[0];
  return hostAllowed(host);
}

function tooMany(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const rec = recent.get(ip) || [];
  const fresh = rec.filter((t) => now - t < windowMs);
  if (fresh.length >= 5) {
    recent.set(ip, fresh);
    return true;
  }
  fresh.push(now);
  recent.set(ip, fresh);
  return false;
}

async function readBody(request) {
  const ctype = request.headers.get("Content-Type") || "";
  if (ctype.includes("application/json")) {
    const data = await request.json();
    return data && typeof data === "object" ? data : {};
  }
  const fd = await request.formData();
  const obj = {};
  for (const [k, v] of fd.entries()) {
    if (typeof v === "string") obj[k] = v;
  }
  return obj;
}

function fail(request, status, message, extra) {
  if (wantsJson(request)) {
    return Response.json({ ok: false, error: message, ...extra }, { status });
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Contact form</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style></head>
<body><h1>We could not send your message</h1><p>${escapeHtml(message)}</p><p><a href="/contact/">Return to the contact form</a></p></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "X-Robots-Tag": "noindex, nofollow" } });
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function success(request) {
  if (wantsJson(request)) {
    return Response.json({ ok: true, redirect: "/thank-you/" });
  }
  return Response.redirect(new URL("/thank-you/", request.url), 303);
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!originAllowed(request)) {
    return fail(request, 403, "This form can only be submitted from the Sensoria website.");
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (tooMany(ip)) {
    return fail(request, 429, "Please wait a few minutes before sending another message.");
  }

  let body;
  try {
    body = await readBody(request);
  } catch {
    return fail(request, 400, "The form could not be read. Please try again.");
  }

  // Honeypot: must stay empty
  const honey = text(body.company_website ?? body.website ?? body.hp, 200);
  if (honey) {
    // Pretend success so bots do not retry
    return success(request);
  }

  const started = Number(body.form_started || 0);
  if (!started || Number.isNaN(started) || Date.now() - started < MIN_DWELL_MS) {
    return fail(request, 400, "Please take a moment to complete the form, then try again.");
  }

  const name = text(body.name ?? body.input_1, 120);
  const phone = text(body.phone ?? body.input_4, 40);
  const email = text(body.email ?? body.input_2, 160).toLowerCase();
  const message = multiline(body.message ?? body.input_3, 5000);

  const errors = [];
  if (name.length < 2) errors.push("Please enter your name.");
  if (!EMAIL_RE.test(email)) errors.push("Please enter a valid email address.");
  if (message.length < 5) errors.push("Please tell us how we can help.");
  if (phone && !/^[0-9+\-().\s]{7,40}$/.test(phone)) errors.push("Please enter a valid phone number, or leave it blank.");
  if (errors.length) return fail(request, 400, errors.join(" "), { errors });

  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    return fail(
      request,
      503,
      "The contact form is not fully configured yet. Please email info@sensoriachiro.com directly, or try again later."
    );
  }

  const isTest = /\btest\b/i.test(`${name} ${message}`);
  const subject = `${isTest ? "[TEST] " : ""}Sensoria website inquiry from ${name}`;
  const submittedAt = new Date().toISOString();
  const html = `
    <p>A new message was submitted on the Sensoria Chiropractic website contact form.</p>
    ${isTest ? "<p><strong>This is a labeled test submission.</strong></p>" : ""}
    <p><strong>Name:</strong> ${escapeHtml(name)}<br>
    <strong>Email:</strong> ${escapeHtml(email)}<br>
    <strong>Phone:</strong> ${escapeHtml(phone || "(not provided)")}</p>
    <p><strong>How can we help?</strong></p>
    <p>${escapeHtml(message).replace(/\n/g, "<br>")}</p>
    <hr>
    <p style="color:#666;font-size:12px">Submitted ${escapeHtml(submittedAt)}<br>
    Deliver to: info@sensoriachiro.com<br>
    Reply-To: ${escapeHtml(email)}</p>
  `;
  const textBody = [
    "A new message was submitted on the Sensoria Chiropractic website contact form.",
    isTest ? "THIS IS A LABELED TEST SUBMISSION." : "",
    `Name: ${name}`,
    `Email: ${email}`,
    `Phone: ${phone || "(not provided)"}`,
    "",
    "How can we help?",
    message,
    "",
    `Submitted: ${submittedAt}`,
  ]
    .filter(Boolean)
    .join("\n");

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `contact-form/${email}/${started}`,
    },
    body: JSON.stringify({
      from: FROM,
      to: [TO_EMAIL],
      reply_to: email,
      subject,
      html,
      text: textBody,
    }),
  });

  if (!res.ok) {
    let detail = "";
    try {
      const err = await res.json();
      detail = (err && (err.message || err.name)) || "";
    } catch {
      /* ignore */
    }
    console.error("Resend send failed", res.status, detail);
    return fail(request, 502, "Your message could not be sent just now. Please try again, or email info@sensoriachiro.com directly.");
  }

  return success(request);
}

export async function onRequest(context) {
  if (context.request.method === "POST") return onRequestPost(context);
  return new Response("Method not allowed", {
    status: 405,
    headers: { Allow: "POST", "X-Robots-Tag": "noindex, nofollow" },
  });
}
