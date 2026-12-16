// Instagram client. Uses one Instagram tab in the dashboard's window:
//  - getJson(): bulk discovery through instagram.com's internal endpoints (relayed by content.js)
//  - goto() + action(): visible navigation and on-page interaction
// Every API request and every page visit passes through the rate governor.

import { logRequest, requestsToday } from "./store.js";
import { randomBetween, sleep } from "./timer.js";

const IG = "https://www.instagram.com";
const BLOCK_VIDEO_RULE = 1001;

/** Errors that should pause the run (progress kept) rather than fail it. */
export class IGStop extends Error {}
export class RateLimited extends IGStop {}
export class CheckpointRequired extends IGStop {}
export class BudgetExhausted extends IGStop {}
export class Cancelled extends Error {}

// A hold survives new runs and dashboard reloads. A longer server deadline always wins.
export const HOLD_KEY = "instagramHold";
export const getHold = async () => (await chrome.storage.local.get(HOLD_KEY))[HOLD_KEY];
export function nextHold(previous, retryAfter, now = Date.now()) {
  const active = previous?.until > now;
  const recent = previous?.at > now - 86400e3;
  const strikes = active ? previous.strikes : recent ? Math.min(5, previous.strikes + 1) : 1;
  const raw = String(retryAfter ?? "").trim();
  const deadline = /^\d+$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw);
  const server = Number.isFinite(new Date(deadline).getTime()) ? deadline : 0;
  const local = active ? previous.until : now + 15 * 60000 * 2 ** (strikes - 1);
  return { until: Math.max(local, server), strikes, at: active ? previous.at : now };
}

function holdError(hold) {
  return new RateLimited("Instagram limited requests. Resume manually after " + new Date(hold.until).toLocaleString() + ".");
}

// The preview, run, status and Show button must agree, even with several windows.
export async function instagramTab(preferredUrl, tabId) {
  const tabs = await chrome.tabs.query({ url: IG + "/*" });
  if (tabId != null) return tabs.find(t => t.id === tabId);
  const here = (await chrome.tabs.getCurrent())?.windowId;
  const match = t => samePage(t.url, preferredUrl);
  return tabs.sort((a, b) =>
    match(b) - match(a) || (b.windowId === here) - (a.windowId === here)
    || Number(!!a.discarded) - Number(!!b.discarded)
    || (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

function samePage(actual, expected) {
  if (!actual || !expected) return false;
  const a = new URL(actual), b = new URL(expected);
  return a.origin === b.origin && a.pathname === b.pathname && a.searchParams.toString() === b.searchParams.toString();
}

export class InstagramClient {
  constructor(settings, { isCancelled, log, preferredUrl }) {
    this.preferredUrl = preferredUrl;
    this.s = settings;
    this.isCancelled = isCancelled;
    this.log = log;
    this.count = 0;
    this.last = 0;
    this.tabId = null;
    this.onHeaders = details => {
      if (details.tabId !== this.tabId || details.statusCode !== 429) return;
      const retry = details.responseHeaders?.find(h => h.name.toLowerCase() === "retry-after");
      this.holdRequests(retry?.value);
    };
  }

  // Stop synchronously, even on a native Chrome error page where content.js cannot run.
  holdRequests(retryAfter) {
    this.hold = nextHold(this.hold, retryAfter);
    this.rateError = holdError(this.hold);
    this.holdWrite = chrome.storage.local.set({ [HOLD_KEY]: this.hold });
    if (this.tabId != null) chrome.tabs.sendMessage(this.tabId, { type: "ig-stop" }).catch(() => {});
    return this.rateError;
  }

  checkLimit() {
    if (this.rateError) throw this.rateError;
  }

  async checkSharedHold() {
    this.checkLimit();
    const saved = await getHold();
    this.checkLimit();
    this.hold = saved;
    if (saved?.until > Date.now()) throw holdError(saved);
  }

  /** Sleep in 1s slices so Pause takes effect quickly. */
  async wait(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      this.checkLimit();
      if (this.isCancelled()) throw new Cancelled();
      await sleep(Math.min(1000, end - Date.now()));
    }
  }

  // --- window + session --------------------------------------------------

  /** Find or open the Instagram tab: a tab next to the dashboard in the same window, never a new window. */
  async ensureTab() {
    let tab = await instagramTab(this.preferredUrl);
    const created = !tab;
    if (created) {
      const dashboard = await chrome.tabs.getCurrent();
      // Attach the observer before the first Instagram navigation.
      tab = await chrome.tabs.create({
        url: "about:blank", active: false,
        ...(dashboard ? { windowId: dashboard.windowId, index: dashboard.index + 1 } : {}),
      });
    }
    this.tabId = tab.id;
    this.autoDiscardable = tab.autoDiscardable;
    if (!chrome.webRequest?.onHeadersReceived) throw new IGStop("Reload IG Persona Finder to enable HTTP status monitoring.");
    chrome.webRequest.onHeadersReceived.addListener(this.onHeaders, {
      urls: [IG + "/*"], tabId: tab.id, types: ["main_frame", "xmlhttprequest"],
    }, ["responseHeaders"]);
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
    await this.blockVideo();
    this.checkLimit();
    if (created || tab.discarded) {
      await this.governor();
      await logRequest();
      this.checkLimit();
      if (created) await chrome.tabs.update(tab.id, { url: IG + "/" });
      else await chrome.tabs.reload(tab.id);
    }
    // The content script is ready before the media grid. Don't wait for every asset on startup.
    if (!this.s.rapid) await this.waitForComplete();
    return this.waitForAgent();
  }

  /** While a run is going, stop the Instagram tab downloading videos: they're the heaviest thing on a
   *  post page and nothing here needs them. Images still load so you can follow along. */
  async blockVideo() {
    if (this.videoBlockedTab === this.tabId) return;
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [BLOCK_VIDEO_RULE],
      addRules: [{
        id: BLOCK_VIDEO_RULE,
        priority: 1,
        action: { type: "block" },
        condition: {
          tabIds: [this.tabId],
          urlFilter: ".mp4",
          requestDomains: ["cdninstagram.com", "fbcdn.net"],
          resourceTypes: ["media", "xmlhttprequest", "other"],
        },
      }],
    });
    this.videoBlockedTab = this.tabId;
  }

  /** Undo run-only changes to the tab. */
  async release() {
    if (this.tabId == null) return;
    chrome.webRequest?.onHeadersReceived.removeListener(this.onHeaders);
    await this.holdWrite;
    if (this.autoDiscardable !== false) {
      await chrome.tabs.update(this.tabId, { autoDiscardable: true }).catch(() => {});
    }
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [BLOCK_VIDEO_RULE] }).catch(() => {});
    this.videoBlockedTab = null;
  }

  async waitForComplete(timeoutMs = 30000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      this.checkLimit();
      if (this.isCancelled()) throw new Cancelled();
      if ((await this.currentTab()).status === "complete") return;
      await sleep(300);
    }
  }

  // A ping is safe to repeat. Never repeat work that may already have reached Instagram.
  async waitForAgent({ target, previous, timeoutMs = 15000 } = {}) {
    const started = Date.now();
    let injected = false;
    while (Date.now() - started < timeoutMs) {
      this.checkLimit();
      if (this.isCancelled()) throw new Cancelled();
      let ping;
      try {
        ping = await this.message({ type: "ig-ping" }, 2000);
      } catch {
        // The outgoing document can disappear between tabs.update and the next ping.
      }
      this.checkLimit();
      if (this.isCancelled()) throw new Cancelled();
      if (ping?.state) {
        this.checkState(ping.state);
        if (!target) return ping;
        // The old document can still answer with the same path AND query while unloading.
        if (ping.state.documentId && ping.state.documentId !== previous) {
          if (samePage(ping.state.url, target)) return ping;
          const tab = await this.currentTab();
          if (!tab.pendingUrl && tab.status === "complete" && samePage(tab.url, ping.state.url)) {
            const wanted = new URL(target);
            if (wanted.pathname.startsWith("/explore/search/") &&
                new URL(tab.url).searchParams.get("q") !== wanted.searchParams.get("q")) {
              throw new IGStop("Instagram opened a different search. Open the saved search and press Resume.");
            }
            return ping; // A settled redirect, e.g. a renamed profile.
          }
        }
      } else {
        const tab = await this.currentTab();
        if (!injected && tab.status === "complete" && !tab.pendingUrl && !tab.discarded &&
            tab.url?.startsWith(IG + "/")) {
          injected = true;
          try {
            // Reattach after an extension reload without reloading the user's page.
            const target = { tabId: this.tabId };
            await chrome.scripting.executeScript({ target, world: "MAIN", files: ["page-hook.js"] });
            await chrome.scripting.executeScript({ target, files: ["content.js"] });
          } catch {
            this.checkLimit();
            throw new IGStop("Chrome could not connect to Instagram. Check site access and the Instagram tab, then press Resume.");
          }
        }
      }
      await sleep(this.s.rapid ? 100 : 250);
    }
    this.checkLimit();
    throw new IGStop("Instagram did not finish loading. Check the Instagram tab before resuming. If it shows 429, wait for the limit to clear.");
  }

  async currentTab() {
    const tab = await chrome.tabs.get(this.tabId).catch(() => null);
    this.checkLimit();
    if (!tab) throw new IGStop("The Instagram tab was closed. Open Instagram and press Resume.");
    if (tab.url && ![tab.url, tab.pendingUrl].some(url => url?.startsWith(IG + "/"))) {
      throw new IGStop("The run tab left Instagram. Open Instagram and press Resume.");
    }
    return tab;
  }

  /** Message the Instagram tab, giving up after `ms` so a frozen or stuck tab can't stall the run. */
  message(msg, ms = 120000) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the Instagram tab didn't respond within ${Math.round(ms / 1000)}s`)), ms);
    });
    return Promise.race([chrome.tabs.sendMessage(this.tabId, msg), timeout]).finally(() => clearTimeout(timer));
  }

  async send(msg, allowReconnect = true) {
    this.checkLimit();
    try {
      const reply = await this.message(msg);
      this.checkLimit();
      if (reply == null) throw new Error("The Instagram tab sent no reply.");
      return reply;
    } catch (error) {
      this.checkLimit();
      // This specific Chrome error guarantees that no listener received the action.
      // A closed port, timeout or empty response is ambiguous and must never be replayed.
      if (allowReconnect && msg.type === "ig-action" && this.page?.url &&
          /receiving end does not exist/i.test(error.message)) {
        await this.checkSharedHold();
        const { state, loggedIn } = await this.waitForAgent();
        if (!loggedIn) throw new CheckpointRequired("Log in to Instagram and press Resume.");
        if (!samePage(state.url, this.page.url)) throw new IGStop("Instagram changed pages. Check the tab and press Resume.");
        this.page = state;
        return this.send({ ...msg, documentId: state.documentId }, false);
      }
      throw new IGStop("Instagram stopped responding during " + (msg.action || msg.type) +
        ". Check the Instagram tab and press Resume. The last action was not repeated.");
    }
  }

  async ensureSession() {
    await this.checkSharedHold();
    const { loggedIn, state } = await this.ensureTab();
    this.page = state;
    this.checkState(state);
    if (!loggedIn) {
      throw new CheckpointRequired("Not logged in to Instagram. Log in in the Instagram tab, then press Resume.");
    }
  }

  banner(text) {
    return this.send({ type: "ig-banner", text }).catch(() => {});
  }

  // --- governor ----------------------------------------------------------

  async governor() {
    await this.checkSharedHold();
    // Rapid accelerates processing. Always honor configured Instagram delays and breaks.
    const pace = this.s;
    const requests = await requestsToday();
    this.last = Math.max(this.last, requests.at(-1) || 0);
    if (requests.length >= this.s.dailyBudget) {
      throw new BudgetExhausted(
        `Daily budget of ${this.s.dailyBudget} Instagram actions used. Resume tomorrow, or raise it in Settings at your own risk.`
      );
    }
    this.count++;
    if (pace.breakEvery > 0 && this.count % pace.breakEvery === 0 && pace.breakMax > 0) {
      const pause = randomBetween(pace.breakMin, Math.max(pace.breakMin, pace.breakMax)) * 1000;
      this.log(`Taking a ${Math.round(pause / 1000)}s break`);
      this.banner(`Taking a ${Math.round(pause / 1000)}s break`);
      await this.wait(pause);
    }
    const delay = randomBetween(pace.minDelay, pace.maxDelay) * 1000;
    await this.wait(Math.max(0, delay - (Date.now() - this.last)));
    this.checkLimit();
    if (this.isCancelled()) throw new Cancelled();
    this.last = Date.now();
  }

  // --- API (discovery) ---------------------------------------------------

  async getJson(path, params = {}, retries = 3) {
    for (let attempt = 0; attempt < retries; attempt++) {
      await this.governor();
      await logRequest();
      const r = await this.send({ type: "ig-fetch", path, params });
      const data = r.json || {};

      if (r.status === 429) throw this.holdRequests(r.retryAfter);
      if (r.status === 401 || r.status === 403 || /\/(accounts\/login|challenge)/.test(r.url || "")) {
        throw new CheckpointRequired(`Instagram returned ${r.status} on ${path}. Check the account in the Instagram tab.`);
      }
      if (r.status === 404) return { _notFound: true };
      if (r.status === 0 || r.status >= 500) {
        await this.wait(30000);
        continue;
      }
      if (!r.json) throw new CheckpointRequired(`Non-JSON response on ${path} (probably a login or challenge page).`);
      if (data.require_login || data.checkpoint_url || data.message === "challenge_required") {
        throw new CheckpointRequired(`Instagram asked for a challenge on ${path}: ${data.message || ""}`);
      }
      if (data.status === "fail" && /wait|try again/i.test(data.message || "")) {
        throw this.holdRequests(r.retryAfter);
      }
      return data;
    }
    throw new IGStop(`Instagram did not respond successfully after ${retries} attempts.`);
  }

  // --- visible page interaction ------------------------------------------

  checkState(state) {
    if (state?.loginWall) throw new CheckpointRequired("Instagram is showing a login or challenge page. Resolve it in the Instagram tab, then press Resume.");
    if (state?.blocked) throw this.holdRequests();
  }

  /** Navigate the Instagram tab to `path`. Returns as soon as the new page's HTML is parsed and the agent
   *  answers there, instead of waiting for every image to finish loading. */
  async goto(path, label) {
    const target = IG + path;
    await this.governor();
    const { state: current } = await this.waitForAgent();
    const preferred = this.preferredUrl;
    this.preferredUrl = null;
    // Reuse the first search only if it was loaded directly. A single-page navigation
    // may have stale posts in the buffer. Later discovery rounds still load fresh data.
    let reuse = false;
    if (samePage(preferred, target) && samePage(current.url, target) && samePage(current.initialUrl, target)) {
      const tab = await this.currentTab();
      reuse = !tab.pendingUrl && samePage(tab.url, target);
    }
    await logRequest();
    this.checkLimit();
    if (reuse) {
      this.page = current;
    } else {
      await chrome.tabs.update(this.tabId, { url: target });
      const ping = await this.waitForAgent({ target, previous: current.documentId, timeoutMs: 30000 });
      this.page = ping.state;
    }
    if (label) await this.banner(label);
    return this.page;
  }

  /** Run an on-page action in content.js (openLikers, collectLikers, collectComments, readProfile). */
  async action(name, args = {}) {
    if (this.isCancelled()) throw new Cancelled();
    const r = await this.send({
      type: "ig-action", action: name, args, rapid: Boolean(this.s.rapid), documentId: this.page?.documentId,
    });
    this.checkState(r.state);
    if (r.pageChanged) throw new IGStop("The Instagram page changed. Check the tab, then press Resume.");
    if (!r.ok) throw new Error(`Page action ${name} failed: ${r.error}`);
    return r.result;
  }

  /** Fetch a post image from the CDN as {mimeType, data(base64)}. */
  async image(url) {
    await this.wait(randomBetween(300, 800));
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { mimeType: blob.type || "image/jpeg", data: btoa(bin) };
    } catch {
      return null;
    }
  }
}
