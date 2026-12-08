// Share buttons (gallery, viewer, info):
// - Non-owners: Web Share API sheet (or copy fallback) for the tailnet link.
// - Owners: unified Share dialog with both the direct tailnet URL and a 72h
//   public ShipStatic link (with expiry info and one-click copy).
(() => {
  const apple = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
  document.documentElement.classList.toggle('apple', apple);

  function toast(message) {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = message;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 2500);
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { /* unsupported */ }
      ta.remove();
      return ok;
    }
  }

  async function nativeShareOrCopy(url, title) {
    if (navigator.share) {
      try {
        await navigator.share({ title, url });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
    toast((await copy(url)) ? 'Link copied' : url);
  }

  function isSafeHttpsUrl(raw) {
    try { return new URL(raw).protocol === 'https:'; } catch { return false; }
  }

  const dialog = document.getElementById('share-dialog');
  const subEl = document.getElementById('sd-sub');
  const directInput = document.getElementById('sd-direct-url');
  const directCopyBtn = document.getElementById('sd-direct-copy');
  const directNativeBtn = document.getElementById('sd-direct-native');
  const pubCreateBox = document.getElementById('sd-public-create');
  const pubCreateBtn = document.getElementById('sd-public-btn');
  const pubResultBox = document.getElementById('sd-public-result');
  const pubUrlInput = document.getElementById('sd-public-url');
  const pubCopyBtn = document.getElementById('sd-public-copy');
  const pubExpiryEl = document.getElementById('sd-public-expiry');
  const pubOpenLink = document.getElementById('sd-public-open');
  const errorEl = document.getElementById('sd-error');
  let activeTrigger = null;
  let activeVersion = null;
  let directCopyTimer = null;
  let pubCopyTimer = null;

  function formatExpiry(iso) {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return 'Expires automatically after 72 hours (anonymous ShipStatic link).';
    const diff = Math.max(0, ms - Date.now());
    let rel;
    if (diff >= 24 * 3600e3) {
      const days = Math.round(diff / (24 * 3600e3));
      rel = `in ${days} day${days === 1 ? '' : 's'}`;
    } else if (diff >= 3600e3) {
      const hrs = Math.round(diff / 3600e3);
      rel = `in ${hrs} hour${hrs === 1 ? '' : 's'}`;
    } else if (diff >= 60e3) {
      const mins = Math.round(diff / 60e3);
      rel = `in ${mins} minute${mins === 1 ? '' : 's'}`;
    } else {
      rel = 'in under a minute';
    }
    return `Expires ${rel} (${new Date(ms).toLocaleString()}) · anonymous ShipStatic link, auto-deleted after 72h.`;
  }

  function showPublicResult(url, expiresIso) {
    pubCreateBox.hidden = true;
    pubResultBox.hidden = false;
    errorEl.hidden = true;
    pubUrlInput.value = url;
    if (isSafeHttpsUrl(url)) {
      pubOpenLink.href = url;
      pubOpenLink.hidden = false;
    } else {
      pubOpenLink.removeAttribute('href');
      pubOpenLink.hidden = true;
    }
    pubExpiryEl.textContent = formatExpiry(expiresIso);
    clearTimeout(pubCopyTimer);
    pubCopyBtn.textContent = 'Copy URL';
  }

  function showPublicCreate() {
    pubCreateBox.hidden = false;
    pubResultBox.hidden = true;
    errorEl.hidden = true;
    pubCreateBtn.disabled = false;
    pubCreateBtn.textContent = 'Create 72h public link';
  }

  document.addEventListener('click', async (e) => {
    if (dialog && e.target.closest('[data-sd-close]')) {
      dialog.close();
      return;
    }
    const btn = e.target.closest('button[data-share-url]');
    if (!btn) return;
    const url = btn.dataset.shareUrl;
    const title = btn.dataset.shareTitle;

    // Owners get the unified Share dialog (direct tailnet URL + 72h ShipStatic).
    if (dialog && btn.dataset.shareId) {
      activeTrigger = btn;
      activeVersion = Number(btn.dataset.shareVersion);
      subEl.textContent = `${title || btn.dataset.shareId} · v${activeVersion}`;
      directInput.value = url;
      clearTimeout(directCopyTimer);
      directCopyBtn.textContent = 'Copy';
      directNativeBtn.hidden = !navigator.share;
      const existingUrl = btn.dataset.publicShareUrl;
      const existingExp = btn.dataset.publicShareExpires;
      if (existingUrl && isSafeHttpsUrl(existingUrl) && (!existingExp || Date.parse(existingExp) > Date.now())) {
        showPublicResult(existingUrl, existingExp);
      } else {
        showPublicCreate();
      }
      dialog.showModal();
      return;
    }

    await nativeShareOrCopy(url, title);
  });

  if (!dialog) return;

  // Clicking on the backdrop (outside .sd-body) closes the dialog.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

  directCopyBtn.addEventListener('click', async () => {
    const ok = await copy(directInput.value);
    directCopyBtn.textContent = ok ? 'Copied!' : 'Select & copy';
    directInput.select();
    clearTimeout(directCopyTimer);
    if (ok) directCopyTimer = setTimeout(() => { directCopyBtn.textContent = 'Copy'; }, 2000);
  });

  directNativeBtn.addEventListener('click', async () => {
    if (!activeTrigger) return;
    await nativeShareOrCopy(directInput.value, activeTrigger.dataset.shareTitle);
  });

  pubCreateBtn.addEventListener('click', async () => {
    const trigger = activeTrigger;
    const version = activeVersion;
    if (!trigger || !Number.isInteger(version)) return;
    const id = trigger.dataset.shareId;
    pubCreateBtn.disabled = true;
    pubCreateBtn.textContent = 'Publishing to ShipStatic…';
    errorEl.hidden = true;
    try {
      const res = await fetch(`/api/artifacts/${encodeURIComponent(id)}/share`, {
        method: 'POST',
        headers: { 'X-Artifacts-Csrf': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ version }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.share?.url || !isSafeHttpsUrl(data.share.url)) {
        throw new Error(data.message || `HTTP ${res.status}`);
      }
      // Only update trigger dataset if it still represents this version.
      if (Number(trigger.dataset.shareVersion) === version) {
        trigger.dataset.publicShareUrl = data.share.url;
        trigger.dataset.publicShareExpires = data.share.expiresAt || '';
        trigger.classList.add('has-public');
      }
      if (activeTrigger === trigger && activeVersion === version && dialog.open) {
        showPublicResult(data.share.url, data.share.expiresAt);
      }
    } catch (err) {
      if (activeTrigger === trigger && activeVersion === version && dialog.open) {
        pubCreateBtn.disabled = false;
        pubCreateBtn.textContent = 'Create 72h public link';
        errorEl.textContent = err.message || 'Could not create public link';
        errorEl.hidden = false;
      }
    }
  });

  pubCopyBtn.addEventListener('click', async () => {
    const ok = await copy(pubUrlInput.value);
    pubCopyBtn.textContent = ok ? 'Copied!' : 'Select & copy';
    pubUrlInput.select();
    clearTimeout(pubCopyTimer);
    if (ok) pubCopyTimer = setTimeout(() => { pubCopyBtn.textContent = 'Copy URL'; }, 2000);
  });
})();
