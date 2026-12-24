/* Parlez français — real account integration for the morning course design.
 * Google OAuth + optional Supabase password, Paddle payment after login,
 * single-use licence claim and progress sync. No secrets, no fake auth:
 * entitlement is decided only by the course-access Edge Function. */
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const cfg = window.PF_SUPABASE;
if (!cfg?.url || !cfg?.publishableKey) throw new Error("PF_SUPABASE config missing");
export const supabase = createClient(cfg.url, cfg.publishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});
const PENDING_BUY = "pf_pending_buy_after_login";
let user = null, entitled = false, creator = false, access = null, busy = false, serverPending = false;
window.PF_SERVER_ENTITLED = localStorage.getItem("pf_entitled_cache")==="1"; entitled=window.PF_SERVER_ENTITLED;

const ka = () => (window.state?.lang || "ka") !== "en";
const tx = (a, b) => (ka() ? a : b);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* Direct fetch (not supabase.functions.invoke): explicit session token +
 * apikey headers, timeout and one retry, and the real server error code is
 * surfaced instead of the opaque "Failed to send a request to the Edge
 * Function" that invoke() produces on network/CORS/500 failures. */
async function invoke(name, body = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token && name!=="password-reset") throw new Error("login_required");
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
          authorization: `Bearer ${session?.access_token||cfg.publishableKey}`,
          "x-client-info": "parlez-francais-web",
        },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || data?.ok === false) { const e = new Error(data?.error || `http_${r.status}`); e.data = data; e.status = r.status; throw e; }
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
  entitled = false; creator = false; access = null; serverPending = false;
  if (user) {
    try {
      access = await invoke("course-access", {});
      entitled = true; creator = !!access.creator; serverPending = false; try { localStorage.removeItem("pf_pending_purchase") } catch {}
    } catch (e) {
      if (e.message === "license_required") serverPending = !!e.data?.pending_activation; else if (e.message !== "course_not_uploaded") throw e;
    }
  }
  window.PF_SERVER_ENTITLED = entitled; try{localStorage.setItem("pf_entitled_cache",entitled?"1":"0");document.documentElement.classList.toggle("pf-entitled",entitled)}catch{}
  if (window.state) { window.state.unlocked = entitled; window.state.licenseKey = ""; }
  renderAccount();
  window.render?.();
  window.PF_SERVER_PENDING_ACTIVATION = serverPending; window.PF_MOUNT_ACTIVATE_BOX?.();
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
  if (!user) { openAuthModal("claim"); if (status) status.textContent = tx("ჯერ შედი ანგარიშში, მერე გაააქტიურე კოდი.", "Sign in first, then activate the code."); return; }
  if (status) status.textContent = tx("კოდი მოწმდება…", "Checking the key on the server…");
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
    license_already_claimed: tx("ეს კოდი უკვე სხვა ანგარიშზეა გააქტიურებული და მეორედ აღარ მუშაობს.", "This key is already activated on another Google account and cannot be used again."),
    invalid_license: tx("არასწორი კოდია. შეამოწმე ელფოსტით მიღებული კოდი და ისევ სცადე.", "Key not found. Check the code copied from your email."),
    revoked: tx("ეს კოდი გაუქმებულია. თუ გადახდა დაბრუნდა, სრული კურსი აღარ გეხსნება.", "This code has been revoked. If the payment was refunded, full access is off."),
    refunded: tx("გადახდა დაბრუნდა, ამიტომ სრული კურსი აღარ გეხსნება.", "This purchase was refunded; access is off."),
    chargebacked: tx("გადახდა ბანკში გასაჩივრებულია, ამიტომ წვდომა გათიშულია.", "This purchase is disputed; access is off."),
    login_required: tx("ჯერ შედი ანგარიშში.", "Sign in first."),
    network_error: tx("კავშირი ვერ დამყარდა. შეამოწმე ინტერნეტი და ისევ სცადე.", "Could not reach the server. Try again."),
    network_timeout: tx("პასუხი ძალიან იგვიანებს. ცოტა ხანში ისევ სცადე.", "The server took too long. Try again."),
  }[code] || tx("შეცდომა: ", "Failed: ") + code;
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

function showSuccessToast(msg){
  document.getElementById("pf-success-toast")?.remove();
  const t=document.createElement("div");t.id="pf-success-toast";
  t.innerHTML=`<div class="pf-check"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M14 27l8 8 16-17"/></svg></div><div>${msg}</div>`;
  const st=document.createElement("style");st.textContent=`#pf-success-toast{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:99999;background:#fff;color:#14213d;border-radius:24px;padding:28px 34px;text-align:center;font-weight:700;font-size:18px;box-shadow:0 24px 70px rgba(10,16,36,.35);animation:pfToastIn .45s cubic-bezier(.22,1,.36,1)}#pf-success-toast.out{opacity:0;transform:translate(-50%,-46%) scale(.96);transition:.4s}.pf-check svg{width:72px;height:72px;fill:none;stroke:#22c55e;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}.pf-check circle{stroke-dasharray:151;stroke-dashoffset:151;animation:pfDraw .6s ease forwards}.pf-check path{stroke-dasharray:36;stroke-dashoffset:36;animation:pfDraw .45s .45s ease forwards}@keyframes pfDraw{to{stroke-dashoffset:0}}@keyframes pfToastIn{from{opacity:0;transform:translate(-50%,-42%) scale(.9)}to{opacity:1;transform:translate(-50%,-50%)}}`;
  document.head.appendChild(st);document.body.appendChild(t);
  setTimeout(()=>{t.classList.add("out");setTimeout(()=>t.remove(),450)},2200);
}
function closeAuthModal() { document.getElementById("pf-auth-overlay")?.classList.remove("open"); }
/* eye233: one smooth transition after signup/login. SIGNED_IN fires during
 * signUp/signIn and used to re-render the modal as the Pay view, then the
 * explicit handler closed it — Pay flashed and disappeared onto the locked
 * home. Now: loading state in the modal, auth events guarded while the
 * transition runs, then exactly one move: Pay (buy origin, not entitled)
 * or close to the course (entitled/creator, or account origin). */
let authTransition=false;
function showAuthLoading(){
  authTransition=true; window.__pfJustLoggedIn=true;
  ensureModal();
  const ov=document.getElementById("pf-auth-overlay"); ov.classList.add("open");
  if(!document.getElementById("pf-eye233-style")){const st=document.createElement("style");st.id="pf-eye233-style";st.textContent="@keyframes pfSpin233{to{transform:rotate(360deg)}}.pf-auth-loading{display:flex;flex-direction:column;align-items:center;gap:16px;padding:34px 10px 30px;text-align:center}.pf-auth-spinner{width:44px;height:44px;border-radius:50%;border:4px solid #dbe4fb;border-top-color:#172554;animation:pfSpin233 .8s linear infinite}";document.head.appendChild(st);}
  const title=document.getElementById("pf-auth-title"); if(title)title.textContent=tx("ერთი წამით…","One moment…");
  const body=document.getElementById("pf-auth-body");
  if(body)body.innerHTML=`<div class="pf-auth-loading" role="status" aria-live="polite"><div class="pf-auth-spinner" aria-hidden="true"></div><p class="pf-auth-dim" style="margin:0">${tx("ანგარიში მზადდება…","Getting your account ready…")}</p></div>`;
}
function endAuthTransition(){
  authTransition=false;
  /* keep SIGNED_IN suppressed briefly: the explicit flow already refreshed
   * entitlement, a second refresh/render right after would flash again */
  setTimeout(()=>{window.__pfJustLoggedIn=false;},2000);
}
function finishAuthTransition(){
  const ov=document.getElementById("pf-auth-overlay");
  const reason=ov?.dataset.reason;
  endAuthTransition();
  if(user && !entitled && (reason==="buy"||reason==="pay")){
    if(ov)ov.dataset.reason="pay";
    renderModal(); /* same modal becomes Payment only — no close/reopen */
  } else {
    closeAuthModal(); /* entitled/creator: straight to the course, nothing after login */
  }
  window.render?.();
}
const pfGameStyle=document.createElement("style");pfGameStyle.id="pf-auth-size-fix";pfGameStyle.textContent="#pf-auth-overlay{padding:14px!important}.pf-auth-card{width:min(380px,calc(100vw - 28px))!important;max-height:86dvh!important;padding:22px 20px!important;box-shadow:0 0 0 1px rgba(255,255,255,.7),0 0 42px rgba(255,255,255,.9),0 24px 70px rgba(10,16,36,.45)!important;}#pf-auth-overlay.open .pf-auth-card{animation:pfPop .55s cubic-bezier(.22,1,.36,1)}#pf-auth-overlay{transition:opacity .3s ease,visibility .3s}#pf-auth-body{animation:pfFade .45s ease}@keyframes pfPop{from{opacity:0;transform:translateY(24px) scale(.95)}to{opacity:1;transform:none}}@keyframes pfFade{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}";document.head.appendChild(pfGameStyle);
function openAuthModal(reason = "buy") {
  const settings=document.getElementById("settings-overlay"); if(settings){settings.classList.remove("open"); settings.setAttribute("aria-hidden","true");}
  ensureModal();
  const overlay = document.getElementById("pf-auth-overlay");
  overlay.dataset.reason = reason;
  renderModal();
  overlay.classList.add("open");
}
window.PF_OPEN_AUTH = openAuthModal;

/* TaskB (eye233, no version bump): password-mask fallback only where
 * -webkit-text-security is unsupported (Firefox desktop/Android; Blink/
 * WebKit incl. Android Chrome + iOS keep the eye205 disc, untouched).
 * No type=password (no Apple/password-manager save prompt) and no JS
 * value masking (value/caret/IME/autofill untouched): a 1-glyph disc
 * font (DejaVu bullet, cmap format-13 many-to-one for U+0020..U+10FFFF,
 * WOFF2 data URI, copyright kept in font name table) masks via
 * font-family; the eye toggle's .pf-secret-shown class reveals. */
(function(){
  var supported=false;
  try{ supported=!!(window.CSS&&CSS.supports&&CSS.supports("-webkit-text-security","disc")); }catch(e){}
  if(supported)return;
  var st=document.createElement("style"); st.id="pf-secret-disc-fallback";
  st.textContent="@font-face{font-family:'PFDisc';src:url(data:font/woff2;base64,d09GMgABAAAAAAfEABIAAAAADiwAAAdmAAJeuAAAAAAAAAAAAAAAAAAAAAAAAAAAGhQbIByBFh+BdgZWADAIg34JgSsRDApAXQE2AiQDCAsGAAQgBYMoByAMimgbCQ0jknDSEwP89QE3hoANXzcCRmhVI5AwqnpFW6P4xp18toJw9cJ96zhrHWGcQ6iJnwzDnRAiqNaisqprZo/QEUpCRcyKhYEnowGF/3hH6F4YoqP3PqeQtyRin10plXIVUnIL6+v5Hzo1zvMPC+wgKgAou4AUwBIFgJUyzOVh7NbrMPW6LFXvXgr7f2CeQ2kJ9iVQqAeXx0KxhlsM9EBB43//373OXtfIfvfqGNN96dH4dOW8sHaYAQcqZSz3HdvV+chUsbfDcxAWicYolMRJLLpMtcjaCEN2++x1H4ERgKhvxzCTNFRk3YZx06C0gv8DPrWvWaG6+mOsIySkaUJR+QyHMH2WUC1EPGOmo005c5HRzLTJSHzJA0J0iSH5qoCYuUZoSISt4jr4vhuSlW5yhEJ3HNWke6zKyfzcMRJnlTyz6/3ku0n6jYDB94B8DuoU6D4HcLVK2gbjkpS3n7RmjCIfaD/in9cVV5LMU6JsqTsxyOXg7xcGV1vd2DxlDQOBqFHxUgm6Rd1aEFP0L9G+xGZVkMP71oZUZj2FZ911YTgNg6D/92H/VY91AyU+AQFIFCYoZhiiCmycdMfHpqn8FD5yxBIhDLso4MdOIRa4Dduch6VzhC4HjuxsD9vpv0cCmXALCmKLrjDwdVfULzHNUX70jurRe1Cy1I46WlMqrG91R8+y6k4tKiu6tq3djG7n9v/r3a5mVTc1EsY7llPtR+vaztSwqujHdqcFvrSgiuMTi20XK1Q9NIkZm1Msdr27Y511NNid2BiP/HcqUj2xphXPTTbGExdhEaltWiaCtihZj1y33R2LrWMVdJ9HWf9lW9sd5QNn+MDk1r57Ur/8f4liTbO9D/vqg6bxSAjbGZfjd7/cZo/avGa0V5FeTWt3jbL4LqxriyzunsS6uAU9G9G1SNxYPsiHzEbghzZvQIp19aqaAe/nFMM6Mxqvrzy9Td9Ib9kWiwUmuzMYUx35fDB4RANutu5Emlj7Hda+rbI4Y695pO/Z6U0X8+tDsmeN/Iy404Zpja2/LDABvPXRDwd8WuWD2XwzfXDQ5FnoxuzG7duZpM83VQq9bdLbFaKnhf/fNat4vW722yXqv92aDzlYzWd+aPlDOI81Skz8O3zYns36RcPsvVNn0Zwlm5XN08PnQsubg3XzjXfzooOI4lHOmJyZfZr9mD7tAaQh8v/aq15o1Jchxil7nl8qRpx89mx47ueSPhuW88UX/+L2Bn1xQdATX1jYu82HVPho6PVWvj+m/JjPfhcZfhSFiiBPfNwcF5l1slK/X0s3GgLw018PegN+3iUH8CwetNbVGBgiQTC4/l88qE8986y1VsRKZ24tW+DL2jRCvEYaY63S1MSsCUBnjWKihhLzAa8PI2J+fRoVqzfW+J57k2KMoTS6aCYBh2dDWqG0hnTRSSddIaRoyBACm8VmYhAU7SCjqSgdIIPJZMiU/bVbFsOwtsbkNpr2LrOsI6d6LJyG4FLe4DEVdy7Supf8UfU6psXYaAbHUPgpt8ect0aiTRhEsBtE9yslyQQUFtI0CiK/tKxdRhhWs4X8seY4DnkfyWKr9kV/MauW/meOA3+ciCRz/T//YT/jW/yxIir8stKTD7qr8C3w37hMPbnwbPlTX+63fbD33FXbem24Lrb6e6CV5bOzZI7Fn4IWo9QubcYpJ8XGYUaW1xy49Xv1fnjOdoin3av1e0utXohp/IqtQaFGVVZQegrL7Z8J5UwHkBZLGI5uYZwggg/y6MKBDYtNwIAO7WCqizJmpFD+8kNCSp9PCZOtM+A8/sloccw4bjrrVXhyFg5rxJAG5SMbQajF8I9GOCPsgzsGL2TKI4idzTu+bfHGvnZ7haYvX6jystgsnjfimRs9s/DUffI4RJ4QXjx6GN2jRjx8oMcYAu4H4R7XLEXWmHqxGohVd2VZlZVMCGHJXlz4IYtcmD8lTLbOgHN+zmixmDedk88sZ6bzm2EbMjVmNOXB5ESwTIZJvRg3uuONGBt1xZg4Rjg8tNAwhzBoB9iPuLne19srfexBT0hV98Hwuuku7wRvq7gVgptBuMHr9rUZV3GFLvMSLh6qM1kH212/9gNoY2svWgpqZhM3Ahdw3p6rdjaQTofgFE7wcbjHjgbJMVs7AI5EnBwpdpiHDoZ3yIsUdMChy4Eo+8Ps2x7aPqG9wdjj7t6lt5sQduodudhht2/TY1W2xY88sK0KtnCzZZNlIzf45skG2/uDZwdMNrC+zi31Yair1SR5UFujSK15rT4AqlnFyoowqbQrynVBFcrLgoUxrkZpAkoUFBfZRoqJGAoLgqVQQQz5eYGSryOE3GLkZBuS0yg7yy2MgRgyMwzJ9Igh3QiWdA0XQhpTmaIh2aFLshtJjRLthHhFEiBRCXEub3GMtWO8ohdEr4pqFBkRLZFCEQ5dBMJLwxhKtxPc1uWbJwjRe2mNUKmERIgCHRIhRSDYBukIhA5wbRpA/zD4aacDO1tjhssBtK9NMoYI+PzxHF8djaNz5Kx+LZ+c1BYPAAA=) format('woff2');font-weight:100 900;font-style:normal}"
    +"input[data-pf-secret]:not(.pf-secret-shown){font-family:'PFDisc'!important}"
    +"input[data-pf-secret]::placeholder{font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif!important;letter-spacing:normal!important}";
  document.head.appendChild(st);
})();
function passwordFormHtml() {
  return `<label class="pf-auth-label">${tx("შენი ანგარიშისთვის პაროლი მოიფიქრე", "Set a password for your account")}
    <span style="position:relative;display:block;margin-top:6px;line-height:0"><input id="pf-password" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" data-pf-secret="1" minlength="8" placeholder="${tx("სულ ცოტა 8 ასო ან ციფრი", "At least 8 characters")}" style="width:100%;padding-right:52px;box-sizing:border-box;margin-top:0!important;-webkit-text-security:disc"><button type="button" class="pf-auth-ghost" data-pf="toggle-password" data-target="pf-password" aria-label="${tx("პაროლის ჩვენება","Show password")}" style="position:absolute!important;right:10px!important;top:50%!important;transform:translateY(-50%)!important;margin:0!important;width:42px;height:42px;display:flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;color:#64748b;cursor:pointer"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg></button></span></label>
    <button type="button" class="pf-auth-primary" data-pf="set-password">${tx("პაროლის შენახვა", "Save password")}</button>`;
}
function manageHtml(){const u=esc(user?.user_metadata?.username||user?.user_metadata?.full_name||"");return `<div style="border-top:1px solid #e2e8f0;margin-top:14px;padding-top:14px;display:grid;gap:10px">
<label class="pf-auth-label">${tx("მომხმარებლის სახელი","Username")}<input id="pf-manage-username" value="${u}" autocomplete="off"></label>
<button type="button" class="pf-auth-ghost" data-pf="save-username">${tx("მომხმარებლის სახელის შენახვა","Save username")}</button>
<label class="pf-auth-label">${tx("ახალი პაროლი","New password")}<span style="position:relative;display:block;margin-top:6px;line-height:0"><input id="pf-password" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" data-pf-secret="1" minlength="8" placeholder="${tx("სულ ცოტა 8 ასო ან ციფრი","At least 8 characters")}" style="width:100%;padding-right:52px;box-sizing:border-box;margin-top:0!important;-webkit-text-security:disc"><button type="button" class="pf-auth-ghost" data-pf="toggle-password" data-target="pf-password" style="position:absolute!important;right:10px!important;top:50%!important;transform:translateY(-50%)!important;margin:0!important;width:42px;height:42px;display:flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;color:#64748b;cursor:pointer"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg></button></span></label>
<button type="button" class="pf-auth-ghost" data-pf="set-password">${tx("პაროლის შეცვლა","Change password")}</button>
<button type="button" class="pf-auth-ghost" data-pf="reset-password">${tx("ელფოსტით გამომიგზავნე აღდგენის კოდი","Email me a password reset link")}</button>
<button type="button" class="pf-auth-ghost" data-pf="delete-account" style="color:#b91c1c;border-color:#fecaca">${tx("ანგარიშის წაშლა","Delete account")}</button>
<p class="pf-auth-dim">${tx("წვდომა","Access")}: ${entitled?tx("სრული კურსი გახსნილია","Full course active"):tx("უფასო ვერსია","Free version")}${user?.created_at?" · "+tx("ანგარიში შეიქმნა","Account created")+" "+new Date(user.created_at).toLocaleDateString():""}</p></div>`;}
let authMode="signup";
const isGoogleUser=()=> (user?.app_metadata?.providers||[]).includes("google") || user?.app_metadata?.provider==="google";
const signedInText=()=> isGoogleUser() ? tx("Google-ით ხარ შესული","Signed in with Google") : tx("ელფოსტით ხარ შესული","Signed in with email");
const needsPassword=()=> isGoogleUser() && !user?.user_metadata?.pf_password_set;
function renderModal(msg = "", isErr = false) {
  const body = document.getElementById("pf-auth-body");
  const title = document.getElementById("pf-auth-title");
  if (!body) return;
  const reason = document.getElementById("pf-auth-overlay")?.dataset.reason;
  title.textContent = user
    ? (reason==="pay" ? tx("გადახდა", "Payment") : tx("შენი ანგარიში", "Your account"))
    : authMode==="login" ? tx("შესვლა", "Sign in") : tx("შექმენი ანგარიში", "Create account");
  let h = msg ? `<p class="pf-auth-status${isErr ? " err" : ""}">${esc(msg)}</p>` : "";
  if (!user) {
    h += authMode==="login"
      ? `<label class="pf-auth-label">${tx("ელფოსტა","Email")}<input id="pf-email" type="email" autocomplete="off" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="name@gmail.com"></label>
      <label class="pf-auth-label">${tx("პაროლი", "Password")}<span style="position:relative;display:block;margin-top:6px;line-height:0"><input id="pf-login-password" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" data-pf-secret="1" style="width:100%;padding-right:52px;box-sizing:border-box;margin-top:0!important;-webkit-text-security:disc"><button type="button" class="pf-auth-ghost" data-pf="toggle-password" data-target="pf-login-password" aria-label="${tx("პაროლის ჩვენება","Show password")}" style="position:absolute!important;right:10px!important;top:50%!important;transform:translateY(-50%)!important;margin:0!important;width:42px;height:42px;display:flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;color:#64748b;cursor:pointer"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg></button></span></label>
      <button type="button" class="pf-auth-primary" data-pf="email-login">${tx("შესვლა", "Sign in")}</button>
      <button type="button" data-pf="forgot-password" style="border:0;background:none;color:#1e3a8a;font-weight:800;padding:4px;cursor:pointer">${tx("დაგავიწყდა პაროლი?","Forgot password?")}</button>
      <button type="button" class="pf-auth-ghost" data-pf="show-signup">${tx("ანგარიში არ გაქვს? შექმენი", "No account? Create one")}</button>`
      : `<p class="pf-auth-dim">${tx("ჯერ ანგარიში შექმენი, მერე იყიდე. კურსი და შენი პროგრესი ამ ანგარიშზე შეინახება.", "Create an account before buying. The course and progress will be saved to your account.")}</p>
      <label class="pf-auth-label">${tx("მომხმარებლის სახელი","Username")}<input id="pf-username" autocomplete="off"></label><label class="pf-auth-label">${tx("ელფოსტა","Email")}<input id="pf-email" type="email" autocomplete="off" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="name@gmail.com"></label>
      <label class="pf-auth-label">${tx("პაროლი", "Password")}<span style="position:relative;display:block;margin-top:6px;line-height:0"><input id="pf-login-password" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" data-pf-secret="1" style="width:100%;padding-right:52px;box-sizing:border-box;margin-top:0!important;-webkit-text-security:disc"><button type="button" class="pf-auth-ghost" data-pf="toggle-password" data-target="pf-login-password" aria-label="${tx("პაროლის ჩვენება","Show password")}" style="position:absolute!important;right:10px!important;top:50%!important;transform:translateY(-50%)!important;margin:0!important;width:42px;height:42px;display:flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;color:#64748b;cursor:pointer"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg></button></span></label>
      <button type="button" class="pf-auth-primary" data-pf="email-signup">${tx("ანგარიშის შექმნა", "Create account")}</button>
      <button type="button" class="pf-auth-ghost" data-pf="show-login">${tx("უკვე გაქვს ანგარიში? შედი", "Already have an account? Sign in")}</button>`;
    h += `
      <div class="pf-auth-or">${tx("ან", "or")}</div>
      <button type="button" class="pf-auth-google" data-pf="google"><span class="pf-g">G</span> ${tx("Google-ით შესვლა", "Sign in with Google")}</button>`;
  } else if (entitled) {
    h += `<p class="pf-auth-dim">${signedInText()}${creator ? " · " + tx("შემქმნელი — სრული კურსი გახსნილია", "Creator — full access") : ""}</p>
      ${reason==="account" ? manageHtml() : ""}
      <button type="button" class="pf-auth-ghost" data-pf="sign-out">${tx("გამოსვლა", "Sign out")}</button>`;
  } else if (reason==="account") {
    h += `<p class="pf-auth-dim">${signedInText()}</p>`;
    if (needsPassword()) h += passwordFormHtml();
    h += `${manageHtml()}
      <button type="button" class="pf-auth-ghost" data-pf="sign-out">${tx("გამოსვლა", "Sign out")}</button>`;
  } else {
    h += `<p class="pf-auth-dim">${signedInText()}</p>
      <button type="button" class="pf-auth-primary" data-pf="pay">${tx("გადახდა — 4,99 €", "Pay — €4.99")}</button>
      <button type="button" class="pf-auth-ghost" data-pf="pay-gift" style="margin-top:8px">🎁 ${tx("საჩუქრად ყიდვა — მეგობრისთვის","Buy as a gift — for a friend")}</button>
      <button type="button" class="pf-auth-ghost" data-pf="show-redeem" style="margin-top:8px">${tx("საჩუქრის კოდი მაქვს","I have a gift code")}</button>
      <div id="pf-redeem-box" style="display:none;margin-top:10px"><label class="pf-auth-label">${tx("საჩუქრის / აქტივაციის კოდი","Gift / activation code")}<input id="pf-license" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="PF-XXXX-XXXX"></label><button type="button" class="pf-auth-primary" data-pf="claim">${tx("კოდის გააქტიურება","Redeem code")}</button></div>
      <p class="pf-auth-dim">${tx("გადახდა ამავე საიტზე გაიხსნება. გადახდის შემდეგ აქტივაციის კოდი ელფოსტით მოგივა და მთავარ გვერდზე გამოჩნდება ადგილი, სადაც კოდს ჩაწერ.", "Payment opens on this site. After paying, the activation code arrives by email and a box to enter it appears on the home page.")}</p>`;
  }
  body.innerHTML = h;
}

function renderResetCode(msg=""){const body=document.getElementById("pf-auth-body");const title=document.getElementById("pf-auth-title");if(!body)return;title.textContent=tx("პაროლის აღდგენა","Reset password");body.innerHTML=(msg?`<p class="pf-auth-status err">${esc(msg)}</p>`:"")+`<p class="pf-auth-dim">${tx("6-ნიშნა კოდი ელფოსტით გამოგიგზავნეთ. ჩაწერე აქვე, ამ გვერდზე.","A 6-digit code was sent to your email. Enter it here, on this same page.")}</p><label class="pf-auth-label">${tx("კოდი","Code")}<input id="pf-reset-code" inputmode="numeric" autocomplete="one-time-code" placeholder="123456"></label><label class="pf-auth-label">${tx("ახალი პაროლი","New password")}<span style="position:relative;display:block"><input id="pf-reset-password" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" data-pf-secret="1" minlength="8" placeholder="${tx("სულ ცოტა 8 ასო ან ციფრი","At least 8 characters")}" style="width:100%;padding-right:52px;box-sizing:border-box;-webkit-text-security:disc"><button type="button" data-pf="toggle-password" data-target="pf-reset-password" style="position:absolute;right:10px;top:50%;transform:translateY(-50%);background:transparent;border:0;color:#94a3b8;cursor:pointer"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg></button></span></label><button type="button" class="pf-auth-primary" data-pf="reset-code">${tx("პაროლის შეცვლა","Change password")}</button>`;}
function cleanEmail(v){return String(v||"").trim().toLowerCase().replace(/\s+/g,"");}
function requireEmail(v){const email=cleanEmail(v); if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error(tx("ელფოსტა არასწორად ჩაწერე. მაგალითად: name@gmail.com","Email is written incorrectly. Example: name@gmail.com")); return email;}
async function onModalClick(e) {
  const btn = e.target.closest?.("[data-pf]");
  if (!btn || busy) return;
  const action = btn.dataset.pf;
  if (action === "close") return closeAuthModal();
  if (action === "toggle-password") { const input=document.getElementById(btn.dataset.target); if(input){ var shown=input.classList.contains("pf-secret-shown")||input.style.webkitTextSecurity==="none"; input.style.webkitTextSecurity=shown?"disc":"none"; input.classList.toggle("pf-secret-shown",!shown); /* TaskB */ btn.innerHTML=shown?`<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`:`<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`; } return; }
  window.__pfKeepFields={}; ["pf-username","pf-email"].forEach(id=>{const el=document.getElementById(id); if(el)window.__pfKeepFields[id]=el.value;});
  busy = true; btn.disabled = true;
  try {
    if (action === "google") {
      showAuthLoading();
      sessionStorage.setItem(PENDING_BUY, "1");
      const redirectTo = location.origin + location.pathname + "?pf_buy=1";
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo, queryParams: { prompt: "select_account" } },
      });
      if (error) throw error;
    } else if (action === "show-login") { authMode="login"; renderModal();
    } else if (action === "show-signup") { authMode="signup"; renderModal();
    } else if (action === "email-login") {
      const email = requireEmail(document.getElementById("pf-email").value);
      const password = document.getElementById("pf-login-password").value;
      showAuthLoading();
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      await refreshEntitlement(); finishAuthTransition();
    } else if (action === "forgot-password") {
      const email = requireEmail(document.getElementById("pf-email").value);
      showAuthLoading();
      await invoke("password-reset",{action:"request",email});
      window.__pfResetEmail=email; endAuthTransition(); renderResetCode();
    } else if (action === "reset-code") {
      const code=document.getElementById("pf-reset-code").value.trim(); const password=document.getElementById("pf-reset-password").value;
      if(password.length<8)throw new Error(tx("პაროლში სულ ცოტა 8 ასო ან ციფრი უნდა იყოს.","Password must be at least 8 characters."));
      showAuthLoading();
      try{await invoke("password-reset",{action:"confirm",email:window.__pfResetEmail,code,password});}catch(e){throw new Error(tx("კოდი არასწორია ან ვადა გაუვიდა. სცადე თავიდან.","Code is wrong or expired. Try again."));}
      const {error}=await supabase.auth.signInWithPassword({email:window.__pfResetEmail,password}); if(error)throw error;
      await refreshEntitlement(); finishAuthTransition(); showSuccessToast(tx("პაროლი შეიცვალა ✓","Password changed successfully ✓"));
    } else if (action === "email-signup") {
      const email = requireEmail(document.getElementById("pf-email").value);
      const password = document.getElementById("pf-login-password").value;
      if (password.length < 8) throw new Error(tx("პაროლში სულ ცოტა 8 ასო ან ციფრი უნდა იყოს.", "Password must be at least 8 characters."));
      const username=document.getElementById("pf-username")?.value.trim() || "";
      showAuthLoading();
      const { data, error } = await supabase.auth.signUp({ email, password, options: { data: { username, pf_password_set: true }, emailRedirectTo: location.origin + location.pathname } });
      if (error) throw error;
      if (data.session) { await refreshEntitlement(); finishAuthTransition(); }
      else { endAuthTransition(); authMode="login"; renderModal(tx("ანგარიში შეიქმნა. შედი ელფოსტითა და პაროლით.", "Check your email and confirm your account.")); }
    } else if (action === "set-password") {
      const password = document.getElementById("pf-password").value;
      if (password.length < 8) throw new Error(tx("პაროლში სულ ცოტა 8 ასო ან ციფრი უნდა იყოს.", "Password must be at least 8 characters."));
      showAuthLoading();
      const { error } = await supabase.auth.updateUser({ password, data: { pf_password_set: true } });
      if (error) throw error;
      await refreshEntitlement();
      window.__pfRecovery=false; endAuthTransition(); closeAuthModal(); window.render?.(); showSuccessToast(tx("პაროლი შეიცვალა ✓","Password changed successfully ✓"));
    } else if (action === "save-username") {
      const username=document.getElementById("pf-manage-username").value.trim(); if(!username) throw new Error(tx("ჩაწერე მომხმარებლის სახელი.","Enter a username."));
      const {data,error}=await supabase.auth.updateUser({data:{username}}); if(error)throw error; user=data.user||user; renderModal(tx("მომხმარებლის სახელი შენახულია.","Username saved."));
    } else if (action === "reset-password") {
      showAuthLoading(); await invoke("password-reset",{action:"request",email:user.email}); window.__pfResetEmail=user.email; endAuthTransition(); renderResetCode();
    } else if (action === "delete-account") {
      if(btn.dataset.armed!=="1"){btn.dataset.armed="1";btn.textContent=tx("ნამდვილად გინდა ანგარიშის წაშლა? სრული კურსი და შენი პროგრესი დაიკარგება. თუ დარწმუნებული ხარ, კიდევ ერთხელ დააჭირე.","Really delete? Access and progress will be lost — tap again");return;}
      await invoke("delete-account",{confirm:"DELETE"});
      await supabase.auth.signOut(); entitled=false;creator=false;user=null;window.PF_SERVER_ENTITLED=false;try{localStorage.setItem("pf_entitled_cache","0");document.documentElement.classList.remove("pf-entitled");}catch{}closeAuthModal();window.render?.();
    } else if (action === "pay") {
      openPayWindow(false);
    } else if (action === "pay-gift") {
      openPayWindow(true);
    } else if (action === "show-redeem") {
      const b=document.getElementById("pf-redeem-box"); if(b){b.style.display=b.style.display==="none"?"block":"none"; document.getElementById("pf-license")?.focus();}
    } else if (action === "claim") {
      const key = document.getElementById("pf-license").value.trim();
      if (!key) throw new Error(tx("ჩაწერე აქტივაციის კოდი.", "Enter the key."));
      showAuthLoading();
      await claimLicense(key);
      sessionStorage.removeItem(PENDING_BUY);
      endAuthTransition(); closeAuthModal(); window.render?.();
    } else if (action === "sign-out") {
      await supabase.auth.signOut();
      entitled = false; creator = false; user = null; serverPending = false; window.PF_SERVER_ENTITLED = false; try{localStorage.setItem("pf_entitled_cache","0");document.documentElement.classList.remove("pf-entitled");}catch{}
      renderAccount(); window.render?.(); renderModal();
    }
  } catch (err) {
    authTransition=false; window.__pfJustLoggedIn=false;
    const keep=window.__pfKeepFields||{}; ["pf-username","pf-email"].forEach(id=>{const el=document.getElementById(id); if(el)keep[id]=el.value;});
    const em=err.message||""; const msg=/already registered|already exists/i.test(em) ? tx("ამ ელფოსტით ანგარიში უკვე არსებობს. შედი ანგარიშში ან დააჭირე „დაგავიწყდა პაროლი?“","This email is already registered. Sign in, or tap Forgot password?") : /invalid login credentials/i.test(em) ? tx("ელფოსტა ან პაროლი არასწორია. თუ დაგავიწყდა, დააჭირე „დაგავიწყდა პაროლი?“.","Email or password is wrong. If you forgot it, tap Forgot password?") : /invalid format|Unable to validate email/i.test(em) ? tx("ელფოსტა არასწორად ჩაწერე. მაგალითად: name@gmail.com","Email is written incorrectly. Example: name@gmail.com") : (errorText(em) === em ? em : errorText(em));
    if(/already registered|already exists/i.test(em)) authMode="login";
    renderModal(msg, true);
    Object.entries(keep).forEach(([id,v])=>{const el=document.getElementById(id); if(el)el.value=v;});
  } finally { busy = false; btn.disabled = false; }
}

function openPayWindow(gift=false) {
  closeAuthModal();
  let wrap=document.getElementById("pf-pay-window"); if(wrap)wrap.remove();
  wrap=document.createElement("div"); wrap.id="pf-pay-window";
  wrap.style.cssText="position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.32);display:flex;align-items:center;justify-content:center;padding:20px 16px;box-sizing:border-box";
  const isApple=/iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
  let method=isApple?"apple_pay":"google_pay";
  const methods={card:{label:"ბარათი",big:"ბარათით გადახდა — 4,99 €",note:"შემდეგ ეკრანზე ბარათის ნომერს, ვადას და CVC-ს შეიყვან უსაფრთხო Paddle-ის ველში."},apple_pay:{label:"Apple Pay",big:"Apple Pay",note:"ტელეფონზე გაიხსნება Apple Pay-ის ფანჯარა — დაადასტურება Face ID-ით ან თითის ანაბეჭდით."},google_pay:{label:"G Pay",big:"G Pay",note:"გაიხსნება Google Pay-ის ფანჯარა — აირჩიე ბარათი და დაადასტურე გადახდა."},paypal:{label:"PayPal",big:"PayPal",note:"გაიხსნება PayPal-ის უსაფრთხო ფანჯარა — შედი ანგარიშში და დაადასტურე გადახდა."}};
  const btn=(m,inner)=>`<button type="button" data-method="${m}" style="height:52px;border-radius:15px;border:2px solid #d7deef;background:#fff;font-size:16px;font-weight:900;color:#101a45;cursor:pointer;-webkit-tap-highlight-color:transparent">${inner}</button>`;
  wrap.innerHTML=`<div role="dialog" aria-modal="true" aria-label="Parlez français — 4,99 €" style="background:#fff;border-radius:26px;overflow:hidden;width:min(420px,100%);max-height:min(720px,calc(100dvh - 40px));display:flex;flex-direction:column;box-shadow:0 24px 70px rgba(10,25,60,.35);animation:pfPop .28s cubic-bezier(.2,.9,.25,1.15)">
   <div id="pf-pay-chooser" style="overflow:auto;background:#fff;padding:16px 18px 14px;color:#101a45">
     <div style="display:flex;align-items:center;gap:9px;margin-bottom:12px"><span style="width:30px;height:30px;border-radius:8px;background:#0a193c;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:1000">P</span><b style="font-size:20px">Paddle</b>${gift?`<span style="background:#fff3cf;color:#8a5a00;border-radius:999px;padding:5px 9px;font-weight:900;font-size:12px">🎁 საჩუქარი</span>`:""}<span style="flex:1"></span><b style="font-size:18px">4,99 €</b><button type="button" id="pf-pay-close" aria-label="დახურვა" style="border:0;background:#eef2ff;color:#101a45;border-radius:999px;width:34px;height:34px;font-size:18px;cursor:pointer">×</button></div>
     <label style="display:block;font-weight:800;font-size:14px;margin-bottom:10px">${gift?tx("მეგობრის ელფოსტა","Friend's email"):"Email"}<input id="pf-pay-email" type="email" inputmode="email" autocomplete="off" autocapitalize="none" spellcheck="false" value="${gift?"":esc(user?.email||"")}" placeholder="you@example.com" style="display:block;width:100%;box-sizing:border-box;margin-top:5px;padding:12px;border:2px solid #d7deef;border-radius:16px;font-size:16px;background:#fff;color:#101a45;outline:none"></label>
     <label style="display:block;font-weight:800;font-size:14px;margin-bottom:10px">Country<select id="pf-pay-country" style="display:block;width:100%;box-sizing:border-box;margin-top:5px;padding:12px;border:2px solid #d7deef;border-radius:16px;font-size:16px;background:#fff;color:#101a45"><option value="FR" selected>France</option><option value="GE">Georgia</option><option value="DE">Germany</option><option value="BE">Belgium</option><option value="IT">Italy</option><option value="ES">Spain</option><option value="NL">Netherlands</option><option value="GB">United Kingdom</option><option value="US">United States</option></select></label>
     <label style="display:block;font-weight:800;font-size:14px;margin-bottom:12px">Postcode<input id="pf-pay-postcode" inputmode="numeric" autocomplete="off" placeholder="34000" style="display:block;width:100%;box-sizing:border-box;margin-top:5px;padding:12px;border:2px solid #d7deef;border-radius:16px;font-size:16px;background:#fff;color:#101a45;outline:none"></label>
     <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">${btn("card","ბარათი")}${btn("apple_pay","Apple Pay")}${btn("google_pay","<span style='color:#4285f4'>G</span> Pay")}${btn("paypal","<i style='color:#003087'>PayPal</i>")}</div>
     <button type="button" id="pf-pay-big" style="width:100%;height:56px;margin-top:12px;border:0;border-radius:16px;background:#000;color:#fff;font-size:20px;font-weight:1000;cursor:pointer"></button>
     <p id="pf-pay-err" style="display:none;margin:12px 0 0;color:#b91c1c;font-weight:900"></p>
     <div id="pf-pay-note" style="margin-top:10px;background:#fff7df;border:1px solid #f3d27a;border-radius:14px;padding:10px 12px;color:#8a5a00;font-weight:700;font-size:13px;line-height:1.4"></div>
     <p style="text-align:center;color:#64748b;font-size:12px;margin:10px 0 0">Secure checkout by <b>Paddle</b> · Paddle is the merchant of record<br>Terms · Privacy · Refund policy</p>
   </div>
   <div id="pf-pay-frame-wrap" style="display:none;flex:1;min-height:0;flex-direction:column;background:#fff;overflow:hidden">
     <div style="display:flex;align-items:center;justify-content:space-between;padding-right:12px"><button type="button" id="pf-pay-back" style="align-self:flex-start;margin:12px 14px 0;border:0;background:#eef2ff;color:#0a193c;border-radius:999px;padding:10px 14px;font-weight:900;cursor:pointer">← ${tx("გადახდის მეთოდის შეცვლა","Change payment method")}</button><button type="button" id="pf-pay-close2" aria-label="დახურვა" style="border:0;background:#eef2ff;color:#101a45;border-radius:999px;width:34px;height:34px;font-size:18px;cursor:pointer;margin-top:12px">×</button></div>
     <div class="paddle-checkout-frame" style="flex:1;overflow:auto;background:#fff"></div>
   </div>
  </div>`;
  document.body.appendChild(wrap);
  const paint=()=>{wrap.querySelectorAll("[data-method]").forEach(b=>{const on=b.dataset.method===method;b.style.borderColor=on?"#0a193c":"#d7deef";b.style.background=on?"#eef2ff":"#fff";b.style.boxShadow=on?"0 0 0 1px #0a193c":"none";});wrap.querySelector("#pf-pay-big").textContent=methods[method].big;wrap.querySelector("#pf-pay-note").textContent=methods[method].note;};
  wrap.querySelectorAll("[data-method]").forEach(b=>b.onclick=()=>{method=b.dataset.method;paint();startCheckout();});
  paint();
  wrap.querySelector("#pf-pay-close").onclick=()=>wrap.remove();wrap.querySelector("#pf-pay-close2").onclick=()=>wrap.remove();wrap.onclick=e=>{if(e.target===wrap)wrap.remove();};
  wrap.querySelector("#pf-pay-back").onclick=()=>{try{Paddle.Checkout.close()}catch{}wrap.querySelector("#pf-pay-frame-wrap").style.display="none";wrap.querySelector("#pf-pay-chooser").style.display="block";};
  const launch=(email,country,postcode)=>{
    window.__pfPayGift=gift;
    if(!window.__pfPaddleInit){Paddle.Initialize({token:"live_e67616cc68256b5a2816d188764",eventCallback:e=>{
      if(e.name==="checkout.completed"){document.getElementById("pf-pay-window")?.remove();closeAuthModal();
        if(window.__pfPayGift){showSuccessToast(tx("საჩუქარი გაიგზავნა 🎁 კოდი მეგობრის ელფოსტაზე მივა.","Gift sent 🎁 The code will arrive at your friend's email."));window.render?.();return;}
        try{localStorage.setItem("pf_pending_purchase","1")}catch{}window.render?.();setTimeout(()=>{window.PF_MOUNT_ACTIVATE_BOX?.();document.getElementById("pf-activate-box")?.scrollIntoView({behavior:"smooth",block:"center"})},350);}
      if(e.name==="checkout.error"){const w=document.getElementById("pf-pay-window");if(w){w.querySelector("#pf-pay-frame-wrap").style.display="none";w.querySelector("#pf-pay-chooser").style.display="block";const er=w.querySelector("#pf-pay-err");er.textContent=tx("ეს გადახდის მეთოდი ამ მოწყობილობაზე მიუწვდომელია. სხვა მეთოდი აირჩიე.","This payment method is unavailable on this device. Choose another method.");er.style.display="block";}}
    }});window.__pfPaddleInit=true;}
    Paddle.Checkout.open({items:[{priceId:"pri_01macc914fdzq2dzbx3w2x0m08",quantity:1}],customer:{email,address:postcode?{countryCode:country,postalCode:postcode}:{countryCode:country}},customData:gift?{gift:"1",buyer_email:user?.email||""}:{gift:"0"},settings:{displayMode:"inline",variant:"one-page",allowedPaymentMethods:[method],frameTarget:"paddle-checkout-frame",frameInitialHeight:560,frameStyle:"width:100%;min-width:280px;background:transparent;border:none",theme:"light",locale:"en",allowLogout:false}});
  };
  const startCheckout=()=>{
    const email=(wrap.querySelector("#pf-pay-email").value||"").trim().toLowerCase().replace(/\s+/g,"");
    const country=wrap.querySelector("#pf-pay-country").value, postcode=wrap.querySelector("#pf-pay-postcode").value.trim();
    const err=wrap.querySelector("#pf-pay-err"); const fail=m=>{err.textContent=m;err.style.display="block";wrap.querySelector("#pf-pay-email").focus();err.scrollIntoView({block:"nearest"});};
    if(!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email))return fail(gift?tx("მეგობრის ელფოსტა სწორად ჩაწერე.","Enter your friend's email correctly."):tx("ელფოსტა სწორად ჩაწერე.","Enter your email correctly."));
    if(gift&&user?.email&&email===user.email.toLowerCase())return fail(tx("ეს შენი ელფოსტაა. მეგობრის ელფოსტა ჩაწერე.","That is your email. Enter your friend's email."));
    err.style.display="none";
    wrap.querySelector("#pf-pay-chooser").style.display="none";
    const fw=wrap.querySelector("#pf-pay-frame-wrap");fw.style.display="flex";
    if(window.Paddle)launch(email,country,postcode);
    else{const sc=document.createElement("script");sc.src="https://cdn.paddle.com/paddle/v2/paddle.js";sc.onload=()=>launch(email,country,postcode);sc.onerror=()=>{fw.style.display="none";wrap.querySelector("#pf-pay-chooser").style.display="block";fail(tx("გადახდა ვერ ჩაიტვირთა. შეამოწმე ინტერნეტი.","Checkout could not load. Check your connection."));};document.head.appendChild(sc);}
  };
  wrap.querySelector("#pf-pay-big").onclick=startCheckout;
}

/* Buy interception: signed out -> small Google window first;
 * signed in but not entitled -> account window with Pay;
 * entitled -> no buy buttons are rendered by the course. */
document.addEventListener("click", (e) => {
  const a = e.target.closest?.('.buy-btn, .buybar-btn, .activate-buy-again');
  if (!a) return;
  e.preventDefault(); e.stopPropagation();
  if (!user) openAuthModal("buy");
  else if (!entitled) openAuthModal("pay");
}, true);

/* Settings account section. */
function renderAccount() {
  const host = document.getElementById("pf-account-settings");
  if (!host) return;
  if (user) {
    const email = user.email || "";
    const rawName = user.user_metadata?.username || user.user_metadata?.full_name || (email ? email.split("@")[0] : "");
    const name = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : tx("ანგარიში", "Account");
    const initial = (name || "?").charAt(0).toUpperCase();
    const sub = creator ? tx("შემქმნელი — სრული კურსი გახსნილია", "Creator — full access")
      : entitled ? tx("სრული კურსი გახსნილია", "Full access active") : signedInText();
    host.innerHTML = `<button type="button" class="pf-acct-top" data-pf-settings="account" aria-label="${tx("შენი ანგარიში", "Manage account")}">
        <span class="pf-acct-ava" aria-hidden="true">${esc(initial)}</span>
        <span><span class="pf-acct-name">${esc(name)}</span>
        <span class="pf-acct-mail">${esc(email)}</span>
        <span class="pf-acct-sub">${sub}</span></span></button>
       <div class="btnrow"><button type="button" class="pill solid" data-pf-settings="progress">${tx("პროგრესი", "Progress")}</button><button type="button" class="pill" data-pf-settings="sign-out">${tx("გამოსვლა", "Sign out")}</button></div>`;
  } else {
    host.innerHTML = `<div class="pf-acct-top" style="cursor:default">
        <span class="pf-acct-ava" aria-hidden="true">PF</span>
        <span><span class="pf-acct-name">${tx("სტუმარი", "Guest")}</span>
        <span class="pf-acct-mail">${tx("ანგარიში შექმენი ან შედი — კურსიც და პროგრესიც შენს ანგარიშზე შეინახება.", "Sign in so the course and progress are saved to your account.")}</span></span></div>
       <div class="btnrow"><button type="button" class="pill solid" data-pf-settings="account">${tx("ანგარიშის შექმნა / შესვლა", "Create account / Sign in")}</button></div>`;
  }
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest?.("[data-pf-settings]"); if (!b) return;
  if (b.dataset.pfSettings === "sign-out") { await supabase.auth.signOut(); entitled=false; creator=false; user=null; serverPending=false; window.PF_SERVER_ENTITLED=false;try{localStorage.setItem("pf_entitled_cache","0");document.documentElement.classList.remove("pf-entitled");}catch{} renderAccount(); window.render?.(); }
  else if (b.dataset.pfSettings === "progress") { window.closeSettings?.(); window.navigate?.({tab:"today"}); }
  else openAuthModal(user ? "account" : "buy");
});
new MutationObserver(() => { if (document.getElementById("pf-account-settings") && !document.getElementById("pf-account-settings").innerHTML) renderAccount(); })
  .observe(document.body, { childList: true, subtree: true });

/* Boot + return-from-Google / return handling. */
(async () => {
  const isRecovery=location.hash.includes("type=recovery"); if(isRecovery)window.__pfRecovery=true;
  const params = new URLSearchParams(location.search);
  const wantBuy = params.get("pf_buy") === "1" || sessionStorage.getItem(PENDING_BUY) === "1";
  if (params.get("purchased") === "1") localStorage.setItem("pf_pending_purchase", "1");
  if (params.has("pf_buy") || params.has("purchased") || params.has("code")) {
    history.replaceState({}, "", location.pathname);
  }
  try { await refreshEntitlement(); } catch (e) { console.warn("PF entitlement check failed", e); }
  if (isRecovery && user) { openAuthModal("account"); }
  else if (user && !entitled && wantBuy) openAuthModal("pay");
  document.addEventListener("visibilitychange",async()=>{if(document.visibilityState!=="visible"||authTransition)return; try{await refreshEntitlement();}catch{} const ov=document.getElementById("pf-auth-overlay"); if(user&&ov?.classList.contains("open")&&!window.__pfRecovery){closeAuthModal();} window.render?.();});
  supabase.auth.onAuthStateChange(async (event) => {
    if (event === "PASSWORD_RECOVERY") { window.__pfRecovery=true; try{await refreshEntitlement();}catch{} openAuthModal("account"); return; }
    if (event === "SIGNED_IN" || event === "TOKEN_REFRESHED") {
      if (authTransition || window.__pfJustLoggedIn) return; /* eye233: explicit signup/login flow owns the transition */
      try { await refreshEntitlement(); } catch {}
      const ov=document.getElementById("pf-auth-overlay");
      if (ov?.classList.contains("open")) renderModal();
    }
    if (event === "SIGNED_OUT") { user = null; entitled = false; creator = false; serverPending = false; window.PF_SERVER_ENTITLED = false; try{localStorage.setItem("pf_entitled_cache","0");document.documentElement.classList.remove("pf-entitled");}catch{} renderAccount(); window.render?.(); }
  });
})();
const PF_MATCH_FALLBACK=[["bonjour","გამარჯობა"],["merci","მადლობა"],["maison","სახლი"],["pain","პური"],["eau","წყალი"],["gare","სადგური"]];
/* Games: infinite decks from full course data (3000 words / 1020 sentences) */
const pfGamesCss=document.createElement("style");pfGamesCss.textContent=`
.pf-game{margin:16px 0;padding:24px;border-radius:26px;background:#fff;border:1px solid #e6ebf7;box-shadow:0 10px 30px rgba(23,37,84,.08)}
.pf-game h2{margin:0 0 6px;font-size:24px}
.pf-chip{width:100%;padding:15px 17px;border-radius:18px;border:2px solid #d7def5;background:#fff;color:#172554;font-weight:700;font-size:15.5px;line-height:1.35;min-height:64px;display:flex;align-items:center;text-align:left;cursor:pointer;transition:background .18s ease,color .18s ease,transform .12s ease,box-shadow .18s ease;touch-action:manipulation;-webkit-tap-highlight-color:transparent;box-shadow:0 2px 8px rgba(23,37,84,.06)}
.pf-chip:hover{border-color:#b9c4e8}.pf-chip:active{transform:scale(.97)}
#pf-games .pf-chip.sel{background:#fef3c7!important;background-color:#fef3c7!important;color:#92400e!important;-webkit-text-fill-color:#92400e!important;border-color:#f59e0b!important;box-shadow:0 0 0 2px #f59e0b inset}
#pf-games .pf-chip,#pf-missing .pf-chip,.pf-chip{background:#fff!important;color:#172554!important;-webkit-text-fill-color:#172554!important}#pf-missing .pf-chip.ok,#pf-games .pf-chip.ok,.pf-chip.ok{background:#16a34a!important;background-color:#16a34a!important;background-color:#16a34a!important;color:#fff!important;-webkit-text-fill-color:#fff!important;border-color:#15803d!important;opacity:1!important}
#pf-missing .pf-chip.bad,#pf-games .pf-chip.bad,.pf-chip.bad{background:#dc2626!important;background-color:#dc2626!important;background-color:#dc2626!important;color:#fff!important;-webkit-text-fill-color:#fff!important;border-color:#b91c1c!important;animation:pfshake .35s}
@keyframes pfshake{25%{transform:translateX(-5px)}75%{transform:translateX(5px)}}
.pf-word{width:auto;text-align:center}
.pf-bar{height:10px;background:#e5e9f7;border-radius:99px;overflow:hidden;margin:12px 0}
.pf-bar i{display:block;height:100%;background:linear-gradient(90deg,#22c55e,#16a34a);border-radius:99px;transition:width .3s}
.pf-box{min-height:60px;border:2px dashed #b9c4e8;border-radius:18px;padding:16px;font-size:20px;font-weight:800;background:#f7f9ff}
.pf-box.ok{border-color:#16a34a;background:#dcfce7;color:#14532d}
.pf-box.bad{border-color:#dc2626;background:#fee2e2;color:#7f1d1d}
html[data-theme=dark] .pf-chip{background:#fff!important;color:#172554!important;-webkit-text-fill-color:#172554!important;border-color:#d7def5}
html[data-theme=dark] .pf-box{background:#141b2e;color:#eef2ff}`;
pfGamesCss.textContent+=`.speak-title{display:none!important;font-size:20px!important;white-space:nowrap!important;overflow:visible!important;text-overflow:clip!important;line-height:1.2}.speak-levels{position:relative;background:#e8edfb;border-radius:999px;padding:4px;display:flex;gap:2px}.speak-levels button{border:0;background:transparent;padding:9px 18px;border-radius:999px;font-weight:900;transition:none!important;cursor:pointer}.speak-levels button{color:#172554!important;-webkit-text-fill-color:#172554!important;opacity:1!important}.speak-levels button[aria-pressed="true"]{background:#16a34a!important;color:#fff!important;-webkit-text-fill-color:#fff!important;box-shadow:0 0 18px rgba(34,197,94,.8)!important}.speak-page .speak-levels button[aria-pressed="true"],.speak-levels button[aria-pressed="true"]{background:#16a34a!important;background-color:#16a34a!important;color:#fff!important;-webkit-text-fill-color:#fff!important;box-shadow:0 0 18px rgba(34,197,94,.8);transform:scale(1.04)}`;pfGamesCss.textContent+="html,body{overflow-x:hidden!important;max-width:100vw}.big-mic,.mic-row,.wavebars,.wavebars i,.speak-hero *{animation:none!important;transform:none!important;transition:none!important}html,body{touch-action:pan-y!important;overflow-x:hidden!important}.speak-page{padding-bottom:150px!important}#bottomnav .nav-glide,#tabs .nav-glide,nav .nav-glide{display:none!important;opacity:0!important}#tabs button,#bottomnav button{transition:none!important;animation:none!important}.navbtn{transition:none!important;animation:none!important}#tabs button[aria-current=page],nav.tabs button[aria-current=page]{background:#fff!important;color:#101a4d!important;-webkit-text-fill-color:#101a4d!important}#bottomnav button svg,nav.bottom button svg{width:32px!important;height:32px!important}#bottomnav button span,nav.bottom button span{font-size:9.5px!important;letter-spacing:-.3px!important}#bottomnav button,nav.bottom button{flex:1 1 0!important;min-width:0!important;padding:8px 2px!important;white-space:nowrap!important;font-size:9.5px!important;letter-spacing:-.3px!important;transition:background-color .18s ease,color .18s ease!important}#bottomnav button[aria-current=page],nav.bottom button[aria-current=page]{background:rgba(16,26,77,.08)!important;background-image:none!important;color:#101a4d!important;-webkit-text-fill-color:#101a4d!important;border-radius:999px!important}nav button{transition:none!important;animation:none!important}body *:not(.buybar-btn):not(.buy-btn):not(.nav-glide){transition:transform .25s ease,opacity .25s ease,background-color .2s ease,color .2s ease,border-color .2s ease!important}.speak-speaker{animation:none!important}.speak-page .card,.speak-page .speak-card,.speak-sheet,.speak-hero{transform:none!important}.mic-row.listening .wavebars i{animation:wave-bounce .55s ease-in-out infinite alternate!important}.speak-page button{animation:none!important;transition:none!important}.speak-speaker{position:relative!important;width:92px!important;height:92px!important;top:0!important;left:0!important;margin:-46px auto 0!important;transform:none!important;display:flex!important}.speak-speaker svg{width:44px!important;height:44px!important}.speak-speaker,.speak-speaker:active,.speak-speaker.loading,.speak-speaker.active{transform:none!important;animation:none!important;transition:none!important;box-shadow:none!important;opacity:1!important}@media(max-width:640px){.speak-hero{height:104px!important}.speak-card{padding:18px 16px!important}}.pf-card{box-sizing:border-box;max-width:100%!important}.wavebars{display:flex!important}.wavebars i{animation:none!important}.mic-row.listening .wavebars i{background:#22c55e!important;animation:wave-bounce .55s ease-in-out infinite alternate!important}.big-mic.listening{background:#dcfce7!important;color:#16a34a!important;border-color:#16a34a!important;animation:none!important}.big-mic.listening svg{stroke:#16a34a!important;color:#16a34a!important;opacity:1!important}html[data-theme=dark] .pf-chip:not(.ok):not(.bad):not(.sel){background:#232323!important;color:#fff!important;-webkit-text-fill-color:#fff!important;border-color:#525252!important}html[data-theme=dark] .pf-box{color:#fff!important}html[data-theme=dark] .pf-auth button[type=submit],html[data-theme=dark] .pf-auth-primary{background:#172554!important;color:#fff!important;-webkit-text-fill-color:#fff!important}.speak-levels button[aria-pressed=false]{background:transparent!important;color:#172554!important;-webkit-text-fill-color:#172554!important}";document.head.appendChild(pfGamesCss);
function pfPool(groups){try{return (groups||[]).flatMap(g=>g.items||[]).filter(x=>x.fr&&x.ka);}catch(e){return[];}}
function pfDeck(items){let d=[],i=0;return()=>{if(i>=d.length){d=[...items].sort(()=>Math.random()-.5);i=0;}return d[i++];};}
function pfExactKa(w){const e=pfWordPool.find(x=>x[0].toLowerCase()===w.toLowerCase());return e?e[1]:""}
const pfWordPool=(()=>{const seen=new Set(),out=[];for(const w of pfPool(window.WORD_GROUPS)){if(w.fr.split(/\s+/).length>2||w.ka.split(/\s+/).length>3)continue;const k=w.fr+"|"+w.ka;if(!seen.has(k)){seen.add(k);out.push([w.fr,w.ka]);}}return out.length?out:PF_MATCH_FALLBACK;})();
const pfSentPool=(()=>{const seen=new Set(),out=[];for(const s of pfPool(window.SENTENCE_GROUPS)){const n=s.fr.replace(/[.,?!]/g,"").split(/\s+/).length;if(n>=3&&n<=10&&!seen.has(s.fr)){seen.add(s.fr);out.push([s.fr,s.ka]);}}return out;})();
const pfNextWord=pfDeck(pfWordPool),pfNextSent=pfDeck(pfSentPool);
/* Sentence builder */
let pfBuildCur=pfNextSent(),pfBuildPicked=[],pfBuildState="",pfBuildShow=false;
function pfBuildHtml(){
 const [fr,ka]=pfBuildCur,words=fr.replace(/[.,?!]/g,"").split(/\s+/).filter(Boolean);
 const shuffled=pfBuildCur._sh||(pfBuildCur._sh=[...words].sort(()=>Math.random()-.5));
 return `<section class="card pf-game" id="pf-builder" style="position:relative"><button type="button" class="pill" data-pf-build-say="1" style="position:absolute;top:18px;right:18px;width:52px;height:52px;border-radius:50%;background:#dbeafe;color:#172554;border:0;display:flex;align-items:center;justify-content:center"><svg width="30" height="30" style="width:30px!important;height:30px!important;flex:none" viewBox="0 0 24 24" fill="none" stroke="#172554" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z" fill="#172554"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9.5 9.5 0 0 1 0 13"/></svg></button><h2 style="margin-right:64px">${tx("ააწყე წინადადება","Build the sentence")}</h2><p class="dim" style="margin:0 0 16px;line-height:1.5">${ka}</p><div class="pf-box ${pfBuildState}">${pfBuildPicked.join(" ")||"…"}</div><div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px">${shuffled.map(w=>`<button type="button" class="pf-chip pf-word" data-pf-build="${w}" ${pfBuildPicked.filter(x=>x===w).length>=words.filter(x=>x===w).length?"disabled style=opacity:.35":""}>${w}</button>`).join("")}</div><div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap"><button type="button" class="pill" style="background:#fef3c7!important;color:#92400e!important;border:1px solid #fde68a;font-weight:800" data-pf-build-clear="1">${tx("თავიდან","Reset")}</button><button type="button" class="pill solid" data-pf-build-check="1">${tx("შემოწმება","Check")}</button><button type="button" class="pill solid" data-pf-build-next="1">${tx("შემდეგი წინადადება →","Next sentence →")}</button></div><p style="font-weight:900;min-height:24px;margin:14px 0 10px;line-height:1.4;color:${pfBuildState==="ok"?"#16a34a":"#dc2626"}">${pfBuildState==="ok"?tx("სწორია!","Correct!"):pfBuildState==="bad"?tx("კიდევ სცადე.","Try again."):""}</p>${pfBuildState==="bad"&&!pfBuildShow?`<button type="button" class="pill" style="background:#dcfce7!important;color:#166534!important;border:1px solid #86efac;font-weight:800" data-pf-build-show="1">${tx("სწორი პასუხის ნახვა","Show correct version")}</button>`:""}${pfBuildShow?`<div class="pf-box ok">✓ ${fr}</div>`:""}</section>`;
}
function pfMountBuilder(){if(!entitled||document.getElementById("pf-builder")||!document.querySelector(".speak-page"))return;const p=document.querySelector(".speak-page");if(p)p.insertAdjacentHTML("beforeend",`<h2 style="margin:24px 0 4px">${tx("თამაშები","Games")}</h2>`+pfBuildHtml());}
new MutationObserver(pfMountBuilder).observe(document.body,{childList:true,subtree:true});
document.addEventListener("click",e=>{
 const box=document.getElementById("pf-builder");if(!box)return;const w=e.target.closest?.("[data-pf-build]");
 if(w){pfBuildPicked.push(w.dataset.pfBuild);pfBuildState="";box.outerHTML=pfBuildHtml();}
 else if(e.target.closest?.("[data-pf-build-say]")){try{window.speak&&window.speak(pfBuildCur[0]);}catch(_){}}
 else if(e.target.closest?.("[data-pf-build-clear]")){pfBuildPicked=[];pfBuildState="";pfBuildShow=false;box.outerHTML=pfBuildHtml();}
 else if(e.target.closest?.("[data-pf-build-next]")){pfBuildCur=pfNextSent();pfBuildPicked=[];pfBuildState="";pfBuildShow=false;box.outerHTML=pfBuildHtml();}
 else if(e.target.closest?.("[data-pf-build-show]")){pfBuildShow=true;box.outerHTML=pfBuildHtml();}
 else if(e.target.closest?.("[data-pf-build-check]")){pfBuildState=pfBuildPicked.join(" ")===pfBuildCur[0].replace(/[.,?!]/g,"")?"ok":"bad";box.outerHTML=pfBuildHtml();}
});
/* Match words + missing word */
let pfMatchSel=null,pfMatchDone=new Set(),pfMatchBad=null,pfMatchSetCur=null,pfMissCur=null,pfMissState="",pfMissShowKa=false;
function pfNewMatch(){pfMatchSetCur=Array.from({length:6},()=>pfNextWord());pfMatchSel=null;pfMatchDone=new Set();pfMatchBad=null;}
function pfNewMiss(){
 const [fr,ka]=pfNextSent(),words=fr.replace(/[.,?!]/g,"").split(/\s+/).filter(Boolean);
 const cand=words.map((w,i)=>[w,i]).filter(([w])=>w.replace(/['’]/g,"").length>3);
 const [ans,idx]=cand[Math.floor(Math.random()*cand.length)]||[words[0],0];
 const opts=new Set([ans]);while(opts.size<3){const w=pfNextWord()[0].split(/\s+/)[0];if(w.length>2)opts.add(w);}
 pfMissCur={full:fr,sentence:words.map((w,i)=>i===idx?"___":w).join(" ")+".",ka,options:[...opts].sort(()=>Math.random()-.5),ans,optKa:Object.fromEntries([...opts].map(w=>[w,(pfWordPool.find(x=>x[0].toLowerCase().includes(w.toLowerCase()))||[])[1]||""]))};pfMissState="";pfMissShowKa=false;
}
pfNewMatch();pfNewMiss();
function pfGamesHtml(){
 const set=pfMatchSetCur,ka=[...set].sort((a,b)=>a[1].localeCompare(b[1]));
 const chip=(label,attr,fr)=>{const done=pfMatchDone.has(fr),bad=pfMatchBad&&pfMatchBad.includes(fr+"|"+attr);return `<button type="button" class="pf-chip ${done?"ok":bad?"bad":pfMatchSel===fr&&attr==="fr"?"sel":""}" data-pf-match-${attr}="${fr}" ${done?"disabled":""}>${done?"✓ ":""}${label}</button>`;};
 return `<div id="pf-games-wrap"><section class="card pf-game" id="pf-games"><h2>${tx("ფრანგულ სიტყვას ქართული შეუსაბამე","Match the words")}</h2><div class="pf-bar"><i style="width:${pfMatchDone.size/6*100}%"></i></div><div style="display:grid;grid-template-columns:1fr 1fr;gap:12px"><div style="display:grid;gap:9px">${set.map(([fr])=>chip(fr,"fr",fr)).join("")}</div><div style="display:grid;gap:9px">${ka.map(([fr,k])=>chip(k,"ka",fr)).join("")}</div></div><p style="font-weight:900">${pfMatchDone.size}/6 ${pfMatchDone.size===6?"":""}</p><button type="button" class="pill solid" data-pf-match-next="1">${tx("ახალი სიტყვები →","Next words →")}</button>
 </section><section class="card pf-game" id="pf-missing" style="margin-top:20px;position:relative"><button type="button" class="pill" data-pf-missing-say="1" style="position:absolute;top:18px;right:18px;width:52px;height:52px;border-radius:50%;background:#dbeafe;color:#172554;border:0;font-size:24px;display:flex;align-items:center;justify-content:center"><svg width="30" height="30" style="width:30px!important;height:30px!important;flex:none" viewBox="0 0 24 24" fill="none" stroke="#172554" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z" fill="#172554"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg></button><h2 style="font-size:24px;margin:0 64px 8px 0">${tx("გამოტოვებული სიტყვა ჩასვი","Missing word")}</h2><p class="dim" style="margin:0 0 14px">${pfMissCur.ka}</p><p style="font-size:24px;font-weight:900;line-height:1.35;margin:0 0 18px;color:${pfMissState==="ok"?"#16a34a":"#172554"}">${pfMissState==="ok"?pfMissCur.full:pfMissCur.sentence}</p><div style="display:flex;gap:8px;flex-wrap:wrap">${pfMissCur.options.map(w=>`<button type="button" class="pf-chip pf-word ${pfMissState&&w===pfMissCur.ans?"ok":pfMissState==="bad:"+w?"bad":""}" data-pf-missing="${w}">${w}</button>`).join("")}</div><p style="font-weight:900;min-height:24px;margin:14px 0 10px;line-height:1.4;color:${pfMissState==="ok"?"#16a34a":"#dc2626"}">${pfMissState.startsWith("bad")?tx("კიდევ სცადე.","Try again."):""}</p><button type="button" class="pill solid" data-pf-missing-next="1">${tx("შემდეგი წინადადება →","Next sentence →")}</button>${!pfMissShowKa?`<button type="button" class="pill" style="background:#fef3c7;color:#92400e;border:1px solid #fde68a;font-weight:800;padding:10px 20px;font-size:15px;margin:10px 0 0 12px" data-pf-missing-ka="1">${tx("თარგმანი","Translation")}</button>`:""}${pfMissShowKa?`<div class="pf-box ok" style="margin:14px 0 0">${pfMissCur.sentence.replace("___",pfMissCur.ans)}<br>${pfMissCur.ka}</div>`:""}</section></div>`;
}
function pfMountGames(){if(!entitled||document.getElementById("pf-games")||!document.getElementById("pf-builder"))return;const b=document.getElementById("pf-builder");if(b)b.insertAdjacentHTML("afterend",pfGamesHtml());}
new MutationObserver(pfMountGames).observe(document.body,{childList:true,subtree:true});setInterval(()=>{if(document.querySelector(".speak-sheet"))return;pfMountBuilder();pfMountGames();},2000);
document.addEventListener("click",e=>{
 const g=document.getElementById("pf-games-wrap")||document.getElementById("pf-games");if(!g)return;
 const fr=e.target.closest?.("[data-pf-match-fr]"),ka=e.target.closest?.("[data-pf-match-ka]"),miss=e.target.closest?.("[data-pf-missing]");
 if(e.target.closest?.("[data-pf-match-next]")){pfNewMatch();g.outerHTML=pfGamesHtml();}
 else if(e.target.closest?.("[data-pf-missing-next]")){pfNewMiss();g.outerHTML=pfGamesHtml();}
 else if(fr){pfMatchSel=fr.dataset.pfMatchFr;pfMatchBad=null;g.outerHTML=pfGamesHtml();}
 else if(ka&&pfMatchSel){
   if(ka.dataset.pfMatchKa===pfMatchSel){pfMatchDone.add(pfMatchSel);pfMatchSel=null;g.outerHTML=pfGamesHtml();}
   else{pfMatchBad=[pfMatchSel+"|fr",ka.dataset.pfMatchKa+"|ka"];const sel=pfMatchSel;g.outerHTML=pfGamesHtml();setTimeout(()=>{pfMatchBad=null;pfMatchSel=null;const g2=document.getElementById("pf-games-wrap");if(g2)g2.outerHTML=pfGamesHtml();},650);}
 }
 else if(e.target.closest?.("[data-pf-missing-say]")){if(window.speak)speak(pfMissCur.full);}
 else if(e.target.closest?.("[data-pf-missing-ka]")){pfMissShowKa=true;g.outerHTML=pfGamesHtml();}
 else if(miss){pfMissState=miss.dataset.pfMissing===pfMissCur.ans?"ok":"bad:"+miss.dataset.pfMissing;g.outerHTML=pfGamesHtml();}
});

document.addEventListener('pointerdown',function(e){if(e.target.closest&&e.target.closest('.speak-speaker'))e.preventDefault();},true);
/* TaskB: was setInterval(...,800) forever; now observer-driven,
 * rAF-coalesced (runs before paint, so no flash; .unlock-box CSS already
 * hides it too). Idle cost zero; re-runs after any render that recreates it. */
(function(){
  function hide(){document.querySelectorAll('input').forEach(function(el){if((el.placeholder||'').indexOf('აქტივაციის')>-1||(el.placeholder||'').indexOf('Activation code')>-1){var c=el.closest('.card,section,div');if(c&&!c.closest('.pf-auth')){var p=c;for(var i=0;i<6&&p.parentElement;i++){if(p.textContent.indexOf('უკვე იყიდე')>-1||p.textContent.indexOf('Already bought')>-1){if(p.style.display!=='none')p.style.display='none';break}p=p.parentElement}}}})}
  hide();
  var queued=false;
  new MutationObserver(function(){if(queued)return;queued=true;requestAnimationFrame(function(){queued=false;hide();});})
    .observe(document.body,{childList:true,subtree:true});
})();
/* eye197: Settings as a smaller bottom sheet, not full screen */
(function(){var s=document.createElement('style');s.textContent="#settings-overlay .panel{max-height:82dvh!important;overflow-y:auto!important;overscroll-behavior:contain!important}#settings-overlay .setsec{padding:16px!important;margin:10px 0!important}#settings-overlay .setsec h3{font-size:17px!important;margin:0 0 10px!important}#settings-overlay .btnrow{display:flex!important;flex-wrap:wrap!important;gap:8px!important}#settings-overlay .pill{padding:10px 14px!important;font-size:15px!important}#settings-overlay .speed .seg{display:flex!important;gap:6px!important;width:100%!important}#settings-overlay .speed .seg button{flex:1 1 0!important;min-width:0!important;padding:10px 4px!important;font-size:14px!important;white-space:normal!important}#settings-overlay .repeat{margin-top:8px!important}@media(max-width:700px){#settings-overlay{align-items:flex-end!important;padding:0!important}#settings-overlay .panel{width:calc(100% - 16px)!important;max-width:520px!important;max-height:64dvh!important;margin:0 auto 72px!important;border-radius:28px!important;padding:14px 14px calc(20px + env(safe-area-inset-bottom,0px))!important;transform:translateY(48px)!important;opacity:0!important;transition:transform .38s cubic-bezier(.3,.75,.2,1),opacity .3s ease!important}#settings-overlay.open .panel{transform:translateY(0)!important;opacity:1!important}}/*taskA: Settings title/X stays visible while sheet scrolls*/#settings-overlay .panel>.row-between{position:sticky;top:-20px;z-index:6;background:var(--bg);margin:-20px -20px 0;padding:20px 20px 0}@media(max-width:700px){#settings-overlay .panel>.row-between{top:-14px;margin:-14px -14px 0;padding:14px 14px 0}}";document.head.appendChild(s);})();
/* eye200: activation box only after buying, on home between picture and A1/A2 */
(function(){
  function mount(){
    var pending=false; try{pending=localStorage.getItem("pf_pending_purchase")==="1"}catch(e){} pending=pending||serverPending;
    var old=document.getElementById("pf-activate-box");
    if(!pending||!user||entitled){ if(old)old.remove(); return; }
    if(old)return;
    var hero=document.querySelector("#main .hero-level");
    if(!hero)return;
    var box=document.createElement("section"); box.id="pf-activate-box";
    box.style.cssText="position:relative;overflow:hidden;margin:16px 0;padding:26px 20px 22px;border-radius:30px;background:linear-gradient(160deg,#ffffff,#eef4ff);border:1px solid #dbe7ff;box-shadow:0 18px 44px rgba(23,37,84,.16);color:#101a45;text-align:center";
    box.innerHTML='<div aria-hidden="true" style="position:absolute;top:-28px;right:-52px;width:190px;height:96px;transform:rotate(24deg);border-radius:0 0 0 90px;background:linear-gradient(90deg,#1e40af 0 38%,#ffffff 38% 66%,#dc2626 66% 100%);box-shadow:0 10px 24px rgba(16,26,69,.18);opacity:.95"></div>'
      +'<img aria-hidden="true" alt="" src="assets/lessons-hero.webp" style="position:absolute;left:-30px;top:0;width:180px;height:100%;object-fit:cover;opacity:.14;mask-image:linear-gradient(90deg,#000,transparent);-webkit-mask-image:linear-gradient(90deg,#000,transparent);pointer-events:none">'
      +'<div style="position:relative;display:flex;align-items:center;justify-content:center;gap:14px;margin-bottom:14px"><svg aria-hidden="true" width="38" height="58" viewBox="0 0 34 52" fill="none" stroke="#22b14c" stroke-width="6" stroke-linecap="round"><path d="M28 6 14 14"/><path d="M30 26H12"/><path d="M28 46 14 38"/></svg><span aria-hidden="true" style="width:88px;height:88px;border-radius:50%;background:#22b14c;box-shadow:none;display:flex;align-items:center;justify-content:center"><svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span><svg aria-hidden="true" width="38" height="58" viewBox="0 0 34 52" fill="none" stroke="#22b14c" stroke-width="6" stroke-linecap="round"><path d="M6 6l14 8"/><path d="M4 26h18"/><path d="M6 46l14-8"/></svg></div>'
      +'<h3 style="position:relative;margin:0 0 8px;font-size:27px;font-weight:900;letter-spacing:-.3px;color:#101a45">'+tx("გადახდა მივიღეთ","Payment received")+'</h3>'
      +'<p style="position:relative;margin:0 auto 18px;max-width:430px;font-size:15.5px;line-height:1.6;font-weight:600;color:#1e3a8a">'+tx("აქტივაციის კოდი ელფოსტით გამოგიგზავნეთ. ჩაწერე აქ და სრული კურსი გაიხსნება. პროგრესი შენს ანგარიშზე შეინახება.","We emailed your activation code. Enter it here and the full course opens. Your progress is saved on your account.")+'</p>'
      +'<label style="position:relative;display:block;margin-bottom:14px"><span style="position:absolute;left:18px;top:50%;transform:translateY(-50%);color:#101a45;display:flex"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><rect x="4" y="10" width="16" height="10" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></span>'
      +'<input id="pf-activate-input" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="PF-XXXX-XXXX" aria-label="'+tx("აქტივაციის კოდი","Activation code")+'" style="display:block;width:100%;box-sizing:border-box;padding:17px 16px 17px 52px;border:2px solid #22c55e;border-radius:18px;font-size:18px;font-weight:800;letter-spacing:2px;background:rgba(255,255,255,.92);color:#101a45;outline:none;box-shadow:0 6px 18px rgba(22,163,74,.12)"></label>'
      +'<button type="button" id="pf-activate-btn" style="position:relative;display:flex!important;align-items:center;justify-content:center;width:100%;min-height:66px;padding:18px 20px;border:0!important;border-radius:999px!important;background:linear-gradient(145deg,#0b1e4b,#132a63)!important;background-color:#0b1e4b!important;color:#ffffff!important;-webkit-text-fill-color:#ffffff!important;opacity:1!important;font-weight:900;font-size:19px;cursor:pointer;box-shadow:0 5px 0 #22c55e,0 18px 34px rgba(34,197,94,.38),0 14px 30px rgba(16,26,69,.35)!important">'+tx("გააქტიურება","Activate")+'<span aria-hidden="true" style="position:absolute;right:22px;top:50%;transform:translateY(-50%);font-size:24px;line-height:1">›</span></button>'
      +'<p id="pf-activate-status" style="position:relative;margin:11px 0 0;font-size:14px;font-weight:700;color:#b91c1c"></p>';
    hero.insertAdjacentElement("afterend",box);
    box.querySelector("#pf-activate-btn").addEventListener("click",async function(){
      var btn=this, st=box.querySelector("#pf-activate-status");
      var key=box.querySelector("#pf-activate-input").value.trim();
      if(!key){st.textContent=tx("ჩაწერე აქტივაციის კოდი.","Enter the activation code.");return;}
      btn.disabled=true; st.style.color="#1e3a8a"; st.textContent=tx("კოდი მოწმდება…","Checking the code…");
      try{
        await claimLicense(key);
        try{localStorage.removeItem("pf_pending_purchase")}catch(e){}
        box.remove(); window.render?.();
        showSuccessToast(tx("კოდი წარმატებით გააქტიურდა","Code successfully activated"));
      }catch(e){ btn.disabled=false; st.style.color="#b91c1c"; st.textContent=errorText(e.message); }
    });
  }
  window.PF_MOUNT_ACTIVATE_BOX=mount;
  /* TaskB: was MutationObserver + setInterval(mount,1500) forever; now
   * observer-only, rAF-coalesced. Explicit PF_MOUNT_ACTIVATE_BOX stays
   * synchronous (checkout scrollIntoView). All known user/entitled/
   * pending transitions render or call it, so remount-after-render holds. */
  var queued=false;
  new MutationObserver(function(){if(queued)return;queued=true;requestAnimationFrame(function(){queued=false;mount();});})
    .observe(document.body,{childList:true,subtree:true});
  mount();
})();
/* eye204: back button, progress track and role pill clearly visible */
(function(){var st=document.createElement("style");st.textContent=
"button.back{background:#fff!important;color:#101a45!important;-webkit-text-fill-color:#101a45!important;border:1.5px solid #b9c4e8!important;border-radius:999px!important;padding:11px 18px!important;font-weight:900!important;box-shadow:0 6px 18px rgba(23,37,84,.14)!important}"
+".bar{background:#c7d2f2!important;border:1px solid #a5b4e6!important;height:12px!important;border-radius:999px!important;overflow:hidden!important;box-shadow:inset 0 1px 3px rgba(23,37,84,.18)!important}"
+".pill.ghost{background:#fff!important;color:#101a45!important;-webkit-text-fill-color:#101a45!important;border:1.5px solid #b9c4e8!important;box-shadow:0 6px 18px rgba(23,37,84,.12)!important;font-weight:900!important}"
+"html[data-theme=dark] button.back,html[data-theme=dark] .pill.ghost{background:#1e293b!important;color:#fff!important;-webkit-text-fill-color:#fff!important;border-color:#475569!important}"
+"html[data-theme=dark] .bar{background:#334155!important;border-color:#475569!important}";
document.head.appendChild(st);})();

/* eye206: activation button copied from photo + green check rays */
(function(){var st=document.createElement("style");st.textContent="#pf-activate-btn{background:linear-gradient(145deg,#0b1e4b,#132a63)!important;background-color:#0b1e4b!important;color:#fff!important;-webkit-text-fill-color:#fff!important;opacity:1!important;border:0!important;border-radius:999px!important;box-shadow:0 5px 0 #22c55e,0 18px 34px rgba(34,197,94,.38)!important}";document.head.appendChild(st);})();
/* eye208/227: buy buttons are not external links; no long-press preview */
(function(){
  function strip(){
    document.querySelectorAll('a[href*="gumroad.com"],.buy-btn,.buybar-btn,.activate-buy-again').forEach(function(a){
      if(a.tagName==="A"){a.removeAttribute("href");a.setAttribute("role","button");}
      var al=a.getAttribute("aria-label"); if(al&&/gumroad/i.test(al))a.setAttribute("aria-label",al.replace(/\s*(on|via)?\s*Gumroad/i,"")); a.style.webkitTouchCallout="none"; a.style.userSelect="none"; a.style.webkitUserSelect="none";
    });
  }
  /* TaskB: was strip() + setInterval(strip,3000) forever; now observer-
   * driven, rAF-coalesced (before paint: href never painted/long-pressed).
   * href in attributeFilter covers in-place re-adding; strip is idempotent
   * and only mutates attributes/styles, so it cannot retrigger itself via
   * childList and converges after at most one extra run via href. */
  strip();
  var queued=false;
  new MutationObserver(function(){if(queued)return;queued=true;requestAnimationFrame(function(){queued=false;strip();});})
    .observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["href"]});
  document.addEventListener("contextmenu",function(e){
    if(e.target.closest&&e.target.closest(".buy-btn,.buybar-btn,.activate-buy-again"))e.preventDefault();
  },true);
})();
/* eye211: header logo is PF monogram, not flag */
(function(){var st=document.createElement("style");st.textContent=".logo-mark{background:#fff url(assets/icon-192.png) center/88% no-repeat!important;border-radius:50%!important;box-shadow:0 0 0 2px rgba(255,255,255,.95),0 3px 10px rgba(2,6,24,.45)!important}";document.head.appendChild(st);
document.querySelectorAll(".logo-mark").forEach(function(el){el.setAttribute("aria-label","Parlez français");});})();
/* eye212: desktop hover never hides control buttons */
(function(){var st=document.createElement("style");st.textContent="#tabs button:hover,#bottomnav button:hover,nav.tabs button:hover,nav.bottom button:hover{background:rgba(16,26,77,.08)!important;color:#101a4d!important;-webkit-text-fill-color:#101a4d!important;opacity:1!important;visibility:visible!important}#tabs button:hover svg,#bottomnav button:hover svg,nav button:hover svg{color:#101a4d!important;opacity:1!important}html[data-theme=dark] #tabs button:hover,html[data-theme=dark] #bottomnav button:hover,html[data-theme=dark] nav button:hover{background:rgba(255,255,255,.14)!important;color:#fff!important;-webkit-text-fill-color:#fff!important}html[data-theme=dark] nav button:hover svg{color:#fff!important}";document.head.appendChild(st);})();
/* eye213: top menu under logo is dark; hover text stays white */
(function(){var st=document.createElement("style");st.textContent="#tabs button:hover,nav.tabs button:hover{background:rgba(255,255,255,.16)!important;color:#ffffff!important;-webkit-text-fill-color:#ffffff!important;opacity:1!important}#tabs button:hover svg,nav.tabs button:hover svg{color:#ffffff!important;opacity:1!important}#tabs button span,nav.tabs button span{color:inherit!important;-webkit-text-fill-color:inherit!important}";document.head.appendChild(st);})();
/* eye216: phone buttons respond instantly */
(function(){var st=document.createElement("style");st.textContent="#bottomnav button,nav.bottom button,#tabs button,nav.tabs button{touch-action:manipulation!important;-webkit-tap-highlight-color:transparent!important;transition:none!important;animation:none!important}button{touch-action:manipulation;-webkit-tap-highlight-color:transparent}";document.head.appendChild(st);})();


/* eye222: amber quiz button kept (approved), other eye217-220 changes reverted */
(function(){var st=document.createElement("style");st.textContent=
"button.done-note.locked,.done-note.locked{background:#fff4d6!important;border:1.5px solid #d97706!important;color:#7c2d12!important;-webkit-text-fill-color:#7c2d12!important;border-radius:20px!important;padding:16px 18px!important;font-weight:800!important;line-height:1.55!important;box-shadow:0 10px 24px rgba(217,119,6,.22)!important;opacity:1!important;width:100%!important;text-align:center!important}"
+"html[data-theme=dark] button.done-note.locked,html[data-theme=dark] .done-note.locked{background:#3a2a10!important;border-color:#f59e0b!important;color:#fde68a!important;-webkit-text-fill-color:#fde68a!important}";
document.head.appendChild(st);})();

/* eye223: distance between grammar card and first lesson + between lesson boxes (kept) */
(function(){var st=document.createElement("style");st.textContent=
".grammar-entry+ol.lessons{margin-top:26px!important}ol.lessons{display:flex!important;flex-direction:column!important;gap:18px!important}";
document.head.appendChild(st);})();
/* eye224: word check circle clearly visible */
(function(){var st=document.createElement("style");st.textContent=".checkbtn{border:2.5px solid #8fa0cc!important;background:#fff!important;color:#101a4d!important;-webkit-text-fill-color:#101a4d!important;font-weight:900!important;box-shadow:0 2px 8px rgba(16,26,77,.14)!important;opacity:1!important}.checkbtn.on{border-color:#16a34a!important;background:#22b14c!important;color:#fff!important;-webkit-text-fill-color:#fff!important}html[data-theme=dark] .checkbtn{background:#232323!important;color:#fff!important;-webkit-text-fill-color:#fff!important;border-color:#8fa0cc!important}html[data-theme=dark] .checkbtn.on{background:#22b14c!important}";document.head.appendChild(st);})();
/* eye225: no check before learning; green check when learned, both themes */
(function(){var st=document.createElement("style");st.textContent=".checkbtn{color:transparent!important;-webkit-text-fill-color:transparent!important}.checkbtn.on{background:#fff!important;border:3px solid #16a34a!important;color:#16a34a!important;-webkit-text-fill-color:#16a34a!important;font-size:26px!important;font-weight:900!important;box-shadow:0 2px 10px rgba(22,163,74,.35)!important}html[data-theme=dark] .checkbtn{color:transparent!important;-webkit-text-fill-color:transparent!important}html[data-theme=dark] .checkbtn.on{background:#052e16!important;border-color:#4ade80!important;color:#4ade80!important;-webkit-text-fill-color:#4ade80!important}";document.head.appendChild(st);})();
/* eye226: lesson cards clearly visible */
(function(){var st=document.createElement("style");st.textContent=".lessonrow{background:#fff!important;border:1.5px solid #b9c4e4!important;box-shadow:0 4px 16px rgba(16,26,77,.10)!important;opacity:1!important}html[data-theme=dark] .lessonrow{background:#1c1c22!important;border-color:#4b5568!important;box-shadow:0 4px 16px rgba(0,0,0,.45)!important}";document.head.appendChild(st);})();

/* eye227: keyboard activation for href-less buy buttons */
document.addEventListener("keydown",function(e){if(e.key!=="Enter"&&e.key!==" ")return;var a=e.target.closest&&e.target.closest(".buy-btn,.buybar-btn,.activate-buy-again");if(a){e.preventDefault();a.click();}});
