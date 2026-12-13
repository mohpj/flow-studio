// Flow Studio — MCP Bridge: background service worker.
//
// Job flow:
//   MCP server --(HTTP long-poll GET /jobs/next)--> this worker
//   this worker --(chrome.tabs.sendMessage)--> flow-content.js in the Flow tab
//   this worker --(POST /jobs/:id/result)--> MCP server
//
// The worker also watches chrome.downloads: when the content script clicks
// Flow's download button, the resulting download is captured here so the
// server learns the clip's filename / filesystem path.
//
// NOTE: written without import/export syntax on purpose, so the file can be
// syntax-checked with plain `node --check`. The manifest still loads it as a
// module service worker, which is compatible with plain top-level code.

const DEFAULT_PORT = 9331;
const FLOW_URL_PATTERNS = ['https://labs.google/*', 'https://flow.google.com/*'];

let polling = false;
let downloadWaiter = null; // { resolve, timer, createdItem }

async function getPort() {
  try {
    const s = await chrome.storage.local.get(['bridgePort']);
    return Number(s.bridgePort) || DEFAULT_PORT;
  } catch (_) {
    return DEFAULT_PORT;
  }
}
async function bridgeBase() {
  return 'http://127.0.0.1:' + (await getPort());
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* ------------------------- downloads watching ---------------------- */

chrome.downloads.onCreated.addListener((item) => {
  if (downloadWaiter && !downloadWaiter.createdItem) {
    downloadWaiter.createdItem = item;
  }
});
chrome.downloads.onChanged.addListener((delta) => {
  const w = downloadWaiter;
  if (!w || !w.createdItem || delta.id !== w.createdItem.id) return;
  if (delta.state && delta.state.current === 'complete') {
    clearTimeout(w.timer);
    downloadWaiter = null;
    // item.filename in the onCreated event is the full path on desktop Chrome.
    w.resolve({ downloadedPath: w.createdItem.filename || null, filename: baseName(w.createdItem.filename) });
  }
});
function baseName(p) {
  if (!p) return null;
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || null;
}
function waitForDownload(timeoutMs) {
  return new Promise((resolve) => {
    const waiter = { resolve, createdItem: null, timer: null };
    waiter.timer = setTimeout(() => {
      if (downloadWaiter === waiter) downloadWaiter = null;
      resolve(waiter.createdItem
        ? { downloadedPath: waiter.createdItem.filename || null, filename: baseName(waiter.createdItem.filename), incomplete: true }
        : null);
    }, timeoutMs);
    downloadWaiter = waiter;
  });
}

/* --------------------------- Flow tab ------------------------------ */

async function findFlowTab() {
  const tabs = await chrome.tabs.query({ url: FLOW_URL_PATTERNS });
  return tabs && tabs.length ? tabs[0] : null;
}

function waitTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(false); }, timeoutMs || 45000);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function ensureFlowTab(flowBase, autoOpen) {
  let tab = await findFlowTab();
  if (tab) return tab;
  if (!autoOpen) return null;
  tab = await chrome.tabs.create({ url: flowBase || 'https://labs.google/fx/tools/flow' });
  await waitTabComplete(tab.id, 60000);
  await sleep(1500); // let the SPA mount its prompt box
  return tab;
}

async function sendToContent(tabId, message, timeoutMs) {
  // Content scripts can take a long time (generation wait). Chrome may close
  // the message channel early; treat a channel error as a soft failure the
  // server can report, not as a crash.
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: 'CONTENT_TIMEOUT', message: 'Content script did not answer in time.' }), timeoutMs);
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: 'CONTENT_UNREACHABLE', message: chrome.runtime.lastError.message });
        } else {
          resolve(response || { ok: false, error: 'EMPTY_RESPONSE' });
        }
      });
    } catch (e) {
      clearTimeout(timer);
      resolve({ ok: false, error: 'SEND_FAILED', message: String(e && e.message || e) });
    }
  });
}

/* ---------------------------- jobs --------------------------------- */

async function handleJob(job) {
  const payload = job.payload || {};
  try {
    if (job.type === 'check_status') {
      let tab = await findFlowTab();
      if (!tab && payload.autoOpen) tab = await ensureFlowTab(payload.flowBase, true);
      if (!tab) return { ok: false, error: 'NO_FLOW_TAB', message: 'No Google Flow tab is open.' };
      if (payload.refresh) {
        await chrome.tabs.reload(tab.id);
        await waitTabComplete(tab.id, 60000);
        await sleep(1500);
      }
      const content = await sendToContent(tab.id, { type: 'flowstudio:check_status', payload }, 45000);
      return { ok: content.ok !== false, flowTabOpen: true, tabUrl: tab.url, content };
    }

    if (job.type === 'generate_scene') {
      const tab = await ensureFlowTab(payload.flowBase, true);
      if (!tab) return { ok: false, error: 'NO_FLOW_TAB', message: 'Could not open a Google Flow tab.' };

      const enriched = { ...payload };
      if (payload.imagePath) {
        enriched.imageAssetUrl = (await bridgeBase()) + '/asset?path=' + encodeURIComponent(payload.imagePath);
      }

      // Start watching downloads BEFORE the content script clicks download.
      const dlPromise = waitForDownload(180000);
      const content = await sendToContent(
        tab.id,
        { type: 'flowstudio:generate_scene', payload: enriched },
        ((payload.maxWaitSeconds || 600) + 120) * 1000
      );
      if (!content || content.ok === false) {
        if (downloadWaiter) { clearTimeout(downloadWaiter.timer); downloadWaiter = null; }
        return content || { ok: false, error: 'EMPTY_RESPONSE' };
      }
      if (content.downloadTriggered) {
        const dl = await dlPromise;
        if (dl && dl.downloadedPath) {
          return { ...content, downloadedPath: dl.downloadedPath, filename: dl.filename };
        }
        // Download happened in the browser but we could not capture a usable
        // path: the server handles this as DOWNLOADED_TO_BROWSER.
        return { ...content, status: 'DOWNLOADED_TO_BROWSER', filename: (dl && dl.filename) || content.expectedFilename || null };
      }
      return content;
    }

    return { ok: false, error: 'UNKNOWN_JOB_TYPE', message: 'Unknown job type: ' + job.type };
  } catch (e) {
    return { ok: false, error: 'BACKGROUND_EXCEPTION', message: String(e && e.message || e) };
  }
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  while (true) {
    try {
      const base = await bridgeBase();
      const ctrl = new AbortController();
      const killer = setTimeout(() => ctrl.abort(), 35000);
      const resp = await fetch(base + '/jobs/next?client=flow-studio-ext', { signal: ctrl.signal });
      clearTimeout(killer);
      if (!resp.ok) { await sleep(3000); continue; }
      const data = await resp.json();
      if (data && data.job) {
        const result = await handleJob(data.job);
        await fetch(base + '/jobs/' + encodeURIComponent(data.job.id) + '/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(result || { ok: false, error: 'EMPTY_RESULT' }),
        }).catch(() => {});
      }
    } catch (_) {
      // Bridge not up yet (or aborted long-poll): wait and retry.
      await sleep(3000);
    }
  }
}

// Keep the worker looping even if it was woken by an alarm instead of a fetch.
chrome.alarms.create('flow-studio-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { pollLoop(); });
pollLoop();

/* ---------------------- messages from popup/content ----------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'getBridgeBase') {
    bridgeBase().then((base) => sendResponse({ base }));
    return true;
  }
  if (msg.type === 'flowstudio:getSelectors') {
    // The content script must not fetch the bridge from page context
    // (CORS / Private-Network-Access) — relay its selectors request here.
    (async () => {
      try {
        const r = await fetch((await bridgeBase()) + '/selectors');
        if (!r.ok) return sendResponse({ ok: false, error: 'HTTP_' + r.status });
        sendResponse({ ok: true, selectors: await r.json() });
      } catch (e) {
        sendResponse({ ok: false, error: 'FETCH_FAILED', message: String(e && e.message || e) });
      }
    })();
    return true;
  }
  if (msg.type === 'flowstudio:getAsset') {
    (async () => {
      try {
        const r = await fetch(msg.url);
        if (!r.ok) return sendResponse({ ok: false, error: 'HTTP_' + r.status });
        sendResponse({ ok: true, asset: await r.json() });
      } catch (e) {
        sendResponse({ ok: false, error: 'FETCH_FAILED', message: String(e && e.message || e) });
      }
    })();
    return true;
  }
  if (msg.type === 'getStatus') {
    (async () => {
      let bridgeOk = false;
      try {
        const r = await fetch((await bridgeBase()) + '/health');
        bridgeOk = r.ok;
      } catch (_) { bridgeOk = false; }
      const tab = await findFlowTab();
      sendResponse({ bridgeOk, flowTabOpen: !!tab, port: await getPort() });
    })();
    return true;
  }
  if (msg.type === 'openFlow') {
    (async () => {
      const tab = await ensureFlowTab(msg.flowBase, true);
      sendResponse({ ok: !!tab });
    })();
    return true;
  }
});
