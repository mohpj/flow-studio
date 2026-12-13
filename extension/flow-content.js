// Flow Studio — content script for Google Flow pages.
//
// Receives jobs from the background worker and performs the DOM work:
// dismiss popups, close the agent/creative panel, set the prompt, attach an
// image, click generate, wait for the new video tile, click download.
//
// Selectors come from the bridge (GET /selectors) and are refreshed on every
// job, so selector fixes never require reloading this extension.
//
// All failures are returned as structured data ({ ok:false, step, diagnostics })
// — this script never asks the user to click or refresh anything.

(function () {
  if (window.__flowStudioContentLoaded) return;
  window.__flowStudioContentLoaded = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // All bridge traffic goes through the background worker. A content script
  // must never fetch http://127.0.0.1 directly: from a public HTTPS page
  // (flow.google.com) Chrome's CORS / Private-Network-Access rules stall or
  // block loopback fetches that lack PNA headers, which used to hang every
  // job until the background's timeout fired (CONTENT_TIMEOUT).
  function sendToBackground(msg, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; resolve(null); }
      }, timeoutMs || 10000);
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(chrome.runtime.lastError ? null : (resp || null));
        });
      } catch (_) {
        if (!done) { done = true; clearTimeout(timer); resolve(null); }
      }
    });
  }

  // Minimal built-in selector set, used only if the bridge cannot be reached
  // for the full selectors.json — enough for a status check to succeed.
  const FALLBACK_SELECTORS = {
    promptBoxSelectors: [
      'flow-base-prompt-box textarea',
      "flow-base-prompt-box [contenteditable='true']",
      'flow-prompt-box textarea',
      "textarea[aria-label*='prompt' i]",
      "[data-testid='prompt-input']",
    ],
    generateButtonSelectors: [
      'flow-generate-icon-button',
      "button[aria-label*='Generate' i]",
      "[data-testid='generate-button']",
    ],
    uploadButtonKeywords: ['upload media', 'upload image', 'بارگذاری رسانه', 'آپلود'],
    fileInputSelectors: ["input[type='file']"],
    mediaTileSelectors: ['flow-video-tile', 'flow-media-tile', "[data-testid='media-tile']"],
    downloadButtonSelectors: [
      "button[aria-label='Download media']",
      "button[aria-label*='Download' i]",
      "[data-testid='download-button']",
    ],
    popupAcceptLabels: ['موافقم', 'فهمیدم', 'قبول', 'ادامه', 'تأیید', 'متوجه شدم', 'I agree', 'Accept', 'Got it', 'OK', 'Continue'],
    popupDismissLabels: ['بعداً', 'رد کردن', 'بستن', 'Close', 'Dismiss', 'Not now', 'Skip', '×', '✕'],
    agentPanelSelectors: ['flow-creative-agent-prompt-box', 'flow-creative-agent', 'flow-agent-panel'],
    agentClosePanelLabels: ['right_panel_close', 'بستن پنل', 'Close panel', 'Close'],
  };

  async function getSelectors() {
    const resp = await sendToBackground({ type: 'flowstudio:getSelectors' }, 8000);
    if (resp && resp.ok && resp.selectors) return resp.selectors;
    return FALLBACK_SELECTORS;
  }

  /* ----------------------------- DOM helpers ----------------------------- */

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function queryFirst(selectorList) {
    for (const sel of selectorList || []) {
      try {
        const el = document.querySelector(sel);
        if (el && isVisible(el)) return el;
      } catch (_) { /* invalid selector — skip */ }
    }
    return null;
  }

  function queryAll(selectorList) {
    const out = [];
    for (const sel of selectorList || []) {
      try { out.push(...document.querySelectorAll(sel)); } catch (_) { /* skip */ }
    }
    return out;
  }

  function elementLabel(el) {
    return ((el.getAttribute && (el.getAttribute('aria-label') || '')) + ' ' + (el.textContent || '')).trim();
  }

  function findButtonByLabels(labels) {
    const wanted = (labels || []).map((l) => String(l).toLowerCase());
    const buttons = document.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const label = elementLabel(btn).toLowerCase();
      if (wanted.some((w) => w && label.includes(w))) return btn;
    }
    return null;
  }

  function visibleButtonLabels(max) {
    const labels = [];
    for (const btn of document.querySelectorAll('button, [role="button"]')) {
      if (!isVisible(btn)) continue;
      const label = elementLabel(btn).replace(/\s+/g, ' ').slice(0, 60);
      if (label) labels.push(label);
      if (labels.length >= (max || 30)) break;
    }
    return labels;
  }

  function diagnostics(step) {
    return {
      step,
      url: location.href,
      title: document.title,
      visibleButtons: visibleButtonLabels(30),
    };
  }

  async function waitFor(fn, timeoutMs, intervalMs) {
    const deadline = Date.now() + timeoutMs;
    let value = fn();
    while (!value && Date.now() < deadline) {
      await sleep(intervalMs || 500);
      value = fn();
    }
    return value;
  }

  /* --------------------------- page hygiene ---------------------------- */

  async function dismissPopups(sel) {
    for (let pass = 0; pass < 3; pass++) {
      const btn = findButtonByLabels(sel.popupAcceptLabels) || findButtonByLabels(sel.popupDismissLabels);
      if (!btn) return;
      btn.click();
      await sleep(700);
    }
  }

  async function closeAgentPanel(sel) {
    const panel = queryFirst(sel.agentPanelSelectors);
    if (!panel) return;
    const closeBtn = findButtonByLabels(sel.agentClosePanelLabels);
    if (closeBtn) {
      closeBtn.click();
      await sleep(700);
    }
  }

  /* ---------------------------- prompt box ------------------------------ */

  function findPromptBox(sel) {
    const direct = queryFirst(sel.promptBoxSelectors);
    if (direct) {
      // A custom wrapper element may contain the real editable node.
      if (direct.tagName !== 'TEXTAREA' && !direct.isContentEditable) {
        const inner = direct.querySelector('textarea, [contenteditable="true"]');
        if (inner) return inner;
      }
      return direct;
    }
    return null;
  }

  function setPromptText(el, text) {
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      // Use the native setter so framework-controlled inputs notice the change.
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    if (el.isContentEditable) {
      document.execCommand('selectAll', false, null);
      const ok = document.execCommand('insertText', false, text);
      if (!ok) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
    }
  }

  /* ---------------------------- image upload ---------------------------- */

  async function attachImage(sel, assetUrl) {
    // Fetched via the background worker for the same PNA/CORS reason as
    // getSelectors — never fetch the bridge from page context.
    const resp = await sendToBackground({ type: 'flowstudio:getAsset', url: assetUrl }, 20000);
    if (!resp || !resp.ok || !resp.asset) return false;
    const asset = resp.asset;
    const bytes = Uint8Array.from(atob(asset.base64), (c) => c.charCodeAt(0));
    const file = new File([bytes], asset.name || 'image.png', { type: asset.mimeType || 'image/png' });

    const trySetInput = () => {
      const input = queryFirst(sel.fileInputSelectors) || document.querySelector("input[type='file']");
      if (!input) return false;
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };

    if (trySetInput()) { await sleep(1200); return true; }

    // No input in the DOM yet: click the upload control first, then retry.
    const uploadBtn = findButtonByLabels(sel.uploadButtonKeywords);
    if (uploadBtn) {
      uploadBtn.click();
      await sleep(1200);
      if (trySetInput()) { await sleep(1200); return true; }
    }
    return false;
  }

  /* ----------------------------- generation ----------------------------- */

  function snapshotTiles(sel) {
    return new Set(queryAll(sel.mediaTileSelectors));
  }

  function tileLooksComplete(tile) {
    if (tile.querySelector('video')) return true;
    const busy = tile.querySelector('[class*="progress"], [class*="loading"], [class*="spinner"], [aria-busy="true"]');
    if (busy) return false;
    return !!tile.querySelector('img');
  }

  async function runGenerate(payload) {
    const sel = await getSelectors();

    await dismissPopups(sel);
    await closeAgentPanel(sel);

    const promptEl = await waitFor(() => findPromptBox(sel), 20000);
    if (!promptEl) return { ok: false, step: 'prompt_box', error: 'PROMPT_BOX_NOT_FOUND', diagnostics: diagnostics('prompt_box') };

    if (payload.imageAssetUrl) {
      const attached = await attachImage(sel, payload.imageAssetUrl);
      if (!attached) return { ok: false, step: 'upload', error: 'IMAGE_ATTACH_FAILED', diagnostics: diagnostics('upload') };
    }

    setPromptText(promptEl, payload.prompt);
    await sleep(600);

    const before = snapshotTiles(sel);

    const genBtn = await waitFor(
      () => queryFirst(sel.generateButtonSelectors) || findButtonByLabels(['generate', 'create', 'ایجاد', 'تولید']),
      15000
    );
    if (!genBtn) return { ok: false, step: 'generate_button', error: 'GENERATE_BUTTON_NOT_FOUND', diagnostics: diagnostics('generate_button') };
    genBtn.click();

    const maxWaitMs = (payload.maxWaitSeconds || 600) * 1000;
    const newTile = await waitFor(() => {
      const tiles = queryAll(sel.mediaTileSelectors);
      for (const tile of tiles) {
        if (!before.has(tile) && tileLooksComplete(tile)) return tile;
      }
      return null;
    }, maxWaitMs, 3000);
    if (!newTile) return { ok: false, step: 'wait_generation', error: 'GENERATION_TIMEOUT', diagnostics: diagnostics('wait_generation') };

    newTile.click();
    await sleep(1800);
    await dismissPopups(sel);

    const dlBtn = await waitFor(
      () => queryFirst(sel.downloadButtonSelectors) || findButtonByLabels(['download', 'دانلود', 'بارگیری']),
      20000
    );
    if (!dlBtn) return { ok: false, step: 'download_button', error: 'DOWNLOAD_BUTTON_NOT_FOUND', diagnostics: diagnostics('download_button') };
    dlBtn.click();

    return { ok: true, downloadTriggered: true };
  }

  async function runCheckStatus(payload) {
    const sel = await getSelectors();
    if (payload.diagnose) await dismissPopups(sel);
    const promptEl = findPromptBox(sel);
    return {
      ok: true,
      flowTabOpen: true,
      url: location.href,
      promptBoxPresent: !!promptEl,
      diagnostics: payload.diagnose ? diagnostics('check_status') : undefined,
    };
  }

  /* ------------------------------ messaging ----------------------------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type || !msg.type.startsWith('flowstudio:')) return;
    (async () => {
      try {
        if (msg.type === 'flowstudio:check_status') {
          sendResponse(await runCheckStatus(msg.payload || {}));
        } else if (msg.type === 'flowstudio:generate_scene') {
          sendResponse(await runGenerate(msg.payload || {}));
        } else {
          sendResponse({ ok: false, error: 'UNKNOWN_MESSAGE', type: msg.type });
        }
      } catch (e) {
        sendResponse({ ok: false, error: 'CONTENT_EXCEPTION', message: String(e && e.message || e), diagnostics: diagnostics('exception') });
      }
    })();
    return true; // keep the channel open for the async response
  });
})();
