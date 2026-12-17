/** Whether a lead passes the run's location rule. Unknown locations pass unless the run excludes them. */
export function locationAllowed(u, c) {
  if (!c?.location || c.locationMode === "prefer") return true;
  if (u.inArea === "no") return false;
  return u.inArea === "yes" || !c.excludeUnknownLocation;
}


/** A good match. An interested comment raises priority, not the score: the bar is the same for everyone. */
export function isMatch(u) {
  return u.fit != null && u.fit >= 6;
}


// Ignore case and presentation only. Periods, underscores and digits identify different accounts.
export function usernameKey(value) {
  const raw = String(value || "").trim().toLowerCase();
  const link = raw.match(/^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/(?:_u\/)?([\w.]{1,30})\/?(?:[?#].*)?$/);
  return link ? link[1] : raw.replace(/^@/, "").replace(/\/$/, "");
}

export function parseUsernames(text) {
  const names = text.split(/[,\n;]+/).map(s => s.trim()).filter(Boolean);
  const keys = names.map(usernameKey);
  if (keys.some(key => !/^[a-z0-9._]{1,30}$/.test(key))) {
    throw new Error("Enter one Instagram username or profile link per line, or separate them with commas.");
  }
  return [...new Set(keys)];
}

export function applyAccountFilters(u, run, known, blocked) {
  const key = usernameKey(u.username);
  const owner = known?.[key];
  if (run.options.skipPreviousLeads !== false && owner && owner < run.id) u.previousLeadRun = owner;
  else delete u.previousLeadRun;
  if (blocked.has(key)) u.usernameExcluded = true;
  else delete u.usernameExcluded;
}

export const isExcluded = (u) => Boolean(u.previousLeadRun || u.usernameExcluded);

// Remember matching leads even when they have no published contact information.
export const isLead = (u, run) => !isExcluded(u) && isMatch(u) && locationAllowed(u, run.criteria);
export const countLeads = (run) => Object.values(run.users).filter((u) =>
  isLead(u, run) && (!run.options.leadsNeedContact || u.phone || u.email)).length;

/** Keep the interaction and its source together, even if a user both liked and commented. */
export function engagementSources(user, run) {
  const sources = [];
  for (const [kind, ids] of [["Like", user.likes], ["Comment", user.comments.map(c => c.postPk)]]) {
    for (const id of new Set(ids)) {
      const code = run.posts[id]?.code;
      if (code) sources.push({ kind, url: `https://www.instagram.com/p/${code}/` });
    }
  }
  return sources;
}
