// Runs in instagram.com's own page context (not the extension's), from the very start of each page.
// It copies the post data Instagram's page loads for itself (API and GraphQL responses) and hands it to
// content.js. That way search pages can be read whatever endpoint Instagram happens to use this week.
(() => {
  if (window.__igpfHook) return;
  window.__igpfHook = true;

  const buffer = [];
  const interesting = (url) => /\/api\/v1\/|\/graphql/.test(url);
  const hasPosts = (text) => text.length < 8e6 && /"(code|shortcode)":"/.test(text);

  function share(url, text) {
    // The dialog often has the full list in its response before it renders the first row.
    // Keep these replies separate from search data and bound to this media ID.
    const media = url.match(/\/api\/v1\/media\/(\d+)\/likers\/?(?:\?|$)/);
    if (media && text.length < 4e6) {
      window.postMessage({ __igpf: "likes", pk: media[1], text }, location.origin);
      return;
    }
    if (!hasPosts(text)) return;
    buffer.push(text);
    if (buffer.length > 200) buffer.shift();
    window.postMessage({ __igpf: "net", url, text }, location.origin);
  }

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await originalFetch.apply(this, args);
    try {
      const url = String(args[0]?.url || args[0]);
      if (interesting(url)) res.clone().text().then((t) => share(url, t)).catch(() => {});
    } catch {}
    return res;
  };

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__igpfUrl = String(url);
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", () => {
      try {
        if (interesting(this.__igpfUrl) && (this.responseType === "" || this.responseType === "text")) share(this.__igpfUrl, this.responseText);
      } catch {}
    });
    return send.apply(this, args);
  };

  // content.js starts later than this script; it asks for anything captured before it was listening.
  window.addEventListener("message", (e) => {
    if (e.source === window && e.data?.__igpf === "replay") {
      for (const text of buffer) window.postMessage({ __igpf: "net", url: "replay", text }, location.origin);
    }
  });
})();
