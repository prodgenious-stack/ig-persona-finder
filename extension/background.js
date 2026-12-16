// Clicking the toolbar icon opens (or focuses) the dashboard tab.
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("dashboard.html");
  // A dashboard showing a run has a ?run= query. Reuse it to avoid duplicate workers.
  const tab = (await chrome.tabs.query({})).find(t => t.url === url || t.url?.startsWith(url + "?"));
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});
