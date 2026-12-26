const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.FROM_EMAIL || "Blaze Beasley <no-reply@withbeasley.com>";
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || "blaze@withbeasley.com";

const recent = new Map();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const hits = (recent.get(ip) || []).filter(time => now - time < windowMs);
  if (hits.length >= 8) return true;
  hits.push(now);
  recent.set(ip, hits);
  return false;
}

function formatPrice(property) {
  const value = Number(property?.price);
  if (!Number.isFinite(value)) return "Price on request";
  const currency = property?.currency === "MXN" ? "MXN" : "USD";
  return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(value);
}

async function sendEmail(payload) {
  if (!RESEND_API_KEY) return false;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error("Resend rejected email: " + response.status + " " + detail.slice(0, 300));
  }
  return true;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "Method not allowed." });
  }
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return res.status(503).json({ ok: false, error: "The enquiry service is not configured." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    if (body.company) return res.status(200).json({ ok: true });
    const ip = String(req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
    if (rateLimited(ip)) return res.status(429).json({ ok: false, error: "Too many requests. Please try again shortly." });

    const name = String(body.name || "").trim().slice(0, 120);
    const email = String(body.email || "").trim().toLowerCase().slice(0, 200);
    const phone = String(body.phone || "").trim().slice(0, 50);
    const message = String(body.message || "").trim().slice(0, 3000);
    const propertySlug = String(body.propertySlug || "").trim().slice(0, 180);
    if (!name || !EMAIL_RE.test(email)) {
      return res.status(400).json({ ok: false, error: "Please provide your name and a valid email." });
    }

    const saved = await fetch(SUPABASE_URL + "/functions/v1/property-inquiry", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_ANON_KEY,
        Authorization: "Bearer " + SUPABASE_ANON_KEY,
        "x-client-ip": ip
      },
      body: JSON.stringify({ name, email, phone, message, propertySlug, company: "" })
    });
    const result = await saved.json().catch(() => ({}));
    if (!saved.ok || !result.ok) {
      console.error("[property-inquiry] CRM save failed:", saved.status, result.error || "");
      return res.status(saved.status >= 400 && saved.status < 500 ? saved.status : 503).json({
        ok: false,
        error: result.error || "We could not save your enquiry. Please try again."
      });
    }
    if (result.ignored) return res.status(200).json({ ok: true });

    const property = result.property || null;
    const propertyTitle = property?.title || "San Miguel de Allende property";
    const propertyLine = property
      ? "<p>You asked about <strong>" + escapeHtml(propertyTitle) + "</strong> in " + escapeHtml(property.neighborhood || "San Miguel de Allende") + " — " + escapeHtml(formatPrice(property)) + ".</p>"
      : "";
    const safeName = escapeHtml(name);
    const safeMessage = escapeHtml(message).replace(/\n/g, "<br>");
    const propertyUrl = property?.slug ? "https://withbeasley.com/properties/" + encodeURIComponent(property.slug) : "https://withbeasley.com/properties";
    const visitorHtml = "<div style=\"font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#403e38;line-height:1.7\"><div style=\"background:#15130f;color:#fff;padding:24px;font:24px Georgia,serif\">WithBeasley</div><div style=\"padding:30px 24px\"><p>Hi " + safeName + ",</p><p>Thanks for reaching out. Your enquiry has been received, and Blaze will follow up personally.</p>" + propertyLine + (message ? "<blockquote style=\"border-left:3px solid #a9834c;padding:10px 16px;background:#faf7f1\">" + safeMessage + "</blockquote>" : "") + "<p><a href=\"" + propertyUrl + "\" style=\"display:inline-block;background:#a9834c;color:#fff;padding:13px 20px;text-decoration:none\">View property details</a></p><p>— Blaze</p></div></div>";
    const internalHtml = "<div style=\"font-family:Arial,sans-serif;color:#15130f;line-height:1.7\"><h2>New WithBeasley property enquiry</h2><p><strong>Name:</strong> " + safeName + "</p><p><strong>Email:</strong> " + escapeHtml(email) + "</p><p><strong>Phone:</strong> " + escapeHtml(phone || "Not provided") + "</p><p><strong>Property:</strong> " + escapeHtml(propertyTitle) + "</p><p><strong>Neighborhood:</strong> " + escapeHtml(property?.neighborhood || "Not specified") + "</p><p><strong>Message:</strong><br>" + (safeMessage || "No message provided") + "</p><p><a href=\"https://withbeasley.com/admin\">Open CRM</a></p></div>";

    const emails = await Promise.allSettled([
      sendEmail({ from: FROM_EMAIL, to: [email], subject: "We received your WithBeasley enquiry", html: visitorHtml }),
      sendEmail({ from: FROM_EMAIL, to: [NOTIFY_EMAIL], reply_to: email, subject: "New property enquiry: " + propertyTitle, html: internalHtml })
    ]);
    const visitorSent = emails[0].status === "fulfilled" && emails[0].value === true;
    const internalSent = emails[1].status === "fulfilled" && emails[1].value === true;
    emails.forEach((entry, index) => {
      if (entry.status === "rejected") console.error(index === 0 ? "[property-inquiry] visitor email failed:" : "[property-inquiry] internal email failed:", entry.reason);
    });

    return res.status(200).json({
      ok: true,
      leadId: result.leadId,
      notifications: { visitor: visitorSent, internal: internalSent }
    });
  } catch (error) {
    console.error("[property-inquiry] failed:", error);
    return res.status(500).json({ ok: false, error: "Something went wrong. Please try again or contact us directly." });
  }
}
