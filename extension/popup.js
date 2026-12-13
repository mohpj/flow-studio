// Flow Studio popup: shows bridge + Flow tab status, port setting, open-Flow button.

const bridgeDot = document.getElementById('bridgeDot');
const bridgeText = document.getElementById('bridgeText');
const tabDot = document.getElementById('tabDot');
const tabText = document.getElementById('tabText');
const portInput = document.getElementById('port');

function setDot(dotEl, state) {
  dotEl.className = 'dot ' + (state ? 'on' : 'off');
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'getStatus' }, (resp) => {
    if (chrome.runtime.lastError || !resp) {
      setDot(bridgeDot, false);
      bridgeText.textContent = 'وضعیت بریج: نامشخص';
      setDot(tabDot, false);
      tabText.textContent = 'تب گوگل فلو: نامشخص';
      return;
    }
    setDot(bridgeDot, resp.bridgeOk);
    bridgeText.textContent = 'وضعیت بریج: ' + (resp.bridgeOk ? 'وصل است' : 'قطع است');
    setDot(tabDot, resp.flowTabOpen);
    tabText.textContent = 'تب گوگل فلو: ' + (resp.flowTabOpen ? 'باز است' : 'باز نیست');
    if (resp.port) portInput.value = resp.port;
  });
}

document.getElementById('savePort').addEventListener('click', () => {
  const port = Number(portInput.value);
  if (port >= 1024 && port <= 65535) {
    chrome.storage.local.set({ bridgePort: port }, () => setTimeout(refresh, 800));
  }
});

document.getElementById('openFlow').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'openFlow' }, () => window.close());
});

refresh();
