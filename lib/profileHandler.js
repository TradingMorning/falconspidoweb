import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PROFILE_CACHE_TTL_MS = 10 * 60 * 1000;
const _profileCache = new Map();

const PROFILE_HTML_PATHS = [
  path.join(__dirname, "..", "profile.html"),
  path.join(__dirname, "..", "web", "public", "profile.html"),
];

const PLACEHOLDER_BIOS = new Set([
  "hey there! i am using fondpeace.",
  "add about you",
  "creator on fondpeace.",
  "creator on fondpeace",
  "creator on fondpeace community",
]);

const SOCIAL_LINK_PREFIXES = {
  youtube: "https://youtube.com/",
  instagram: "https://instagram.com/",
  twitter: "https://x.com/",
  linkedin: "https://linkedin.com/in/",
  github: "https://github.com/",
};

function cleanProfileBio(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  return PLACEHOLDER_BIOS.has(text.toLowerCase()) ? "" : text;
}

function safeAvatarUrl(raw, apiBase, safeMediaUrl) {
  const s = String(raw || "").trim();
  if (!s || /^\/?Fondpeace\.jpg$/i.test(s) || /\/Fondpeace\.jpg(\?|#|$)/i.test(s)) {
    return "";
  }
  return safeMediaUrl(s, apiBase);
}

function normalizeExternalUrl(raw, platformKey = "") {
  const v = String(raw || "").trim();
  if (!v) return "";
  if (/^https?:\/\//i.test(v)) return v;
  if (platformKey && SOCIAL_LINK_PREFIXES[platformKey]) {
    const handle = v.replace(/^@+/, "").replace(/^\/+/, "");
    if (!handle) return "";
    if (
      platformKey === "youtube" &&
      !handle.includes("/") &&
      !handle.startsWith("channel/") &&
      !handle.startsWith("c/")
    ) {
      return `${SOCIAL_LINK_PREFIXES.youtube}@${handle}`;
    }
    return `${SOCIAL_LINK_PREFIXES[platformKey]}${handle}`;
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(v)) return `https://${v}`;
  return "";
}

function extractAuthorExternalLinks(userObj) {
  if (!userObj || typeof userObj !== "object") {
    return { website: "", socials: [], sameAs: [] };
  }
  const website = normalizeExternalUrl(userObj.website);
  const sl =
    userObj.socialLinks && typeof userObj.socialLinks === "object" ? userObj.socialLinks : {};
  const defs = [
    { key: "youtube", label: "YouTube" },
    { key: "instagram", label: "Instagram" },
    { key: "twitter", label: "X" },
    { key: "linkedin", label: "LinkedIn" },
    { key: "github", label: "GitHub" },
  ];
  const socials = [];
  const sameAsSet = new Set();
  if (website) sameAsSet.add(website);
  for (const d of defs) {
    const url = normalizeExternalUrl(sl[d.key], d.key);
    if (url) {
      socials.push({ key: d.key, label: d.label, url });
      sameAsSet.add(url);
    }
  }
  return { website, socials, sameAs: Array.from(sameAsSet) };
}

function parseUserCreatedIso(userObj) {
  const ts = Date.parse(userObj && userObj.createdAt);
  if (Number.isFinite(ts)) return new Date(ts).toISOString();
  const id = String((userObj && userObj._id) || "");
  if (/^[a-f0-9]{24}$/i.test(id)) {
    return new Date(parseInt(id.slice(0, 8), 16) * 1000).toISOString();
  }
  const upd = Date.parse(userObj && userObj.updatedAt);
  return Number.isFinite(upd) ? new Date(upd).toISOString() : "";
}

function formatMonthYear(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

function formatDisplayDate(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });
}

function buildPublicProfileModel(rawProfile, apiBase, deps) {
  if (!rawProfile || !rawProfile.user || !rawProfile.user.username) return null;
  const u = rawProfile.user;
  const handle = String(u.username || "").trim();
  const displayName = String(u.name || handle).trim();
  const rawCategory = String(u.category || "").trim();
  const category = rawCategory && rawCategory.toLowerCase() !== "general" ? rawCategory : "";
  const tagline = String(u.tagline || "").trim();
  const bio = cleanProfileBio(u.bio);
  const location = String(
    u.location || [u.city, u.country].filter(Boolean).join(", ") || ""
  ).trim();
  const createdAt = parseUserCreatedIso(u);
  const updatedAt =
    u.updatedAt && Number.isFinite(Date.parse(u.updatedAt))
      ? new Date(u.updatedAt).toISOString()
      : createdAt;
  const extLinks = extractAuthorExternalLinks(u);
  const accountType = ["viewer", "creator", "brand"].includes(u.accountType)
    ? u.accountType
    : "viewer";

  const rawPosts = Array.isArray(rawProfile.posts) ? rawProfile.posts : [];
  const seen = new Set();
  const validPosts = [];
  for (const r of rawPosts) {
    const norm = deps.normalizeServerPost(r, apiBase, false);
    if (norm && !seen.has(norm.id)) {
      seen.add(norm.id);
      validPosts.push(norm);
    }
  }
  validPosts.sort((a, b) => (b.createdMs !== a.createdMs ? b.createdMs - a.createdMs : b.id.localeCompare(a.id)));

  let videosCount = 0;
  let photosCount = 0;
  let totalLikes = 0;
  let totalViews = 0;
  for (const p of validPosts) {
    if (p.kind === "video") videosCount += 1;
    else photosCount += 1;
    totalLikes += Number(p.likesCount || 0);
    totalViews += Number(p.views || 0);
  }

  const latestPostIso = validPosts.length ? validPosts[0].updatedAt || validPosts[0].createdAt : "";
  const latestPostMs = latestPostIso ? Date.parse(latestPostIso) : NaN;
  const userUpdMs = updatedAt ? Date.parse(updatedAt) : NaN;
  const dateModified =
    Number.isFinite(latestPostMs) && (!Number.isFinite(userUpdMs) || latestPostMs >= userUpdMs)
      ? new Date(latestPostMs).toISOString()
      : updatedAt || createdAt;

  return {
    user: {
      id: String(u._id || ""),
      username: handle,
      displayName,
      avatar: safeAvatarUrl(u.profilePicture || u.profilePic || u.avatar, apiBase, deps.safeMediaUrl),
      coverImage: deps.safeMediaUrl(u.coverImage || "", apiBase),
      verified: Boolean(u.isVerified),
      emailVerified: Boolean(u.isEmailVerified),
      accountType,
      category,
      tagline,
      bio,
      location,
      followersCount: Array.isArray(u.Followers) ? u.Followers.length : Number(u.Followers || 0),
      followingCount: Array.isArray(u.Followings) ? u.Followings.length : Number(u.Followings || 0),
      createdAt,
      updatedAt,
      website: extLinks.website,
      socials: extLinks.socials,
      sameAs: extLinks.sameAs,
    },
    dateModified,
    stats: {
      postsCount: validPosts.length,
      videosCount,
      photosCount,
      followersCount: Array.isArray(u.Followers) ? u.Followers.length : Number(u.Followers || 0),
      followingCount: Array.isArray(u.Followings) ? u.Followings.length : Number(u.Followings || 0),
      totalLikes,
      totalViews,
    },
    posts: validPosts.slice(0, 48).map(({ raw, ...rest }) => rest),
  };
}

async function fetchPublicProfileFromBackend(username, deps, { fresh = false } = {}) {
  const cleanName = String(username || "").trim().replace(/^@+/, "");
  if (!cleanName || cleanName.length > 80 || cleanName.includes("/")) {
    return { status: 404, profile: null };
  }
  const apiBase = deps.getConfiguredBackendBase();
  const cacheKey = `${apiBase}:${cleanName.toLowerCase()}`;
  const cached = _profileCache.get(cacheKey);
  if (!fresh && cached && Date.now() - cached.ts < PROFILE_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const fetchFn = typeof deps.fetchWithRetry === "function" ? deps.fetchWithRetry : fetch;
    const res = await fetchFn(
      `${apiBase}/user/profile-public/${encodeURIComponent(cleanName)}?compact=1${fresh ? "&fresh=1" : ""}`,
      typeof deps.fetchWithRetry === "function"
        ? { timeoutMs: 5500, retryTimeoutMs: 3500 }
        : { signal: AbortSignal.timeout(5500) }
    );
    if (res.status === 404 || res.status === 400) {
      return { status: 404, profile: null };
    }
    if (!res.ok) {
      return cached ? cached.data : { status: res.status, profile: null };
    }
    const payload = await res.json();
    const model = buildPublicProfileModel(payload && payload.Profile, apiBase, deps);
    if (!model) {
      return { status: 404, profile: null };
    }
    const result = { status: 200, profile: model };
    if (_profileCache.size >= 200) {
      const oldestKey = _profileCache.keys().next().value;
      if (oldestKey !== undefined) _profileCache.delete(oldestKey);
    }
    _profileCache.set(cacheKey, { ts: Date.now(), data: result });
    return result;
  } catch {
    return cached ? cached.data : { status: 502, profile: null };
  }
}

function summarizeCreatorTopics(posts) {
  const counts = new Map();
  for (const p of posts || []) {
    for (const t of p.tags || []) {
      const clean = String(t || "").replace(/^#+/, "").trim();
      if (!clean || clean.length > 28) continue;
      counts.set(clean, (counts.get(clean) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([tag]) => `#${tag}`);
}

function buildFallbackBioText(user, posts, joinedLabel) {
  const topTags = summarizeCreatorTopics(posts);
  if (topTags.length) {
    return `${user.displayName} shares updates, photos, and videos around ${topTags.join(", ")} on falconspido.com${joinedLabel ? ` (member since ${joinedLabel})` : ""}.`;
  }
  return `${user.displayName} shares ${user.category ? `${user.category.toLowerCase()} ` : ""}photos and short videos on falconspido.com${joinedLabel ? ` since ${joinedLabel}` : ""}.`;
}

function buildProfileSeoDescription(profile) {
  const { user, stats, posts } = profile;
  if (user.bio) return user.bio.slice(0, 160);
  const joinedLabel = user.createdAt ? formatMonthYear(user.createdAt) : "";
  const topTags = summarizeCreatorTopics(posts);
  if (topTags.length) {
    return `${user.displayName} (@${user.username}) shares posts on ${topTags.join(", ")} — ${stats.postsCount} public posts on falconspido.com.`.slice(0, 160);
  }
  const parts = [`${user.displayName} (@${user.username})`];
  if (user.category) parts.push(user.category);
  if (user.tagline) parts.push(user.tagline);
  parts.push(`${stats.postsCount} posts on falconspido.com${joinedLabel ? ` since ${joinedLabel}` : ""}.`);
  return parts.join(" · ").slice(0, 160);
}

function buildProfileSsrJsonLd(profile, siteOrigin) {
  const { user, stats, dateModified } = profile;
  const pageUrl = `${siteOrigin}/profile/${encodeURIComponent(user.username)}`;
  const entityId = `${pageUrl}#entity`;

  const mainEntity = {
    "@type": user.accountType === "brand" ? "Organization" : "Person",
    "@id": entityId,
    name: user.displayName,
    alternateName: `@${user.username}`,
    url: pageUrl,
    description: buildProfileSeoDescription(profile),
    interactionStatistic: [
      {
        "@type": "InteractionCounter",
        interactionType: "https://schema.org/FollowAction",
        userInteractionCount: stats.followersCount,
      },
      {
        "@type": "InteractionCounter",
        interactionType: "https://schema.org/LikeAction",
        userInteractionCount: stats.totalLikes,
      },
    ],
    agentInteractionStatistic: {
      "@type": "InteractionCounter",
      interactionType: "https://schema.org/WriteAction",
      userInteractionCount: stats.postsCount,
    },
  };

  if (user.id) mainEntity.identifier = user.id;
  if (user.avatar) mainEntity.image = user.avatar;
  if (user.sameAs && user.sameAs.length) mainEntity.sameAs = user.sameAs;
  if (user.location) mainEntity.homeLocation = { "@type": "Place", name: user.location };
  const knowsAbout = [user.category, user.tagline].filter(Boolean);
  if (knowsAbout.length) mainEntity.knowsAbout = knowsAbout.length === 1 ? knowsAbout[0] : knowsAbout;

  const profilePageNode = {
    "@type": "ProfilePage",
    "@id": pageUrl,
    url: pageUrl,
    mainEntity,
  };
  if (user.createdAt) profilePageNode.dateCreated = user.createdAt;
  if (dateModified) profilePageNode.dateModified = dateModified;

  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "@id": `${siteOrigin}/#website`, name: "falconspido.com", url: siteOrigin },
      profilePageNode,
      {
        "@type": "BreadcrumbList",
        "@id": `${pageUrl}#breadcrumb`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: `${siteOrigin}/` },
          { "@type": "ListItem", position: 2, name: "Feed", item: `${siteOrigin}/feed` },
          { "@type": "ListItem", position: 3, name: user.displayName, item: pageUrl },
        ],
      },
    ],
  });
}

function buildProfileSsrHtml(profile, esc) {
  const { user, stats, posts } = profile;
  const initial = esc((user.displayName || user.username || "F").slice(0, 1).toUpperCase());
  const avatarHtml = user.avatar
    ? `<img class="prof-avatar" src="${esc(user.avatar)}" alt="${esc(user.displayName)}">`
    : `<div class="prof-avatar-fb">${initial}</div>`;

  const coverHtml = user.coverImage
    ? `<div class="prof-cover"><img src="${esc(user.coverImage)}" alt="${esc(user.displayName)} cover"></div>`
    : `<div class="prof-cover prof-cover-grad"></div>`;

  const roleLabel =
    user.accountType === "brand" ? "Brand" : user.accountType === "creator" ? "Creator" : "";
  const joinedLabel = user.createdAt ? formatMonthYear(user.createdAt) : "";

  const nicheBadges = [
    user.category ? `<span class="cat-chip">${esc(user.category)}</span>` : "",
    user.tagline ? `<span class="spec-chip">${esc(user.tagline)}</span>` : "",
  ].filter(Boolean).join("");

  const trustMeta = [
    user.verified ? `<span class="trust-pill is-verified">✓ Verified Creator</span>` : "",
    !user.verified && user.emailVerified ? `<span class="trust-pill is-email">✓ Email Verified</span>` : "",
    roleLabel ? `<span class="trust-pill">${esc(roleLabel)}</span>` : "",
    user.location ? `<span class="trust-pill">📍 ${esc(user.location)}</span>` : "",
    joinedLabel ? `<span class="trust-pill">Member since ${esc(joinedLabel)}</span>` : "",
  ].filter(Boolean).join("");

  const extLinks = [];
  if (user.website) {
    const cleanHost = user.website.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    extLinks.push(
      `<a class="ext-chip" href="${esc(user.website)}" target="_blank" rel="noopener noreferrer">🌐 ${esc(cleanHost)}</a>`
    );
  }
  for (const s of user.socials || []) {
    extLinks.push(
      `<a class="ext-chip" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.label)}</a>`
    );
  }

  const bioHtml = user.bio
    ? `<p class="prof-bio">${esc(user.bio)}</p>`
    : `<p class="prof-bio is-muted">${esc(buildFallbackBioText(user, posts, joinedLabel))}</p>`;

  const cardsHtml = posts.length
    ? posts
      .map((p, idx) => {
        const postHref = `/post/${encodeURIComponent(p.id)}`;
        const mediaNode =
          p.kind === "video"
            ? p.thumbUrl
              ? `<img src="${esc(p.thumbUrl)}" alt="${esc(p.title)}"${idx < 3 ? ' fetchpriority="high"' : ' loading="lazy"'}>`
              : `<video src="${esc(p.mediaUrl)}" muted playsinline preload="metadata"></video>`
            : `<img src="${esc(p.mediaUrl)}" alt="${esc(p.title)}"${idx < 3 ? ' fetchpriority="high"' : ' loading="lazy"'}>`;
        return `<a class="pgrid-card" href="${postHref}" data-post-id="${esc(p.id)}" data-kind="${esc(p.kind)}">
  <div class="pgrid-media">${mediaNode}<span class="pgrid-badge${p.kind === "video" ? " is-video" : ""}">${p.kind === "video" ? "▶ Video" : "Photo"}</span></div>
  <div class="pgrid-body">
    <h2 class="pgrid-title">${esc(p.title)}</h2>
    <div class="pgrid-meta"><span>♥ ${p.likesCount}</span><span>💬 ${p.commentsCount}</span><span>👁 ${p.views}</span><span>${esc(formatDisplayDate(p.createdAt))}</span></div>
  </div>
</a>`;
      })
      .join("\n")
    : `<div class="empty-box"><h2>No media posts published yet</h2><p>Browse the latest creator uploads on <a href="/feed">falconspido.com/feed</a>.</p></div>`;

  return `<section class="prof-hero">
  ${coverHtml}
  <div class="prof-hero-body">
    <div class="prof-top">
      <div class="prof-av-wrap">${avatarHtml}${user.verified ? `<span class="prof-vshield" title="Verified Creator">✓</span>` : ""}</div>
      <div class="prof-id">
        <div class="prof-name-row"><h1 class="prof-h1">${esc(user.displayName)}</h1>${user.verified ? `<span class="vbadge" title="Verified">✓</span>` : ""}</div>
        <div class="prof-handle">@${esc(user.username)}</div>
        ${nicheBadges ? `<div class="prof-niche-row">${nicheBadges}</div>` : ""}
      </div>
      <div class="prof-actions">
        <a href="/user/update" class="pill-btn is-primary" id="editProfileBtn" hidden>✏️ Update Profile</a>
        <button type="button" class="pill-btn" id="shareProfileBtn">Share Profile</button>
        <a href="/feed" class="pill-btn">All Feed →</a>
      </div>
    </div>
    <div class="prof-trust-row">${trustMeta}</div>
    <div class="prof-counts" aria-label="Profile counts">
      <span><strong>${stats.postsCount}</strong> ${stats.postsCount === 1 ? "post" : "posts"}</span>
      <span class="dot-sep" aria-hidden="true">·</span>
      <span><strong>${stats.followersCount}</strong> ${stats.followersCount === 1 ? "follower" : "followers"}</span>
      <span class="dot-sep" aria-hidden="true">·</span>
      <span><strong>${stats.followingCount}</strong> following</span>
    </div>
    ${bioHtml}
    ${extLinks.length ? `<div class="prof-links">${extLinks.join("")}</div>` : ""}
  </div>
</section>
<section class="prof-gallery">
  <div class="prof-gallery-head">
    <div class="prof-tabs" role="tablist" aria-label="Creator posts filter">
      <button type="button" class="tab-btn" data-kind="all" aria-pressed="true">All (${stats.postsCount})</button>
      <button type="button" class="tab-btn" data-kind="video" aria-pressed="false">Videos (${stats.videosCount})</button>
      <button type="button" class="tab-btn" data-kind="image" aria-pressed="false">Photos (${stats.photosCount})</button>
    </div>
    <div class="prof-view-controls">
      <button type="button" class="pill-btn" id="backToGridBtn" hidden>← Back to Grid</button>
      <div class="seg" role="group" aria-label="Profile layout">
        <button type="button" data-pview="grid" aria-pressed="true">Grid</button>
        <button type="button" data-pview="stream" aria-pressed="false">Feed</button>
      </div>
    </div>
  </div>
  <div class="pgrid" id="profilePostsGrid">${cardsHtml}</div>
  <div class="pstream" id="profilePostsStream" hidden></div>
</section>`;
}

export async function handleProfileRequest(req, res, reqUrl, pathname, deps) {
  if (pathname === "/profile" || pathname === "/profile/" || pathname === "/profile.html") {
    const qs = reqUrl.search || "";
    res.writeHead(301, {
      Location: `/feed${qs}`,
      "Cache-Control": "public, max-age=3600",
    });
    res.end();
    return true;
  }

  if (pathname.startsWith("/profile/") && pathname.endsWith("/") && pathname.length > 9) {
    const qs = reqUrl.search || "";
    res.writeHead(301, {
      Location: `${pathname.slice(0, -1)}${qs}`,
      "Cache-Control": "public, max-age=3600",
    });
    res.end();
    return true;
  }

  if (pathname === "/api/profile") {
    const uname = (reqUrl.searchParams.get("username") || reqUrl.searchParams.get("name") || "").trim();
    const result = await fetchPublicProfileFromBackend(uname, deps);
    const jsonBody = JSON.stringify({
      success: result.status === 200,
      profile: result.profile,
    });
    if (result.status !== 200) {
      deps.sendNoStoreResponse(res, result.status, "application/json; charset=utf-8", jsonBody);
      return true;
    }
    if (isFresh) {
    deps.sendNoStoreResponse(res, 200, "text/html; charset=utf-8", html);
    return true;
  }

  deps.sendCachedResponse(req, res, {
      contentType: "application/json; charset=utf-8",
      body: jsonBody,
      browserMaxAge: 120,
      browserSwr: 300,
      cdnMaxAge: 600,
      cdnSwr: 86400,
      tags: [`profile-${result.profile.user.username.toLowerCase()}`, "profile-page"],
      robotsTag: "noindex",
    });
    return true;
  }

  if (!pathname.startsWith("/profile/")) {
    return false;
  }

  const uname = pathname.slice("/profile/".length).trim().replace(/^@+/, "");
  if (!uname || uname.includes("/")) {
    deps.sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    return true;
  }

  const profileFile = deps.firstExistingFile(PROFILE_HTML_PATHS);
  if (!profileFile) {
    deps.sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    return true;
  }

  const isFresh =
    reqUrl.searchParams.get("updated") === "1" || reqUrl.searchParams.get("fresh") === "1";
  const fetched = await fetchPublicProfileFromBackend(uname, deps, { fresh: isFresh });
  if (fetched.status === 404) {
    deps.sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Creator Not Found");
    return true;
  }

  let html = fs.readFileSync(profileFile, "utf-8");
  if (!fetched.profile) {
    deps.sendNoStoreResponse(res, 503, "text/html; charset=utf-8", html);
    return true;
  }

  const profile = fetched.profile;
  const { user, stats } = profile;
  const pageUrl = `${deps.SITE_ORIGIN}/profile/${encodeURIComponent(user.username)}`;
  const titleTag = `${user.displayName} (@${user.username}) | falconspido.com`;
  const desc = buildProfileSeoDescription(profile);
  const ogImg = user.avatar || user.coverImage || deps.DEFAULT_COVER;
  const esc = deps.escapeHtml;

  html = html.replace(
    /<title id="metaTitle">[\s\S]*?<\/title>/i,
    `<title id="metaTitle">${esc(titleTag)}</title>`
  );
  html = deps.replaceMetaTag(html, /(<meta name="description" id="metaDesc" content=")[^"]*(")/i, desc);
  html = deps.replaceMetaTag(
    html,
    /(<meta name="robots" id="robotsMeta" content=")[^"]*(")/i,
    "index, follow, max-image-preview:large, max-video-preview:-1, max-snippet:-1"
  );
  html = deps.replaceMetaTag(html, /(<link rel="canonical" id="canonicalLink" href=")[^"]*(")/i, pageUrl);
  html = deps.replaceMetaTag(html, /(<meta property="og:url" id="ogUrlMeta" content=")[^"]*(")/i, pageUrl);
  html = deps.replaceMetaTag(html, /(<meta property="og:title" id="ogTitleMeta" content=")[^"]*(")/i, titleTag);
  html = deps.replaceMetaTag(html, /(<meta property="og:description" id="ogDescMeta" content=")[^"]*(")/i, desc);
  html = deps.replaceMetaTag(html, /(<meta property="og:image" id="ogImageMeta" content=")[^"]*(")/i, ogImg);
  html = deps.replaceMetaTag(html, /(<meta name="twitter:title" id="twTitleMeta" content=")[^"]*(")/i, titleTag);
  html = deps.replaceMetaTag(html, /(<meta name="twitter:description" id="twDescMeta" content=")[^"]*(")/i, desc);
  html = deps.replaceMetaTag(html, /(<meta name="twitter:image" id="twImageMeta" content=")[^"]*(")/i, ogImg);

  const jsonLd = buildProfileSsrJsonLd(profile, deps.SITE_ORIGIN).replace(/<\/script/gi, "<\\/script");
  html = html.replace(
    /<script type="application\/ld\+json" id="profileSchemaJsonLd">[\s\S]*?<\/script>/i,
    `<script type="application/ld+json" id="profileSchemaJsonLd">\n${jsonLd}\n</script>`
  );

  html = html.replace(
    /<span id="crumbCurrent">[\s\S]*?<\/span>/i,
    `<span id="crumbCurrent">@${esc(user.username)}</span>`
  );
  html = html.replace(
    /<span id="statusText">[\s\S]*?<\/span>/i,
    `<span id="statusText">${stats.postsCount} ${stats.postsCount === 1 ? "post" : "posts"} · ${stats.followersCount} ${stats.followersCount === 1 ? "follower" : "followers"}</span>`
  );
  html = html.replace(
    '<div id="profileContainer" aria-live="polite"></div>',
    `<div id="profileContainer" aria-live="polite">${buildProfileSsrHtml(profile, esc)}</div>`
  );

  const profileBoot = JSON.stringify(profile).replace(/<\/script/gi, "<\\/script");
  html = html.replace(
    "<!-- __SSR_PROFILE_BOOTSTRAP__ -->",
    `<script>window.__INITIAL_PROFILE_DATA__=${profileBoot};</script>`
  );

  if (isFresh) {
    deps.sendNoStoreResponse(res, 200, "text/html; charset=utf-8", html);
    return true;
  }

  deps.sendCachedResponse(req, res, {
    contentType: "text/html; charset=utf-8",
    body: html,
    browserMaxAge: 120,
    browserSwr: 300,
    cdnMaxAge: 600,
    cdnSwr: 86400,
    tags: [`profile-${user.username.toLowerCase()}`, "profile-page"],
  });
  return true;
}

