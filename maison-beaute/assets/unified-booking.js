/* Maison Beauté — booking flow aligned with Veronica Tattoo:
   one account, book while signed in, my reservations + cancel below the form,
   pending until admin/worker confirms, cancelling frees the slot.
   Salon theme/content unchanged. */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const en = () => document.documentElement.lang === 'en';
  const T = () => en() ? {
    login: 'Log in', register: 'Create account', need: 'Log in or create an account to book.',
    connected: 'Signed in as', mine: 'My reservations', none: 'No reservations yet.',
    cancel: 'Cancel', notes: 'Notes (optional)', manage: 'Open management', logout: 'Log out',
    pending: 'Pending', confirmed: 'Confirmed', cancelled: 'Cancelled',
    clash: 'This time is already booked with this worker. Choose another time.'
  } : {
    login: 'Se connecter', register: 'Créer un compte', need: 'Connectez-vous ou créez un compte pour réserver.',
    connected: 'Connectée :', mine: 'Mes réservations', none: 'Aucune réservation pour le moment.',
    cancel: 'Annuler', notes: 'Notes (optionnel)', manage: 'Ouvrir la gestion', logout: 'Se déconnecter',
    pending: 'En attente', confirmed: 'Confirmée', cancelled: 'Annulée',
    clash: 'Cet horaire est déjà réservé avec cette intervenante. Choisissez un autre horaire.'
  };

  const style = document.createElement('style');
  style.textContent = `
    .resa__auth{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:4px 0 2px}
    .resa__auth button{padding:13px 10px;border-radius:999px;border:1px solid rgba(154,123,79,.55);background:transparent;color:#2b1d22;cursor:pointer;font:inherit;font-size:.8rem;font-weight:600;letter-spacing:.08em}
    .resa__auth button:first-child{background:#2b1d22;color:#fdf8f2;border-color:#2b1d22}
    .resa__auth button:hover{border-color:#c9a86a}
    .resa__who{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 16px;border:1px solid rgba(154,123,79,.35);border-radius:999px;background:rgba(253,248,242,.7);color:#2b1d22;font-size:.9rem}
    .resa__who button{background:none;border:0;color:#9a7b4f;cursor:pointer;font:inherit;font-size:.78rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
    .resa__mine{margin-top:26px;padding-top:22px;border-top:1px solid rgba(154,123,79,.3)}
    .resa__mine h3{font-family:"Cormorant Garamond",serif;font-size:1.7rem;font-weight:600;margin:0 0 14px;color:#2b1d22}
    .resa__mine .count{display:inline-grid;place-items:center;min-width:26px;height:26px;padding:0 7px;border-radius:999px;background:#c9a86a;color:#2b1d22;font-family:Jost,sans-serif;font-size:.78rem;font-weight:700;vertical-align:middle;margin-left:8px}
    .resa__card{display:grid;grid-template-columns:1fr auto;gap:8px 16px;padding:16px 18px;border:1px solid rgba(154,123,79,.3);border-radius:18px;background:rgba(255,255,255,.65);margin-bottom:10px;color:#2b1d22}
    .resa__card b{font-family:"Cormorant Garamond",serif;font-size:1.25rem}
    .resa__card small{color:#6f5a60;line-height:1.55}
    .resa__status{height:max-content;padding:5px 12px;border-radius:999px;background:#f3e3cf;color:#8a6a3b;font-size:.72rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
    .resa__status.confirmed{background:#dcebd8;color:#35633a}
    .resa__status.cancelled{background:#f2d7d7;color:#9c3542}
    .resa__card .resa__cancel{grid-column:1/-1;justify-self:start;background:none;border:0;padding:0;color:#9c3542;cursor:pointer;font:inherit;font-size:.8rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
    .resa__empty{color:#6f5a60}
    .resa__form textarea{font:inherit;padding:13px 16px;border-radius:14px;border:1px solid rgba(154,123,79,.4);background:#fff;color:#2b1d22;resize:vertical;min-height:64px;width:100%;box-sizing:border-box}
  `;
  document.head.append(style);

  function openAuth(register) {
    $('.menu-auth button')?.click();
    if (register) setTimeout(() => $('.auth-switch')?.click(), 120);
  }

  function ownReservations(session) {
    const email = (session?.email || localStorage.getItem('mb_last_email') || '').toLowerCase();
    return read('mb_reservations_demo', [])
      .filter(r => email && (r.email || '').toLowerCase() === email)
      .sort((a, b) => String(a.dateKey + a.time).localeCompare(String(b.dateKey + b.time)));
  }

  function render() {
    const form = $('.resa__form');
    if (!form) {
      const mineOnly = $('.resa__mine');
      const sessionOnly = read('mb_session_demo', null);
      if (mineOnly && sessionOnly && !sessionOnly.role) {
        const t0 = T(); const list0 = ownReservations(sessionOnly);
        const html0 = `<h3>${t0.mine}<span class="count">${list0.length}</span></h3>` + (list0.length ? list0.map(r => {
          const when = r.dateISO ? new Intl.DateTimeFormat(en() ? 'en-GB' : 'fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(r.dateISO)) : (r.dateKey || '');
          const active = r.status === 'pending' || r.status === 'confirmed';
          return `<div class="resa__card"><div><b>${when} · ${r.time || ''}</b><br><small>${r.worker || ''}<br>${r.service || ''}${r.notes ? `<br>${r.notes}` : ''}</small></div><span class="resa__status ${r.status}">${t0[r.status] || r.status}</span>${active ? `<button type="button" class="resa__cancel" data-cancel="${r.id}">${t0.cancel}</button>` : ''}</div>`;
        }).join('') : `<p class="resa__empty">${t0.none}</p>`);
        if (mineOnly.dataset.html !== html0) {
          mineOnly.dataset.html = html0; mineOnly.innerHTML = html0;
          mineOnly.querySelectorAll('[data-cancel]').forEach(btn => btn.onclick = () => {
            const all = read('mb_reservations_demo', []);
            const found = all.find(r => String(r.id) === btn.dataset.cancel);
            if (found) { found.status = 'cancelled'; localStorage.setItem('mb_reservations_demo', JSON.stringify(all)); }
            location.hash = '#reservation'; location.reload();
          });
        }
      }
      return;
    }
    const t = T();
    const session = read('mb_session_demo', null);
    const staff = session && (session.role === 'admin' || session.role === 'worker');
    const customer = session && !staff;

    // Notes field (tattoo flow), once.
    if (!form.querySelector('[name=notes]')) {
      const label = document.createElement('label');
      label.innerHTML = `${t.notes}<textarea name="notes" rows="2"></textarea>`;
      form.querySelector('.resa__err')?.before(label);
    }

    // Auth row / identity, once per state.
    const stateKey = staff ? 'staff' : customer ? 'customer' : 'guest';
    if (form.dataset.flowState !== stateKey) {
      form.dataset.flowState = stateKey;
      form.querySelector('.resa__auth,.resa__who')?.remove();
      const hint = form.querySelector('.resa__login-hint');
      if (hint) hint.remove();
      const box = document.createElement('div');
      if (stateKey === 'guest') {
        box.className = 'resa__auth';
        box.innerHTML = `<button type="button" data-auth="login">${t.login}</button><button type="button" data-auth="register">${t.register}</button>`;
        box.querySelector('[data-auth=login]').onclick = () => openAuth(false);
        box.querySelector('[data-auth=register]').onclick = () => openAuth(true);
      } else {
        box.className = 'resa__who';
        box.innerHTML = `<span>${t.connected} <b></b></span><span>${staff ? `<button type="button" data-act="manage">${t.manage}</button> ` : ''}<button type="button" data-act="logout">${t.logout}</button></span>`;
        box.querySelector('b').textContent = session.name || session.email;
        box.querySelector('[data-act=logout]').onclick = () => {
          localStorage.removeItem('mb_session_demo');
          localStorage.removeItem('mb_worker_session');
          location.hash = '#reservation'; location.reload();
        };
        const manage = box.querySelector('[data-act=manage]');
        if (manage) manage.onclick = () => document.querySelector('.admin-link')?.click();
      }
      form.prepend(box);
    }

    // Identity comes from the account: hide name/phone/email for customers,
    // hide the whole booking form fields for staff (management instead).
    const hide = (sel, yes) => $$(sel, form).forEach(el => { const l = el.closest('label'); if (l) l.style.display = yes ? 'none' : ''; });
    if (customer) {
      const set = (name, value) => { const i = form.querySelector(`[name=${name}]`); if (i && value && !i.value) i.value = value; };
      set('name', session.name); set('phone', session.phone); set('email', session.email);
    }
    hide('[name=name],[name=phone],[name=email]', !!session);
    hide('[name=worker],[name=service],[name=notes]', !!staff);
    const bookBtn = form.querySelector('.resa__book');
    if (bookBtn) bookBtn.style.display = staff ? 'none' : '';

    // My reservations below the form (customer only).
    let mine = form.parentElement.querySelector('.resa__mine');
    if (!customer) { mine?.remove(); return; }
    const list = ownReservations(session);
    const html = `<h3>${t.mine}<span class="count">${list.length}</span></h3>` + (list.length ? list.map(r => {
      const when = r.dateISO ? new Intl.DateTimeFormat(en() ? 'en-GB' : 'fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(r.dateISO)) : (r.dateKey || '');
      const active = r.status === 'pending' || r.status === 'confirmed';
      return `<div class="resa__card"><div><b>${when} · ${r.time || ''}</b><br><small>${r.worker || ''}<br>${r.service || ''}${r.notes ? `<br>${r.notes}` : ''}</small></div><span class="resa__status ${r.status}">${t[r.status] || r.status}</span>${active ? `<button type="button" class="resa__cancel" data-cancel="${r.id}">${t.cancel}</button>` : ''}</div>`;
    }).join('') : `<p class="resa__empty">${t.none}</p>`);
    if (!mine) { mine = document.createElement('div'); mine.className = 'resa__mine'; form.after(mine); }
    if (mine.dataset.html !== html) {
      mine.dataset.html = html; mine.innerHTML = html;
      mine.querySelectorAll('[data-cancel]').forEach(btn => btn.onclick = () => {
        const all = read('mb_reservations_demo', []);
        const found = all.find(r => String(r.id) === btn.dataset.cancel);
        if (found) { found.status = 'cancelled'; localStorage.setItem('mb_reservations_demo', JSON.stringify(all)); }
        location.hash = '#reservation'; location.reload(); // frees the slot
      });
    }
  }

  // Clash guard + notes capture, same logic as tattoo (no double booking).
  document.addEventListener('submit', e => {
    const form = e.target;
    if (!form.classList?.contains('resa__form')) return;
    const session = read('mb_session_demo', null);
    if (!session || session.role === 'admin' || session.role === 'worker') return; // existing login gate handles guests
    const worker = form.querySelector('[name=worker]')?.value;
    const dateText = $('.resa__date.is-sel')?.textContent.replace(/\s+/g, ' ').trim();
    const timeText = $('.resa__slot.is-sel')?.textContent.trim();
    const clash = read('mb_reservations_demo', []).some(r =>
      r.status !== 'cancelled' && r.worker === worker &&
      String(r.time).replace(/\s/g, '') === String(timeText || '').replace(/\s/g, '') &&
      dateText && r.dateISO && new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' }).format(new Date(r.dateISO)).split(' ')[0] === (dateText.match(/\d+/) || [])[0]);
    if (clash) {
      e.preventDefault(); e.stopImmediatePropagation();
      const err = form.querySelector('.resa__err'); if (err) err.textContent = T().clash;
      return;
    }
    const notes = form.querySelector('[name=notes]')?.value.trim();
    if (notes) setTimeout(() => {
      const all = read('mb_reservations_demo', []);
      if (all.length) { all[all.length - 1].notes = notes; localStorage.setItem('mb_reservations_demo', JSON.stringify(all)); }
    }, 120);
  }, true);

  render();
  new MutationObserver(() => render()).observe(document.body, { childList: true, subtree: true });
  document.addEventListener('click', () => setTimeout(render, 80), true);
  setInterval(render, 1000);
})();
