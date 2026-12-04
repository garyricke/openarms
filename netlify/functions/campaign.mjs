// Giving-campaign totals for /give, editable by staff at /give-admin.
//
//   GET  /api/campaign  → public: { raised, donors, updatedAt }
//   POST /api/campaign  → staff only: JSON { raised, donors } saves new totals
//
// Totals live in Netlify Blobs (store "campaign", key "totals"), so nobody
// has to edit code or redeploy to move the goal tracker.
//
// Writes reuse the staff password gate (netlify/edge-functions/gate.js): the
// request must carry the same HttpOnly `oa_gate` cookie that signing in to any
// gated page sets. The password itself stays in the GATE_PASSWORD env var.

import { getStore } from "@netlify/blobs";

const COOKIE = "oa_gate";
const KEY = "totals";
const HISTORY_MAX = 50;
const MAX_AMOUNT = 10_000_000; // sanity cap: catches an extra zero or two

async function tokenFor(password) {
  // Must match tokenFor() in netlify/edge-functions/gate.js.
  const data = new TextEncoder().encode("oa-gate-v1:" + password);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function isStaff(req) {
  const password = Netlify.env.get("GATE_PASSWORD");
  if (!password) return false; // fail closed
  const expected = await tokenFor(password);
  const cookies = req.headers.get("cookie") || "";
  return cookies.split(/;\s*/).some((c) => c === COOKIE + "=" + expected);
}

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });

export default async (req) => {
  const store = getStore({ name: "campaign", consistency: "strong" });
  const current = (await store.get(KEY, { type: "json" })) || {
    raised: 0,
    donors: 0,
    updatedAt: null,
    history: [],
  };

  if (req.method === "GET") {
    const url = new URL(req.url);
    // Staff can ask for the change history; the public only gets the totals.
    if (url.searchParams.has("history")) {
      if (!(await isStaff(req))) return json({ error: "Please sign in." }, 401);
      return json(current, 200, { "cache-control": "no-store" });
    }
    const { raised, donors, updatedAt } = current;
    return json({ raised, donors, updatedAt }, 200, {
      "cache-control": "public, max-age=0, must-revalidate",
    });
  }

  if (req.method === "POST") {
    if (!(await isStaff(req))) {
      return json({ error: "Your sign-in has expired. Reload the page and sign in again." }, 401);
    }
    if (!(req.headers.get("content-type") || "").includes("application/json")) {
      return json({ error: "Unsupported request." }, 415);
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Unsupported request." }, 400);
    }
    const raised = Number(body.raised);
    const donors = Number(body.donors ?? 0);
    if (!Number.isFinite(raised) || raised < 0 || raised > MAX_AMOUNT) {
      return json({ error: "Please enter the total raised as a dollar amount." }, 400);
    }
    if (!Number.isInteger(donors) || donors < 0 || donors > 100_000) {
      return json({ error: "Please enter the number of gifts as a whole number." }, 400);
    }
    const updatedAt = new Date().toISOString();
    const entry = { raised: Math.round(raised), donors, at: updatedAt };
    const next = {
      raised: entry.raised,
      donors,
      updatedAt,
      history: [entry, ...(current.history || [])].slice(0, HISTORY_MAX),
    };
    await store.setJSON(KEY, next);
    return json(next, 200, { "cache-control": "no-store" });
  }

  return json({ error: "Method not allowed." }, 405, { allow: "GET, POST" });
};

export const config = { path: "/api/campaign" };
