import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { handleProfileRequest } from "./profileHandler.js";
import { handleTagRequest, buildTagHref } from "./tagHandler.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SITE_ORIGIN = "https://www.falconspido.com";
const DEFAULT_COVER = `${SITE_ORIGIN}/assets/falconspido-og-cover.png`;
const SITE_LOGO = `${SITE_ORIGIN}/assets/falconspido-logo-600.png`;
const DEFAULT_BACKEND_API = "https://backend-k-web.vercel.app";
const CUTOFF_MS = Date.parse("2026-11-24T18:30:00.000Z"); // 25 Nov 2026 00:00 IST
const FEED_CACHE_TTL_MS = 180 * 1000; // 3 minutes in-memory
const SINGLE_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes in-memory

let _feedCache = { apiBase: "", ts: 0, posts: null };
const _singleCache = new Map();

function buildWeakEtag(payload) {
  const hash = crypto.createHash("sha1").update(payload).digest("base64url").slice(0, 20);
  return `W/"${hash}"`;
}

function matchesIfNoneMatch(req, etag) {
  const header = req && req.headers && req.headers["if-none-match"];
  if (!header || typeof header !== "string") return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const normalizedTarget = etag.replace(/^W\//i, "");
  return trimmed.split(",").some((candidate) => {
    const clean = candidate.trim();
    return clean === etag || clean.replace(/^W\//i, "") === normalizedTarget;
  });
}

function sendCachedResponse(
  req,
  res,
  {
    statusCode = 200,
    contentType,
    body,
    browserMaxAge = 60,
    browserSwr = 120,
    cdnMaxAge = 300,
    cdnSwr = 3600,
    tags = [],
    robotsTag = "",
  }
) {
  const etag = buildWeakEtag(body);
  const headers = {
    "Content-Type": contentType,
    ETag: etag,
    "Cache-Control": `public, max-age=${browserMaxAge}, stale-while-revalidate=${browserSwr}`,
    "Vercel-CDN-Cache-Control": `public, max-age=${cdnMaxAge}, stale-while-revalidate=${cdnSwr}`,
  };
  if (Array.isArray(tags) && tags.length > 0) {
    headers["Vercel-Cache-Tag"] = tags.join(", ");
  }
  if (robotsTag) {
    headers["X-Robots-Tag"] = robotsTag;
  }

  if (statusCode === 200 && matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, headers);
    return res.end();
  }

  res.writeHead(statusCode, headers);
  return res.end(req.method === "HEAD" ? undefined : body);
}

function sendNoStoreResponse(res, statusCode, contentType, body, { robotsTag = "noindex" } = {}) {
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Vercel-CDN-Cache-Control": "no-store",
  };
  if (robotsTag) {
    headers["X-Robots-Tag"] = robotsTag;
  }
  res.writeHead(statusCode, headers);
  return res.end(body);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
};

function escapeXml(str) {
  return String(str || "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getConfiguredBackendBase() {
  const raw = (
    process.env.BACKEND_API_BASE ||
    process.env.VERCEL_BACKEND_URL ||
    process.env.API_BASE ||
    DEFAULT_BACKEND_API
  )
    .trim()
    .replace(/\/+$/, "");
  if (!raw || /onrender\.com/i.test(raw) || !/^https?:\/\//i.test(raw)) {
    return DEFAULT_BACKEND_API;
  }
  return raw;
}

function safeMediaUrl(raw, apiBase) {
  if (!raw || typeof raw !== "string") return "";
  const s = raw.trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("/") && apiBase) return apiBase + s;
  return "";
}

function parseTimestampMs(post) {
  const ts = Date.parse(post && post.createdAt);
  if (Number.isFinite(ts)) return ts;
  const id = String((post && post._id) || "");
  if (/^[a-f0-9]{24}$/i.test(id)) {
    return parseInt(id.slice(0, 8), 16) * 1000;
  }
  return NaN;
}

function normalizeServerPost(post, apiBase, enforceCutoff = true) {
  if (!post || !post._id) return null;
  const ts = parseTimestampMs(post);
  if (!Number.isFinite(ts)) return null;
  if (enforceCutoff && ts < CUTOFF_MS) return null;

  const mediaUrl = safeMediaUrl(
    post.media || post.mediaUrl || (post.medias && post.medias.url) || "",
    apiBase
  );
  if (!mediaUrl || /(youtube\.com|youtu\.be)/i.test(mediaUrl)) return null;

  const mt = String(post.mediaType || "").toLowerCase();
  const isVideo = mt.startsWith("video") || /\.(mp4|mov|webm|mkv|m4v)(\?|#|$)/i.test(mediaUrl);
  const isPhoto =
    !isVideo &&
    (mt.startsWith("image") || /\.(jpe?g|png|webp|gif|avif|bmp|svg)(\?|#|$)/i.test(mediaUrl));

  if (!isVideo && !isPhoto) return null;

  const tags = Array.isArray(post.tags)
    ? post.tags.map((t) => String(t || "").replace(/^#+/, "").trim()).filter(Boolean)
    : Array.isArray(post.hashtags)
      ? post.hashtags.map((h) => String(h || "").replace(/^#+/, "").trim()).filter(Boolean)
      : [];

  return {
    id: String(post._id),
    kind: isVideo ? "video" : "image",
    mediaUrl,
    thumbUrl: safeMediaUrl(post.thumbnail || (isPhoto ? mediaUrl : ""), apiBase),
    title: String(post.title || "").trim() || `Latest ${isVideo ? "Video" : "Photo"} on falconspido.com`,
    description: String(post.description || "").trim(),
    tags,
    location: String(post.location || "").trim(),
    duration: Number(post.duration || 0),
    width: Number(post.width || 1280),
    height: Number(post.height || 720),
    views: Number(post.views || 0),
    likesCount: Array.isArray(post.likes) ? post.likes.length : Number(post.likes || 0),
    commentsCount: Array.isArray(post.comments) ? post.comments.length : Number(post.commentCount || 0),
    comments: Array.isArray(post.comments) ? post.comments : [],
    createdAt: post.createdAt || new Date(ts).toISOString(),
    updatedAt: post.updatedAt || post.createdAt || new Date(ts).toISOString(),
    createdMs: ts,
    user: {
      username: String((post.userId && (post.userId.username || post.userId.name)) || "falconspido"),
      handle: String((post.userId && post.userId.username) || "").trim(),
      avatar: safeMediaUrl(post.userId && (post.userId.profilePicture || post.userId.profilePic || post.userId.avatar), apiBase),
      verified: Boolean(post.userId && (post.userId.isVerified || post.userId.isEmailVerified)),
    },
    raw: post,
  };
}

function compactFeedPostForBootstrap(post) {
  if (!post || typeof post !== "object") return post;
  const slimComments = Array.isArray(post.comments)
    ? post.comments.map((c) => ({
        CommentText: c && c.CommentText ? c.CommentText : "",
        text: c && c.text ? c.text : "",
        userId: c && c.userId
          ? {
              username: c.userId.username || "",
              name: c.userId.name || "",
            }
          : undefined,
      }))
    : [];
  const likesCount = Array.isArray(post.likes) ? post.likes.length : Number(post.likes || 0);
  const uid = post.userId && typeof post.userId === "object"
    ? {
        username: post.userId.username || "",
        name: post.userId.name || "",
        profilePicture: post.userId.profilePicture || "",
        profilePic: post.userId.profilePic || "",
        avatar: post.userId.avatar || "",
        isVerified: Boolean(post.userId.isVerified),
        isEmailVerified: Boolean(post.userId.isEmailVerified),
      }
    : undefined;

  return {
    _id: post._id,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    isPinned: Boolean(post.isPinned),
    media: post.media,
    mediaUrl: post.mediaUrl,
    medias: post.medias && post.medias.url ? { url: post.medias.url } : undefined,
    mediaType: post.mediaType,
    thumbnail: post.thumbnail,
    title: post.title,
    description: post.description,
    tags: Array.isArray(post.tags) ? post.tags : undefined,
    hashtags: Array.isArray(post.hashtags) ? post.hashtags : undefined,
    location: post.location,
    duration: post.duration,
    width: post.width,
    height: post.height,
    views: Number(post.views || 0),
    likes: likesCount,
    comments: slimComments,
    userId: uid,
  };
}

async function fetchWithRetry(url, { timeoutMs = 5500, retryTimeoutMs = 3500 } = {}) {
  let lastRes = null;
  const timeouts = [timeoutMs, retryTimeoutMs];
  for (let i = 0; i < timeouts.length; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeouts[i]) });
      if (res.status < 500 || i === timeouts.length - 1) {
        return res;
      }
      lastRes = res;
    } catch (err) {
      if (i === timeouts.length - 1) {
        if (lastRes) return lastRes;
        throw err;
      }
    }
  }
  return lastRes;
}

async function fetchLiveFeedFromBackend() {
  const apiBase = getConfiguredBackendBase();

  if (
    _feedCache.posts &&
    _feedCache.apiBase === apiBase &&
    Date.now() - _feedCache.ts < FEED_CACHE_TTL_MS
  ) {
    return _feedCache.posts;
  }

  try {
    let res = await fetchWithRetry(`${apiBase}/fondpeace/feed?page=1&limit=50&sort=latest&compact=1`);
    if (res.status === 404) {
      res = await fetchWithRetry(`${apiBase}/post/feed/for-you?page=1&limit=50`);
    }
    if (!res.ok) {
      return _feedCache.apiBase === apiBase ? _feedCache.posts : null;
    }

    const data = await res.json();
    const rawList = Array.isArray(data) ? data : Array.isArray(data.posts) ? data.posts : [];

    const seen = new Set();
    const clean = [];
    for (const r of rawList) {
      const n = normalizeServerPost(r, apiBase, true);
      if (n && !seen.has(n.id)) {
        seen.add(n.id);
        clean.push(n);
      }
    }
    clean.sort((a, b) => (b.createdMs !== a.createdMs ? b.createdMs - a.createdMs : b.id.localeCompare(a.id)));

    if (clean.length) {
      _feedCache = { apiBase, ts: Date.now(), posts: clean };
    }
    return clean;
  } catch {
    return _feedCache.apiBase === apiBase ? _feedCache.posts : null;
  }
}

async function fetchSinglePostFromBackend(id) {
  if (!id || !/^[a-zA-Z0-9_-]{6,64}$/.test(id)) {
    return { status: 404, post: null, related: [] };
  }
  const apiBase = getConfiguredBackendBase();
  const cacheKey = `${apiBase}:${id}`;
  const cached = _singleCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SINGLE_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const res = await fetchWithRetry(`${apiBase}/post/single/${encodeURIComponent(id)}`);
    if (res.status === 404) {
      return { status: 404, post: null, related: [] };
    }
    if (!res.ok) {
      return cached ? cached.data : { status: res.status, post: null, related: [] };
    }
    const payload = await res.json();
    if (!payload || !payload.post) {
      return { status: 404, post: null, related: [] };
    }
    const result = {
      status: 200,
      post: payload.post,
      related: Array.isArray(payload.related) ? payload.related : [],
    };
    if (_singleCache.size >= 200) {
      const oldestKey = _singleCache.keys().next().value;
      if (oldestKey !== undefined) _singleCache.delete(oldestKey);
    }
    _singleCache.set(cacheKey, { ts: Date.now(), data: result });
    return result;
  } catch {
    return cached ? cached.data : { status: 502, post: null, related: [] };
  }
}

function formatIsoDur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  if (!s) return undefined;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `PT${h ? `${h}H` : ""}${m ? `${m}M` : ""}${r || (!h && !m) ? `${r}S` : ""}`;
}

function buildSsrJsonLd() {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${SITE_ORIGIN}/#website`,
        name: "falconspido.com",
        url: SITE_ORIGIN,
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${SITE_ORIGIN}/feed#breadcrumb`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Feed", item: `${SITE_ORIGIN}/feed` },
        ],
      },
      {
        "@type": "CollectionPage",
        "@id": `${SITE_ORIGIN}/feed#webpage`,
        name: "Feed — Latest Photos & Videos | falconspido.com",
        url: `${SITE_ORIGIN}/feed`,
        description: "Latest photos, short videos, and creator reels on falconspido.com sorted newest-first.",
        isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        breadcrumb: { "@id": `${SITE_ORIGIN}/feed#breadcrumb` },
      },
    ],
  });
}

function buildSsrArticlesHtml(posts) {
  const cards = posts
    .slice(0, 25)
    .map((p, idx) => {
      const postHref = `/post/${encodeURIComponent(p.id)}`;
      const titleText = p.title || p.description || `${p.user.username} ${p.kind}`;
      const creatorHtml = p.user.handle
        ? `<a class="username" href="/profile/${encodeURIComponent(p.user.handle)}">${escapeHtml(p.user.username)}</a>`
        : `<span class="username">${escapeHtml(p.user.username)}</span>`;
      const mediaHtml =
        p.kind === "video"
          ? `<video controls muted playsinline preload="metadata"${p.thumbUrl ? ` poster="${escapeHtml(p.thumbUrl)}"` : ""}><source src="${escapeHtml(p.mediaUrl)}" type="video/mp4"></video>`
          : `<img src="${escapeHtml(p.mediaUrl)}" alt="${escapeHtml(titleText)}"${idx === 0 ? ' fetchpriority="high"' : ' loading="lazy"'}>`;

      return `<article class="card" id="post-${escapeHtml(p.id)}" data-post-id="${escapeHtml(p.id)}">
  <div class="card-head">
    <div class="creator">
      <div class="creator-row">${creatorHtml}</div>
      <div class="subline"><time datetime="${escapeHtml(p.createdAt)}">${escapeHtml(p.createdAt.slice(0, 10))}</time> · <a class="post-link" href="${postHref}" rel="bookmark">Open ↗</a></div>
    </div>
    <span class="type-badge${p.kind === "video" ? " is-video" : ""}">${p.kind === "video" ? "Video" : "Photo"}</span>
  </div>
  <div class="stage ${p.kind === "video" ? "is-video" : "is-photo"}">${mediaHtml}</div>
  <div class="caption-box"><h2 class="caption-title"><a href="${postHref}">${escapeHtml(titleText)}</a></h2>${p.description ? `<p>${escapeHtml(p.description)}</p>` : ""}</div>
</article>`;
    })
    .join("\n");

  return `<div class="stream">${cards}</div>`;
}

function buildConciseSeoTitle(rawTitle, kind) {
  let base = String(rawTitle || "").replace(/#[\p{L}\p{N}_]+/gu, "").replace(/\s+/g, " ").trim();
  if (!base) base = String(rawTitle || "").replace(/\s+/g, " ").trim();
  if (!base) base = `Latest ${kind === "video" ? "Video" : "Photo"}`;
  base = base.replace(/^[\s\-–—|:.,;!?]+|[\s\-–—|:.,;!?]+$/g, "").trim();
  if (!base) base = `Latest ${kind === "video" ? "Video" : "Photo"}`;
  const maxLen = 60;
  if (base.length > maxLen) {
    let cut = base.slice(0, maxLen).trim();
    const sp = cut.lastIndexOf(" ");
    if (sp >= 28) cut = cut.slice(0, sp);
    base = `${cut.replace(/[\s\-–—|:.,;!?]+$/g, "")}…`;
  }
  return `${base} - falconspido.com`;
}

function buildSinglePostSeoDescription(p) {
  const source = String(p.description || p.title || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!source) {
    const verb = p.kind === "video" ? "Watch this video" : "View this photo";
    return `${verb} uploaded by ${p.user.username} on falconspido.com.`;
  }
  const maxLen = 158;
  if (source.length <= maxLen) return source;
  let cut = source.slice(0, maxLen).trim();
  const sp = cut.lastIndexOf(" ");
  if (sp >= 80) cut = cut.slice(0, sp);
  return `${cut.replace(/[\s\-–—|:.,;!?]+$/g, "")}…`;
}

function buildSinglePostSsrJsonLd(p) {
  const pageUrl = `${SITE_ORIGIN}/post/${encodeURIComponent(p.id)}`;
  const desc = buildSinglePostSeoDescription(p);
  const keywords = (p.tags && p.tags.length ? p.tags.join(", ") : p.title.split(/\s+/).filter(Boolean).slice(0, 10).join(", "));
  const thumb = p.thumbUrl || (p.kind === "image" ? p.mediaUrl : DEFAULT_COVER) || DEFAULT_COVER;
  const interactionStatistic = [
    { "@type": "InteractionCounter", interactionType: { "@type": "LikeAction" }, userInteractionCount: p.likesCount },
    { "@type": "InteractionCounter", interactionType: { "@type": "CommentAction" }, userInteractionCount: p.commentsCount },
    { "@type": "InteractionCounter", interactionType: { "@type": "WatchAction" }, userInteractionCount: p.views },
  ];
  const publisher = {
    "@type": "Organization",
    name: "falconspido.com",
    url: SITE_ORIGIN,
    logo: { "@type": "ImageObject", url: SITE_LOGO, width: 600, height: 600 },
  };

  const authorObj = { "@type": "Person", name: p.user.username };
  if (p.user.handle) authorObj.url = `${SITE_ORIGIN}/profile/${encodeURIComponent(p.user.handle)}`;

  let mediaObj;
  if (p.kind === "video") {
    mediaObj = {
      "@type": "VideoObject",
      "@id": `${pageUrl}#video`,
      url: pageUrl,
      name: p.title,
      headline: p.title,
      description: desc,
      thumbnailUrl: thumb,
      contentUrl: p.mediaUrl,
      embedUrl: pageUrl,
      uploadDate: p.createdAt,
      datePublished: p.createdAt,
      dateModified: p.updatedAt,
      width: p.width || 1280,
      height: p.height || 720,
      encodingFormat: "video/mp4",
      publisher,
      author: authorObj,
      creator: authorObj,
      interactionStatistic,
      keywords,
      isFamilyFriendly: true,
      potentialAction: { "@type": "WatchAction", target: pageUrl },
      mainEntityOfPage: { "@type": "WebPage", "@id": pageUrl },
    };
    const dur = formatIsoDur(p.duration);
    if (dur) mediaObj.duration = dur;
  } else {
    mediaObj = {
      "@type": "ImageObject",
      "@id": `${pageUrl}#image`,
      url: pageUrl,
      name: p.title,
      headline: p.title,
      description: desc,
      contentUrl: p.mediaUrl,
      thumbnailUrl: thumb,
      datePublished: p.createdAt,
      dateModified: p.updatedAt,
      publisher,
      author: authorObj,
      interactionStatistic,
      keywords,
      isFamilyFriendly: true,
      potentialAction: { "@type": "ViewAction", target: pageUrl },
      mainEntityOfPage: { "@type": "WebPage", "@id": pageUrl },
    };
  }

  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "@id": `${SITE_ORIGIN}/#website`, name: "falconspido.com", url: SITE_ORIGIN },
      {
        "@type": "BreadcrumbList",
        "@id": `${pageUrl}#breadcrumb`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Feed", item: `${SITE_ORIGIN}/feed` },
          { "@type": "ListItem", position: 3, name: p.title, item: pageUrl },
        ],
      },
      mediaObj,
    ],
  });
}

function buildSinglePostSsrHtml(p) {
  const mediaHtml =
    p.kind === "video"
      ? `<video controls playsinline preload="metadata"${p.thumbUrl ? ` poster="${escapeHtml(p.thumbUrl)}"` : ""}><source src="${escapeHtml(p.mediaUrl)}" type="video/mp4"></video>`
      : `<img src="${escapeHtml(p.mediaUrl)}" alt="${escapeHtml(p.title)}">`;

  const tagsHtml = (p.tags || [])
    .map((t) => `<a class="tag-pill" href="${buildTagHref(t)}">#${escapeHtml(t)}</a>`)
    .join("");

  const profileHref = p.user.handle ? `/profile/${encodeURIComponent(p.user.handle)}` : "";
  const avNode = `<div class="avatar-fallback">${escapeHtml((p.user.username || "F").slice(0, 1).toUpperCase())}</div>`;
  const avatarHtml = profileHref ? `<a class="avatar-link" href="${profileHref}">${avNode}</a>` : avNode;
  const userNameHtml = profileHref
    ? `<a class="username" href="${profileHref}">${escapeHtml(p.user.username)}</a>`
    : `<span class="username">${escapeHtml(p.user.username)}</span>`;

  return `<article class="post-card" data-post-id="${escapeHtml(p.id)}">
  <div class="card-head">
    ${avatarHtml}
    <div class="creator">
      <div class="creator-row">${userNameHtml}</div>
      <div class="subline"><time datetime="${escapeHtml(p.createdAt)}">${escapeHtml(p.createdAt.slice(0, 10))}</time>${p.location ? ` · <span>${escapeHtml(p.location)}</span>` : ""}</div>
    </div>
    <span class="type-badge${p.kind === "video" ? " is-video" : ""}">${p.kind === "video" ? "Video" : "Photo"}</span>
  </div>
  <div class="stage ${p.kind === "video" ? "is-video" : "is-photo"}">${mediaHtml}</div>
  <div class="post-body">
    <h1 class="post-h1">${escapeHtml(p.title)}</h1>
    ${p.description ? `<p class="post-desc">${escapeHtml(p.description)}</p>` : ""}
    ${tagsHtml ? `<div class="tags-row">${tagsHtml}</div>` : ""}
    <div class="interact-bar"><div class="interact-left"><span>♥ ${p.likesCount}</span><span>💬 ${p.commentsCount}</span><span class="views-stat">👁 ${p.views} views</span></div></div>
    <div class="feed-back-row"><a class="feed-back-link" href="/feed">← View all latest photos &amp; videos on Feed</a><span style="font-size:.78rem;color:var(--mute);font-weight:600">/post/${escapeHtml(p.id)}</span></div>
  </div>
</article>`;
}

function buildRelatedSsrHtml(relatedList, apiBase, excludeId) {
  const clean = (relatedList || [])
    .map((r) => normalizeServerPost(r, apiBase, false))
    .filter((r) => r && r.id !== excludeId)
    .slice(0, 8);
  if (!clean.length) return "";

  const cards = clean
    .map((r) => {
      const thumb = r.thumbUrl
        ? `<img src="${escapeHtml(r.thumbUrl)}" alt="${escapeHtml(r.title)}" loading="lazy">`
        : `<video src="${escapeHtml(r.mediaUrl)}" muted playsinline preload="metadata"></video>`;
      return `<a class="rel-card" href="/post/${encodeURIComponent(r.id)}">
  <div class="rel-media">${thumb}<span class="rel-badge">${r.kind === "video" ? "Video" : "Photo"}</span></div>
  <div class="rel-body">
    <div class="rel-title">${escapeHtml(r.title)}</div>
    <div class="rel-stats"><span>♥ ${r.likesCount}</span><span>💬 ${r.commentsCount}</span><span>👁 ${r.views}</span></div>
  </div>
</a>`;
    })
    .join("\n");

  return `<div class="related-head"><h2>Related Posts</h2><span>More photos &amp; videos</span></div><div class="related-grid">${cards}</div>`;
}

// IMPORTANT: Never add individual /post/<id> URLs to sitemap.xml (discovered from /feed links only).
function buildSitemapXml(posts) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const feedLastMod = safePosts.length && safePosts[0].createdAt ? safePosts[0].createdAt : "2026-11-26";

  const imageBlocks = [];
  const videoBlocks = [];

  for (const p of safePosts) {
    if (!/^https?:\/\//i.test(p.mediaUrl)) continue;
    if (p.kind === "image" && imageBlocks.length < 25) {
      imageBlocks.push(
`    <image:image>
      <image:loc>${escapeXml(p.mediaUrl)}</image:loc>
    </image:image>`
      );
    } else if (p.kind === "video" && videoBlocks.length < 25) {
      const titleText = (p.title || p.description || `${p.user.username} on falconspido.com`).slice(0, 100);
      const descText = (p.description || p.title || "Watch the latest video on falconspido.com.").slice(0, 2048);
      const dur = Number.isFinite(p.duration) && p.duration >= 1 && p.duration <= 28800
        ? `\n      <video:duration>${Math.round(p.duration)}</video:duration>`
        : "";
      videoBlocks.push(
`    <video:video>
      <video:thumbnail_loc>${escapeXml(p.thumbUrl || DEFAULT_COVER)}</video:thumbnail_loc>
      <video:title>${escapeXml(titleText)}</video:title>
      <video:description>${escapeXml(descText)}</video:description>
      <video:content_loc>${escapeXml(p.mediaUrl)}</video:content_loc>
      <video:publication_date>${escapeXml(p.createdAt)}</video:publication_date>${dur}
    </video:video>`
      );
    }
  }

  const feedMedia = [...videoBlocks, ...imageBlocks].join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>${SITE_ORIGIN}/</loc>
    <lastmod>2026-12-07</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${SITE_ORIGIN}/feed</loc>
    <lastmod>${escapeXml(feedLastMod)}</lastmod>
    <changefreq>hourly</changefreq>
    <priority>0.9</priority>${feedMedia ? `\n${feedMedia}` : ""}
  </url>
</urlset>
`;
}

function firstExistingFile(paths) {
  for (const p of paths) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

const FEED_HTML_PATHS = [
  path.join(__dirname, "..", "feed.html"),
  path.join(__dirname, "..", "web", "public", "feed.html"),
];
const POST_HTML_PATHS = [
  path.join(__dirname, "..", "post.html"),
  path.join(__dirname, "..", "web", "public", "post.html"),
];
const INDEX_HTML_PATHS = [
  path.join(__dirname, "..", "index.html"),
  path.join(__dirname, "..", "web", "public", "index.html"),
  path.join(__dirname, "..", "web", "index.html"),
];

function resolvePublicFile(pathname) {
  const clean = path.posix.normalize(pathname);
  if (clean.includes("..")) return null;

  if (clean === "/" || clean === "" || clean === "/index.html") {
    return firstExistingFile(INDEX_HTML_PATHS);
  }
  if (clean === "/feed") {
    return firstExistingFile(FEED_HTML_PATHS);
  }
  if (clean === "/post") {
    return firstExistingFile(POST_HTML_PATHS);
  }
  if (clean === "/about" || clean === "/contact" || clean === "/terms" || clean === "/privacy" || clean === "/login" || clean === "/signup") {
    const file = `${clean.slice(1)}.html`;
    return firstExistingFile([
      path.join(__dirname, "..", file),
      path.join(__dirname, "..", "web", "public", file),
    ]);
  }
  if (clean === "/robots.txt") return path.join(__dirname, "..", "robots.txt");
  if (clean === "/sitemap.xml") return path.join(__dirname, "..", "sitemap.xml");
  if (clean === "/favicon.ico") {
    return firstExistingFile([
      path.join(__dirname, "..", "favicon.ico"),
      path.join(__dirname, "..", "assets", "favicon.ico"),
      path.join(__dirname, "..", "web", "public", "favicon.ico"),
      path.join(__dirname, "..", "web", "public", "assets", "favicon.ico"),
    ]);
  }
  if (clean === "/apple-touch-icon.png" || clean === "/apple-touch-icon-precomposed.png") {
    return firstExistingFile([
      path.join(__dirname, "..", "assets", "apple-touch-icon.png"),
      path.join(__dirname, "..", "web", "public", "assets", "apple-touch-icon.png"),
    ]);
  }
  if (clean === "/favicon-48x48.png" || clean === "/favicon-96x96.png" || clean === "/favicon-192x192.png") {
    const file = clean.slice(1);
    return firstExistingFile([
      path.join(__dirname, "..", "assets", file),
      path.join(__dirname, "..", "web", "public", "assets", file),
    ]);
  }
  if (clean.startsWith("/videos/")) {
    const file = clean.slice("/videos/".length);
    if (!file || file.includes("/") || file.includes("\\")) return null;
    return firstExistingFile([
      path.join(__dirname, "..", "videos", file),
      path.join(__dirname, "..", "web", "public", "videos", file),
      path.join(__dirname, "..", "web", "videos", file),
    ]);
  }
  if (clean.startsWith("/assets/")) {
    const file = clean.slice("/assets/".length);
    if (!file || file.includes("/") || file.includes("\\")) return null;
    return firstExistingFile([
      path.join(__dirname, "..", "assets", file),
      path.join(__dirname, "..", "web", "public", "assets", file),
    ]);
  }
  return null;
}

function serveStaticFile(req, res, filePath) {
  const stats = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const totalSize = stats.size;
  const range = req.headers.range;
  const isDocOrManifest = ext === ".html" || ext === ".xml" || ext === ".txt";
  const browserMaxAge = isDocOrManifest ? 3600 : 604800; // 1h for HTML/XML/TXT, 7d for media/assets
  const cdnMaxAge = 2592000; // 30d Vercel CDN (auto-cleared on each new deployment)
  const etag = `W/"${totalSize}-${Math.trunc(stats.mtimeMs)}"`;

  if (range) {
    const parts = range.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end >= totalSize || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${totalSize}` });
      return res.end();
    }

    const chunkSize = end - start + 1;
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${totalSize}`,
      "Accept-Ranges": "bytes",
      "Content-Length": chunkSize,
      "Content-Type": contentType,
      ETag: etag,
      "Cache-Control": `public, max-age=${browserMaxAge}, stale-while-revalidate=86400`,
      "Vercel-CDN-Cache-Control": `public, max-age=${cdnMaxAge}, stale-while-revalidate=86400`,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  const staticHeaders = {
    "Content-Length": totalSize,
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Cache-Control": `public, max-age=${browserMaxAge}, stale-while-revalidate=86400`,
    "Vercel-CDN-Cache-Control": `public, max-age=${cdnMaxAge}, stale-while-revalidate=86400`,
  };

  if (matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, staticHeaders);
    return res.end();
  }

  res.writeHead(200, staticHeaders);
  if (req.method === "HEAD") {
    return res.end();
  }
  fs.createReadStream(filePath).pipe(res);
}

function replaceMetaTag(html, regex, val) {
  return html.replace(regex, (_, pre, post) => `${pre}${escapeHtml(val)}${post}`);
}

export async function handleRequest(req, res) {
  const host = req.headers.host || "localhost";
  const reqUrl = new URL(req.url, `http://${host}`);

  let pathname;
  try {
    pathname = decodeURIComponent(reqUrl.pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("400 Bad Request");
  }

  if (pathname === "/api/health" || pathname === "/healthz") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "X-Robots-Tag": "noindex",
    });
    return res.end(JSON.stringify({ status: "ok" }));
  }

  if (pathname === "/api/r2-proxy") {
    if (req.method !== "PUT") {
      return sendNoStoreResponse(res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "Method not allowed" }));
    }
    const signedUrl = String(req.headers["x-r2-signed-url"] || "").trim();
    let parsedTarget;
    try {
      parsedTarget = new URL(signedUrl);
    } catch {
      return sendNoStoreResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid signed URL" }));
    }
    if (
      parsedTarget.protocol !== "https:" ||
      !parsedTarget.hostname.endsWith(".r2.cloudflarestorage.com") ||
      !parsedTarget.searchParams.has("X-Amz-Signature")
    ) {
      return sendNoStoreResponse(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Forbidden target URL" }));
    }

    try {
      const maxBytes = 26 * 1024 * 1024;
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) {
          return sendNoStoreResponse(res, 413, "application/json; charset=utf-8", JSON.stringify({ error: "Payload too large" }));
        }
        chunks.push(chunk);
      }
      const bodyBuf = Buffer.concat(chunks);
      const contentType = req.headers["content-type"] || "application/octet-stream";
      const r2Res = await fetch(signedUrl, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: bodyBuf,
        signal: AbortSignal.timeout(60000),
      });
      if (!r2Res.ok) {
        const errText = await r2Res.text().catch(() => "");
        return sendNoStoreResponse(
          res,
          r2Res.status,
          "application/json; charset=utf-8",
          JSON.stringify({ error: `R2 upload failed (${r2Res.status})`, details: errText.slice(0, 200) })
        );
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      });
      return res.end(JSON.stringify({ ok: true }));
    } catch (proxyErr) {
      return sendNoStoreResponse(
        res,
        502,
        "application/json; charset=utf-8",
        JSON.stringify({ error: proxyErr?.message || "R2 proxy upload failed" })
      );
    }
  }

  if (pathname === "/feed.html" || pathname === "/feed/") {
    const qs = reqUrl.search || "";
    res.writeHead(301, {
      Location: `/feed${qs}`,
      "Cache-Control": "public, max-age=3600",
    });
    return res.end();
  }

  if (pathname === "/post.html" || pathname === "/post/") {
    const qs = reqUrl.search || "";
    res.writeHead(301, {
      Location: `/feed${qs}`,
      "Cache-Control": "public, max-age=3600",
    });
    return res.end();
  }

  const pageAliases = {
    "/about.html": "/about",
    "/about/": "/about",
    "/aboutus": "/about",
    "/contact.html": "/contact",
    "/contact/": "/contact",
    "/contactus": "/contact",
    "/terms.html": "/terms",
    "/terms/": "/terms",
    "/termcondition": "/terms",
    "/privacy.html": "/privacy",
    "/privacy/": "/privacy",
    "/privacypolicy": "/privacy",
    "/login.html": "/login",
    "/login/": "/login",
    "/signup.html": "/signup",
    "/signup/": "/signup",
    "/user/update/": "/user/update",
    "/user/update.html": "/user/update",
    "/edit": "/user/update",
    "/edit/": "/user/update",
    "/upload.html": "/upload",
    "/upload/": "/upload",
  };
  if (pageAliases[pathname]) {
    const qs = reqUrl.search || "";
    res.writeHead(301, {
      Location: `${pageAliases[pathname]}${qs}`,
      "Cache-Control": "public, max-age=3600",
    });
    return res.end();
  }

  if (pathname.startsWith("/post/") && pathname.endsWith("/") && pathname.length > 6) {
    const qs = reqUrl.search || "";
    res.writeHead(301, {
      Location: `${pathname.slice(0, -1)}${qs}`,
      "Cache-Control": "public, max-age=3600",
    });
    return res.end();
  }

  if (pathname === "/user/update" || pathname === "/upload") {
    const fileName = pathname === "/upload" ? "upload.html" : "user-update.html";
    const targetFile = firstExistingFile([
      path.join(__dirname, "..", fileName),
      path.join(__dirname, "..", "web", "public", fileName),
    ]);
    if (!targetFile) {
      return sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    }
    const html = fs.readFileSync(targetFile, "utf-8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Vercel-CDN-Cache-Control": "no-store",
    });
    return res.end(html);
  }

  // Keep auth ?redirect= variants out of GSC "Alternate page with proper canonical tag" without affecting clean /login or /signup
  if ((pathname === "/login" || pathname === "/signup") && reqUrl.searchParams.has("redirect")) {
    const authFile = resolvePublicFile(pathname);
    if (!authFile) {
      return sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    }
    let html = fs.readFileSync(authFile, "utf-8");
    html = html.replace(/<meta\s+name="robots"[^>]*>/i, '<meta name="robots" content="noindex, nofollow">');
    html = html.replace(/<link\s+rel="canonical"[^>]*>\s*/i, "");
    return sendNoStoreResponse(res, 200, "text/html; charset=utf-8", html, {
      robotsTag: "noindex, nofollow",
    });
  }

  if (
    await handleTagRequest(req, res, reqUrl, pathname, {
      fetchWithRetry,
      normalizeServerPost,
      getConfiguredBackendBase,
      firstExistingFile,
      escapeHtml,
      replaceMetaTag,
      sendCachedResponse,
      sendNoStoreResponse,
      SITE_ORIGIN,
      DEFAULT_COVER,
    })
  ) {
    return;
  }

  if (
    await handleProfileRequest(req, res, reqUrl, pathname, {
      fetchWithRetry,
      normalizeServerPost,
      getConfiguredBackendBase,
      safeMediaUrl,
      firstExistingFile,
      escapeHtml,
      replaceMetaTag,
      sendCachedResponse,
      sendNoStoreResponse,
      SITE_ORIGIN,
      DEFAULT_COVER,
    })
  ) {
    return;
  }

  if (pathname === "/robots.txt") {
    const robotsFile = resolvePublicFile("/robots.txt");
    if (robotsFile && fs.existsSync(robotsFile)) {
      return serveStaticFile(req, res, robotsFile);
    }
    return sendCachedResponse(req, res, {
      contentType: "text/plain; charset=utf-8",
      body: `User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`,
      browserMaxAge: 3600,
      browserSwr: 86400,
      cdnMaxAge: 2592000,
      cdnSwr: 86400,
      tags: ["static"],
    });
  }

  if (pathname === "/sitemap.xml") {
    const sitemapFile = resolvePublicFile("/sitemap.xml");
    const xml = sitemapFile && fs.existsSync(sitemapFile)
      ? fs.readFileSync(sitemapFile, "utf-8")
      : buildSitemapXml(null);
    return sendCachedResponse(req, res, {
      contentType: "application/xml; charset=utf-8",
      body: xml,
      browserMaxAge: 3600,
      browserSwr: 86400,
      cdnMaxAge: 2592000,
      cdnSwr: 86400,
      tags: ["static", "sitemap"],
    });
  }

  if (pathname === "/api/feed") {
    const livePosts = await fetchLiveFeedFromBackend();
    if (!livePosts) {
      return sendNoStoreResponse(
        res,
        502,
        "application/json; charset=utf-8",
        JSON.stringify({ success: false, mode: "error", posts: [] })
      );
    }
    return sendCachedResponse(req, res, {
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        success: true,
        mode: "live",
        posts: livePosts.map((p) => compactFeedPostForBootstrap(p.raw)),
      }),
      browserMaxAge: 60,
      browserSwr: 120,
      cdnMaxAge: 300,
      cdnSwr: 3600,
      tags: ["feed"],
      robotsTag: "noindex",
    });
  }

  if (pathname === "/api/post") {
    const id = (reqUrl.searchParams.get("id") || "").trim();
    const result = await fetchSinglePostFromBackend(id);
    const jsonBody = JSON.stringify({
      success: result.status === 200,
      post: result.post,
      related: result.related,
    });
    if (result.status !== 200) {
      return sendNoStoreResponse(res, result.status, "application/json; charset=utf-8", jsonBody);
    }
    return sendCachedResponse(req, res, {
      contentType: "application/json; charset=utf-8",
      body: jsonBody,
      browserMaxAge: 300,
      browserSwr: 600,
      cdnMaxAge: 86400,
      cdnSwr: 604800,
      tags: [`post-${id}`, "post-single"],
      robotsTag: "noindex",
    });
  }

  if (pathname === "/feed") {
    const feedFile = resolvePublicFile("/feed");
    if (!feedFile) {
      return sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    }

    let html = fs.readFileSync(feedFile, "utf-8");
    const livePosts = await fetchLiveFeedFromBackend();

    if (!livePosts) {
      return sendNoStoreResponse(res, 503, "text/html; charset=utf-8", html);
    }

    if (livePosts.length) {
      const activeTag = (reqUrl.searchParams.get("tag") || "").replace(/^#+/, "").trim();
      const needle = activeTag.toLowerCase();
      const tagMatches = activeTag
        ? livePosts.filter(
            (p) =>
              (p.tags || []).some((t) => t.toLowerCase() === needle) ||
              (p.title || "").toLowerCase().includes(`#${needle}`)
          )
        : [];
      const ssrPosts = activeTag && tagMatches.length ? tagMatches : livePosts;

      const jsonLd = buildSsrJsonLd(livePosts).replace(/<\/script/gi, "<\\/script");
      html = html.replace(
        /<script type="application\/ld\+json" id="feedSchemaJsonLd">[\s\S]*?<\/script>/i,
        `<script type="application/ld+json" id="feedSchemaJsonLd">\n${jsonLd}\n</script>`
      );

      const firstHttpsThumb = ssrPosts.find((p) => /^https?:\/\//i.test(p.thumbUrl || p.mediaUrl));
      if (firstHttpsThumb) {
        const ogUrl = escapeHtml(firstHttpsThumb.thumbUrl || firstHttpsThumb.mediaUrl);
        html = html.replace(
          /(<meta property="og:image" id="ogImageMeta" content=")[^"]*(")/i,
          `$1${ogUrl}$2`
        );
        html = html.replace(
          /(<meta name="twitter:image" id="twImageMeta" content=")[^"]*(")/i,
          `$1${ogUrl}$2`
        );
      }

      const ssrCards = buildSsrArticlesHtml(ssrPosts);
      const bootstrapJson = JSON.stringify(
        livePosts.map((p) => compactFeedPostForBootstrap(p.raw))
      ).replace(/<\/script/gi, "<\\/script");
      const statusLabel = activeTag && tagMatches.length
        ? `${tagMatches.length} ${tagMatches.length === 1 ? "post" : "posts"} · #${escapeHtml(activeTag)} · Latest first`
        : `${livePosts.length} ${livePosts.length === 1 ? "post" : "posts"} · Latest first`;
      html = html.replace(
        /<span id="statusText">[\s\S]*?<\/span>/i,
        `<span id="statusText">${statusLabel}</span>`
      );
      html = html.replace(
        '<div id="feedContainer" aria-live="polite"></div>',
        `<div id="feedContainer" aria-live="polite">${ssrCards}</div>`
      );
      html = html.replace(
        "<!-- __SSR_BOOTSTRAP__ -->",
        `<script>window.__INITIAL_FEED_POSTS__=${bootstrapJson};</script>`
      );
    }

    return sendCachedResponse(req, res, {
      contentType: "text/html; charset=utf-8",
      body: html,
      browserMaxAge: 60,
      browserSwr: 120,
      cdnMaxAge: 300,
      cdnSwr: 3600,
      tags: ["feed"],
    });
  }

  if (pathname.startsWith("/post/")) {
    const id = pathname.slice("/post/".length).trim();
    if (!id || id.includes("/")) {
      return sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    }

    const postFile = resolvePublicFile("/post");
    if (!postFile) {
      return sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    }

    const apiBase = getConfiguredBackendBase();
    const fetched = await fetchSinglePostFromBackend(id);
    if (fetched.status === 404) {
      return sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Post Not Found");
    }

    let html = fs.readFileSync(postFile, "utf-8");
    const norm = fetched.post ? normalizeServerPost(fetched.post, apiBase, false) : null;

    if (!fetched.post) {
      return sendNoStoreResponse(res, 503, "text/html; charset=utf-8", html);
    }
    if (!norm) {
      return sendNoStoreResponse(res, 404, "text/html; charset=utf-8", html);
    }

    const pageUrl = `${SITE_ORIGIN}/post/${encodeURIComponent(norm.id)}`;
    const titleTag = buildConciseSeoTitle(norm.title, norm.kind);
    const desc = buildSinglePostSeoDescription(norm);
    const kw = (norm.tags && norm.tags.length ? norm.tags.join(", ") : norm.title.split(/\s+/).filter(Boolean).slice(0, 10).join(", "));
    const thumb = norm.thumbUrl || (norm.kind === "image" ? norm.mediaUrl : DEFAULT_COVER) || DEFAULT_COVER;

    html = html.replace(
      /<title id="metaTitle">[\s\S]*?<\/title>/i,
      `<title id="metaTitle">${escapeHtml(titleTag)}</title>`
    );
    html = replaceMetaTag(html, /(<meta name="description" id="metaDesc" content=")[^"]*(")/i, desc);
    html = replaceMetaTag(html, /(<meta name="keywords" id="metaKeywords" content=")[^"]*(")/i, kw);
    html = replaceMetaTag(html, /(<link rel="canonical" id="canonicalLink" href=")[^"]*(")/i, pageUrl);

    html = replaceMetaTag(html, /(<meta property="og:type" id="ogTypeMeta" content=")[^"]*(")/i, norm.kind === "video" ? "video.other" : "article");
    html = replaceMetaTag(html, /(<meta property="og:url" id="ogUrlMeta" content=")[^"]*(")/i, pageUrl);
    html = replaceMetaTag(html, /(<meta property="og:title" id="ogTitleMeta" content=")[^"]*(")/i, titleTag);
    html = replaceMetaTag(html, /(<meta property="og:description" id="ogDescMeta" content=")[^"]*(")/i, desc);
    html = replaceMetaTag(html, /(<meta property="og:image" id="ogImageMeta" content=")[^"]*(")/i, thumb);
    html = replaceMetaTag(html, /(<meta property="og:image:alt" id="ogImageAltMeta" content=")[^"]*(")/i, norm.title);

    if (norm.kind === "video") {
      html = replaceMetaTag(html, /(<meta property="og:video" id="ogVideoMeta" content=")[^"]*(")/i, norm.mediaUrl);
      html = replaceMetaTag(html, /(<meta property="og:video:type" id="ogVideoTypeMeta" content=")[^"]*(")/i, "video/mp4");
      html = replaceMetaTag(html, /(<meta property="og:video:width" id="ogVideoWidthMeta" content=")[^"]*(")/i, String(norm.width || 1280));
      html = replaceMetaTag(html, /(<meta property="og:video:height" id="ogVideoHeightMeta" content=")[^"]*(")/i, String(norm.height || 720));
      html = replaceMetaTag(html, /(<meta name="twitter:card" id="twCardMeta" content=")[^"]*(")/i, "player");
      html = replaceMetaTag(html, /(<meta name="twitter:player" id="twPlayerMeta" content=")[^"]*(")/i, norm.mediaUrl);
    } else {
      html = replaceMetaTag(html, /(<meta name="twitter:card" id="twCardMeta" content=")[^"]*(")/i, "summary_large_image");
    }

    html = replaceMetaTag(html, /(<meta name="twitter:title" id="twTitleMeta" content=")[^"]*(")/i, titleTag);
    html = replaceMetaTag(html, /(<meta name="twitter:description" id="twDescMeta" content=")[^"]*(")/i, desc);
    html = replaceMetaTag(html, /(<meta name="twitter:image" id="twImageMeta" content=")[^"]*(")/i, thumb);

    const jsonLd = buildSinglePostSsrJsonLd(norm).replace(/<\/script/gi, "<\\/script");
    html = html.replace(
      /<script type="application\/ld\+json" id="postSchemaJsonLd">[\s\S]*?<\/script>/i,
      `<script type="application/ld+json" id="postSchemaJsonLd">\n${jsonLd}\n</script>`
    );

    html = html.replace(
      '<div id="postContainer" aria-live="polite"></div>',
      `<div id="postContainer" aria-live="polite">${buildSinglePostSsrHtml(norm)}</div>`
    );

    const relHtml = buildRelatedSsrHtml(fetched.related, apiBase, norm.id);
    if (relHtml) {
      html = html.replace(
        '<aside class="related-shell" id="relatedAside" aria-label="Related Posts"></aside>',
        `<aside class="related-shell" id="relatedAside" aria-label="Related Posts">${relHtml}</aside>`
      );
    }

    const postBoot = JSON.stringify(fetched.post).replace(/<\/script/gi, "<\\/script");
    const relBoot = JSON.stringify((fetched.related || []).slice(0, 8)).replace(/<\/script/gi, "<\\/script");
    html = html.replace(
      "<!-- __SSR_POST_BOOTSTRAP__ -->",
      `<script>window.__INITIAL_SINGLE_POST__=${postBoot};window.__INITIAL_RELATED_POSTS__=${relBoot};</script>`
    );

    return sendCachedResponse(req, res, {
      contentType: "text/html; charset=utf-8",
      body: html,
      browserMaxAge: 300,
      browserSwr: 600,
      cdnMaxAge: 604800,
      cdnSwr: 2592000,
      tags: [`post-${norm.id}`, "post-single"],
    });
  }

  const filePath = resolvePublicFile(pathname);
  if (!filePath) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("404 Not Found");
  }

  return serveStaticFile(req, res, filePath);
}

export function startServer(port = process.env.PORT || 3000) {
  const server = http.createServer(handleRequest);
  server.listen(port, () => {
    console.log(`falconspido.com server listening on port ${port}`);
  });
  return server;
}
