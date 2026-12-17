import { estimateCost, Gemini } from "./lib/gemini.js";
import { InstagramClient, instagramTab, getHold, HOLD_KEY } from "./lib/ig.js";
import { isMatch, locationAllowed, overlap, Pipeline, stagesFor } from "./lib/pipeline.js";
import { engagementSources, isExcluded, parseUsernames } from "./lib/leads.js";
import * as store from "./lib/store.js";

const $ = (sel) => document.querySelector(sel);
const STAGE_LABELS = { discover: "Find posts", rank: "Rank relevance", collect: "Find leads", segment: "Segment" };

let settings = await store.getSettings();
let configKey = "";
try {
  ({ GEMINI_API_KEY: configKey = "" } = await import("./config.local.js"));
} catch {}

let active = null;     // { run, pipeline } for the run currently executing
let viewRun = null;    // run object shown in the run view
let renderQueued = false;
let hold = await getHold();
let savingFilters = false;
let holdTimer;

function renderHold() {
  clearTimeout(holdTimer);
  const left = (hold?.until || 0) - Date.now();
  const held = left > 0;
  const notice = $("#ig-hold");
  notice.hidden = !held;
  $("#start-run").disabled = held;
  $("#resume").disabled = held || savingFilters;
  if (!held) return;
  const seconds = Math.ceil(left / 1000);
  const countdown = Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  notice.textContent = "Instagram rate limit · " + countdown + " left. Try Resume after " +
    new Date(hold.until).toLocaleString() + ". No automatic retries. Saved leads are available to export.";
  holdTimer = setTimeout(() => {
    renderHold();
    if (Date.now() >= hold.until) refreshStatus();
  }, Math.min(left, 1000));
}

async function blocked() {
  hold = await getHold();
  renderHold();
  return hold?.until > Date.now();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[HOLD_KEY]) return;
  hold = changes[HOLD_KEY].newValue;
  renderHold();
  refreshStatus();
});
renderHold();

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (n) => (n == null ? "–" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

// --- startup -------------------------------------------------------------

// A run left "running" means the dashboard was closed mid-run.
for (const r of await store.listRuns()) {
  if (r.status === "running") {
    const run = await store.loadRun(r.id);
    run.status = "paused";
    if (run.session && !run.session.ended) delete run.session;
    run.log.push(`[${new Date().toLocaleTimeString()}] Interrupted (dashboard was closed). Press Resume to continue.`);
    await store.saveRun(run);
  }
}

renderRapid();
fillOptionsForm();
const defaultPreset = await store.getDefaultPreset();
if (defaultPreset) await loadPreset(defaultPreset);
else await renderPresets();
await renderRuns();
setInterval(refreshStatus, 15000);

const params = new URLSearchParams(location.search);
if (params.get("run")) await openRun(Number(params.get("run")));
else showNew();

// --- header status -------------------------------------------------------

function runTab() {
  return instagramTab((active?.run || viewRun)?.criteria?.fromOpenPage, active?.pipeline.ig.tabId);
}

async function refreshStatus() {
  const used = (await store.requestsToday()).length;
  const b = $("#budget");
  b.textContent = `Actions today: ${used} / ${settings.dailyBudget}`;
  b.className = `pill ${used >= settings.dailyBudget ? "bad" : used > settings.dailyBudget * 0.8 ? "warn" : ""}`;

  const s = $("#ig-status");
  if (hold?.until > Date.now()) {
    s.textContent = "Instagram: cooling down";
    s.className = "pill warn";
    return;
  }
  const tab = await runTab();
  if (!tab) {
    s.textContent = "Instagram: no tab open (one opens when a run starts)";
    s.className = "pill";
    return;
  }
  try {
    const { loggedIn } = await chrome.tabs.sendMessage(tab.id, { type: "ig-ping" });
    s.textContent = loggedIn ? "Instagram: logged in" : "Instagram: not logged in";
    s.className = `pill ${loggedIn ? "ok" : "bad"}`;
  } catch {
    s.textContent = tab.status === "loading" ? "Instagram: loading…" : "Instagram: disconnected · Resume to reconnect";
    s.className = "pill warn";
  }
}

// --- runs list -----------------------------------------------------------

async function renderRuns() {
  const runs = await store.listRuns();
  $("#runs").innerHTML = runs.length
    ? runs.map((r) => `
      <li data-id="${r.id}" class="${viewRun?.id === r.id ? "active" : ""}">
        <span class="q">${esc(r.query)}</span>
        <span class="meta">#${r.id} · ${esc(r.status)} · ${r.leadsFound == null ? `${r.leads} scored` : `${r.leadsFound}${r.target ? "/" + r.target : ""} leads`}</span>
      </li>`).join("")
    : `<li class="meta">No runs yet</li>`;
}

$("#runs").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-id]");
  if (li) openRun(Number(li.dataset.id));
});

$("#new-run").addEventListener("click", showNew);

// --- new run -------------------------------------------------------------

function showNew() {
  viewRun = null;
  refreshStatus();
  history.replaceState(null, "", location.pathname);
  $("#view-new").hidden = false;
  $("#view-run").hidden = true;
  renderRuns();
}

function fillOptionsForm() {
  const f = $("#run-form");
  for (const [k, v] of Object.entries(store.DEFAULT_OPTIONS)) {
    if (typeof v === "boolean") f.elements[k].checked = v;
    else f.elements[k].value = v;
  }
  updateEstimate();
}

function updateEstimate() {
  const f = $("#run-form").elements;
  const n = (k) => Number(f[k].value) || 0;
  const mode = f.discoveryMode.value || "auto";
  $("#run-form").dataset.mode = mode;
  if (mode === "current") showOpenPage();
  if (n("leadsWanted") > 0) {
    $("#estimate").textContent = `Stops at ${n("leadsWanted")} qualifying leads. Time depends on how many profiles match.`;
    return;
  }
  const searches = mode === "exact" ? f.exactSearches.value.split("\n").filter((x) => x.trim()).length : mode === "current" ? 1 : 0;
  const api = mode !== "auto" ? 0 : f.seedHashtags.value.split(",").filter((x) => x.trim()).length + n("searchHashtags") + n("searchKeywords");
  const visits = searches + n("topPosts") + n("maxProfiles");
  const actions = api + visits;
  const pace = settings;
  const avgDelay = (pace.minDelay + pace.maxDelay) / 2;
  // Page visits also wait for the page to load; posts also spend time scrolling likes and comments.
  const seconds = actions * avgDelay + visits * 4 + n("topPosts") * (n("maxLikers") / 10 * 1.5 + 5)
    + (pace.breakEvery > 0 ? (actions / pace.breakEvery) * (pace.breakMin + pace.breakMax) / 2 : 0);
  $("#estimate").textContent =
    `About ${api} API calls + ${visits} page visits (at most), roughly ${Math.round(seconds / 60)} minutes at current pacing.`;
}

$("#run-form").addEventListener("input", updateEstimate);

/** Search text for judging relevance: a search link's q=, a hashtag page's #tag, a typed search as is; post links give none. */
function topicFromSearch(x) {
  if (!/^https?:\/\//.test(x)) return x;
  const url = new URL(x);
  const tag = url.pathname.match(/^\/explore\/tags\/([^/]+)/);
  return url.searchParams.get("q") || (tag ? `#${decodeURIComponent(tag[1])}` : "");
}

/** The address of the Instagram tab the user is looking at: in this window if there is one, most recently used first. */
async function openInstagramPage() {
  return (await instagramTab())?.url;
}

async function showOpenPage() {
  const url = await openInstagramPage();
  const path = url && new URL(url).pathname;
  $("#open-page").textContent = !url ? "No Instagram tab open. Open the page you want first."
    : path === "/" ? "Your Instagram tab is on the home feed. Open a search, hashtag, profile or post."
    : `Will use: ${decodeURIComponent(url.replace(/^https:\/\/www\./, ""))}`;
}
// Keep the preview current when you switch to the Instagram tab and back.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && $("#run-form").dataset.mode === "current") showOpenPage();
});

// --- presets -------------------------------------------------------------

// A function (not a const) because startup code calls renderPresets() before this line runs.
function builtinPresets() {
  return [{
    // From docs/Strata_Realtor_ICP_v2.pdf, parsed by the PDF reader and then tidied by hand.
    name: "Strata: Realtors (ICP v2)",
    builtin: true,
    values: {
      discoveryMode: "current",
      query: "how realtors get more leads, listings and clients: real estate lead generation and prospecting",
      seedHashtags: "realestateleads, realtorleads, realestateleadgeneration, realestateprospecting, sellerleads, listingappointments",
      avoid: "just listed, just sold, giveaway, motivational quotes, memes, home staging, video editing, drone footage, listing photography",
      intentKeywords: "interested, more info, details, how much, price, dm me, send me, sign me up, need this, how do I",
      minLikes: 200, minVideoSeconds: 10, videoOnly: true, leadGenOnly: true, expandSearches: false,
      persona: "Practicing residential real estate agents (solo agents or small team leads with 1-5 agents) who sell homes for a living, "
        + "of any follower count. Everyday working agents, not real estate influencers, content creators or coaches.",
      roles: "realtor, real estate agent, broker associate, listing agent, team lead",
      excludeRoles: "real estate influencer, content creator, real estate coach, course seller, marketing agency, lead-gen company, "
        + "mortgage lender, loan officer, title and escrow, home inspector, stager, photographer, wholesaler, investor, "
        + "commercial broker, property manager, brand, meme page",
      country: "United States or Canada", location: "",
      keywords: "realtor, real estate, realty, sells homes, real estate agent, broker, listing agent, team lead, Keller Williams, eXp Realty, RE/MAX, Compass, "
        + "Coldwell Banker, Century 21, Berkshire Hathaway, Sotheby's, Douglas Elliman, Redfin, DRE",
      minFollowers: "", maxFollowers: "", publicOnly: false, locationMode: "only", excludeUnknownLocation: false,
      brief: "Posts must teach agents how to get leads, listings or clients (prospecting, scripts, follow-up, seller and buyer leads). "
        + "Score general real estate marketing, branding, filming, editing and showing tips 4 or lower. "
        + "Target practicing residential agents with 2+ years licensed and $3M-$15M+ in annual closed volume (8-30+ deals a year), "
        + "in mid-to-high price US and Canadian markets ($400K+ median). Follower count does not matter: there is no minimum or "
        + "maximum, and smaller personal accounts (a few hundred to a few thousand followers) are preferred, because they belong "
        + "to agents who sell homes rather than content. Score real estate influencers, coaches, course sellers and accounts whose "
        + "main product is content (free trainings, masterclasses, 'I help agents...') as not a match, whatever their size. "
        + "Strong signals: Realtor/REALTOR, broker associate, listing agent or team lead in the name or bio; a brokerage name; "
        + "a licence number (DRE #, Lic #); a city or market; a phone, email or Zillow/Realtor.com link; sales proof like "
        + "'top producer'. Comments asking how to get leads or which CRM to use are buying signals. Skip brand-new agents "
        + "(newly licensed), part-time or semi-retired agents, large teams of 10+ with an in-house ISA, low-price markets under "
        + "$250K median, and vendors (lenders, title, inspectors, stagers, photographers, agencies). The offer: 10 qualified "
        + "listing appointments in 90 days to help agents double or triple GCI without a heavy upfront commitment.",
    },
  }];
}

async function allPresets() {
  return [...builtinPresets(), ...(await store.getPresets())];
}

async function renderPresets(selected = "") {
  const presets = await allPresets();
  const preset = presets.find((p) => p.name === selected);
  const isDefault = selected && selected === (await store.getDefaultPreset());
  $("#preset").innerHTML = `<option value="">Load a preset…</option>` +
    presets.map((p) => `<option ${p.name === selected ? "selected" : ""}>${esc(p.name)}</option>`).join("");
  $("#delete-preset").hidden = !preset || preset.builtin !== false;
  $("#default-preset").hidden = !preset;
  $("#default-preset").textContent = isDefault ? "★ Default" : "☆ Make default";
}

function formValues() {
  const values = {};
  for (const el of $("#run-form").elements) {
    if (!el.name || (el.type === "radio" && !el.checked)) continue;
    values[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }
  return values;
}

/** Clear targeting fields and restore default options, so a preset or brief never mixes with stale values. */
function resetForm() {
  for (const el of $("#run-form").elements) {
    if (!el.name || el.name in store.DEFAULT_OPTIONS) continue;
    if (el.type === "checkbox") el.checked = false;
    else if (el.tagName === "SELECT") el.selectedIndex = 0;
    else el.value = "";
  }
  fillOptionsForm();
}

function applyValues(values) {
  const f = $("#run-form").elements;
  for (const [k, v] of Object.entries(values)) {
    if (!f[k]) continue;
    if (f[k].type === "checkbox") f[k].checked = Boolean(v);
    else f[k].value = v ?? "";
  }
  updateEstimate();
}

async function loadPreset(name) {
  const preset = (await allPresets()).find((p) => p.name === name);
  if (!preset) return renderPresets();
  resetForm();
  applyValues(preset.values);
  renderPresets(name);
}

async function savePreset(name, extra = {}) {
  const presets = (await store.getPresets()).filter((p) => p.name !== name);
  presets.push({ name, builtin: false, values: formValues(), ...extra });
  await store.savePresets(presets);
}

$("#preset").addEventListener("change", (e) => loadPreset(e.target.value));

$("#save-preset").addEventListener("click", async () => {
  const name = prompt("Name this preset:", $("#preset").value || $("#run-form").elements.query.value);
  if (!name?.trim()) return;
  if (builtinPresets().some((p) => p.name === name.trim())) return alert("That name is used by a built-in preset.");
  const existing = (await store.getPresets()).find((p) => p.name === name.trim());
  await savePreset(name.trim(), existing?.source ? { source: existing.source } : {});
  renderPresets(name.trim());
});

$("#default-preset").addEventListener("click", async () => {
  const name = $("#preset").value;
  await store.setDefaultPreset(name === (await store.getDefaultPreset()) ? "" : name);
  renderPresets(name);
});

$("#delete-preset").addEventListener("click", async () => {
  const name = $("#preset").value;
  if (!name || !confirm(`Delete preset "${name}"?`)) return;
  await store.savePresets((await store.getPresets()).filter((p) => p.name !== name));
  if (name === (await store.getDefaultPreset())) await store.setDefaultPreset("");
  renderPresets();
});

// --- PDF brief -----------------------------------------------------------

const str = { type: "string" };
const strList = { type: "array", items: str };
const int = { type: "integer" };
const BRIEF_FIELDS = {
  name: str, query: str, persona: str, seedHashtags: strList, avoid: strList, roles: strList, excludeRoles: strList,
  location: str, keywords: strList, minLikes: int, minFollowers: int, maxFollowers: int, brief: str,
};
const BRIEF_SCHEMA = { type: "object", properties: BRIEF_FIELDS, required: Object.keys(BRIEF_FIELDS) };
const BRIEF_PROMPT = `This PDF is a brief describing who the user wants to find on Instagram (their ideal customer) and what
content those people engage with. Extract settings for a tool that finds popular posts, then reads the people who LIKE
and comment on them: the leads are those likers, not the creators of the posts. Fill only what the document supports;
use "" / [] / 0 when it says nothing.
- name: short name for this brief (max 5 words)
- query: ONE short topic phrase (max 8 words) for the posts their ideal customers watch, e.g. "real estate marketing for agents"
- persona: 1-2 sentences describing the ideal lead
- seedHashtags: up to 6 Instagram hashtags (no '#') where that content gets posted
- avoid: short phrases (1-3 words) that literally appear in captions of posts to skip, e.g. "just listed", "open house", "giveaway".
  They are matched word for word against captions, so no descriptions like "posts about X".
- roles: roles or titles that count as a match
- excludeRoles: who is NOT a match
- location: target geography
- keywords: short words that literally appear in a matching person's Instagram bio: brokerage or company names, titles,
  certifications (e.g. "realtor", "eXp", "Keller Williams"). Not descriptions like "personal website".
- minLikes: minimum likes for posts if stated, else 0
- minFollowers / maxFollowers: ONLY a hard follower limit the document explicitly states. If it says follower count
  doesn't matter, or only prefers smaller/larger accounts, use 0 for both and put that preference in brief.
- brief: a condensed summary (max 250 words) of everything else useful for judging leads and posts: qualifying
  signals, red flags, follower-size preferences, examples, and what the user's offer is. Plain sentences, no markdown.`;

const FIELD_LABELS = {
  query: "topic", persona: "who they are", seedHashtags: "hashtags", avoid: "skip list", roles: "roles",
  excludeRoles: "exclusions", location: "location", keywords: "keywords", minLikes: "min likes",
  minFollowers: "min followers", maxFollowers: "max followers", brief: "detailed brief",
};

function briefStatus(state, text) {
  $(".brief-bar").className = `brief-bar ${state}`;
  $("#brief-status").textContent = text;
}

async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Put the parsed brief into the form. Returns the labels of the fields it filled. */
function applyBrief(r) {
  const values = {};
  for (const k of Object.keys(FIELD_LABELS)) {
    const v = r[k];
    if (Array.isArray(v) ? v.length : typeof v === "number" ? v > 0 : v?.trim()) {
      values[k] = Array.isArray(v) ? v.map((x) => String(x).replace(/^#/, "")).join(", ") : v;
    }
  }
  resetForm();
  applyValues(values);
  return Object.keys(values).map((k) => FIELD_LABELS[k]);
}

$("#upload-brief").addEventListener("click", () => $("#brief-file").click());

$("#brief-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (file.size > 15e6) return briefStatus("bad", "That PDF is over 15 MB. Export a smaller version and try again.");
  let gemini;
  try {
    gemini = new Gemini({ key: settings.geminiKey || configKey, model: settings.model, embedModel: settings.embedModel });
  } catch (err) {
    return briefStatus("bad", err.message);
  }
  briefStatus("busy", `Reading ${file.name}…`);
  $("#upload-brief").disabled = true;
  try {
    const parsed = await gemini.json([{ mimeType: "application/pdf", data: await fileToBase64(file) }, BRIEF_PROMPT], BRIEF_SCHEMA);
    const filled = applyBrief(parsed);
    let name = (parsed.name || file.name.replace(/\.pdf$/i, "")).trim();
    if (builtinPresets().some((p) => p.name === name)) name += " (PDF)";
    // Same name as an earlier upload replaces it, so re-uploading an updated PDF updates the preset.
    await savePreset(name, { source: { fileName: file.name, uploadedAt: new Date().toISOString() } });
    await store.setDefaultPreset(name);
    await renderPresets(name);
    briefStatus("ok", `Read ${file.name} and filled ${filled.length} fields (${filled.join(", ")}). `
      + `Saved as preset "${name}" and set as your default. Review the form below; edit it and click Save as preset to change it later.`);
  } catch (err) {
    briefStatus("bad", `Couldn't read the PDF: ${err.message}`);
  } finally {
    $("#upload-brief").disabled = false;
  }
});

$("#run-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (active) return alert("A run is already in progress. Pause it first.");
  if (await blocked()) return;
  const f = e.target.elements;
  const list = (name) => f[name].value.split(",").map((x) => x.trim()).filter(Boolean);
  const numOrNull = (name) => (f[name].value === "" ? null : Number(f[name].value));
  const options = Object.fromEntries(Object.entries(store.DEFAULT_OPTIONS).map(([k, v]) =>
    [k, typeof v === "boolean" ? f[k].checked : typeof v === "string" ? f[k].value : Number(f[k].value)]));
  if (options.leadsWanted > 0 && !options.maxLikers && !list("intentKeywords").length) {
    return alert("Set Likers to read per post above 0 or enter interested comment phrases so the search can collect accounts.");
  }
  let exactSearches = f.exactSearches.value.split("\n").map((x) => x.trim()).filter(Boolean);
  let fromOpenPage = "";
  if (options.discoveryMode === "current") {
    // Lock the run to the page open in the Instagram tab right now: it becomes the run's only search.
    const url = await openInstagramPage();
    if (!url) return alert("Open the Instagram search, hashtag, profile or post you want in your Instagram tab first.");
    if (new URL(url).pathname === "/") return alert("Your Instagram tab is on the home feed. Open a search, hashtag, profile or post first.");
    fromOpenPage = url;
    exactSearches = [url];
    options.discoveryMode = "exact";
    options.expandSearches = false;
  }
  if (options.discoveryMode === "exact" && !exactSearches.length) return alert("Add at least one search to open, one per line.");
  // Without a topic, the searches themselves are used to judge relevance.
  const query = f.query.value.trim() || exactSearches.map(topicFromSearch).filter(Boolean).join(", ");
  if (!query) return alert("Add a topic.");
  let excludedUsernames;
  try {
    excludedUsernames = parseUsernames(f.excludedUsernames.value);
  } catch (err) {
    return alert(err.message);
  }
  const criteria = {
    excludedUsernames,
    exactSearches,
    fromOpenPage,
    seedHashtags: list("seedHashtags").map((h) => h.replace(/^#/, "")),
    avoid: list("avoid"),
    intentKeywords: list("intentKeywords"),
    roles: list("roles"),
    excludeRoles: list("excludeRoles"),
    // One place description for Gemini and the filter, e.g. "Texas, United States".
    location: [f.location.value.trim(), f.country.value].filter(Boolean).join(", "),
    minFollowers: numOrNull("minFollowers"),
    maxFollowers: numOrNull("maxFollowers"),
    publicOnly: f.publicOnly.checked,
    locationMode: f.locationMode.value,
    excludeUnknownLocation: f.excludeUnknownLocation.checked,
    brief: f.brief.value.trim(),
  };
  // The form keeps its values so the next run can tweak them instead of starting over.
  const run = await store.createRun(query, f.persona.value.trim(), list("keywords"), options, criteria);
  await openRun(run.id);
  startRun(run);
});

// --- run execution -------------------------------------------------------

function startRun(run, segmentOnly = false) {
  let gemini;
  try {
    gemini = new Gemini({ key: settings.geminiKey || configKey, model: settings.model, embedModel: settings.embedModel });
  } catch (e) {
    alert(e.message);
    return;
  }
  const pipeline = new Pipeline(run, null, gemini, queueRender);
  pipeline.ig = new InstagramClient(settings, {
    preferredUrl: run.criteria?.fromOpenPage,
    isCancelled: () => pipeline.cancelled,
    log: m => pipeline.log(m),
  });
  active = { run, pipeline };
  refreshStatus();
  const clock = setInterval(() => {
    if (viewRun === run && !segmentOnly) renderSpeed(run);
  }, 1000);
  viewRun = run;
  queueRender();
  pipeline.start({ segmentOnly }).finally(async () => {
    clearInterval(clock);
    active = null;
    queueRender();
    await renderRuns();
    refreshStatus();
  });
}

$("#pause").addEventListener("click", () => {
  if (active) {
    active.pipeline.cancelled = true;
    active.pipeline.log("Pausing after the current step…");
  }
});

$("#show-ig").addEventListener("click", async () => {
  const tab = await runTab();
  if (!tab) return alert("No Instagram tab yet. One opens when a run starts.");
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
});

$("#resume").addEventListener("click", async () => {
  if (active) return alert("Another run is in progress. Pause it first.");
  if (await blocked()) return;
  const run = await store.loadRun(viewRun.id);
  await store.excludePreviousLeads(run);
  if (run.stage === "segment" && run.done.collect && run.options.leadsWanted > 0 && run.leadsFound >= run.options.leadsWanted) {
    return startRun(run, true);
  }
  if (run.status === "done" && run.done.collect) {
    // Same targeting, more of it: raise the target and both caps by the run's original amounts.
    const base = run.optionsBase || store.DEFAULT_OPTIONS;
    if (!(run.options.leadsWanted > (run.leadsFound || 0))) {
      run.options.leadsWanted = (run.leadsFound || 0) + (base.leadsWanted || store.DEFAULT_OPTIONS.leadsWanted);
    }
    run.options.topPosts += base.topPosts;
    run.options.maxProfiles += base.maxProfiles;
    delete run.done.collect;
    delete run.done.segment;
    run.segments = [];
    for (const u of Object.values(run.users)) u.segment = null;
    run.refills = 0; // allow fresh rounds of looking for more posts
    run.log.push(`[${new Date().toLocaleTimeString()}] Finding more: target ${run.options.leadsWanted} leads.`);
  }
  startRun(run);
});

$("#segment-run").addEventListener("click", () => {
  if (active || !viewRun?.done.collect) return;
  startRun(viewRun, true);
});

$("#delete").addEventListener("click", async () => {
  if (active?.run.id === viewRun.id) return alert("Pause the run before deleting it.");
  if (!confirm(`Delete run #${viewRun.id} "${viewRun.query}"?`)) return;
  await store.deleteRun(viewRun.id);
  showNew();
});

// --- run view ------------------------------------------------------------

async function openRun(id) {
  viewRun = active?.run.id === id ? active.run : await store.loadRun(id);
  if (!viewRun) return showNew();
  refreshStatus();
  await store.excludePreviousLeads(viewRun);
  history.replaceState(null, "", `?run=${id}`);
  $("#view-new").hidden = true;
  $("#view-run").hidden = false;
  $("#segment-filter").value = "";
  $("#name-settings").open = false;
  $("#run-excluded").value = (viewRun.criteria?.excludedUsernames || []).join(", ");
  $("#excluded-status").textContent = "";
  renderRun();
  renderRuns();
}

$("#save-excluded").addEventListener("click", async () => {
  const run = viewRun;
  if (!run || active?.run.id === run.id) return;
  let names;
  try {
    names = parseUsernames($("#run-excluded").value);
  } catch (err) {
    $("#excluded-status").textContent = err.message;
    return;
  }
  run.criteria ||= {};
  run.criteria.excludedUsernames = names;
  await saveAccountFilters(run);
  if (viewRun === run) {
    $("#run-excluded").value = names.join(", ");
    $("#excluded-status").textContent = `Saved ${names.length} usernames.`;
  }
});

$("#run-skip-previous").addEventListener("change", async (e) => {
  if (!viewRun || active?.run.id === viewRun.id) return;
  const run = viewRun;
  run.options.skipPreviousLeads = e.target.checked;
  if (run.optionsBase) run.optionsBase.skipPreviousLeads = e.target.checked;
  await saveAccountFilters(run);
});

async function saveAccountFilters(run) {
  savingFilters = true;
  renderHold();
  try {
    await store.excludePreviousLeads(run);
    delete run.done.segment;
    await store.saveRun(run);
    if (viewRun === run) renderRun();
    await renderRuns();
  } finally {
    savingFilters = false;
    renderHold();
  }
}

function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (viewRun) renderRun();
  });
}

function renderSpeed(run) {
  const s = run.session;
  const el = $("#run-speed");
  if (!s || s.initial == null) {
    el.textContent = "";
    return;
  }
  const elapsed = Math.max(0, Math.floor(((s.ended || Date.now()) - s.started) / 1000));
  const delta = Math.max(0, run.leadsFound - s.initial);
  const time = `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
  const rate = elapsed >= 10 ? ` · ${(delta * 60 / elapsed).toFixed(1)} leads/min` : "";
  el.textContent = `This session · ${delta} new leads in ${time}${rate} · ${s.bundled} profiles from post data · ${s.saved} from cache`;
}

function renderRun() {
  const run = viewRun;
  const running = active?.run.id === run.id;
  $("#run-skip-previous").checked = run.options.skipPreviousLeads !== false;
  $("#run-skip-previous").disabled = running;
  $("#run-excluded").disabled = running;
  $("#save-excluded").disabled = running;
  $("#run-title").textContent = `#${run.id} · ${run.query}`;
  $("#run-persona").textContent = run.persona;
  const c = run.criteria || {};
  $("#run-criteria").textContent = [
    c.roles?.length ? `Roles: ${c.roles.join(", ")}` : "",
    c.excludeRoles?.length ? `Excluded roles after profile review: ${c.excludeRoles.join(", ")}` : "",
    c.location ? `Location: ${c.location} (${c.locationMode === "prefer" ? "preferred" : `only${c.excludeUnknownLocation ? ", unknown dropped" : ""}`})` : "",
    c.minFollowers != null || c.maxFollowers != null ? `Followers: ${c.minFollowers ?? 0}–${c.maxFollowers ?? "any"}` : "",
    run.keywords?.length ? `Keywords: ${run.keywords.join(", ")}` : "",
    run.options.leadGenOnly ? "Lead generation only" : "",
    c.fromOpenPage ? `Only the open page: ${c.fromOpenPage}`
      : run.options.discoveryMode === "exact" ? `Exact searches: ${c.exactSearches.join(" · ")}` : "",
    c.avoid?.length ? `Skipping posts about: ${c.avoid.join(", ")}` : "",
    c.brief ? `Brief: ${c.brief.split(/\s+/).length} words` : "",
  ].filter(Boolean).join(" · ");
  const usage = Object.values(run.usage?.byModel || {});
  const cost = estimateCost(run.usage);
  const target = run.options.leadsWanted;
  const progress = target || run.done.rank || run.stage === "collect"
    ? `Leads: ${run.leadsFound || 0}${target ? ` of ${target}` : ""}${run.options.leadsNeedContact ? " with contact info" : ""}`
      + ` · ${run.profileVisits || 0} profiles visited · ${Object.values(run.posts).filter((p) => p.engagersDone).length} posts opened`
    : "";
  $("#run-progress").textContent = progress;
  renderSpeed(run);
  $("#run-cost").textContent = usage.length
    ? `Gemini: ${usage.reduce((s, m) => s + m.calls, 0)} calls · ${fmt(usage.reduce((s, m) => s + m.input + m.output, 0))} tokens`
      + (cost != null ? ` · ≈ $${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}` : "")
    : "";
  $("#pause").hidden = !running;
  $("#resume").hidden = running;
  $("#resume").textContent = run.status === "new" ? "Start" : run.status === "error" ? "Retry"
    : run.status === "done" ? "Find more leads" : "Resume";

  $("#segment-run").hidden = running || !target || !run.done.collect || run.done.segment === true || run.leadsFound < 3;
  const stages = stagesFor(run);
  if (target && (run.stage === "segment" || run.done.segment)) stages.push("segment");
  $("#stages").innerHTML = stages.map((s) => {
    const cls = run.done[s] ? "done" : run.stage === s && run.status !== "done" ? "active" : "";
    return `<li class="${cls}">${run.done[s] ? "✓ " : ""}${STAGE_LABELS[s]}</li>`;
  }).join("");

  $("#run-error").hidden = !run.error;
  $("#run-error").textContent = run.error || "";

  const log = $("#log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
  log.textContent = run.log.join("\n");
  if (atBottom) log.scrollTop = log.scrollHeight;

  renderSegments(run);
  renderLeads(run);
  renderPosts(run);
}

function renderSegments(run) {
  $("#segments-card").hidden = !run.segments.length;
  $("#segments").innerHTML = run.segments.map((s) => `
    <div class="segment" data-name="${esc(s.name)}">
      <strong>${esc(s.name)}</strong> <span class="count">${s.usernames.length}</span>
      <p>${esc(s.description)}</p>
    </div>`).join("");
  const sel = $("#segment-filter");
  const current = sel.value;
  sel.innerHTML = `<option value="">All segments</option>` +
    run.segments.map((s) => `<option ${s.name === current ? "selected" : ""}>${esc(s.name)}</option>`).join("");
}

$("#segments").addEventListener("click", (e) => {
  const card = e.target.closest(".segment");
  if (!card) return;
  $("#segment-filter").value = card.dataset.name;
  renderLeads(viewRun);
});
$("#segment-filter").addEventListener("change", () => renderLeads(viewRun));
$("#matches-only").addEventListener("change", () => renderLeads(viewRun));
$("#in-area-only").addEventListener("change", () => renderLeads(viewRun));

function leadRows(run) {
  const seg = $("#segment-filter").value;
  const matchesOnly = $("#matches-only").checked;
  const inAreaOnly = $("#in-area-only").checked;
  return Object.values(run.users)
    .filter((u) => !isExcluded(u) && u.fit != null && (!matchesOnly || isMatch(u)) && (!seg || u.segment === seg)
      && (!inAreaOnly || locationAllowed(u, run.criteria)))
    .sort((a, b) => b.score - a.score);
}

function renderLeads(run) {
  $("#in-area-wrap").hidden = !run.criteria?.location || run.criteria.locationMode === "prefer";
  const rows = leadRows(run);
  const total = Object.keys(run.users).length;
  const excluded = Object.values(run.users).filter(isExcluded).length;
  $("#lead-count").textContent = `${rows.length} shown · ${total} engagers collected${excluded ? ` · ${excluded} exact usernames skipped` : ""}`;
  $("#leads tbody").innerHTML = rows.slice(0, 500).map((u) => `
    <tr>
      <td><a href="https://www.instagram.com/${esc(u.username)}/" target="_blank">@${esc(u.username)}</a>
        <div class="sub">${esc(u.profile?.fullName || u.fullName)}${u.profile?.isPrivate ? " · private" : ""}</div></td>
      <td class="num score">${u.score?.toFixed(1)}</td>
      <td class="num">${u.fit}</td>
      <td class="num">${overlap(u)}
        ${engagementSources(u, run).map(s => `<div class="sub"><a href="${esc(s.url)}" target="_blank" rel="noopener">${s.kind}</a></div>`).join("")}</td>
      <td class="num">${fmt(u.profile?.followers)}</td>
      <td>${esc(u.location || "")}${run.criteria?.location && u.inArea === "no" ? ' <span class="tag-out">outside area</span>'
        : run.criteria?.location && u.inArea !== "yes" ? ' <span class="sub">location unknown</span>' : ""}</td>
      <td>${u.phone ? `${esc(u.phone)}${u.tz ? ` <span class="sub">${u.tz}</span>` : ""}` : ""}${u.email ? `<div class="sub">${esc(u.email)}</div>` : ""}</td>
      <td>${esc(u.segment || "")}</td>
      <td>${esc((u.keywordHits || []).join(", "))}</td>
      <td>${esc(u.tags)}</td>
      <td class="why">${u.intent ? `<div class="interest">💬 Matched comment “${esc(u.intentText || u.intent)}”</div>` : ""}${esc(u.reason)}</td>
    </tr>`).join("") || `<tr><td colspan="11" class="muted">No scored leads yet.</td></tr>`;
}

function renderPosts(run) {
  const posts = Object.values(run.posts).sort((a, b) =>
    Boolean(a.filtered) - Boolean(b.filtered) || (b.relevance ?? -1) - (a.relevance ?? -1) || (b.embed ?? 0) - (a.embed ?? 0));
  const passed = posts.filter((p) => p.filtered === null).length;
  $("#post-count").textContent = `${posts.length} found · ${passed} passed filters · ${posts.filter((p) => p.selected).length} picked`;
  $("#posts tbody").innerHTML = posts.slice(0, 200).map((p) => `
    <tr>
      <td><a href="https://www.instagram.com/p/${esc(p.code)}/" target="_blank">${esc(p.code)}</a>
        <div class="sub">@${esc(p.author)}</div></td>
      <td class="num">${p.relevance ?? "–"}</td>
      <td>${p.bad ? `<span class="tag-out">Bad post</span>` : p.selected ? "✓" : ""}</td>
      <td>${esc(postType(p))}</td>
      <td class="num">${fmt(p.likeCount)}</td>
      <td class="num">${fmt(p.views)}</td>
      <td>${esc(p.sources.join(", "))}</td>
      <td class="why">${p.filtered ? `Skipped: ${esc(p.filtered)}` : esc(p.reason || (p.caption || "").slice(0, 140))}
        ${p.leadGenEvidence ? `<div class="sub">“${esc(p.leadGenEvidence)}”</div>` : ""}</td>
    </tr>`).join("") || `<tr><td colspan="8" class="muted">No posts yet.</td></tr>`;
}

function postType(p) {
  const kind = p.productType === "clips" ? "Reel" : p.isVideo ? "Video" : p.productType === "carousel" ? "Carousel" : "Photo";
  return [kind, p.videoSeconds != null ? `${p.videoSeconds}s` : "", p.isAd ? "· Ad" : ""].filter(Boolean).join(" ");
}

// --- export --------------------------------------------------------------

function downloadCsv(name, header, rows) {
  const cell = (v) => {
    const s = String(v ?? "").replace(/\r?\n/g, " ");
    return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [header, ...rows].map((r) => r.map(cell).join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

$("#export-leads").addEventListener("click", () => {
  const rows = leadRows(viewRun).map((u) => [
    u.username, `https://www.instagram.com/${u.username}/`, u.profile?.fullName || u.fullName, u.phone, u.tz, u.email,
    u.contactSource, u.location, u.inArea, u.score, u.fit, overlap(u),
    u.intent ? 1 : 0, u.segment, (u.keywordHits || []).join("; "), u.tags, u.reason,
    u.profile?.followers, u.profile?.following, u.profile?.postsCount, u.profile?.isPrivate ? 1 : 0,
    u.profile?.externalUrl, u.profile?.biography, u.comments.map((c) => c.text).join(" | "),
    engagementSources(u, viewRun).map(s => s.kind + " " + s.url).join(" | "),
  ]);
  downloadCsv(`run${viewRun.id}_leads.csv`,
    ["username", "url", "full_name", "phone", "time_zone", "email", "contact_source", "location", "in_target_area", "score", "fit", "posts_engaged", "interested", "segment", "keyword_matches", "tags",
     "reason", "followers", "following", "posts", "is_private", "external_url", "profile_text", "comments", "engagement_sources"], rows);
});

// One line per lead with a phone, in the "Name - (954) 615-7935 EST" format.
$("#export-calls").addEventListener("click", () => {
  const lines = leadRows(viewRun).filter((u) => u.phone)
    .map((u) => `${u.profile?.fullName || u.fullName || `@${u.username}`} - ${u.phone}${u.tz ? ` ${u.tz}` : ""}`);
  if (!lines.length) return alert("None of the leads shown have a published phone number yet.");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/plain" }));
  a.download = `run${viewRun.id}_call_list.txt`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$("#export-posts").addEventListener("click", () => {
  const rows = Object.values(viewRun.posts)
    .sort((a, b) => (b.relevance ?? -1) - (a.relevance ?? -1))
    .map((p) => [`https://www.instagram.com/p/${p.code}/`, p.author, postType(p), p.videoSeconds, p.isAd ? 1 : 0, p.relevance,
      p.embed?.toFixed(3), p.selected ? 1 : 0, p.likeCount, p.views, p.commentCount, p.sources.join(" "), p.filtered || "",
      p.reason, p.caption, p.leadGenEvidence]);
  downloadCsv(`run${viewRun.id}_posts.csv`,
    ["url", "author", "type", "video_seconds", "is_ad", "relevance", "text_similarity", "picked", "likes", "views", "comments",
     "sources", "skipped_because", "reason", "caption", "lead_gen_evidence"], rows);
});

// --- settings ------------------------------------------------------------

function renderRapid() {
  $("#rapid").textContent = settings.rapid ? "⚡ Rapid: on" : "⚡ Rapid: off";
  $("#rapid").classList.toggle("on", Boolean(settings.rapid));
}

// Updates the shared settings object in place, so a run in progress speeds up or slows down immediately.
$("#rapid").addEventListener("click", async () => {
  settings.rapid = !settings.rapid;
  await store.saveSettings(settings);
  renderRapid();
  updateEstimate();
  active?.pipeline.log(settings.rapid ? "Rapid mode on. Checking post data and cached profiles first, then scoring in parallel." : "Rapid processing off.");
});

$("#open-settings").addEventListener("click", () => {
  const f = $("#settings-form").elements;
  for (const k of Object.keys(store.DEFAULT_SETTINGS)) if (f[k]) f[k].value = settings[k];
  f.geminiKey.placeholder = configKey ? "Using key from config.local.js" : "Paste your Gemini API key";
  $("#key-source").textContent = configKey
    ? "Loaded from config.local.js. Enter a key here only to override it."
    : "No config.local.js found. Run scripts/sync-key.sh or paste a key.";
  $("#settings").showModal();
});

$("#settings").addEventListener("close", async () => {
  if ($("#settings").returnValue !== "save") return;
  const f = $("#settings-form").elements;
  const next = { ...settings };
  for (const [k, def] of Object.entries(store.DEFAULT_SETTINGS)) {
    if (!f[k]) continue; // set elsewhere (Rapid mode has its own toggle)
    next[k] = typeof def === "number"
      ? (f[k].value === "" || Number.isNaN(Number(f[k].value)) ? def : Number(f[k].value))
      : f[k].value.trim() || (k === "geminiKey" ? "" : def);
  }
  if (next.maxDelay < next.minDelay) next.maxDelay = next.minDelay;
  if (next.breakMax < next.breakMin) next.breakMax = next.breakMin;
  // Update in place: a running run's Instagram client holds this same object, so new pacing applies immediately.
  Object.assign(settings, next);
  await store.saveSettings(settings);
  updateEstimate();
  refreshStatus();
});
