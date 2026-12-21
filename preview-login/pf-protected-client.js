/*
 * Public-shell integration for Parlez français.
 * This file contains NO course content and NO secrets. The publishable/anon
 * key is safe in the browser only because RLS + Edge Functions enforce access.
 *
 * Configure before importing:
 *   window.PF_SUPABASE = { url: "https://dfnruohoedxaofguhdwm.supabase.co",
 *                          publishableKey: "sb_publishable_..." };
 */
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const cfg = window.PF_SUPABASE;
if (!cfg?.url || !cfg?.publishableKey) throw new Error("PF_SUPABASE config missing");
export const supabase = createClient(cfg.url, cfg.publishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

let access = null; // {token, entry_url, expiresAt, files}
let refreshTimer = null;

export async function signInWithGoogle() {
  const redirectTo = location.origin + location.pathname;
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo, queryParams: { prompt: "select_account" } },
  });
  if (error) throw error;
}
export async function signOut() { access = null; await supabase.auth.signOut(); }
export async function currentUser() {
  const { data, error } = await supabase.auth.getUser();
  return error ? null : data.user;
}
async function invoke(name, body) {
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (error) {
    let detail = error.message;
    try { detail = (await error.context.json()).error || detail; } catch {}
    throw new Error(detail);
  }
  return data;
}
export async function claimLicense(licenseKey) {
  return invoke("claim-license", { license_key: licenseKey });
}
export async function refreshCourseAccess() {
  const data = await invoke("course-access", {});
  access = { ...data, expiresAt: Date.now() + data.expires_in * 1000 };
  clearTimeout(refreshTimer);
  // Refresh at 8 minutes for a 10-minute token; already-playing audio range
  // requests keep working because the new token replaces pfAssetUrl output.
  refreshTimer = setTimeout(() => refreshCourseAccess().catch(() => {}), 8 * 60_000);
  return access;
}
export function pfAssetUrl(path) {
  if (!access) throw new Error("course_locked");
  const clean = String(path).replace(/^\.\//, "").split("?")[0];
  return `${cfg.url}/functions/v1/course-file?path=${encodeURIComponent(clean)}&token=${encodeURIComponent(access.token)}`;
}
window.pfAssetUrl = pfAssetUrl;

/** Load protected index.html into an iframe via the gateway. */
export async function openProtectedCourse(iframe) {
  const a = await refreshCourseAccess();
  iframe.src = cfg.url + a.entry_url;
  return a;
}

/*
 * Progress sync. The existing course should call saveProgress(state) whenever
 * it currently writes localStorage, and loadProgress() on start. Server wins
 * only when its updated_at is newer than the local timestamp supplied.
 */
export async function loadProgress() {
  const user = await currentUser(); if (!user) return null;
  const { data, error } = await supabase.from("progress")
    .select("data,version,updated_at").eq("user_id", user.id).maybeSingle();
  if (error) throw error;
  return data;
}
let saveTimer = null, pendingProgress = null;
export function saveProgressDebounced(state) {
  pendingProgress = structuredClone(state);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveProgress(pendingProgress).catch(() => {}), 800);
}
export async function saveProgress(state) {
  const user = await currentUser(); if (!user) return null;
  const { data: existing } = await supabase.from("progress")
    .select("version").eq("user_id", user.id).maybeSingle();
  const { data, error } = await supabase.from("progress").upsert({
    user_id: user.id,
    data: state,
    version: (existing?.version ?? 0) + 1,
  }, { onConflict: "user_id" }).select("version,updated_at").single();
  if (error) throw error;
  return data;
}
