// Tolerant parser for posts in Instagram's internal JSON (used for bulk discovery).
// The response shapes change often, so instead of hard-coding paths we walk the whole
// payload and pick out anything that looks like a media item.

function* walk(obj) {
  if (Array.isArray(obj)) {
    for (const v of obj) yield* walk(v);
  } else if (obj && typeof obj === "object") {
    yield obj;
    for (const v of Object.values(obj)) yield* walk(v);
  }
}

// Covers both the v1 API shape (code, taken_at) and the older GraphQL shape (shortcode, edge_* counts).
const looksLikeMedia = (d) =>
  ("code" in d || "shortcode" in d) && ("pk" in d || "id" in d)
  && ("taken_at" in d || "taken_at_timestamp" in d || "like_count" in d || "caption" in d
    || "edge_liked_by" in d || "edge_media_preview_like" in d || "edge_media_to_caption" in d);

export function findMedia(payload) {
  const seen = new Set();
  const out = [];
  for (const d of walk(payload)) {
    if (!looksLikeMedia(d)) continue;
    const post = parseMedia(d);
    if (post.pk && !seen.has(post.pk)) {
      seen.add(post.pk);
      out.push(post);
    }
  }
  return out;
}

function bestImage(m) {
  for (const src of [m, ...(m.carousel_media || []).slice(0, 1)]) {
    const cands = src.image_versions2?.candidates || [];
    if (cands.length) {
      // Smallest candidate that's still >= 640px wide keeps vision calls cheap.
      const ok = cands.filter((c) => (c.width || 0) >= 640);
      return (ok.length ? ok : cands).reduce((a, b) => ((a.width || 0) <= (b.width || 0) ? a : b)).url;
    }
  }
  return m.display_url || m.thumbnail_src || null;
}

// Only explicit like edges count. A tagged user, post owner or suggested account is not a liker.
export function likerRow(raw) {
  const u = raw?.node || raw;
  const username = u?.username;
  if (typeof username !== "string" || !/^[a-z0-9._]{1,30}$/i.test(username)) return null;
  const row = { username, fullName: String(u.full_name || "").slice(0, 120), isPrivate: u.is_private };
  const followers = u.follower_count ?? u.edge_followed_by?.count;
  if (typeof u.biography === "string" && u.biography.trim() && Number.isSafeInteger(followers) && followers >= 0
      && typeof u.is_private === "boolean") {
    row.profile = {
      fullName: row.fullName, biography: u.biography.slice(0, 700), followers, isPrivate: u.is_private,
      externalUrl: typeof u.external_url === "string" ? u.external_url : null,
      contact: { phone: u.business_phone_number || u.public_phone_number || "", email: u.business_email || u.public_email || "" },
      source: "Instagram engagement data",
    };
  }
  return row;
}

export function mediaLikers(m) {
  const seen = new Map();
  for (const list of [m.preview_likers, m.facepile_top_likers, m.likers, m.edge_liked_by?.edges, m.edge_media_preview_like?.edges]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const row = likerRow(raw);
      if (!row) continue;
      const key = row.username.toLowerCase();
      if (!seen.has(key) || row.profile) seen.set(key, row);
      if (seen.size >= 1000) break;
    }
  }
  return [...seen.values()];
}

export function parseMedia(m) {
  let caption = m.caption;
  if (caption && typeof caption === "object") caption = caption.text;
  else if (caption == null) caption = m.edge_media_to_caption?.edges?.[0]?.node?.text;
  caption = caption || "";
  const hashtags = [...new Set([...caption.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((x) => x[1].toLowerCase()))];
  const user = m.user || m.owner || {};
  // media_type: 1 photo, 2 video, 8 carousel. product_type "clips" = reel.
  const isVideo = m.media_type === 2 || m.is_video === true || ["clips", "igtv"].includes(m.product_type)
    || Boolean(m.video_versions?.length);
  return {
    isVideo,
    previewLikers: mediaLikers(m),
    productType: m.product_type || (m.media_type === 8 ? "carousel" : isVideo ? "video" : "photo"),
    videoSeconds: m.video_duration != null ? Math.round(m.video_duration) : null,
    views: m.play_count ?? m.ig_play_count ?? m.view_count ?? m.video_view_count ?? null,
    // Search results only flag paid partnerships / branded content; boosted ads don't appear there.
    isAd: Boolean(m.is_paid_partnership || m.sponsor_tags?.length || m.ad_id || m.is_ad || m.ad_metadata),
    likesHidden: Boolean(m.like_and_view_counts_disabled),
    pk: String(m.pk || String(m.id || "").split("_")[0]),
    code: m.code || m.shortcode,
    author: user.username || null,
    caption,
    hashtags: hashtags.sort().join(" "),
    likeCount: m.like_count ?? m.edge_liked_by?.count ?? m.edge_media_preview_like?.count ?? null,
    commentCount: m.comment_count ?? m.edge_media_to_comment?.count ?? null,
    imageUrl: bestImage(m),
  };
}

/** Instagram's numeric media id from a post's shortcode (the bit after /p/ or /reel/). */
export function shortcodeToPk(code) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let n = 0n;
  for (const c of code.slice(0, 11)) n = n * 64n + BigInt(alphabet.indexOf(c));
  return n.toString();
}
