(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  async function init() {
    const local = await chrome.storage.local.get({ sortMode: '' });
    const sync = await chrome.storage.sync.get({ showBadges: true, showTime: false, showColumn: true });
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
    $('clear').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'clearCache' }, (res) => {
        $('msg').textContent = chrome.runtime.lastError ? '消せませんでした' : `${(res && res.removed) || 0} 件消しました`;
      });
    });
  }
  init();
})();
