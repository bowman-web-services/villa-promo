// netlify-forms-compat — Pages catch-all function that replaces Netlify Forms.
// Deploy as functions/[[catchall]].js in a site's staging root. It intercepts POSTs
// that carry a Netlify-style `form-name` field, applies the honeypot rule, stores the
// submission in Directus (collection web_form_submissions), and answers the way
// Netlify Forms would: JSON 200 for AJAX/fetch posts, a thank-you page for plain
// browser posts. Everything else passes through via context.next().
// NOTE: do NOT implement this as _middleware with request.clone().formData() — that
// deadlocks POST handling on Pages (proven on the villa-promo pilot, 2026-11-15).
// A catch-all function reading the body directly works.
//
// Env (Pages secrets/vars): DIRECTUS_URL, DIRECTUS_TOKEN (create-only service user),
// SITE_SLUG. Optional: FORM_SUCCESS_PATH (redirect target for plain posts).

const HONEYPOT_FIELDS = ["bot-field", "bot_field", "honeypot"];

function isAjax(request) {
  const accept = request.headers.get("accept") || "";
  const xrw = request.headers.get("x-requested-with") || "";
  return accept.includes("application/json") || xrw === "XMLHttpRequest";
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") return context.next();

  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  let fields = null;
  let formName = "";

  try {
    if (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data")) {
      const fd = await request.formData();
      fields = {};
      for (const [k, v] of fd.entries()) fields[k] = typeof v === "string" ? v : "(file)";
      formName = fields["form-name"] || fields["form_name"] || "";
    } else if (contentType.includes("application/json")) {
      const data = await request.json();
      if (data && typeof data === "object") {
        fields = data;
        formName = data["form-name"] || data["form_name"] || "";
      }
    } else {
      return context.next();
    }
  } catch {
    return context.next();
  }

  if (!fields || !formName) return context.next();

  // Honeypot: a filled trap field means a bot — accept silently, store nothing.
  for (const hp of HONEYPOT_FIELDS) {
    if (typeof fields[hp] === "string" && fields[hp].trim() !== "") {
      return isAjax(request)
        ? new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response(thankYouHtml(env), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
  }

  const payload = { ...fields };
  delete payload["form-name"];
  delete payload["form_name"];
  for (const hp of HONEYPOT_FIELDS) delete payload[hp];

  const record = {
    id: crypto.randomUUID(),
    site: env.SITE_SLUG || new URL(request.url).hostname,
    form_name: formName,
    payload,
    page_url: request.headers.get("referer") || request.url,
    ip: request.headers.get("cf-connecting-ip") || "",
    user_agent: (request.headers.get("user-agent") || "").slice(0, 400),
  };

  let stored = false;
  if (env.DIRECTUS_URL && env.DIRECTUS_TOKEN) {
    try {
      const res = await fetch(`${env.DIRECTUS_URL.replace(/\/+$/, "")}/items/web_form_submissions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.DIRECTUS_TOKEN}`,
        },
        body: JSON.stringify(record),
        signal: AbortSignal.timeout(8000),
      });
      stored = res.ok;
      if (!stored) console.error(`Directus store failed: ${res.status}`);
    } catch (e) {
      console.error("Directus store error", e);
    }
  } else {
    console.error("DIRECTUS_URL/DIRECTUS_TOKEN not configured — submission not stored");
  }

  if (isAjax(request)) {
    return new Response(JSON.stringify({ ok: stored }), {
      status: stored ? 200 : 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  if (env.FORM_SUCCESS_PATH) {
    return Response.redirect(new URL(env.FORM_SUCCESS_PATH, request.url).toString(), 303);
  }
  return new Response(thankYouHtml(env), {
    status: stored ? 200 : 502,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function thankYouHtml(env) {
  const site = (env && env.SITE_SLUG) || "us";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Thank you</title>` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1.25rem;text-align:center">` +
    `<h1>Thank you!</h1><p>Your submission has been received. We'll be in touch soon.</p>` +
    `<p><a href="/">Back to the homepage</a></p></body></html>`;
}
