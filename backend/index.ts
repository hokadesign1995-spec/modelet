// Supabase Edge Function "modelet-auth" (Deno) — hardened. Kavenegar SMS (verify/lookup).
// Secrets (set by the owner in the dashboard, never in chat/code):
//   KAVENEGAR_KEY, KAVENEGAR_TEMPLATE, OTP_PEPPER (long random), ALLOW_ORIGIN (comma-separated site origins)
import { createClient } from "npm:@supabase/supabase-js@2";
const env = (k: string) => Deno.env.get(k) || "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const ORIGINS = env("ALLOW_ORIGIN").split(",").map((s) => s.trim()).filter(Boolean);
const enc = new TextEncoder();

function headers(req: Request, extra: Record<string, string> = {}) {
  const h: Record<string, string> = {
    "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer", ...extra,
  };
  const o = req.headers.get("origin") || "";
  if (o && ORIGINS.includes(o)) { // exact allow-list, never "*"
    h["access-control-allow-origin"] = o; h["vary"] = "Origin";
    h["access-control-allow-headers"] = "content-type, authorization";
    h["access-control-allow-methods"] = "GET,POST,OPTIONS"; h["access-control-max-age"] = "600";
  }
  return h;
}
const J = (req: Request, o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: headers(req) });

async function sha(s: string) {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(s + env("OTP_PEPPER")));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function same(a: string, b: string) { // constant-time compare
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const code4 = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, "0");
const okPhone = (p: unknown) => typeof p === "string" && /^09\d{9}$/.test(p);
const clean = (v: unknown, n = 60) => String(v ?? "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, n);
const pub = (u: any) => ({ id: u.id, phone: u.phone, first: u.first, last: u.last, city: u.city, gender: u.gender, year: u.birth_year });

async function body(req: Request) { // body-size limit 4KB
  const t = await req.text();
  if (t.length > 4096) throw new Error("big");
  return JSON.parse(t || "{}");
}
// fixed-window rate limit; returns true if allowed
async function allow(key: string, max: number, windowSec: number) {
  const now = Date.now();
  const { data: r } = await db.from("rate_limits").select("n,window_start").eq("key", key).maybeSingle();
  if (!r || now - new Date(r.window_start).getTime() > windowSec * 1000) {
    await db.from("rate_limits").upsert({ key, n: 1, window_start: new Date(now).toISOString() });
    return true;
  }
  if (r.n >= max) return false;
  await db.from("rate_limits").update({ n: r.n + 1 }).eq("key", key);
  return true;
}
async function sweep() { // opportunistic cleanup of expired data
  const now = new Date().toISOString();
  await db.from("otp_codes").delete().lt("expires_at", now);
  await db.from("sessions").delete().lt("expires_at", now);
  await db.from("rate_limits").delete().lt("window_start", new Date(Date.now() - 864e5).toISOString());
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: headers(req) });
  if (!env("OTP_PEPPER") || env("OTP_PEPPER").length < 16) return J(req, { error: "server" }, 500); // fail closed
  const path = new URL(req.url).pathname.replace(/^.*modelet-auth/, "");
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "x";
  try {
    if (path === "/otp/send" && req.method === "POST") {
      const { phone, purpose, profile } = await body(req);
      if (!okPhone(phone)) return J(req, { error: "bad_phone" }, 400);
      if (!(await allow("ip:" + await sha(ip), 30, 3600)) || !(await allow("ph:" + phone, 5, 3600))) return J(req, { error: "too_soon" }, 429);
      const { data: u } = await db.from("users").select("id").eq("phone", phone).maybeSingle();
      let prof: Record<string, unknown> | null = null;
      if (purpose === "signup") {
        if (u) return J(req, { error: "exists" }, 409);
        const p = profile || {};
        prof = { first: clean(p.first), last: clean(p.last), city: clean(p.city), gender: ["f", "m", "o"].includes(p.gender) ? p.gender : (clean(p.gender, 10) || null), year: Number(p.year) >= 1300 && Number(p.year) <= 1500 || Number(p.year) >= 1900 && Number(p.year) <= 2100 ? Number(p.year) : null };
        if (!prof.first || !prof.last || !prof.city) return J(req, { error: "bad_profile" }, 400);
      } else if (!u) return J(req, { error: "not_found" }, 404);
      const { data: prev } = await db.from("otp_codes").select("sent_at").eq("phone", phone).maybeSingle();
      if (prev && Date.now() - new Date(prev.sent_at).getTime() < 60_000) return J(req, { error: "too_soon" }, 429);
      const code = code4();
      await db.from("otp_codes").upsert({ phone, code_hash: await sha(phone + code), purpose: purpose === "signup" ? "signup" : "login", profile: prof, expires_at: new Date(Date.now() + 120_000).toISOString(), attempts: 0, sent_at: new Date().toISOString() });
      const r = await fetch(`https://api.kavenegar.com/v1/${encodeURIComponent(env("KAVENEGAR_KEY"))}/verify/lookup.json?receptor=${phone}&token=${code}&template=${encodeURIComponent(env("KAVENEGAR_TEMPLATE"))}`);
      if (!r.ok) return J(req, { error: "sms_failed" }, 502);
      sweep().catch(() => {});
      return J(req, { ok: true });
    }
    if (path === "/otp/verify" && req.method === "POST") {
      const { phone, code } = await body(req);
      if (!okPhone(phone) || !/^\d{4}$/.test(String(code))) return J(req, { error: "wrong" }, 400);
      if (!(await allow("vf:" + await sha(ip), 60, 3600))) return J(req, { error: "locked" }, 429);
      const { data: o } = await db.from("otp_codes").select("*").eq("phone", phone).maybeSingle();
      if (!o || new Date(o.expires_at).getTime() < Date.now()) return J(req, { error: "expired" }, 400);
      if (o.attempts >= 5) return J(req, { error: "locked" }, 429);
      if (!same(o.code_hash, await sha(phone + code))) { await db.from("otp_codes").update({ attempts: o.attempts + 1 }).eq("phone", phone); return J(req, { error: "wrong" }, 400); }
      await db.from("otp_codes").delete().eq("phone", phone); // one-time use
      let { data: u } = await db.from("users").select("*").eq("phone", phone).maybeSingle();
      if (!u) {
        if (o.purpose !== "signup" || !o.profile) return J(req, { error: "not_found" }, 404);
        const p = o.profile as any;
        const ins = await db.from("users").insert({ phone, first: clean(p.first), last: clean(p.last), city: clean(p.city), gender: p.gender || null, birth_year: p.year ? +p.year : null }).select().single();
        if (ins.error) return J(req, { error: "server" }, 500);
        u = ins.data;
      }
      await db.from("users").update({ last_login: new Date().toISOString() }).eq("id", u.id);
      const token = crypto.randomUUID() + crypto.randomUUID();
      await db.from("sessions").insert({ token_hash: await sha(token), user_id: u.id, expires_at: new Date(Date.now() + 30 * 864e5).toISOString() });
      return J(req, { token, user: pub(u) });
    }
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
    if (path === "/me" && req.method === "GET") {
      if (!tok) return J(req, { error: "auth" }, 401);
      const { data: s } = await db.from("sessions").select("user_id,expires_at").eq("token_hash", await sha(tok)).maybeSingle();
      if (!s || new Date(s.expires_at).getTime() < Date.now()) return J(req, { error: "auth" }, 401);
      const { data: u } = await db.from("users").select("*").eq("id", s.user_id).single();
      return J(req, { user: pub(u) });
    }
    if (path === "/logout" && req.method === "POST") {
      if (tok) await db.from("sessions").delete().eq("token_hash", await sha(tok));
      return J(req, { ok: true });
    }
    return J(req, { error: "not_found" }, 404);
  } catch (_e) { return J(req, { error: "server" }, 500); } // never leak internals
});
