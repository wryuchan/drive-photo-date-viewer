(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  async function init() {
    const local = await chrome.storage.local.get({ sortMode: '' });
    const sync = await chrome.storage.sync.get({ showBadges: true, showTime: false, showColumn: true, imeFix: true });
    const mode = local.sortMode === 'asc' || local.sortMode === 'desc' ? local.sortMode : '';
    for (const r of document.querySelectorAll('input[name="sort"]')) {
      r.checked = r.value === mode;
      r.addEventListener('change', () => { if (r.checked) chrome.storage.local.set({ sortMode: r.value }); });
    }
    $('showBadges').checked = sync.showBadges !== false;
    $('showTime').checked = !!sync.showTime;
    $('showBadges').addEventListener('change', () => chrome.storage.sync.set({ showBadges: $('showBadges').checked }));
    $('showTime').addEventListener('change', () => chrome.storage.sync.set({ showTime: $('showTime').checked }));
    $('showColumn').checked = sync.showColumn !== false;
    $('showColumn').addEventListener('change', () => chrome.storage.sync.set({ showColumn: $('showColumn').checked }));
    $('imeFix').checked = sync.imeFix !== false;
    $('imeFix').addEventListener('change', () => chrome.storage.sync.set({ imeFix: $('imeFix').checked }));
    $('diag').addEventListener('click', async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) { $('diagMsg').textContent = 'タブが見つかりませんでした。'; return; }
      chrome.tabs.sendMessage(tab.id, { type: 'diagnose' }, async (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          $('diagMsg').textContent = 'ドライブのタブで押してください（ドライブのタブを再読み込みしてから、もう一度）。';
          return;
        }
        const text = JSON.stringify(res.info);
        try {
          await navigator.clipboard.writeText(text);
          $('diagMsg').textContent = 'コピーしました。チャットに貼り付けて送ってください。';
        } catch (e) {
          $('diagMsg').textContent = text;
        }
      });
    });
    $('clear').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'clearCache' }, (res) => {
        $('msg').textContent = chrome.runtime.lastError ? '消せませんでした' : `${(res && res.removed) || 0} 件消しました`;
      });
    });
  }
  init();
})();
