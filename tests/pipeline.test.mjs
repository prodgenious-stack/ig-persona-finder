import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';

globalThis.Worker = class { postMessage() {} };
const storage = {};
beforeEach(() => { for (const key of Object.keys(storage)) delete storage[key]; });
globalThis.chrome = { storage: { local: {
  async get(key) { return { [key]: storage[key] }; },
  async remove(key) { delete storage[key]; },
  async set(value) { Object.assign(storage, structuredClone(value)); },
} } };
const { Pipeline } = await import('../extension/lib/pipeline.js');
const { IGStop, Cancelled } = await import('../extension/lib/ig.js');

function setup(options = {}) {
  const run = { id: 1, options: { leadsWanted: 3, maxProfiles: 1, topPosts: 1, ...options },
    criteria: {}, posts: {}, users: {}, log: [], done: { discover: true, rank: true }, profileVisits: 0 };
  const pipeline = new Pipeline(run, { ensureSession: async () => {}, banner() {} }, {}, () => {});
  pipeline.score = async () => {};
  pipeline.segment = async () => {};
  pipeline.visitProfiles = async (batch) => {
    for (const u of batch) Object.assign(u, { profileFetched: true, scoreTried: true, fit: 8 });
    run.profileVisits += batch.length;
  };
  pipeline.readPost = async (p) => {
    p.engagersDone = true;
    pipeline.addEngager(p.pk, `user${p.pk}`, 'like');
  };
  return { run, pipeline };
}
function addPost(run, n) {
  run.posts[n] = { pk: n, selected: true, relevance: 8 };
}

test('target continues beyond both caps and stops at target', async () => {
  const { run, pipeline } = setup();
  for (let i = 1; i <= 5; i++) addPost(run, i);
  await pipeline.start();
  assert.equal(run.status, 'done');
  assert.equal(run.leadsFound, 3);
  assert.equal(run.profileVisits, 3);
  assert.equal(Object.values(run.posts).filter(p => p.engagersDone).length, 3);
});
test('zero target still respects profile cap', async () => {
  const { run, pipeline } = setup({ leadsWanted: 0 });
  addPost(run, 1); addPost(run, 2);
  await pipeline.collect();
  assert.equal(run.profileVisits, 1);
});
test('productive refills continue beyond old lifetime limit', async () => {
  const { run, pipeline } = setup({ leadsWanted: 15 });
  run.refills = 10;
  pipeline.rank = async () => {};
  pipeline.refillStep = async () => { addPost(run, run.refills); return true; };
  await pipeline.start();
  assert.equal(run.status, 'done');
  assert.equal(run.leadsFound, 15);
  assert.equal(run.refills, 25);
});
test('exhausted searches pause without completing collection', async () => {
  const { run, pipeline } = setup();
  pipeline.refillStep = async () => false;
  await pipeline.start();
  assert.equal(run.status, 'paused');
  assert.equal(run.done.collect, undefined);
  assert.equal(run.done.segment, undefined);
});
test('old completed runs below target resume collection', async () => {
  const { run, pipeline } = setup({ leadsWanted: 1 });
  run.done.collect = run.done.segment = true;
  addPost(run, 1);
  await pipeline.start();
  assert.equal(run.leadsFound, 1);
  assert.equal(run.status, 'done');
});
test('consecutive dry refills stop retrying; API errors propagate', async () => {
  const { run, pipeline } = setup();
  pipeline.refillStep = async () => true;
  pipeline.rank = async () => {};
  assert.equal(await pipeline.findMorePosts(), false);
  assert.equal(run.refills, 10);
  pipeline.rank = async () => { throw new Error('Gemini unavailable'); };
  await assert.rejects(pipeline.findMorePosts(), /Gemini unavailable/);
});
test('budget stops and user cancellation keep progress paused', async () => {
  for (const error of [new IGStop('Daily budget'), new Cancelled()]) {
    const { run, pipeline } = setup();
    addPost(run, 1);
    pipeline.readPost = async () => { throw error; };
    await pipeline.start();
    assert.equal(run.status, 'paused');
    assert.equal(run.done.collect, undefined);
  }
});
test('related searches continue after four expansions', async () => {
  const { run, pipeline } = setup();
  run.refill = { deeper: 0, deeperDone: true, expanded: 4 };
  pipeline.gemini.json = async () => ({ hashtags: ['realtors'], keywords: ['agent tips'] });
  let searched = false;
  pipeline.searchExpansion = async () => { searched = true; };
  assert.equal(await pipeline.refillStep(), true);
  assert.equal(run.refill.expanded, 5);
  assert.equal(searched, true);
});
test('exact search restriction is preserved', async () => {
  const { run, pipeline } = setup({ discoveryMode: 'exact', expandSearches: false });
  run.criteria.exactSearches = ['https://www.instagram.com/p/ABC/'];
  assert.equal(await pipeline.refillStep(), false);
});
test('unjudged posts are ranked before looking for more', async () => {
  const { run, pipeline } = setup();
  run.posts[1] = { pk: 1, relevance: null };
  pipeline.rank = async () => Object.assign(run.posts[1], { relevance: 8, selected: true });
  pipeline.refillStep = async () => { throw new Error('Should use existing posts first'); };
  assert.equal(await pipeline.findMorePosts(), true);
});

const store = await import('../extension/lib/store.js');
test('migration excludes previous leads case-insensitively but preserves same-run leads', async () => {
  storage.runIndex = [{ id: 1 }, { id: 2 }];
  storage['run:1'] = { id: 1, users: {
    old: { username: '@OldLead', fit: 8 },
    rejected: { username: 'rejected', fit: 2 },
    outside: { username: 'outside', fit: 8, inArea: 'no' },
  }, criteria: { location: 'USA', locationMode: 'only' } };
  const { run, pipeline } = setup({ leadsWanted: 1 });
  run.id = 2;
  run.users.old = { username: 'OLDLEAD', fit: 9, profileFetched: true, scoreTried: true };
  run.users.fresh = { username: 'fresh', fit: 8, profileFetched: true, scoreTried: true };
  storage['run:2'] = structuredClone(run);
  pipeline.knownLeads = await store.excludePreviousLeads(run);
  assert.equal(run.users.old.previousLeadRun, 1);
  assert.equal(run.users.fresh.previousLeadRun, undefined);
  assert.equal(pipeline.leadCount(), 1);
  assert.equal(pipeline.knownLeads.rejected, undefined);
  assert.equal(pipeline.knownLeads.outside, undefined);
});
test('known leads are skipped before profile visits, including interested commenters', async () => {
  const { run, pipeline } = setup();
  run.id = 2;
  pipeline.knownLeads = { oldlead: 1 };
  addPost(run, 1);
  pipeline.addEngager(1, 'OldLead', 'like');
  pipeline.addEngager(1, 'OldLead', 'comment', 'interested');
  run.users.oldlead.intent = 'interested';
  pipeline.addEngager(1, 'newlead', 'like');
  const batch = await pipeline.nextProfiles({ oldlead: { profile: { biography: 'cached lead' }, fetchedAt: Date.now() } });
  assert.deepEqual(batch.map(u => u.username), ['newlead']);
  assert.equal(run.users.oldlead.profileFetched, false);
});
test('history survives deleting a run and does not depend on contact info', async () => {
  const { run } = setup();
  run.users.old = { username: 'old', fit: 8 };
  await store.saveRun(run);
  await store.deleteRun(run.id);
  assert.equal((await store.getKnownLeads()).old, 1);
  const next = setup().run;
  next.id = 2;
  next.users.old = { username: 'old', fit: 8 };
  await store.excludePreviousLeads(next);
  assert.equal(next.leadsFound, 0);
});
test('duplicate removal causes an incomplete completed run to collect replacements', async () => {
  storage.knownLeads = { old: 1 };
  const { run, pipeline } = setup({ leadsWanted: 1 });
  run.id = 2;
  run.done.collect = run.done.segment = true;
  run.users.old = { username: 'old', fit: 8, profileFetched: true, scoreTried: true, likes: [], comments: [] };
  addPost(run, 1);
  await pipeline.start();
  assert.equal(run.status, 'done');
  assert.equal(run.users.old.previousLeadRun, 1);
  assert.equal(run.profileVisits, 1);
  assert.equal(run.leadsFound, 1);
});


test('skip previous leads can be disabled and enabled on an existing run', async () => {
  storage.knownLeads = { oldlead: 1 };
  const { run, pipeline } = setup({ skipPreviousLeads: false });
  run.id = 2;
  run.users.oldlead = { username: 'OldLead', fit: 8, previousLeadRun: 1, likes: [], comments: [] };
  pipeline.knownLeads = await store.excludePreviousLeads(run);
  assert.equal(run.users.oldlead.previousLeadRun, undefined);
  assert.equal(run.leadsFound, 1);
  pipeline.addEngager(1, 'OldLead', 'like');
  assert.equal(run.users.oldlead.previousLeadRun, undefined);
  run.options.skipPreviousLeads = true;
  await store.excludePreviousLeads(run);
  assert.equal(run.users.oldlead.previousLeadRun, 1);
  assert.equal(run.leadsFound, 0);
});

// Run real discovery, selection, profile scoring, persistence and stop logic.
// Only the two external services are simulated.
const media = (n) => ({
  pk: String(n), code: 'post' + n, like_count: 800, media_type: 2,
  caption: 'Practical lead generation tips for real estate agents',
});
async function scenario(target, options = {}, criteria = {}) {
  const run = await store.createRun('agent tips', 'realtor', [], {
    leadsWanted: target, leadsNeedContact: false, searchHashtags: 0, searchKeywords: 0,
    ...options,
  }, { seedHashtags: ['first', 'second'], ...criteria });
  const calls = { sessions: 0, sources: [], pages: [], posts: [], profiles: [], ranks: [], scores: [], screens: [], segments: 0 };
  const ig = {
    async ensureSession() { calls.sessions++; },
    banner() {},
    async getJson(path, params) {
      assert.ok(params?.tag_name);
      calls.sources.push(params.tag_name);
      return { items: Array.from({ length: 35 }, (_, i) => media(i + 1)) };
    },
    async goto(path) {
      if (path.startsWith('/p/')) calls.posts.push(path);
      else if (path.startsWith('/explore/')) calls.pages.push(path);
      else calls.profiles.push(path);
      return {};
    },
    async action(name, args) {
      if (name === 'openLikers') return { opened: true };
      if (name === 'collectLikers') return { users: Array.from({ length: args.max }, (_, i) =>
        ({ username: 'agent' + (i + 1) })) };
      if (name === 'readProfile') return { biography: 'Realtor in Seattle', followers: 510 };
      if (name === 'collectSearchResults') return { posts: [{ pk: '1', code: 'one', likeCount: 600, isVideo: true }] };
      throw Error('Unexpected action ' + name);
    },
  };
  const gemini = {
    async json(prompt, schema) {
      if (schema.properties.segments) {
        calls.segments++;
        return { segments: [] };
      }
      if (schema.properties.skip) {
        calls.screens.push(prompt);
        return { skip: [] };
      }
      if (Array.isArray(prompt)) {
        const posts = prompt.slice(1);
        calls.ranks.push(posts.length);
        return { items: posts.map((_, i) => ({ post: i + 1, score: 9, reason: 'relevant' })) };
      }
      const names = Array.from(prompt.matchAll(/^@([\w.]+) \|/gm), m => m[1]);
      calls.scores.push(names);
      return { items: names.map(username => ({ username, fit: 8, tags: [], reason: 'match', inArea: 'yes' })) };
    },
  };
  const pipeline = new Pipeline(run, ig, gemini, () => {});
  return { pipeline, run, calls, ig, gemini };
}

test('100 leads from one post: no second source, judge batch, prescreen, or surplus visits', async () => {
  const { run, calls, pipeline } = await scenario(100, { maxLikers: 300 });
  await pipeline.start();
  assert.equal(run.status, 'done');
  assert.deepEqual(calls.sources, ['first']);
  assert.deepEqual(calls.ranks, [10]);
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.profiles.length, 100);
  assert.equal(calls.screens.length, 0);
  assert.deepEqual(calls.scores.map(b => b.length), [7, 15, 15, 15, 15, 15, 15, 3]); // a sample, then full batches
  assert.equal(calls.segments, 0);
  assert.equal((await store.loadRun(run.id)).leadsFound, 100);
  assert.equal((await store.listRuns())[0].leadsFound, 100);
  assert.equal(calls.sessions, 1);
});

test('exact mode starts with the first productive search and keeps deferred sources on resume', async () => {
  const { run, calls, pipeline, ig, gemini } = await scenario(2,
    { discoveryMode: 'exact', expandSearches: false, maxLikers: 10 }, { exactSearches: ['first', 'second'] });
  await pipeline.start();
  assert.equal(run.leadsFound, 2);
  assert.equal(calls.pages.length, 1);
  assert.equal(calls.profiles.length, 2);
  const saved = await store.loadRun(run.id);
  saved.options.leadsWanted = 5;
  await new Pipeline(saved, ig, gemini, () => {}).start();
  assert.equal(saved.leadsFound, 5);
  assert.equal(calls.profiles.length, 5);
  assert.equal(calls.pages.length, 1);
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.ranks.length, 1);
});

test('direct post links take priority over searches and need no judge call', async () => {
  const { run, calls, pipeline } = await scenario(1, { discoveryMode: 'exact' },
    { exactSearches: ['first', 'https://www.instagram.com/reel/ABC/'] });
  await pipeline.start();
  assert.equal(run.leadsFound, 1);
  assert.deepEqual(calls.posts, ['/p/ABC/']);
  assert.equal(calls.ranks.length + calls.pages.length, 0);
});

test('no qualifying posts in first judge batch: keep judging until one qualifies', async () => {
  const { run, calls, pipeline, gemini } = await scenario(1);
  const reply = gemini.json;
  gemini.json = async (...args) => {
    const result = await reply(...args);
    if (Array.isArray(args[0]) && calls.ranks.length === 1) result.items.forEach(p => { p.score = 1; });
    return result;
  };
  await pipeline.start();
  assert.equal(run.leadsFound, 1);
  assert.deepEqual(calls.ranks, [10, 10]);
  assert.deepEqual(calls.sources, ['first']);
  assert.deepEqual(calls.posts, ['/p/post11/']);
});

test('resume at 99 uses saved scoring before visiting anyone else, even without a session', async () => {
  const { run, calls, pipeline } = await scenario(100);
  for (let i = 0; i < 104; i++) {
    pipeline.addEngager('1', 'agent' + i, 'like');
    const u = run.users['agent' + i];
    Object.assign(u, { profileFetched: true, profile: { biography: 'Real estate agent' } });
    if (i < 99) Object.assign(u, { fit: 9, scoreTried: true });
  }
  await pipeline.start();
  assert.equal(run.leadsFound, 100);
  assert.deepEqual(calls.scores, [['agent99']]);
  assert.equal(calls.sessions, 0);
  assert.equal(run.users.agent100.scoreTried, false);
  assert.equal(run.status, 'done');
});

test('cached profiles satisfy a custom target before name checks, visits, or discovery', async () => {
  const { run, calls, pipeline } = await scenario(3);
  const cache = {};
  for (let i = 0; i < 12; i++) {
    pipeline.addEngager('1', 'agent' + i, 'like');
    if (i < 8) cache['agent' + i] = { fetchedAt: Date.now(), profile: { biography: 'Realtor' } };
  }
  await store.setProfileCache(cache);
  await pipeline.start();
  assert.equal(run.leadsFound, 3);
  assert.equal(calls.scores[0].length, 3);
  assert.equal(calls.sessions + calls.screens.length, 0);
  await new Pipeline(run, pipeline.ig, pipeline.gemini, () => {}).start();
  assert.equal(calls.scores.length, 1);
  assert.equal(calls.sessions, 0);
});

test('missing contact and excluded area do not count toward the custom target', async () => {
  const { run, calls, pipeline, ig, gemini } = await scenario(2, { leadsNeedContact: true }, { location: 'USA' });
  const action = ig.action;
  ig.action = async (...args) => {
    if (args[0] === 'readProfile' && calls.profiles.length !== 1) return { biography: 'Realtor, hello@example.org' };
    return action(...args);
  };
  const reply = gemini.json;
  gemini.json = async (...args) => {
    const result = await reply(...args);
    for (const item of result.items || []) if (item.username === 'agent2') item.inArea = 'no';
    return result;
  };
  await pipeline.start();
  assert.equal(run.leadsFound, 2);
  assert.equal(calls.profiles.length, 4);
  assert.equal(run.status, 'done');
});

test('previously empty posts get a bounded retry and an empty lookup falls back to the page', async () => {
  const { run, calls, pipeline, ig } = await scenario(1);
  run.done = { discover: true, rank: true };
  run.likesListFails = 12;
  run.posts.a = { pk: 'a', code: 'a', selected: true, relevance: 7, engagersDone: true };
  run.posts.b = { pk: 'b', code: 'b', selected: true, relevance: 9, engagersDone: true };
  pipeline.addEngager('b', 'old', 'like');
  Object.assign(run.users.old, { profileFetched: true, scoreTried: true, fit: 1 });
  await pipeline.start();
  assert.deepEqual(calls.posts, ['/p/a/']);
  assert.equal(run.leadsFound, 1);
  assert.equal(run.posts.a.emptyRetried, true);
  run.likesListFails = 2;
  ig.getJson = async () => ({ users: [] });
  assert.equal((await pipeline.readLikers(run.posts.a, [])).likers.length, 150);
});

test('empty reads cannot block collection indefinitely or cause an automatic infinite retry', async () => {
  const { run, calls, pipeline, ig, gemini } = await scenario(1, { discoveryMode: 'exact', expandSearches: false },
    { exactSearches: ['https://www.instagram.com/p/ABC/'] });
  ig.action = async () => ({ opened: false, why: 'unavailable' });
  ig.getJson = async () => ({ users: [] });
  await pipeline.start();
  assert.equal(run.status, 'paused');
  for (let i = 0; i < 2; i++) await new Pipeline(run, ig, gemini, () => {}).start();
  assert.equal(run.status, 'paused');
  assert.equal(calls.posts.length, 2);
  assert.equal(run.leadsFound, 0);
});

test('no-target mode keeps bulk discovery, post and profile limits and automatic segmentation', async () => {
  const { run, calls, pipeline } = await scenario(0, { topPosts: 1, maxProfiles: 4 });
  await pipeline.start();
  assert.deepEqual(calls.sources, ['first', 'second']);
  assert.deepEqual(calls.ranks, [10, 10, 10, 5]);
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.profiles.length, 4);
  assert.equal(calls.segments, 1);
  assert.equal(run.status, 'done');
});

test('exhausting one exact source opens the next source only after its profiles are scored', async () => {
  const { run, pipeline, calls, ig } = await scenario(3, { discoveryMode: 'exact', expandSearches: false, maxLikers: 2 },
    { exactSearches: ['agents', 'brokers', 'listings'] });
  const action = ig.action;
  ig.action = async (name, args) => {
    if (name === 'collectSearchResults') {
      const n = calls.pages.length;
      assert.equal(calls.scores.length, n - 1);
      return { posts: [{ pk: String(n), code: 'page' + n, likeCount: 950, isVideo: true }] };
    }
    if (name === 'collectLikers') return { users: ['a', 'b'].map(k => ({ username: k + calls.pages.length })) };
    return action(name, args);
  };
  await pipeline.start();
  assert.equal(run.status, 'done');
  assert.equal(calls.pages.length, 2);
  assert.deepEqual(calls.scores, [['a1', 'b1'], ['a2']]);
  assert.equal(run.leadsFound, 3);
});

test('manual segmentation never reopens Instagram or increases the lead target', async () => {
  const { run, pipeline, calls, ig, gemini } = await scenario(3);
  await pipeline.start();
  assert.equal(calls.segments, 0);
  await new Pipeline(run, ig, gemini, () => {}).start({ segmentOnly: true });
  assert.equal(run.done.segment, true);
  assert.equal(calls.segments, 1);
  assert.equal(calls.sessions, 1);
  assert.equal(run.options.leadsWanted, 3);
  assert.equal(run.status, 'done');
});

test('a saved qualifying score from an interrupted ranking goes directly to lead collection', async () => {
  const { run, pipeline, calls } = await scenario(1);
  run.posts.x = { pk: 'x', code: 'saved', relevance: 9, selected: false, filtered: null };
  await pipeline.start();
  assert.equal(run.status, 'done');
  assert.deepEqual(calls.posts, ['/p/saved/']);
  assert.equal(calls.sources.length + calls.ranks.length, 0);
});

test('empty source and filtered results advance without weakening the original filters', async () => {
  const { run, calls, pipeline, ig } = await scenario(1, {}, { seedHashtags: ['a', 'b', 'c', 'd'] });
  ig.getJson = async (path, params) => {
    calls.sources.push(params.tag_name);
    if (params.tag_name === 'a') return { _notFound: true };
    if (params.tag_name === 'b') return { items: [{ ...media(1), like_count: 50 }] };
    return { items: [media(2)] };
  };
  const action = ig.action;
  ig.action = async (name, args) => name === 'collectSearchResults' ? { posts: [] } : action(name, args);
  await pipeline.start();
  assert.equal(run.status, 'done');
  assert.equal(run.options.minLikes, 500);
  assert.deepEqual(calls.sources, ['a', 'b', 'c']);
  assert.deepEqual(calls.posts, ['/p/post2/']);
});

test('an Instagram block while reading likers pauses without marking the post complete', async () => {
  const { run, pipeline, calls, ig } = await scenario(1);
  ig.action = async () => { throw new IGStop('Try again later'); };
  await pipeline.start();
  assert.equal(run.status, 'paused');
  assert.equal(run.posts[1].engagersDone, false);
  assert.deepEqual(calls.sources, ['first']);
  assert.equal(calls.posts.length, 1);
});

const { parseUsernames, isExcluded } = await import('../extension/lib/leads.js');

test('exact username list accepts profile links without merging distinct handles or splitting display names', () => {
  assert.deepEqual(parseUsernames('@Alex.Agent, https://www.instagram.com/ALEX.AGENT/?igsh=123\nalex_agent;alexagent2'),
    ['alex.agent', 'alex_agent', 'alexagent2']);
  assert.throws(() => parseUsernames('Alex Agent'), /username/);
  assert.throws(() => parseUsernames('https://www.instagram.com/p/abc/'), /username/);
  assert.deepEqual(parseUsernames(''), []);
});

test('same display name and brokerage are eligible while the previous handle and explicit exclusions stay out', async () => {
  const { run, pipeline, calls } = await scenario(2, {}, {
    roles: ['Realtor'], excludeRoles: ['Large team lead'], excludedUsernames: ['@Alex.Homes'],
  });
  run.id = 25;
  storage.knownLeads = { 'alex.agent': 24 };
  for (const handle of ['Alex.Agent', 'alex.homes', 'alex_agent', 'alex.agent2']) {
    pipeline.addEngager('1', handle, 'like', null, 'Alex | Realtor at Compass');
  }
  run.users['alex.agent'].intent = 'interested';
  await pipeline.start();
  assert.equal(run.leadsFound, 2);
  assert.deepEqual(calls.profiles, ['/alex_agent/', '/alex.agent2/']);
  assert.equal(calls.screens.length, 0);
  assert.equal(run.users['alex.agent'].previousLeadRun, 24);
  assert.equal(run.users['alex.homes'].usernameExcluded, true);
});

test('resume reviews previously skipped accounts, prioritizing positive signals without rejecting plain names', async () => {
  const { run, pipeline, calls } = await scenario(3, {}, { roles: ['Real Estate Agent'], location: 'United States' });
  run.posts.a = { pk: 'a', code: 'a', selected: true, engagersDone: true, audienceMismatch: 'wrong audience' };
  for (const [username, name] of [['sam', 'Sam'], ['j', 'J | Real Estate Agent 🇮🇳'], ['k.real_estate_agent', 'K']]) {
    pipeline.addEngager('a', username, 'like', null, name);
    Object.assign(run.users[username], { prescreenSkip: true, prescreenWhy: 'old rule' });
  }
  await pipeline.start();
  assert.equal(run.leadsFound, 3);
  assert.deepEqual(calls.profiles, ['/j/', '/k.real_estate_agent/', '/sam/']);
  assert.equal(calls.posts.length + calls.screens.length, 0);
  assert.equal(run.posts.a.audienceMismatch, undefined);
});

test('manual exclusions apply to existing profiles and segments independently of the history switch', async () => {
  const { run } = setup({ skipPreviousLeads: false });
  run.criteria.excludedUsernames = ['@Anna'];
  run.users.anna = { username: 'anna', fit: 9 };
  run.users.anna2 = { username: 'anna2', fit: 9 };
  run.segments = [{ name: 'Brokers', usernames: ['Anna', 'anna2'] }];
  await store.excludePreviousLeads(run);
  assert.equal(run.leadsFound, 1);
  assert.equal(isExcluded(run.users.anna), true);
  assert.deepEqual(run.segments[0].usernames, ['anna2']);
  run.criteria.excludedUsernames = [];
  await store.excludePreviousLeads(run);
  assert.equal(run.leadsFound, 2);
});

test('history upgrade merges old profile links and repairs missing leads from saved runs', async () => {
  storage.knownLeads = { 'https://instagram.com/Previous/': 2 };
  storage.runIndex = [{ id: 4 }];
  storage['run:4'] = { id: 4, users: { missed: { username: 'Missed', fit: 8 } } };
  const known = await store.getKnownLeads();
  assert.equal(known.previous, 2);
  assert.equal(known.missed, 4);
});

test('public-only setting still skips confirmed private accounts and empty cached lookups do not hide leads', async () => {
  const { run, pipeline, calls } = await scenario(1, {}, { publicOnly: true });
  pipeline.addEngager('a', 'privateagent', 'like');
  run.users.privateagent.privateHint = true;
  pipeline.addEngager('a', 'agent', 'like');
  await store.setProfileCache({agent: {profile: null, fetchedAt: Date.now()}});
  await pipeline.start();
  assert.equal(run.leadsFound, 1);
  assert.deepEqual(calls.profiles, ['/agent/']);
});

const { mediaLikers, likerRow } = await import('../extension/lib/parse.js');
const inlineUser = n => ({ username: 'agent' + n, full_name: 'Realtor ' + n, is_private: false,
  biography: 'Residential Realtor in Seattle, WA. agent' + n + '@example.org', follower_count: 520 });

test('Rapid only considers explicit liker records. Partial rows still need a profile', () => {
  const rows = mediaLikers({
    user: inlineUser(1), tagged_users: [inlineUser(2)], suggested_users: [inlineUser(3)],
    preview_likers: [{username: 'AGENT4'}, {username: 'agent5'}],
    edge_liked_by: {edges: [{node: inlineUser(4)}, {node: {}}]},
  });
  assert.deepEqual(rows.map(u => u.username), ['agent4', 'agent5']);
  assert.equal(rows[0].profile.followers, 520);
  assert.equal(rows[1].profile, undefined);
  assert.equal(likerRow({ ...inlineUser(1), is_private: undefined }).profile, undefined);
  assert.equal(likerRow({username:'../account'}), null);
});

test('Rapid reaches 100 from complete post data using three concurrent scorers and no page visits', async t => {
  const { run, calls, pipeline, ig, gemini } = await scenario(100, { leadsNeedContact: true }, {
    roles: ['Realtor'], location: 'United States', excludeUnknownLocation: true, maxFollowers: 6000,
    publicOnly: true, excludedUsernames: ['agent1'],
  });
  run.id = 25;
  storage.knownLeads = { agent2: 24 };
  ig.s = { rapid: true };
  const people = Array.from({length: 125}, (_, i) => inlineUser(i));
  people[3].is_private = true;
  people[4].follower_count = 7000;
  ig.getJson = async () => ({ items: [{...media(1), user: people[0], preview_likers: people}] });
  const reply = gemini.json;
  let inFlight = 0, peak = 0;
  gemini.json = async (...args) => {
    if (!Array.isArray(args[0])) {
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 20));
      inFlight--;
    }
    return reply(...args);
  };
  const start = performance.now();
  await pipeline.start();
  t.diagnostic('Synthetic bulk path, simulated API calls: ' + Math.round(performance.now() - start) + ' ms');
  assert.equal(run.status, 'done');
  assert.equal(run.leadsFound, 100);
  assert.equal(peak, 3);
  assert.equal(calls.posts.length + calls.profiles.length, 0);
  assert.deepEqual(calls.scores.map(batch => batch.length), [40,40,20]);
  assert.equal(run.users.agent0, undefined);
  assert.equal(run.users.agent1.profileFetched, false);
  assert.equal(run.users.agent2.profileFetched, false);
  assert.equal(run.users.agent3.fit, 0);
  assert.equal(run.users.agent4.fit, 0);
  assert.ok(Object.values(run.users).filter(u=>u.fit >= 6).every(u => u.email));
});

test('Rapid overlaps scoring with a single Instagram reader, respects remaining slots and keeps live visits for incomplete data', async () => {
  const { run, calls, pipeline, ig, gemini } = await scenario(19);
  ig.s = { rapid: true };
  ig.getJson = async () => ({items:[{...media(1), preview_likers: Array.from({length: 40}, (_, i) => ({username: 'agent' + i}))}]});
  const reply = gemini.json;
  let active = false, overlap = false;
  gemini.json = async (...args) => {
    if (!Array.isArray(args[0])) {
      active = true;
      await new Promise(resolve => setTimeout(resolve, 5));
      active = false;
    }
    return reply(...args);
  };
  const goto = ig.goto;
  ig.goto = async path => {
    if (active) overlap = true;
    return goto(path);
  };
  await pipeline.start();
  assert.equal(run.leadsFound, 19);
  assert.equal(calls.profiles.length, 19);
  assert.ok(overlap);
  assert.deepEqual(calls.scores.map(s => s.length), [5, 5, 9]); // at most 10 from a post until its first match is scored
  assert.equal(run.session.bundled, 0);
});

test('Rapid reuses recent matches for the same post only, honors history, and does not reuse unrelated or stale interactions', async () => {
  const { run, calls, pipeline, ig } = await scenario(1, {discoveryMode:'exact'}, {exactSearches:['https://www.instagram.com/p/ABC/']});
  run.id = 25;
  ig.s = {rapid: true};
  const saved = { id:24, posts:{x:{code:'ABC',selected:true},y:{code:'DEF',selected:true}},
    users:{fresh:{username:'fresh',likes:['x']},unrelated:{username:'unrelated',likes:['y']},
    old:{username:'old',likes:['x'],fit:8}},createdAt:new Date().toISOString(), options:{},criteria:{} };
  await store.saveRun(saved);
  await store.saveRun({...saved,id:23,createdAt:'2000-01-01',users:{expired:{username:'expired',likes:['x']}}});
  await store.setProfileCache({fresh:{profile:{biography:'Seattle Realtor'},fetchedAt:Date.now()}});
  await pipeline.start();
  assert.equal(run.leadsFound,1);
  assert.equal(run.session.saved,1);
  assert.equal(calls.profiles.length + calls.posts.length,0);
  assert.equal(run.users.old,undefined);
  assert.equal(run.users.unrelated,undefined);
  assert.equal(run.users.expired,undefined);
});

test('a failed parallel batch saves successful scores and retries only the missing profiles', async () => {
  const { run, pipeline, ig, gemini, calls } = await scenario(90);
  ig.s = {rapid:true};
  ig.getJson = async () => ({items:[{...media(1),preview_likers:Array.from({length:100},(_,i)=>inlineUser(i))}]});
  const reply = gemini.json;
  gemini.json = async (...args) => {
    if (typeof args[0] === 'string' && args[0].includes('@agent40 |')) throw new IGStop('Scoring paused');
    return reply(...args);
  };
  await pipeline.start();
  assert.equal(run.status,'paused');
  assert.equal(run.leadsFound,50);
  gemini.json = reply;
  const saved = await store.loadRun(run.id);
  await new Pipeline(saved,ig,gemini,()=>{}).start();
  assert.equal(saved.leadsFound,90);
  assert.equal(saved.status,'done');
  assert.equal(calls.scores.flat().length,90);
  assert.equal(new Set(calls.scores.flat()).size,90);
});

test('Rapid does not treat partial contact data as a complete contact lead or exceed per-post caps', async () => {
  const { run, pipeline, ig, calls } = await scenario(1, {leadsNeedContact:true, maxLikers:1});
  ig.s = {rapid:true};
  ig.getJson = async () => ({items:[{...media(1),preview_likers:[{...inlineUser(0),biography:'Agent'}, inlineUser(1)]}]});
  ig.action = async name => {
    assert.equal(name, 'readProfile');
    return {biography:'Realtor hello@example.org',followers:125};
  };
  await pipeline.start();
  assert.equal(run.leadsFound,1);
  assert.equal(run.session.bundled,0);
  assert.equal(run.users.agent1,undefined);
  assert.deepEqual(calls.profiles,['/agent0/']);
});

test('Rapid fallback maintains the exact target with a low conversion rate and no bundled profiles', async () => {
  const { run, pipeline, ig, gemini, calls } = await scenario(100, {maxLikers: 700});
  ig.s = {rapid:true};
  const reply = gemini.json;
  gemini.json = async (...args) => {
    const result = await reply(...args);
    for (const item of result.items || []) {
      if (!item.username) continue;
      const i = Number(item.username.slice(5));
      item.fit = Math.floor(i * 7 / 44) > Math.floor((i - 1) * 7 / 44) ? 9 : 2;
    }
    return result;
  };
  await pipeline.start();
  assert.equal(run.leadsFound,100);
  assert.equal(calls.profiles.length,629);
  assert.equal(new Set(calls.profiles).size,629);
  assert.equal(calls.scores.flat().length,629);
  assert.equal(run.session.bundled,0);
  assert.equal(run.session.saved,0);
  assert.equal(run.status,'done');
});

test('Rapid resumes an existing run and scores 100 cached matching accounts without reopening Instagram', async () => {
  const {run, pipeline, ig, calls} = await scenario(100);
  ig.s = { rapid:true };
  const cache = {};
  for(let i = 0; i < 125; i++) {
    pipeline.addEngager('a','agent'+i,'like');
    cache['agent'+i] = {profile:{biography:'Seattle realtor',followers:100},fetchedAt:Date.now()};
  }
  await store.setProfileCache(cache);
  await pipeline.start();
  assert.equal(calls.sessions,0);
  assert.equal(calls.scores.flat().length,100);
  assert.equal(run.leadsFound,100);
  assert.equal(run.session.saved,125);
  assert.equal(run.session.initial,0);
  assert.ok(run.session.ended >= run.session.started);
});

const { InstagramClient, nextHold, getHold, RateLimited } = await import('../extension/lib/ig.js');

function limitClient() {
  return new InstagramClient({ ...store.DEFAULT_SETTINGS, rapid: true }, { isCancelled: () => false, log() {} });
}

test('429 cooldown respects server deadlines, duplicate events and repeated limits', () => {
  const now = Date.UTC(2026, 11, 15);
  const first = nextHold(null, undefined, now);
  assert.equal(first.until, now + 15 * 60000);
  assert.equal(nextHold(null, 'bad header', now).until, first.until);
  assert.equal(nextHold(first, '3', now + 1000).until, first.until);
  assert.equal(nextHold(null, '7200', now).until, now + 7200e3);
  assert.equal(nextHold(first, new Date(now + 3600e3).toUTCString(), now).until, now + 3600e3);
  assert.equal(nextHold(first, null, first.until).until, first.until + 30 * 60000);
  assert.equal(nextHold(first, null, now + 86400e3).strikes, 1);
});

test('API 429 is counted once, never retried and blocks a new run before opening Instagram', async () => {
  const client = limitClient();
  let fetches = 0;
  client.message = async () => { fetches++; return {status:429, retryAfter:'3600'}; };
  client.wait = async ms => assert.equal(ms,0);
  const start = Date.now();
  await assert.rejects(client.getJson('/api/v1/test/'), RateLimited);
  assert.equal(fetches,1);
  assert.equal((await store.requestsToday()).length,1);
  assert.ok((await getHold()).until >= start + 3600e3);
  const fresh = limitClient();
  fresh.ensureTab = async () => assert.fail('must not open any tab on hold');
  await assert.rejects(fresh.ensureSession(), RateLimited);
  await assert.rejects(fresh.governor(), RateLimited);
});

test('Chrome error page on profile navigation stops the run and releases the observer without reloading', async () => {
  const { run, pipeline } = await scenario(2);
  const ig = pipeline.ig = limitClient();
  run.posts.a = {pk:'a',code:'postA',selected:true,engagersDone:true};
  pipeline.addEngager('a','first','like');
  Object.assign(run.users.first,{fit:9,scoreTried:true,profileFetched:true});
  pipeline.addEngager('a','second','like');
  pipeline.addEngager('a','third','like');
  let observer, stopped = 0;
  const urls = [];
  chrome.webRequest = { onHeadersReceived:{
    addListener(fn, filter, extras) {
      assert.equal(filter.tabId,42);
      assert.deepEqual(filter.urls,['https://www.instagram.com/*']);
      assert.ok(filter.types.includes('main_frame'));
      assert.deepEqual(extras,['responseHeaders']);
      observer = fn;
    },
    removeListener(fn) { assert.equal(fn,observer); observer = null; },
  }};
  chrome.declarativeNetRequest = {async updateSessionRules(){}};
  chrome.tabs = {
    async getCurrent(){return {windowId:5};},
    async query(){return [{id:42, windowId:5}];},
    async sendMessage(id,msg) {
      if(msg.type === 'ig-stop') {stopped++; throw Error('Chrome error page has no content script');}
      return {loggedIn:true, state:{}};
    },
    async update(id, options) {
      assert.equal(options.active,undefined);
      if(!options.url) return;
      urls.push(options.url);
      observer({tabId:43,statusCode:429});
      observer({tabId:42,statusCode:200});
      assert.equal(ig.rateError,undefined);
      observer({tabId:42,statusCode:429,responseHeaders:[{name:'RETRY-AFTER', value:'5400'}]});
    },
    async reload(){assert.fail('must not reload a 429')},
  };
  await pipeline.start();
  assert.equal(run.status,'paused');
  assert.equal(run.done.collect,undefined);
  assert.equal((await store.loadRun(run.id)).leadsFound,1);
  assert.equal(run.users.second.profileFetched,false);
  assert.equal(run.users.third.profileFetched,false);
  assert.deepEqual(urls,['https://www.instagram.com/second/']);
  assert.equal(stopped,1);
  assert.equal(observer,null);
  assert.ok((await getHold()).until > Date.now() + 5300e3);
});

test('Rapid honors Instagram pacing and a failed tab message is not replayed', async () => {
  const client = limitClient();
  let calls = 0, waited = 0;
  client.wait = async ms => { waited += ms; };
  await store.logRequest();
  await client.governor();
  assert.ok(waited >= 3900 && waited <= 9000);
  client.message = async () => {calls++; throw Error("the Instagram tab didn't respond");};
  await assert.rejects(client.send({type:'ig-action'}), IGStop);
  assert.equal(calls,1);
  assert.equal(await getHold(),undefined);
});

test('an Instagram action block sets a shared hold while login prompts do not',async () => {
  const client = limitClient();
  assert.throws(()=>client.checkState({loginWall:true}),IGStop);
  assert.equal(await getHold(),undefined);
  assert.throws(()=>client.checkState({blocked:true}),RateLimited);
  await assert.rejects(limitClient().ensureSession(),RateLimited);
});

test('all commenters are checked when few likers load, and only interested ones otherwise', async () => {
  for (const [likers, expected] of [[3, ['Curious', 'Chatty']], [20, ['Curious']]]) {
    const { run, pipeline, ig } = await scenario(5, {}, { intentKeywords: ['more info'] });
    const action = ig.action;
    ig.action = async (name, args) => {
      if (name === 'collectLikers') {
        return { hidden: true, users: Array.from({ length: likers }, (_, i) => ({ username: 'agent' + i })) };
      }
      if (name === 'collectComments') {
        return { comments: [{ username: 'Curious', text: 'more info please' }, { username: 'Chatty', text: 'great tips' }] };
      }
      return action(name, args);
    };
    ig.getJson = async () => ({ users: [] });
    run.posts.a = { pk: 'a', code: 'a', selected: true };
    await pipeline.readPost(run.posts.a, 1);
    const commenters = Object.values(run.users).filter(u => u.comments.length);
    assert.deepEqual(commenters.map(u => u.username), expected);
    assert.equal(run.users.curious.intent, 'more info');
    assert.equal(run.users.chatty?.intent, undefined);
    assert.match(run.log.at(-1), /Instagram tab hidden/);
    // Ordinary commenters must actually reach the profile visit queue.
    run.options.leadsWanted = 100;
    const queue = [];
    for (let batch; (batch = await pipeline.nextProfiles({})).length;) {
      for (const u of batch) { queue.push(u.username); u.profileFetched = true; }
    }
    assert.equal(queue.includes('Chatty'), expected.includes('Chatty'));
  }
});

test('a post with no matches is left early, and its accounts are checked only when posts run out', async () => {
  const { run, pipeline } = await scenario(1);
  run.posts.a = { pk: 'a', code: 'a', selected: true, engagersDone: true };
  for (let i = 0; i < 60; i++) pipeline.addEngager('a', 'person' + i, 'like');
  pipeline.addEngager('a', 'asker', 'comment', 'more info');
  run.users.asker.intent = 'more info';
  run.options.leadsWanted = 100;
  const drain = async () => {
    let n = 0;
    for (let batch; (batch = await pipeline.nextProfiles({})).length;) {
      for (const u of batch) { Object.assign(u, { profile: {}, profileFetched: true, scoreTried: true, fit: 0 }); n++; }
    }
    return n;
  };
  const first = await drain();
  assert.equal(first, 8); // the interested commenter plus a sample of 7
  assert.equal(run.users.asker.scoreTried, true);
  assert.ok(run.log.some(l => /moving on/.test(l)));
  // The same people engaging with a fresh post are worth checking again.
  const waiting = Object.values(run.users).find(u => !u.profileFetched);
  pipeline.addEngager('b', waiting.username, 'like');
  assert.deepEqual((await pipeline.nextProfiles({})).map(u => u.username), [waiting.username]);
  waiting.profileFetched = waiting.scoreTried = true; waiting.fit = 0;
  pipeline.findMorePosts = async () => false;
  pipeline.visitProfiles = async batch => batch.forEach(u => Object.assign(u, { profileFetched: true, scoreTried: true, fit: 0 }));
  await assert.rejects(pipeline.collect(), /No unused qualifying posts/);
  // Two more from the set-aside group make ten without a match: a bad post, so the rest are never visited.
  assert.equal(run.posts.a.bad, true);
  assert.equal(Object.values(run.users).filter(u => u.profileFetched).length, 10);
});

test('likely names are visited first and do not keep an unproductive audience going', async () => {
  const { run, pipeline } = await scenario(100, {}, { roles: ['realtor'] });
  const { Pipeline: P } = await import('../extension/lib/pipeline.js');
  const p = new P(run, pipeline.ig, pipeline.gemini, () => {});
  run.posts.a = { pk: 'a', code: 'a', selected: true, engagersDone: true };
  for (let i = 0; i < 60; i++) p.addEngager('a', 'person' + i, 'like');
  for (let i = 0; i < 3; i++) p.addEngager('a', 'jo' + i, 'like', null, 'Jo | Realtor');
  const visited = [];
  for (let batch; (batch = await p.nextProfiles({})).length;) {
    for (const u of batch) {
      visited.push(u.username);
      Object.assign(u, { profile: {}, profileFetched: true, scoreTried: true, fit: u.fullName ? 9 : 0 });
    }
  }
  assert.deepEqual(visited.slice(0, 3), ['jo0', 'jo1', 'jo2']);
  assert.equal(visited.length, 10);
});
test('an interested comment alone does not lower the bar for a match', async () => {
  const { isMatch } = await import('../extension/lib/leads.js');
  assert.equal(isMatch({ fit: 5, intent: 'price' }), false);
  assert.equal(isMatch({ fit: 6, intent: 'price' }), true);
});

test('everyone on a post full of likely names is visited, even without an ordinary match yet', async () => {
  const { run, pipeline } = await scenario(100, {}, { roles: ['realtor'] });
  const p = new Pipeline(run, pipeline.ig, pipeline.gemini, () => {});
  run.posts.a = { pk: 'a', code: 'a', selected: true, engagersDone: true };
  for (let i = 0; i < 27; i++) p.addEngager('a', 'person' + i, 'like');
  for (let i = 0; i < 3; i++) p.addEngager('a', 'jo' + i, 'like', null, 'Jo | Realtor');
  let visited = 0;
  for (let batch; (batch = await p.nextProfiles({})).length;) {
    for (const u of batch) {
      visited++;
      Object.assign(u, { profile: {}, profileFetched: true, scoreTried: true, fit: u.fullName ? 9 : 0 });
    }
  }
  assert.equal(visited, 30);
  assert.equal(p.coldPosts().size, 0);
});

test('ten checked profiles without a match mark a bad post and drop the rest, likely names included', async () => {
  for (const rapid of [false, true]) {
    for (const key of Object.keys(storage)) delete storage[key];
    const { run, pipeline, calls, ig, gemini } = await scenario(60, {}, { roles: ['realtor'], location: 'United States' });
    ig.s = { rapid };
    run.done.discover = run.done.rank = true;
    for (const pk of ['bad', 'good']) run.posts[pk] = { pk, code: pk, selected: true, relevance: pk === 'bad' ? 9 : 8 };
    pipeline.readPost = async p => {
      p.engagersDone = true;
      for (let i = 0; i < 40; i++) pipeline.addEngager(p.pk, `${p.pk}realtor${i}`, 'like');
    };
    // The bad post's people are realtors, but outside the target area.
    const reply = gemini.json;
    gemini.json = async (...args) => {
      const out = await reply(...args);
      for (const item of out.items || []) if (item.username?.startsWith('bad')) item.inArea = 'no';
      return out;
    };
    pipeline.findMorePosts = async () => false;
    await pipeline.start();
    assert.equal(calls.profiles.filter(p => p.includes('bad')).length, 10);
    assert.equal(calls.profiles.filter(p => p.includes('good')).length, 40);
    assert.equal(run.posts.bad.bad, true);
    assert.equal(run.posts.good.bad, undefined);
    assert.ok(run.log.some(l => /Bad post bad: 10 profiles/.test(l)));
  }
});

test('Strata screens captions locally and requires an on-topic quote even at minimum relevance zero', async () => {
  const { run, pipeline, gemini } = await scenario(1, { leadGenOnly: true, minRelevance: 0 });
  const captions = [
    'House tour #realestateleads #leadgen', 'Content calendar for Realtors', '',
    'Get more leads by updating your logo', 'Prospecting for sellers', 'Facebook ads for brokers',
    'How to generate seller leads with this call script',
  ];
  pipeline.addPosts(captions.map((caption, i) => ({
    caption, pk: String(i), code: 'clip' + i, likeCount: 600, isVideo: true, imageUrl: 'unused',
  })), 'grid');
  let judges = 0;
  gemini.json = async (prompt, schema) => {
    judges++;
    assert.equal(prompt.length, 5);
    assert.ok(schema.properties.items.items.required.includes('evidence'));
    return { items: [
      { post: 1, teachesLeadGen: false, evidence: 'Get more leads', score: 10 },
      { post: 2, teachesLeadGen: true, evidence: 'cold calling scripts', score: 10 },
      { post: 3, score: 10 },
      { post: 4, teachesLeadGen: true, evidence: 'Generate seller leads with this call script', score: 9 },
    ] };
  };
  await pipeline.rank();
  assert.equal(judges, 1);
  assert.deepEqual(Object.values(run.posts).filter(p => p.selected).map(p => p.code), ['clip6']);
  assert.equal(pipeline.nextPost().code, 'clip6');
  assert.match(run.posts[0].filtered, /caption/);
  assert.match(run.posts[4].reason, /verifiable/);
  run.posts[6].engagersDone = true;
  run.posts[4].selected = true;
  run.posts[4].previewLikers = [{ username: 'unrelated' }];
  await pipeline.primeLikers();
  assert.equal(run.users.unrelated, undefined);
  assert.equal(pipeline.nextPost(), undefined);
});

test('the open page cannot expand, including a resumed run with old expansion settings', async () => {
  const url = 'https://www.instagram.com/explore/search/keyword/?q=realtorleads';
  const { run, pipeline, calls, gemini } = await scenario(2, {
    discoveryMode: 'exact', expandSearches: true, leadGenOnly: true,
  }, { exactSearches: [url], fromOpenPage: url });
  run.expansion = { hashtags: ['realtor'], keywords: ['finance'] };
  gemini.json = async () => assert.fail('no judging or expanding off-topic content');
  await pipeline.start();
  assert.equal(run.status, 'paused');
  assert.equal(calls.pages.length, 2);
  assert.ok(calls.pages.every(path => url.endsWith(path)));
  assert.deepEqual(calls.sources, []);
  assert.deepEqual(calls.posts, []);
  assert.deepEqual(calls.profiles, []);
});

test('strict direct links cannot bypass ranking or import suggested posts', async () => {
  const url = 'https://www.instagram.com/reel/ABC/';
  const { run, pipeline, ig } = await scenario(1, { discoveryMode: 'exact', leadGenOnly: true },
    { exactSearches: [url], fromOpenPage: url });
  ig.action = async (action, args) => {
    assert.equal(action, 'collectSearchResults');
    assert.equal(args.directCode, 'ABC');
    return { posts: [
      { pk: '1', code: 'ABC', caption: 'Home tour', isVideo: true, likeCount: 900 },
      { pk: '2', code: 'DEF', caption: 'Seller leads', isVideo: true, likeCount: 900 },
    ] };
  };
  await pipeline.start();
  assert.equal(run.status, 'paused');
  assert.deepEqual(Object.keys(run.posts), ['1']);
  assert.equal(run.posts[1].selected, false);
  assert.deepEqual(run.users, {});
});

test('Rapid verifies current Strata engagement instead of recycling prior likers', async () => {
  const { run, pipeline, ig, calls, gemini } = await scenario(1, { leadGenOnly: true });
  ig.s = { rapid: true };
  const json = gemini.json;
  gemini.json = async (prompt, schema) => {
    const result = await json(prompt, schema);
    if (Array.isArray(prompt)) for (const item of result.items) {
      item.teachesLeadGen = true;
      item.evidence = 'lead generation tips for real estate agents';
    }
    return result;
  };
  storage.runIndex = [{ id: 1, createdAt: new Date().toISOString() }];
  storage['run:1'] = { id: 1, posts: { a: { code: 'post1', selected: true } }, users: { old: { username: 'old', likes: ['a'] } } };
  run.id = 2;
  assert.ok((await store.recentAudiences(run.id)).has('post1'));
  await pipeline.start();
  assert.equal(run.leadsFound, 1);
  assert.equal(run.users.old, undefined);
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.profiles.length, 1);
  assert.equal(calls.ranks.length, 1);
});

test('lead source links distinguish likes and comments and deduplicate repeated comments', async () => {
  const { engagementSources } = await import('../extension/lib/leads.js');
  const u = { likes: ['a'], comments: [{ postPk: 'a' }, { postPk: 'b' }, { postPk: 'b' }] };
  const sources = engagementSources(u, { posts: { a: { code: 'ABC' }, b: { code: 'DEF' } } });
  assert.deepEqual(sources.map(s => [s.kind, s.url.split('/').at(-2)]), [['Like', 'ABC'], ['Comment', 'ABC'], ['Comment', 'DEF']]);
});
