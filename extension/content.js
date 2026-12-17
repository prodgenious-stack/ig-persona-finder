// Runs inside instagram.com. Two jobs:
//  1. ig-fetch: bulk post discovery through the same internal endpoints instagram.com uses.
//  2. ig-action: visible page interaction (open likes, scroll, read comments and profiles),
//     reading everything from the DOM so you can watch what it does.
if (window.__igPersonaAgent?.runtime !== chrome.runtime) {
  const documentId = crypto.randomUUID();
  const initialUrl = performance.getEntriesByType("navigation")[0]?.name || location.href;

  // Public app id the instagram.com web client sends with its own API calls.
  const WEB_APP_ID = "936619743392459";
  const ACCENT = "#f97316";
  const RESERVED = new Set([
    "explore", "accounts", "p", "reel", "reels", "direct", "stories", "about", "legal", "developer",
    "privacy", "terms", "web", "challenge", "tv", "session", "emails", "api", "static", "graphql",
    "your_activity", "notifications", "lite", "help", "blog", "press", "jobs",
  ]);

  let stopped = false;
  async function sleep(ms) {
    await new Promise(resolve => setTimeout(resolve, ms));
    if (stopped) throw new Error("Instagram activity paused");
  }
  const rand = (a, b) => a + Math.random() * (b - a);
  // On-page pauses (before clicks, between scrolls). Rapid mode shortens them; the dashboard sets it per action.
  let speed = 1;
  const pause = (a, b) => sleep(rand(a, b) * speed);
  const cookie = (name) => (document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`)) || [])[1] || "";
  const meta = (key) =>
    document.querySelector(`meta[property="${key}"]`)?.content || document.querySelector(`meta[name="${key}"]`)?.content || "";

  async function waitFor(fn, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(speed < 1 ? 100 : 250);
    }
    return null;
  }

  function usernameFromHref(href) {
    try {
      const m = new URL(href, location.origin).pathname.match(/^\/(?:_u\/)?([A-Za-z0-9._]{1,30})\/?$/);
      return m && !RESERVED.has(m[1].toLowerCase()) ? m[1] : null;
    } catch {
      return null;
    }
  }

  function parseCount(s) {
    const m = String(s || "").replace(/,/g, "").match(/([\d.]+)\s*([KkMm])?/);
    if (!m) return null;
    let n = parseFloat(m[1]);
    if (/k/i.test(m[2] || "")) n *= 1e3;
    if (/m/i.test(m[2] || "")) n *= 1e6;
    return Math.round(n);
  }

  function pageState() {
    const text = document.body?.innerText || "";
    return {
      url: location.href, documentId, initialUrl,
      loginWall: /^\/(accounts\/login|challenge)/.test(location.pathname),
      blocked: /try again later|please wait a few minutes|we restrict certain activity/i.test(text)
        || (text.length < 1500 && /\b(?:HTTP ERROR 429|429 Too Many Requests)\b/i.test(text)),
      notFound: /sorry, this page isn't available/i.test(text),
    };
  }

  // --- API relay -----------------------------------------------------------

  async function igFetch({ path, params }) {
    const url = new URL(path, location.origin);
    for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
    try {
      const resp = await fetch(url, {
        credentials: "include",
        headers: {
          "X-IG-App-ID": WEB_APP_ID,
          "X-CSRFToken": cookie("csrftoken"),
          "X-Requested-With": "XMLHttpRequest",
        },
      });
      const retryAfter = resp.headers.get("Retry-After");
      if (resp.status === 429) return { status: 429, retryAfter };
      const text = await resp.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: resp.status, url: resp.url, json, retryAfter };
    } catch (e) {
      return { status: 0, error: String(e) };
    }
  }

  // --- visuals -------------------------------------------------------------

  function banner(text) {
    let el = document.getElementById("__igpf_banner");
    if (!el) {
      el = document.createElement("div");
      el.id = "__igpf_banner";
      Object.assign(el.style, {
        position: "fixed", bottom: "18px", left: "50%", transform: "translateX(-50%)", zIndex: 2147483647,
        background: "rgba(24,24,22,.94)", color: "#fff", padding: "9px 16px", borderRadius: "999px",
        font: "13px/1.3 -apple-system, BlinkMacSystemFont, sans-serif", boxShadow: "0 6px 20px rgba(0,0,0,.35)",
        pointerEvents: "none", maxWidth: "80vw", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
        borderLeft: `4px solid ${ACCENT}`,
      });
      document.documentElement.appendChild(el);
    }
    el.textContent = `IG Persona Finder · ${text}`;
  }

  function mark(el, persist = false) {
    if (!el) return;
    el.style.outline = `3px solid ${ACCENT}`;
    el.style.outlineOffset = "-3px";
    if (!persist) setTimeout(() => (el.style.outline = ""), 1500);
  }

  /** Display name shown next to a username link in a list row (likes list), or "" if it can't be isolated. */
  function rowName(a, username) {
    let row = a;
    for (let k = 0; k < 5 && row.parentElement; k++) {
      row = row.parentElement;
      const others = new Set([...row.querySelectorAll("a[href]")].map((x) => usernameFromHref(x.href)).filter(Boolean));
      if (others.size > 1) return ""; // climbed into the whole list
      const lines = row.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
      const name = lines.map((l) => l.replace(username, "").trim())
        .find((l) => l && !/^(Follow|Following|Remove|Requested|Verified|·)$/i.test(l));
      if (name) return name.slice(0, 60);
    }
    return "";
  }

  function findScrollable(root) {
    return [root, ...root.querySelectorAll("div")].find(
      (el) => el.scrollHeight > el.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)
    );
  }

  // --- page actions --------------------------------------------------------

  /** Close Instagram's own pop-ups ("Turn on notifications", "Save your login info") sitting over the page. */
  async function dismissPopups() {
    for (const d of document.querySelectorAll('div[role="dialog"]')) {
      const btn = [...d.querySelectorAll('button, [role="button"]')].find((b) =>
        /^(not now|cancel)$/i.test(b.textContent.trim()) || b.querySelector('svg[aria-label="Close"]'));
      if (btn) {
        btn.click();
        await pause(400, 800);
      }
    }
  }

  const userLinks = (root) => new Set([...root.querySelectorAll("a[href]")].map((a) => usernameFromHref(a.href)).filter(Boolean));

  // A list of account links alone could be recommendations or a share dialog.
  const postCode = path => path.match(/^\/(?:[\w.]+\/)?(?:p|reels?)\/([\w-]+)(?:\/|$)/)?.[1];
  function likesDialog() {
    const dialogs = [...document.querySelectorAll('div[role="dialog"]')];
    return dialogs.find((d) => /(^|\n)\s*Likes\s*(\n|$)/.test(d.innerText.slice(0, 300)));
  }

  /** Things on a post page that open the likes list, most reliable first. */
  function likeTriggers() {
    const scope = document.querySelector("main article, article") || document.querySelector("main") || document.body;
    const ranked = [[], [], [], []];
    const href = scope.querySelector('a[href*="/liked_by/"]');
    if (href && postCode(new URL(href.href).pathname) === postCode(location.pathname)) ranked[0].push(href);
    for (const el of scope.querySelectorAll("a, span, div, button")) {
      const t = el.textContent.trim();
      if (!t || t.length > 40 || el.children.length > 4) continue;
      const rank = /^[\d.,]+\s*[KkMm]?\s+likes?$/i.test(t) ? 1 : /^others$/i.test(t) ? 2 : /^liked by\b/i.test(t) ? 3 : -1;
      if (rank < 0) continue;
      const target = el.closest('a, [role="button"], button') || el;
      if (target.href && postCode(new URL(target.href).pathname) !== postCode(location.pathname)) continue;
      if (!ranked.flat().includes(target)) ranked[rank].push(target);
    }
    return ranked.flat().slice(0, 4);
  }

  // Capture the dialog response for this post only.
  const likeReplies = new Map();
  window.addEventListener("message", e => {
    if (e.source !== window || e.origin !== location.origin || e.data?.__igpf !== "likes" || speed >= 1) return;
    const { pk, text } = e.data;
    if (typeof text !== "string" || text.length >= 4e6 || !/^\d+$/.test(pk)) return;
    for (const obj of parsePayload(text)) {
      if (!Array.isArray(obj?.users) || !obj.users.length) continue;
      const list = likeReplies.get(pk) || [];
      likeReplies.set(pk, list.concat(obj.users).slice(0, 1000));
    }
  });

  async function openLikers({ pk }) {
    const fast = speed < 1;
    await waitFor(() => document.querySelector("article, main section, main"), fast ? 2500 : 10000);
    // Video isn't needed (downloads are also blocked during runs); pausing stops the player retrying.
    document.querySelectorAll("video").forEach((v) => v.pause());
    if (!fast) await pause(800, 1500);
    await dismissPopups();
    await waitFor(() => likeTriggers().length, fast ? 2400 : 6000);
    const triggers = likeTriggers();
    if (!triggers.length) return { opened: false, why: "no like count or 'others' button found on the page" };
    for (const t of fast ? triggers.slice(0, 2) : triggers) {
      t.scrollIntoView({ block: "center", behavior: "instant" });
      mark(t);
      banner("Opening the likes list…");
      if (!fast) await pause(600, 1100);
      t.click();
      if (await waitFor(() => likesDialog() || (fast && likeReplies.has(String(pk))) ||
        /\/liked_by\/?$/.test(location.pathname), fast ? 2000 : 5000)) {
        return { opened: true, via: t.textContent.trim().slice(0, 30) };
      }
      if (/\/liked_by\/?$/.test(location.pathname)) return { opened: true, via: "likes page" };
    }
    return { opened: false, why: `clicked ${triggers.length} like button(s) but no likes list appeared` };
  }

  /** Scroll the open likes list and read usernames + display names. */
  async function collectLikers({ max = 80, exclude = [], pk }) {
    const fast = speed < 1;
    const replies = () => fast ? likeReplies.get(String(pk)) : null;
    const { likerRow } = await import(chrome.runtime.getURL("lib/parse.js"));
    const skip = new Set(exclude.map((u) => u.toLowerCase()));
    const onLikesPage = /\/liked_by\/?$/.test(location.pathname);
    // Never fall back to the post page itself: its links are the author and commenters, not likers.
    const root = likesDialog() || (onLikesPage ? document.querySelector("main") : null)
      || await waitFor(likesDialog, replies() ? 300 : fast ? 1500 : 5000);
    if (!root && !replies()) return { users: [], why: "likes list is not open" };
    if (root) await waitFor(() => replies() || userLinks(root).size, fast ? 2000 : 8000);
    mark(root, true);

    const users = new Map();
    let stale = 0;
    let processed = 0;
    while (users.size < max && stale < (fast ? 2 : 4)) {
      const before = users.size;
      const list = replies() || [];
      while (processed < list.length && users.size < max) {
        const u = likerRow(list[processed++]);
        const key = u?.username.toLowerCase();
        if (key && !skip.has(key) && (!users.has(key) || u.profile)) users.set(key, u);
      }
      if (!root || users.size >= max) break;
      for (const a of root.querySelectorAll("a[href]")) {
        const u = usernameFromHref(a.href);
        if (!u || users.has(u.toLowerCase()) || skip.has(u.toLowerCase())) continue;
        users.set(u.toLowerCase(), { username: u, fullName: rowName(a, u) });
        mark(a);
      }
      if (users.size >= max) break;
      banner(`Reading likers… ${users.size}`);
      const scroller = findScrollable(root) || document.scrollingElement;
      if (fast && !onLikesPage && scroller === document.scrollingElement && stale) break;
      scroller.scrollBy({ top: scroller.clientHeight * 0.8, behavior: "instant" });
      await pause(1100, 1900);
      // The next names load over the network. Move on as soon as they appear, but don't give up before then.
      await waitFor(() => (replies()?.length || 0) > processed ||
        [...userLinks(root)].some((u) => !users.has(u.toLowerCase()) && !skip.has(u.toLowerCase())), 2500);
      stale = users.size === before ? stale + 1 : 0;
    }

    if (root) root.style.outline = "";
    const close = root?.querySelector('svg[aria-label="Close"]')?.closest('button, [role="button"]');
    if (close) close.click();
    else if (!onLikesPage) document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    if (!fast) await pause(500, 900);
    return { users: [...users.values()].slice(0, max), hidden: document.hidden };
  }

  /** Read commenters (username + text) from the post page, loading more a few times. */
  async function collectComments({ rounds = 2, exclude = [] }) {
    const skip = new Set(exclude.map((u) => u.toLowerCase()));
    // Never read profiles from the likes page, suggested posts or page navigation as comments.
    if (/\/liked_by\/?$/.test(location.pathname)) return { comments: [] };
    const scope = document.querySelector("article") || document.querySelector("main");
    if (!scope) return { comments: [] };

    for (let i = 0; i < rounds; i++) {
      const more = scope.querySelector('svg[aria-label="Load more comments"]')?.closest('button, [role="button"]');
      if (more) {
        mark(more);
        banner("Loading more comments…");
        more.click();
      } else {
        const scroller = findScrollable(scope);
        if (!scroller) break;
        banner("Scrolling comments…");
        scroller.scrollBy({ top: scroller.clientHeight, behavior: "instant" });
      }
      await pause(1300, 2200);
    }

    // The post's author (in the post header) wrote the caption, not a comment.
    const author = usernameFromHref(scope.querySelector("header a[href]")?.href || "");
    if (author) skip.add(author.toLowerCase());

    const comments = new Map();
    for (const a of scope.querySelectorAll("a[href]")) {
      const u = usernameFromHref(a.href);
      // Comment authors are rendered as a link whose text is the username.
      if (!u || a.textContent.trim() !== u || a.closest("header") || skip.has(u.toLowerCase()) || comments.has(u)) continue;
      // Climb to this comment's own row: the first ancestor with text besides the username, stopping before
      // a container that holds other people's comments too.
      let row = a;
      let text = "";
      for (let k = 0; k < 6 && row.parentElement; k++) {
        const up = row.parentElement;
        if (userLinks(up).size > 1) break;
        row = up;
        text = row.innerText.replace(u, "").replace(/\b(Reply|See translation|Verified|\d+[wdhm]|\d+ likes?)\b/g, "")
          .replace(/\s+/g, " ").trim();
        if (text) break;
      }
      const comment = a.closest("li, [role='listitem']") || row;
      if (!comment.querySelector("time") && !/\bReply\b/i.test(comment.innerText)) continue;
      if (!text || text.length > 600) continue;
      comments.set(u, { username: u, text: text.slice(0, 300) });
      mark(a);
    }
    banner(`Read ${comments.size} commenters`);
    return { comments: [...comments.values()] };
  }

  /** Business contact fields Instagram embeds in the profile page's data, read only from the block
   *  belonging to this account (the page also carries data about other accounts). */
  function embeddedContact(username) {
    const html = document.documentElement.innerHTML;
    const at = html.indexOf(`"username":"${username}"`);
    if (at < 0) return {};
    const near = html.slice(Math.max(0, at - 8000), at + 8000);
    const grab = (...keys) => {
      for (const k of keys) {
        const m = near.match(new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)*)"`));
        if (m && m[1]) {
          try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
        }
      }
      return "";
    };
    return {
      email: grab("business_email", "public_email"),
      phone: grab("business_phone_number", "public_phone_number", "contact_phone_number"),
    };
  }

  /** Structured profile data some pages embed as JSON-LD (name, bio, follower count). */
  function profileJsonLd() {
    for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = [JSON.parse(el.textContent)].flat();
        const page = data.find((d) => d["@type"] === "ProfilePage" || d.mainEntity);
        const person = page?.mainEntity || page;
        if (!person) continue;
        const stat = [person.interactionStatistic].flat().find((s) => /Follow/i.test(s?.interactionType?.["@type"] || s?.interactionType || ""));
        return { name: person.name || "", bio: person.description || "", followers: stat?.userInteractionCount ?? null };
      } catch {}
    }
    return null;
  }

  /**
   * Profile page, metadata first. Counts and name are in the page's <meta> tags (and sometimes the bio),
   * which arrive with the HTML, so there's no waiting for the posts grid. The header is only read for
   * what the metadata lacks (bio, link), and the page is stopped afterwards so post images never download.
   */
  async function readProfile() {
    await waitFor(() => meta("og:description") || document.querySelector("header") || pageState().notFound, 10000);
    const desc = meta("og:description") || meta("description");
    const ld = profileJsonLd();
    const metaBio = ((meta("description") || desc).match(/on Instagram:\s*"([\s\S]*)"\s*$/) || [])[1] || ld?.bio || "";
    const count = (label, text) => {
      const m = text.match(new RegExp(`([\\d.,]+[KkMm]?)\\s+${label}`, "i"));
      return m ? parseCount(m[1]) : null;
    };

    // Header: bio and link when the metadata doesn't have them. If the metadata already has the bio, take whatever
    // header is rendered right now (for the link) instead of waiting for it; otherwise wait briefly.
    const findHeader = () => document.querySelector("main header") || document.querySelector("header");
    const header = metaBio ? findHeader() : await waitFor(findHeader, speed < 1 ? 1100 : 2000);
    mark(header);
    const headerText = (header?.innerText || "")
      .split("\n").map((l) => l.trim())
      .filter((l) => l && !/^(Follow|Following|Message|Edit profile|Follow Back|Requested|Options|Contact)$/i.test(l))
      .join("\n");
    const link = header?.querySelector('a[href*="l.instagram.com"], a[target="_blank"][href^="http"]');
    let externalUrl = link?.href || null;
    try {
      const u = externalUrl && new URL(externalUrl).searchParams.get("u");
      if (u) externalUrl = u;
    } catch {}

    const profile = {
      fullName: (meta("og:title").match(/^(.*?)\s*\(@/) || [])[1] || ld?.name || "",
      followers: count("followers", desc) ?? ld?.followers ?? count("followers", headerText),
      following: count("following", desc) ?? count("following", headerText),
      postsCount: count("posts", desc) ?? count("posts", headerText),
      // Header text has name, category and bio together; fall back to the metadata bio if the header didn't render.
      biography: (headerText && (!metaBio || headerText.includes(metaBio)) ? headerText : metaBio).slice(0, 700),
      externalUrl,
      isPrivate: /this account is private/i.test(document.body?.innerText || ""),
      isVerified: Boolean(header?.querySelector('svg[aria-label="Verified"]')),
      source: headerText ? "metadata + header" : "metadata",
      contact: embeddedContact(location.pathname.split("/")[1]),
    };
    window.stop(); // everything needed is read; skip downloading the posts grid
    banner(`Read @${location.pathname.split("/")[1]} from page metadata`);
    return profile;
  }

  // --- search pages ---------------------------------------------------------

  // Post data page-hook.js copied from Instagram's own requests on this page (deduplicated).
  const captured = new Set();
  window.addEventListener("message", (e) => {
    if (e.source === window && e.data?.__igpf === "net" && typeof e.data.text === "string") captured.add(e.data.text);
  });
  window.postMessage({ __igpf: "replay" }, location.origin);

  function parsePayload(text) {
    const clean = text.replace(/^for \(;;\);/, "");
    try {
      return [JSON.parse(clean)];
    } catch {
      // Some responses stream several JSON objects, one per line.
      return clean.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    }
  }

  /** On a hashtag or keyword search page: scroll the results grid a few times, then pull full post data
   *  (caption, likes, type, length) out of what the page loaded, plus any data embedded in the HTML. */
  async function collectSearchResults({ scrolls = 3, directCode }) {
    const { findMedia } = await import(chrome.runtime.getURL("lib/parse.js"));
    const links = 'main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/reels/"]';
    await waitFor(() => document.querySelector(directCode ? "article, main h1" : links) || pageState().notFound, 15000);
    // Scroll on its own while the page keeps loading new posts: jump to the bottom (that's what makes Instagram load
    // the next batch), and stop once 3 scrolls in a row bring nothing new, or at a safety limit.
    const grid = new Set();
    if (directCode && postCode(location.pathname) === directCode) grid.add(directCode);
    const limit = Math.max(0, scrolls);
    let dry = 0;
    for (let i = 0; !directCode && i <= limit; i++) {
      const before = grid.size;
      for (const a of document.querySelectorAll(links)) {
        const code = postCode(new URL(a.href).pathname);
        if (code && !grid.has(code)) {
          grid.add(code);
          mark(a, true);
        }
      }
      dry = i > 0 && grid.size === before ? dry + 1 : 0;
      banner(`Scrolling search results… ${grid.size} posts so far`);
      if (dry >= 3 || i >= limit) break;
      const el = document.scrollingElement;
      el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
      await pause(1500, 2500);
    }
    const embedded = [...document.querySelectorAll('script[type="application/json"]')]
      .map((el) => el.textContent).filter((t) => /"(code|shortcode)":"/.test(t));
    const posts = new Map();
    for (const text of [...captured, ...embedded]) {
      for (const obj of parsePayload(text)) for (const post of findMedia(obj)) {
        // Captured responses include preloads and stale searches. Only grid links identify this page's posts.
        if (grid.has(post.code) && !posts.has(post.pk)) posts.set(post.pk, post);
      }
    }
    return { posts: [...posts.values()], gridCount: grid.size, payloads: captured.size + embedded.length };
  }

  const ACTIONS = { openLikers, collectLikers, collectComments, readProfile, collectSearchResults };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "ig-stop") {
      stopped = true;
      banner("Instagram limited requests. Progress saved. Check the dashboard before resuming.");
      sendResponse({ ok: true });
    } else if (msg.type === "ig-ping") {
      // sessionid is HttpOnly; ds_user_id is readable and only set when logged in.
      sendResponse({ ok: true, loggedIn: Boolean(cookie("ds_user_id")), state: pageState() });
    } else if (msg.type === "ig-banner") {
      banner(msg.text);
      sendResponse({ ok: true });
    } else if (msg.type === "ig-fetch") {
      igFetch(msg).then(sendResponse);
      return true;
    } else if (msg.type === "ig-action") {
      if ((msg.documentId && msg.documentId !== documentId) ||
          (msg.args?.expectedCode && msg.args.expectedCode !== postCode(location.pathname))) {
        sendResponse({ ok: false, pageChanged: true, state: pageState() });
        return;
      }
      // The dashboard only sends a fresh action after its shared hold has cleared.
      stopped = false;
      speed = msg.rapid ? 0.35 : 1;
      Promise.resolve()
        .then(() => ACTIONS[msg.action](msg.args || {}))
        .then((result) => sendResponse({ ok: true, result, state: pageState() }))
        .catch((e) => sendResponse({ ok: false, error: String(e), state: pageState() }));
      return true;
    }
  });
  window.__igPersonaAgent = { runtime: chrome.runtime };
}
