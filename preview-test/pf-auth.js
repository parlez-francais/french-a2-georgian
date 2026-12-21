/* Parlez français — real account integration for the morning course design.
 * Google OAuth + optional Supabase password, Gumroad overlay after login,
 * single-use licence claim and progress sync. No secrets, no fake auth:
 * entitlement is decided only by the course-access Edge Function. */
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const cfg = window.PF_SUPABASE;
if (!cfg?.url || !cfg?.publishableKey) throw new Error("PF_SUPABASE config missing");
export const supabase = createClient(cfg.url, cfg.publishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});
const GUMROAD_URL = "https://parlezfrancais.gumroad.com/l/baifeg?wanted=true";
const PENDING_BUY = "pf_pending_buy_after_login";
let user = null, entitled = false, creator = false, access = null, busy = false;
window.PF_SERVER_ENTITLED = false;

const ka = () => (window.state?.lang || "ka") !== "en";
const tx = (a, b) => (ka() ? a : b);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* Direct fetch (not supabase.functions.invoke): explicit session token +
 * apikey headers, timeout and one retry, and the real server error code is
 * surfaced instead of the opaque "Failed to send a request to the Edge
 * Function" that invoke() produces on network/CORS/500 failures. */
async function invoke(name, body = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error("login_required");
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(`${cfg.url}/functions/v1/${name}`, {
        method: "POST",
        signal: ctl.signal,
        headers: {
          "content-type": "application/json",
          apikey: cfg.publishableKey,
          authorization: `Bearer ${session.access_token}`,
          "x-client-info": "parlez-francais-web",
        },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || data?.ok === false) throw new Error(data?.error || `http_${r.status}`);
      return data;
    } catch (e) {
      lastErr = e;
      if (e?.name !== "AbortError" && e?.message && !/fetch|network/i.test(e.message)) throw e;
      if (attempt === 0) await new Promise((res) => setTimeout(res, 700));
    } finally { clearTimeout(timer); }
  }
  throw new Error(lastErr?.name === "AbortError" ? "network_timeout" : "network_error");
}

export async function refreshEntitlement() {
  const { data } = await supabase.auth.getUser();
  user = data?.user || null;
  entitled = false; creator = false; access = null;
  if (user) {
    try {
      access = await invoke("course-access", {});
      entitled = true; creator = !!access.creator;
    } catch (e) {
      if (e.message !== "license_required" && e.message !== "course_not_uploaded") throw e;
    }
  }
  window.PF_SERVER_ENTITLED = entitled;
  window.PF_CREATOR = creator;
  if (window.state) { window.state.unlocked = entitled; window.state.licenseKey = ""; }
  renderAccount();
  window.render?.();
  if (entitled) await syncProgressDown();
  return { user, entitled, creator, access };
}

export async function claimLicense(key) {
  const r = await invoke("claim-license", { license_key: key });
  await refreshEntitlement();
  return r;
}
window.PF_CLAIM_LICENSE = async (key, prefix = "") => {
  const status = document.getElementById(prefix + "unlock-status");
  if (!user) { openAuthModal("claim"); if (status) status.textContent = tx("ჯერ შედი Google-ით, მერე გაააქტიურე გასაღები.", "Sign in with Google first, then activate the key."); return; }
  if (status) status.textContent = tx("გასაღები მოწმდება სერვერზე…", "Checking the key on the server…");
  try {
    await claimLicense(key);
    localStorage.removeItem("pf_pending_purchase");
    window.closeActivateSheet?.(false); closeAuthModal(); window.render?.();
  } catch (e) {
    if (status) status.textContent = errorText(e.message);
  }
};
function errorText(code) {
  return {
    license_already_claimed: tx("ეს გასაღები უკვე სხვა Google ანგარიშზეა გააქტიურებული და მეორედ აღარ მუშაობს.", "This key is already activated on another Google account and cannot be used again."),
    invalid_license: tx("გასაღები ვერ მოიძებნა. შეამოწმე ელფოსტიდან დაკოპირებული კოდი.", "Key not found. Check the code copied from your email."),
    refunded: tx("ეს შეძენა დაბრუნებულია, წვდომა გათიშულია.", "This purchase was refunded; access is off."),
    chargebacked: tx("ეს შეძენა სადავოა, წვდომა გათიშულია.", "This purchase is disputed; access is off."),
    login_required: tx("ჯერ შედი Google-ით.", "Sign in with Google first."),
    network_error: tx("სერვერთან კავშირი ვერ დამყარდა. სცადე კიდევ ერთხელ.", "Could not reach the server. Try again."),
    network_timeout: tx("სერვერი დიდხანს პასუხობს. სცადე კიდევ ერთხელ.", "The server took too long. Try again."),
  }[code] || tx("ვერ მოხერხდა: ", "Failed: ") + code;
}

/* ---- Progress sync (server wins when newer; local stays as cache) ---- */
let saveTimer = null;
async function syncProgressDown() {
  try {
    const { data, error } = await supabase.from("progress").select("data,updated_at").eq("user_id", user.id).maybeSingle();
    if (error || !data?.data) return;
    const localRaw = localStorage.getItem("french-a1-a2-georgian-progress-v1");
    const localAt = localRaw ? Date.parse(JSON.parse(localRaw).savedAt || 0) : 0;
    if (Date.parse(data.updated_at) > localAt && window.applyProgress?.(data.data)) window.render?.();
  } catch {}
}
async function syncProgressUp() {
  if (!user || !entitled || !window.progressSnapshot) return;
  const snap = { ...window.progressSnapshot() };
  delete snap.licenseKey; delete snap.unlocked;
  const { data: existing } = await supabase.from("progress").select("version").eq("user_id", user.id).maybeSingle();
  await supabase.from("progress").upsert(
    { user_id: user.id, data: snap, version: (existing?.version ?? 0) + 1 },
    { onConflict: "user_id" },
  );
}
const origSave = window.saveProgress;
if (typeof origSave === "function") {
  window.saveProgress = function () {
    origSave();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => syncProgressUp().catch(() => {}), 900);
  };
}

/* ---- Small auth window (Buy -> Google login -> password -> payment) ---- */
function ensureModal() {
  if (document.getElementById("pf-auth-overlay")) return;
  const el = document.createElement("div");
  el.id = "pf-auth-overlay";
  el.innerHTML = `<div class="pf-auth-card" role="dialog" aria-modal="true" aria-labelledby="pf-auth-title">
    <button type="button" class="pf-auth-x" data-pf="close" aria-label="დახურვა">✕</button>
    <h2 id="pf-auth-title"></h2><div id="pf-auth-body"></div></div>`;
  document.body.appendChild(el);
  el.addEventListener("click", (e) => { if (e.target === el) closeAuthModal(); });
  el.addEventListener("click", onModalClick);
}
function closeAuthModal() { document.getElementById("pf-auth-overlay")?.classList.remove("open"); }
function openAuthModal(reason = "buy") {
  ensureModal();
  const overlay = document.getElementById("pf-auth-overlay");
  overlay.dataset.reason = reason;
  renderModal();
  overlay.classList.add("open");
}
window.PF_OPEN_AUTH = openAuthModal;

function passwordFormHtml() {
  return `<label class="pf-auth-label">${tx("დააყენე პაროლი შენი ანგარიშისთვის", "Set a password for your account")}
    <input id="pf-password" type="password" autocomplete="new-password" minlength="8" placeholder="${tx("მინიმუმ 8 სიმბოლო", "At least 8 characters")}"></label>
    <button type="button" class="pf-auth-primary" data-pf="set-password">${tx("პაროლის შენახვა", "Save password")}</button>`;
}
function renderModal(msg = "", isErr = false) {
  const body = document.getElementById("pf-auth-body");
  const title = document.getElementById("pf-auth-title");
  if (!body) return;
  const reason = document.getElementById("pf-auth-overlay")?.dataset.reason;
  title.textContent = user
    ? tx("შენი ანგარიში", "Your account")
    : tx("შედი Google-ით", "Sign in with Google");
  let h = msg ? `<p class="pf-auth-status${isErr ? " err" : ""}">${esc(msg)}</p>` : "";
  if (!user) {
    h += `<p class="pf-auth-dim">${tx("ყიდვამდე ჯერ შედი Google-ით. კურსი და პროგრესი ამ Google ანგარიშზე შეინახება.", "Sign in with Google before buying. The course and your progress will be saved to this Google account.")}</p>
      <button type="button" class="pf-auth-google" data-pf="google"><span class="pf-g">G</span> ${tx("Google-ით შესვლა", "Sign in with Google")}</button>
      <div class="pf-auth-or">${tx("ან ელფოსტითა და პაროლით", "or with email and password")}</div>
      <label class="pf-auth-label">Email<input id="pf-email" type="email" autocomplete="email"></label>
      <label class="pf-auth-label">${tx("პაროლი", "Password")}<input id="pf-login-password" type="password" autocomplete="current-password"></label>
      <button type="button" class="pf-auth-primary" data-pf="email-login">${tx("შესვლა", "Sign in")}</button>`;
  } else if (entitled) {
    h += `<p class="pf-auth-dim">${esc(user.email || "")}${creator ? " · " + tx("შემქმნელი — სრული წვდომა", "Creator — full access") : ""}</p>
      <p class="pf-auth-status">${tx("სრული წვდომა აქტიურია. შემდეგში მხოლოდ Google-ით შესვლა გახსნის კურსს.", "Full access is active. From now on, Google sign-in alone opens the course.")}</p>
      ${user.user_metadata?.pf_password_set ? "" : passwordFormHtml()}
      <button type="button" class="pf-auth-ghost" data-pf="sign-out">${tx("გამოსვლა", "Sign out")}</button>`;
  } else {
    h += `<p class="pf-auth-dim">${esc(user.email || "")}</p>`;
    if (!user.user_metadata?.pf_password_set) h += passwordFormHtml();
    h += `<button type="button" class="pf-auth-primary" data-pf="pay">${tx("გადახდა — 4,99 €", "Pay — €4.99")}</button>
      <p class="pf-auth-dim">${tx("გადახდა გაიხსნება ამავე საიტზე. გასაღები ელფოსტით მოვა; ერთხელ გაააქტიურე და მერე მხოლოდ Google-ით შესვლა იმუშავებს.", "Payment opens on this site. The key arrives by email; activate it once and afterwards only Google sign-in works.")}</p>
      <label class="pf-auth-label">${tx("უკვე იყიდე? ლიცენზიის გასაღები", "Already bought? Licence key")}
      <input id="pf-license" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX"></label>
      <button type="button" class="pf-auth-google" data-pf="claim">${tx("გილოცავთ! გაააქტიურე გასაღები", "Congratulations! Activate the key")}</button>
      <button type="button" class="pf-auth-ghost" data-pf="sign-out">${tx("გამოსვლა", "Sign out")}</button>`;
  }
  body.innerHTML = h;
}

async function onModalClick(e) {
  const btn = e.target.closest?.("[data-pf]");
  if (!btn || busy) return;
  const action = btn.dataset.pf;
  if (action === "close") return closeAuthModal();
  busy = true; btn.disabled = true;
  try {
    if (action === "google") {
      sessionStorage.setItem(PENDING_BUY, "1");
      const redirectTo = location.origin + location.pathname + "?pf_buy=1";
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo, queryParams: { prompt: "select_account" } },
      });
      if (error) throw error;
    } else if (action === "email-login") {
      const email = document.getElementById("pf-email").value.trim();
      const password = document.getElementById("pf-login-password").value;
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      await refreshEntitlement(); renderModal();
      if (!entitled) sessionStorage.setItem(PENDING_BUY, "1");
    } else if (action === "set-password") {
      const password = document.getElementById("pf-password").value;
      if (password.length < 8) throw new Error(tx("პაროლი მინიმუმ 8 სიმბოლო უნდა იყოს.", "Password must be at least 8 characters."));
      const { error } = await supabase.auth.updateUser({ password, data: { pf_password_set: true } });
      if (error) throw error;
      await refreshEntitlement();
      renderModal(tx("პაროლი შენახულია.", "Password saved."));
    } else if (action === "pay") {
      openGumroadOverlay();
    } else if (action === "claim") {
      const key = document.getElementById("pf-license").value.trim();
      if (!key) throw new Error(tx("ჩაწერე გასაღები.", "Enter the key."));
      await claimLicense(key);
      sessionStorage.removeItem(PENDING_BUY);
      renderModal(tx("გილოცავთ! კურსი გახსნილია ამ Google ანგარიშზე.", "Congratulations! The course is open on this Google account."));
    } else if (action === "sign-out") {
      await supabase.auth.signOut();
      entitled = false; creator = false; user = null; window.PF_SERVER_ENTITLED = false;
      renderAccount(); window.render?.(); renderModal();
    }
  } catch (err) {
    renderModal(errorText(err.message) === err.message ? err.message : errorText(err.message), true);
  } finally { busy = false; btn.disabled = false; }
}

function openGumroadOverlay() {
  // Payment stays inside our site: Gumroad checkout in a small window
  // over the course. The browser address never leaves Parlez français.
  closeAuthModal();
  let wrap = document.getElementById("pf-pay-window");
  if (wrap) wrap.remove();
  wrap = document.createElement("div");
  wrap.id = "pf-pay-window";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(10,16,36,.62);display:flex;align-items:center;justify-content:center;padding:14px;box-sizing:border-box";
  wrap.innerHTML = `<div style="background:#fff;border-radius:24px;overflow:hidden;width:min(560px,100%);height:min(86dvh,820px);display:flex;flex-direction:column;box-shadow:0 24px 70px rgba(0,0,0,.35)">
    <div style="display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid #e6e9f2;font-weight:900;color:#17203c">
      <span>Parlez français — 4,99 €</span>
      <button type="button" id="pf-pay-close" aria-label="Close" style="border:0;background:#eef1f8;border-radius:999px;width:36px;height:36px;font-size:18px;cursor:pointer">×</button>
    </div>
    <div id="pf-pay-choice" style="padding:22px;color:#17203c">
      <h2 style="margin:0 0 6px;font-size:24px">${tx("როგორ გინდა გადახდა?", "How do you want to pay?")}</h2>
      <p style="margin:0 0 18px;color:#687391">${tx("აირჩიე ერთი. გადახდა ამავე საიტზე დასრულდება.", "Choose one. Payment finishes on this site.")}</p>
      <button type="button" data-pay-method="card" style="width:100%;padding:18px;border:0;border-radius:999px;background:#17265c;color:#fff;font:inherit;font-weight:900;font-size:18px;cursor:pointer;margin-bottom:12px">💳 ${tx("ბარათით გადახდა", "Pay by card")}</button>
      <button type="button" data-pay-method="apple" style="width:100%;padding:18px;border:0;border-radius:999px;background:#000;color:#fff;font:inherit;font-weight:900;font-size:18px;cursor:pointer;margin-bottom:12px"> Apple Pay</button>
      <button type="button" data-pay-method="google" style="width:100%;padding:18px;border:1px solid #cfd6ea;border-radius:999px;background:#fff;color:#17203c;font:inherit;font-weight:900;font-size:18px;cursor:pointer">G Google Pay</button>
    </div>
    <iframe id="pf-pay-frame" title="Payment" allow="payment *; publickey-credentials-get *" style="border:0;width:100%;flex:1;background:#fff;display:none"></iframe>
  </div>`;
  document.body.appendChild(wrap);
  wrap.querySelectorAll("[data-pay-method]").forEach((btn) => btn.addEventListener("click", () => {
    wrap.querySelector("#pf-pay-choice").style.display = "none";
    const frame = wrap.querySelector("#pf-pay-frame");
    frame.style.display = "block";
    frame.src = GUMROAD_URL;
  }));
  wrap.querySelector("#pf-pay-close").addEventListener("click", () => wrap.remove());
  wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.remove(); });
}

/* Buy interception: signed out -> small Google window first;
 * signed in but not entitled -> account window with Pay;
 * entitled -> no buy buttons are rendered by the course. */
document.addEventListener("click", (e) => {
  const a = e.target.closest?.('a[href*="parlezfrancais.gumroad.com"], .buy-btn, .buybar-btn, .activate-buy-again');
  if (!a || a.id === "pf-gumroad-anchor") return;
  e.preventDefault(); e.stopPropagation();
  if (!user) openAuthModal("buy");
  else if (!entitled) openAuthModal("pay");
}, true);

/* Settings account section (placeholder injected by the build script
 * directly under Admin/Customer view, as in Nicolas's screenshot). */
function renderAccount() {
  const host = document.getElementById("pf-account-settings");
  if (!host) return;
  host.innerHTML = `<h3>${tx("ანგარიში", "Account")}</h3>` + (user
    ? `<p class="dim" style="font-size:14px;line-height:1.5">${esc(user.email || "")}${creator ? " · " + tx("შემქმნელი — სრული წვდომა გადახდის გარეშე", "Creator — full access without paying") : entitled ? " · " + tx("სრული წვდომა აქტიურია", "Full access active") : ""}</p>
       <div class="btnrow"><button type="button" class="pill solid" data-pf-settings="account">${tx("ანგარიშის მართვა", "Manage account")}</button></div>`
    : `<p class="dim" style="font-size:14px;line-height:1.5">${tx("შედი Google-ით, რომ კურსი და პროგრესი შენს ანგარიშზე შეინახოს.", "Sign in with Google so the course and progress are saved to your account.")}</p>
       <div class="btnrow"><button type="button" class="pill solid" data-pf-settings="account">G&nbsp; ${tx("Google-ით შესვლა", "Sign in with Google")}</button></div>`);
}
document.addEventListener("click", (e) => {
  if (e.target.closest?.("[data-pf-settings]")) openAuthModal(user ? "account" : "buy");
});
new MutationObserver(() => { if (document.getElementById("pf-account-settings") && !document.getElementById("pf-account-settings").innerHTML) renderAccount(); })
  .observe(document.body, { childList: true, subtree: true });

/* Boot + return-from-Google / return-from-Gumroad handling. */
(async () => {
  const params = new URLSearchParams(location.search);
  const wantBuy = params.get("pf_buy") === "1" || sessionStorage.getItem(PENDING_BUY) === "1";
  if (params.get("purchased") === "1") localStorage.setItem("pf_pending_purchase", "1");
  if (params.has("pf_buy") || params.has("purchased") || params.has("code")) {
    history.replaceState({}, "", location.pathname);
  }
  try { await refreshEntitlement(); } catch (e) { console.warn("PF entitlement check failed", e); }
  if (user && !entitled && (wantBuy || localStorage.getItem("pf_pending_purchase"))) openAuthModal("pay");
  supabase.auth.onAuthStateChange(async (event) => {
    if (event === "SIGNED_IN" || event === "TOKEN_REFRESHED") {
      try { await refreshEntitlement(); } catch {}
      if (document.getElementById("pf-auth-overlay")?.classList.contains("open")) renderModal();
    }
    if (event === "SIGNED_OUT") { user = null; entitled = false; window.PF_SERVER_ENTITLED = false; renderAccount(); window.render?.(); }
  });
})();
