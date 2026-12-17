import { applyAccountFilters, countLeads, isExcluded, isLead, usernameKey } from "./leads.js";

// Persistence in chrome.storage.local. Each run is one object saved after every unit
// of work, so a run can be paused, closed, and resumed without losing anything.

const runKey = (id) => `run:${id}`;

export const DEFAULT_SETTINGS = {
  geminiKey: "",               // overrides config.local.js when set
  // Cheapest models that handle these tasks well (see PRICES in gemini.js).
  model: "gemini-3.1-flash-lite",
  embedModel: "gemini-embedding-001",
  minDelay: 4,                 // seconds between Instagram actions
  maxDelay: 9,
  breakEvery: 25,              // take a longer break every N actions (0 = never)
  breakMin: 45,                // break length range, seconds
  breakMax: 120,
  rapid: false,                // Rapid mode: batch processing with configured Instagram pacing
  dailyBudget: 500,            // max Instagram actions (API calls + page visits) per rolling 24h
};

export const DEFAULT_OPTIONS = {
  discoveryMode: "auto", // "auto": Gemini picks hashtags/phrases; "exact": only the searches you list
  searchScrolls: 4,   // times to scroll each search results page (more scrolls, more posts)
  searchHashtags: 10, // hashtags to pull posts from (API)
  searchKeywords: 5,  // search phrases to pull posts from (API)
  minLikes: 500,      // posts below this are skipped, unless flagged as an ad / paid partnership
  relaxLikes: true,   // when out of posts before the leads target, halve Min likes (down to 100)
  expandSearches: false, // explicit opt-in for exact searches only
  leadGenOnly: false, // require caption evidence and a positive topic judgment
  videoOnly: true,    // skip photos and carousels
  minVideoSeconds: 10, // skip clips shorter than this
  judgeTop: 40,       // posts sent to the Gemini judge
  leadsWanted: 10,    // keep opening posts and visiting profiles until this many leads (0 = until the caps)
  skipPreviousLeads: true, // skip matching accounts found in older runs before visiting/scoring
  leadsNeedContact: false, // true: only count leads that have a phone or email
  topPosts: 40,       // cap when leadsWanted is 0: posts opened in the Instagram tab
  minRelevance: 6,    // minimum judge score 0-10
  maxLikers: 150,     // likers read per post
  maxProfiles: 400,   // cap when leadsWanted is 0: profiles visited per run
};

// Targeting from the "Content to search" / "People to find" form sections.
export const DEFAULT_CRITERIA = {
  seedHashtags: [],   // searched before Gemini's own hashtags
  exactSearches: [],  // "exact" mode: keywords, #hashtags or Instagram search links, opened as they are
  avoid: [],          // posts whose caption mentions these are skipped before ranking
  intentKeywords: [], // commenters whose comment contains one of these become priority leads (empty = comments not read)
  roles: [],          // roles that count as a match
  excludeRoles: [],   // excluded roles require profile evidence
  excludedUsernames: [], // exact Instagram handles, independent of lead history
  location: "",
  locationMode: "only",          // "only": leads clearly outside the location don't count; "prefer": just scored lower
  excludeUnknownLocation: false, // with "only": also drop leads whose location can't be told
  minFollowers: null,
  maxFollowers: null,
  publicOnly: false,
  brief: "",          // condensed targeting brief (e.g. parsed from a PDF), sent with every Gemini check
};

const get = async (key, fallback) => (await chrome.storage.local.get(key))[key] ?? fallback;
const set = (key, value) => chrome.storage.local.set({ [key]: value });

// Earlier defaults, dropped from saved settings so they pick up the cheaper models.
const OLD_DEFAULTS = { model: "gemini-3.8-flash", embedModel: "gemini-embedding-2" };

export async function getSettings() {
  const saved = await get("settings", {});
  for (const [k, v] of Object.entries(OLD_DEFAULTS)) if (saved[k] === v) delete saved[k];
  return { ...DEFAULT_SETTINGS, ...saved };
}

export const saveSettings = (settings) => set("settings", settings);

export const listRuns = () => get("runIndex", []);

export const loadRun = (id) => get(runKey(id), null);

export async function saveRun(run) {
  const [known, runs] = await Promise.all([getKnownLeads(), listRuns()]);
  const changed = rememberLeads(known, run);
  run.leadsFound = countLeads(run);
  const index = runs.filter((r) => r.id !== run.id);
  const leads = Object.values(run.users).filter((u) => u.fit != null).length;
  index.unshift({ id: run.id, query: run.query, createdAt: run.createdAt, status: run.status,
    leads, leadsFound: run.leadsFound, target: run.options.leadsWanted });
  index.sort((a, b) => b.id - a.id);
  await chrome.storage.local.set({ [runKey(run.id)]: run, runIndex: index, ...(changed ? { knownLeads: known } : {}) });
}

export async function deleteRun(id) {
  await getKnownLeads(); // Migrate history before removing the original results.
  await chrome.storage.local.remove(runKey(id));
  await set("runIndex", (await listRuns()).filter((r) => r.id !== id));
}

export async function createRun(query, persona, keywords, options, criteria = {}) {
  const id = (await get("nextRunId", 1));
  await set("nextRunId", id + 1);
  const run = {
    id, query, persona, keywords, options: { ...DEFAULT_OPTIONS, ...options },
    optionsBase: { ...DEFAULT_OPTIONS, ...options }, // what "Find more leads" adds on top of each time
    criteria: { ...DEFAULT_CRITERIA, ...criteria },
    createdAt: new Date().toISOString(),
    status: "new", stage: null, error: null, done: {},
    expansion: null, sourcesDone: {}, posts: {}, users: {}, segments: [], log: [],
  };
  await saveRun(run);
  return run;
}

// Profiles fetched in any run are reused by later runs for 14 days.
export const getProfileCache = () => get("profileCache", {});
export const setProfileCache = (cache) => set("profileCache", cache);

// Rolling 24h log of Instagram request timestamps, shared by all runs.
export async function requestsToday() {
  const cutoff = Date.now() - 86400e3;
  return (await get("requestLog", [])).filter((t) => t > cutoff);
}

export async function logRequest() {
  const log = await requestsToday();
  log.push(Date.now());
  await set("requestLog", log);
  return log.length;
}

// Saved New-run form values: [{ name, values: { fieldName: value } }].
export const getPresets = () => get("presets", []);
export const savePresets = (presets) => set("presets", presets);

// Name of the preset loaded automatically when the New run form opens.
export const getDefaultPreset = () => get("defaultPreset", "");
export const setDefaultPreset = (name) => set("defaultPreset", name);

// Persona-fit scores keyed by "<targeting signature>:<username>", reused by later runs with the same targeting.
const FIT_TTL = 14 * 86400e3;
export async function getFitCache() {
  const cache = await get("fitCache", {});
  const cutoff = Date.now() - FIT_TTL;
  for (const [k, v] of Object.entries(cache)) if (v.at < cutoff) delete cache[k];
  return cache;
}
export const setFitCache = (cache) => set("fitCache", cache);

// Permanent username -> earliest run ID. Separate from expiring profile/score caches
// and preserved when a run is deleted. Bootstrap existing installations once.
function rememberLeads(known, run) {
  let changed = false;
  for (const u of Object.values(run.users || {})) {
    if (!isLead(u, run)) continue;
    const key = usernameKey(u.username);
    if (key && (!Object.hasOwn(known, key) || run.id < known[key])) {
      known[key] = run.id;
      changed = true;
    }
  }
  return changed;
}

export async function getKnownLeads() {
  const known = await get("knownLeads", null);
  if (known && await get("usernameHistoryVersion", 0) === 2) return known;
  // One upgrade pass repairs missing entries without losing handles from deleted runs.
  const migrated = Object.create(null);
  for (const [name, id] of Object.entries(known || {})) {
    const key = usernameKey(name);
    if (key && (!migrated[key] || id < migrated[key])) migrated[key] = id;
  }
  for (const entry of await listRuns()) {
    const run = await loadRun(entry.id);
    if (run) rememberLeads(migrated, run);
  }
  await chrome.storage.local.set({ knownLeads: migrated, usernameHistoryVersion: 2 });
  return migrated;
}

export async function excludePreviousLeads(run) {
  const known = await getKnownLeads();
  const blocked = new Set((run.criteria?.excludedUsernames || []).map(usernameKey));
  for (const u of Object.values(run.users)) applyAccountFilters(u, run, known, blocked);
  run.leadsFound = countLeads(run);
  // Old segment membership must not show duplicates either.
  const excluded = new Set(Object.values(run.users).filter(isExcluded).map((u) => usernameKey(u.username)));
  run.segments = (run.segments || []).map((seg) => ({ ...seg,
    usernames: seg.usernames.filter((name) => !excluded.has(usernameKey(name))),
  })).filter((seg) => seg.usernames.length);
  return known;
}

// Build once per Rapid session from recent saved runs. Look up only posts that qualify again.
export async function recentAudiences(runId) {
  const cutoff = Date.now() - 7 * 86400e3;
  const posts = new Map();
  const runs = (await listRuns()).filter(r => r.id < runId && Date.parse(r.createdAt) > cutoff).slice(0, 20);
  for (const entry of runs) {
    const saved = await loadRun(entry.id);
    if (!saved) continue;
    for (const u of Object.values(saved.users)) {
      for (const pk of u.likes || []) {
        const post = saved.posts[pk];
        if (!post?.selected || !post.code) continue;
        if (!posts.has(post.code)) posts.set(post.code, new Map());
        const rows = posts.get(post.code);
        const key = usernameKey(u.username);
        if (!rows.has(key) && rows.size < 1000) {
          rows.set(key, { username: u.username, fullName: u.fullName, isPrivate: u.privateHint });
        }
      }
    }
  }
  return posts;
}
