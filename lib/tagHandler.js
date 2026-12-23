import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TAG_CACHE_TTL_MS = 180 * 1000; // 3 minutes in-memory
const TAG_PAGE_LIMIT = 20;
const TAG_SLUG_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

const _tagCache = new Map();

const TAG_HTML_PATHS = [
  path.join(__dirname, "..", "tag.html"),
  path.join(__dirname, "..", "web", "public", "tag.html"),
];

/**
 * Normalizes any raw tag string into a clean, canonical lowercase URL slug.
 * Returns "" for empty or invalid values.
 */
export function cleanTagSlug(raw) {
  if (raw === null || raw === undefined) return "";
  let s = String(raw).trim();
  s = s.replace(/^#+/, "").trim();
  if (!s) return "";
  s = s.replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  s = s.toLowerCase();
  if (!s || s.length > 64 || !TAG_SLUG_RE.test(s)) return "";
  return s;
}

/**
 * Builds the canonical href for a tag link. Falls back to /feed if invalid/empty.
 */
export function buildTagHref(raw) {
  const slug = cleanTagSlug(raw);
  return slug ? `/tag/${encodeURIComponent(slug)}` : "/feed";
}

function escapeRx(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function pickDisplayTag(slug, posts) {
  const counts = new Map();
  const re = new RegExp(`#(${escapeRx(slug)})\\b`, "gi");

  for (const p of posts || []) {
    for (const t of p.tags || []) {
      const clean = String(t || "").replace(/^#+/, "").trim();
      if (clean.toLowerCase() === slug) {
        counts.set(clean, (counts.get(clean) || 0) + 1);
      }
    }
    const text = `${p.title || ""} ${p.description || ""}`;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    }
  }

  let best = "";
  let bestCount = 0;
  for (const [label, count] of counts.entries()) {
    if (count > bestCount || (count === bestCount && label !== label.toLowerCase() && best === best.toLowerCase())) {
      best = label;
      bestCount = count;
    }
  }

  if (best) return best;
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

function extractRelatedTags(posts, activeSlug, limit = 12) {
  const counts = new Map();
  const labels = new Map();

  for (const p of posts || []) {
    const seenInPost = new Set();
    for (const raw of p.tags || []) {
      const clean = String(raw || "").replace(/^#+/, "").trim();
      const s = cleanTagSlug(clean);
      if (!s || s === activeSlug || seenInPost.has(s)) continue;
      seenInPost.add(s);
      counts.set(s, (counts.get(s) || 0) + 1);
      if (!labels.has(s)) {
        labels.set(s, clean);
      } else {
        const cur = labels.get(s);
        if (cur === cur.toLowerCase() && clean !== clean.toLowerCase()) {
          labels.set(s, clean);
        }
      }
    }
  }

  return Array.from(counts.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, limit)
    .map(([slug, count]) => ({ slug, label: labels.get(slug) || slug, count }));
}

function postMatchesTag(normPost, slug) {
  if (!normPost || !slug) return false;
  if ((normPost.tags || []).some((t) => cleanTagSlug(t) === slug)) return true;
  const re = new RegExp(`#${escapeRx(slug)}\\b`, "i");
  return re.test(normPost.title || "") || re.test(normPost.description || "");
}

function buildTagSeoTitle(displayTag, page) {
  if (page > 1) {
    return `${displayTag} — Page ${page} | falconspido.com`;
  }
  if (displayTag.length <= 24) {
    return `${displayTag} — Videos, Photos & Posts | falconspido.com`;
  }
  if (displayTag.length <= 42) {
    return `${displayTag} Posts & Videos | falconspido.com`;
  }
  return `${displayTag} | falconspido.com`;
}

function buildTagSeoDescription(displayTag, stats, page) {
  const parts = [];
  if (stats.videosCount > 0 && stats.photosCount > 0) {
    parts.push(`${stats.videosCount} ${stats.videosCount === 1 ? "video" : "videos"} and ${stats.photosCount} ${stats.photosCount === 1 ? "photo" : "photos"}`);
  } else if (stats.videosCount > 0) {
    parts.push(`${stats.videosCount} ${stats.videosCount === 1 ? "video" : "videos"}`);
  } else {
    parts.push(`${stats.photosCount} ${stats.photosCount === 1 ? "photo" : "photos"}`);
  }
  const pagePrefix = page > 1 ? `Page ${page}: ` : "";
  const raw = `${pagePrefix}Explore ${parts.join(" ")} tagged #${displayTag} on falconspido.com. Watch creator uploads, photos, and latest updates sorted newest first.`;
  return raw.slice(0, 160);
}

function buildTagPageModel({ slug, page, rawPosts, totalPostsRaw, totalPagesRaw, hasMoreRaw, apiBase, deps }) {
  const seen = new Set();
  const validPosts = [];
  for (const r of rawPosts || []) {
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

  const displayTag = pickDisplayTag(slug, validPosts);
  const relatedTags = extractRelatedTags(validPosts, slug, 12);
  const totalPosts = Math.max(validPosts.length, Number(totalPostsRaw || 0));
  const totalPages = Math.max(1, Number(totalPagesRaw || Math.ceil(totalPosts / TAG_PAGE_LIMIT) || 1));
  const hasMore = Boolean(hasMoreRaw) && page < totalPages;
  const dateModified = validPosts.length ? validPosts[0].updatedAt || validPosts[0].createdAt : "";

  const isIndexable = validPosts.length > 0;

  return {
    slug,
    displayTag,
    page,
    totalPages,
    hasMore,
    isIndexable,
    dateModified,
    stats: {
      postsCount: validPosts.length,
      totalPosts,
      videosCount,
      photosCount,
      totalLikes,
      totalViews,
    },
    relatedTags,
    posts: validPosts.slice(0, TAG_PAGE_LIMIT).map(({ raw, ...rest }) => rest),
  };
}

async function fetchTagDataFromBackend(slug, page, deps) {
  const apiBase = deps.getConfiguredBackendBase();
  const cacheKey = `${apiBase}:${slug}:p${page}`;
  const cached = _tagCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < TAG_CACHE_TTL_MS) {
    return cached.data;
  }

  const fetchFn = typeof deps.fetchWithRetry === "function" ? deps.fetchWithRetry : fetch;
  const fetchOpts =
    typeof deps.fetchWithRetry === "function"
      ? { timeoutMs: 5500, retryTimeoutMs: 3500 }
      : { signal: AbortSignal.timeout(5500) };

  const primaryUrl = `${apiBase}/fondpeace/feed?tag=${encodeURIComponent(slug)}&page=${page}&limit=${TAG_PAGE_LIMIT}&sort=latest&compact=1`;
  let primaryOk = false;
  let primaryPosts = [];
  let totalPostsRaw = 0;
  let totalPagesRaw = 1;
  let hasMoreRaw = false;

  try {
    const res = await fetchFn(primaryUrl, fetchOpts);
    if (res.ok) {
      primaryOk = true;
      const data = await res.json();
      primaryPosts = Array.isArray(data) ? data : Array.isArray(data?.posts) ? data.posts : [];
      totalPostsRaw = Number(data?.totalPosts || primaryPosts.length);
      totalPagesRaw = Number(data?.totalPages || 1);
      hasMoreRaw = Boolean(data?.hasMore);
    } else if (res.status >= 500) {
      return cached ? cached.data : { status: res.status, model: null };
    }
  } catch {
    return cached ? cached.data : { status: 502, model: null };
  }

  let model = buildTagPageModel({
    slug,
    page,
    rawPosts: primaryPosts,
    totalPostsRaw,
    totalPagesRaw,
    hasMoreRaw,
    apiBase,
    deps,
  });

  // Compatibility fallback: if an older backend still runs case-sensitive tag matching,
  // scan the latest 50 feed posts case-insensitively on page 1 so tags like #Bollywood still load.
  if (page === 1 && model.posts.length === 0) {
    try {
      const fbRes = await fetchFn(`${apiBase}/fondpeace/feed?page=1&limit=50&sort=latest&compact=1`, fetchOpts);
      if (fbRes.ok) {
        const fbData = await fbRes.json();
        const fbList = Array.isArray(fbData) ? fbData : Array.isArray(fbData?.posts) ? fbData.posts : [];
        const matchedRaw = fbList.filter((r) => {
          const n = deps.normalizeServerPost(r, apiBase, false);
          return n && postMatchesTag(n, slug);
        });
        if (matchedRaw.length > 0) {
          model = buildTagPageModel({
            slug,
            page: 1,
            rawPosts: matchedRaw.slice(0, TAG_PAGE_LIMIT),
            totalPostsRaw: matchedRaw.length,
            totalPagesRaw: Math.max(1, Math.ceil(matchedRaw.length / TAG_PAGE_LIMIT)),
            hasMoreRaw: matchedRaw.length > TAG_PAGE_LIMIT,
            apiBase,
            deps,
          });
        }
      }
    } catch {
      if (!primaryOk) {
        return cached ? cached.data : { status: 502, model: null };
      }
    }
  }

  if (model.posts.length === 0) {
    return { status: 404, model: null };
  }

  const result = { status: 200, model };
  if (_tagCache.size >= 300) {
    const oldestKey = _tagCache.keys().next().value;
    if (oldestKey !== undefined) _tagCache.delete(oldestKey);
  }
  _tagCache.set(cacheKey, { ts: Date.now(), data: result });
  return result;
}

function buildTagJsonLd(model, pageUrl, siteOrigin, defaultCover) {
  const itemListElements = model.posts.map((p, idx) => {
    const postUrl = `${siteOrigin}/post/${encodeURIComponent(p.id)}`;
    const thumb = p.thumbUrl || (p.kind === "image" ? p.mediaUrl : defaultCover) || defaultCover;
    return {
      "@type": "ListItem",
      position: (model.page - 1) * TAG_PAGE_LIMIT + idx + 1,
      url: postUrl,
      name: p.title,
      image: thumb,
    };
  });

  const collectionNode = {
    "@type": "CollectionPage",
    "@id": `${pageUrl}#webpage`,
    url: pageUrl,
    name: buildTagSeoTitle(model.displayTag, model.page),
    description: buildTagSeoDescription(model.displayTag, model.stats, model.page),
    isPartOf: { "@id": `${siteOrigin}/#website` },
    breadcrumb: { "@id": `${pageUrl}#breadcrumb` },
    about: {
      "@type": "Thing",
      name: `#${model.displayTag}`,
    },
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: itemListElements.length,
      itemListElement: itemListElements,
    },
  };
  if (model.dateModified) collectionNode.dateModified = model.dateModified;

  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${siteOrigin}/#website`,
        name: "falconspido.com",
        url: siteOrigin,
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${pageUrl}#breadcrumb`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: `${siteOrigin}/` },
          { "@type": "ListItem", position: 2, name: "Feed", item: `${siteOrigin}/feed` },
          { "@type": "ListItem", position: 3, name: `#${model.displayTag}`, item: pageUrl },
        ],
      },
      collectionNode,
    ],
  });
}

function buildTagSsrHtml(model, esc) {
  const { displayTag, slug, stats, relatedTags, posts, page, totalPages } = model;

  const relatedHtml = relatedTags.length
    ? `<nav class="tag-related" aria-label="Related hashtags">${relatedTags
        .map(
          (rt) =>
            `<a class="rel-chip" href="/tag/${encodeURIComponent(rt.slug)}">#${esc(rt.label)}</a>`
        )
        .join("")}</nav>`
    : "";

  const cardsHtml = posts
    .map((p, idx) => {
      const postHref = `/post/${encodeURIComponent(p.id)}`;
      const mediaNode =
        p.kind === "video"
          ? p.thumbUrl
            ? `<img src="${esc(p.thumbUrl)}" alt="${esc(p.title)}"${idx < 3 ? ' fetchpriority="high"' : ' loading="lazy"'}>`
            : `<video src="${esc(p.mediaUrl)}" muted playsinline preload="metadata"></video>`
          : `<img src="${esc(p.mediaUrl)}" alt="${esc(p.title)}"${idx < 3 ? ' fetchpriority="high"' : ' loading="lazy"'}>`;

      const creatorNode = p.user.handle
        ? `<a class="pgrid-author" href="/profile/${encodeURIComponent(p.user.handle)}">@${esc(p.user.handle)}</a>`
        : `<span class="pgrid-author">${esc(p.user.username)}</span>`;

      return `<article class="pgrid-card" data-post-id="${esc(p.id)}" data-kind="${esc(p.kind)}">
  <a class="pgrid-media" href="${postHref}" aria-label="${esc(p.title)}">${mediaNode}<span class="pgrid-badge${p.kind === "video" ? " is-video" : ""}">${p.kind === "video" ? "▶ Video" : "Photo"}</span></a>
  <div class="pgrid-body">
    <h2 class="pgrid-title"><a href="${postHref}">${esc(p.title)}</a></h2>
    <div class="pgrid-meta-row">
      ${creatorNode}
      <div class="pgrid-meta"><span>♥ ${p.likesCount}</span><span>💬 ${p.commentsCount}</span><span>👁 ${p.views}</span><span>${esc(formatDisplayDate(p.createdAt))}</span></div>
    </div>
  </div>
</article>`;
    })
    .join("\n");

  const prevHref =
    page > 1
      ? page === 2
        ? `/tag/${encodeURIComponent(slug)}`
        : `/tag/${encodeURIComponent(slug)}?page=${page - 1}`
      : "";
  const nextHref =
    page < totalPages ? `/tag/${encodeURIComponent(slug)}?page=${page + 1}` : "";

  const paginationHtml =
    totalPages > 1
      ? `<nav class="tag-pagination" aria-label="Tag pagination">
  ${prevHref ? `<a class="pill-btn" href="${prevHref}" rel="prev">← Previous</a>` : `<span class="pill-btn is-disabled" aria-disabled="true">← Previous</span>`}
  <span class="page-indicator">Page <strong>${page}</strong> of <strong>${totalPages}</strong></span>
  ${nextHref ? `<a class="pill-btn" href="${nextHref}" rel="next">Next →</a>` : `<span class="pill-btn is-disabled" aria-disabled="true">Next →</span>`}
</nav>`
      : "";

  const subSummary =
    stats.totalPosts > stats.postsCount
      ? `Showing ${stats.postsCount} of ${stats.totalPosts} public posts tagged #${esc(displayTag)} — latest first.`
      : `${stats.totalPosts} public ${stats.totalPosts === 1 ? "post" : "posts"} tagged #${esc(displayTag)} — photos &amp; short videos sorted newest first.`;

  return `<section class="tag-hero">
  <div class="tag-hero-top">
    <div class="tag-hash-badge" aria-hidden="true">#</div>
    <div class="tag-hero-id">
      <div class="tag-kicker">Topic Channel · falconspido.com</div>
      <h1 class="tag-h1">#${esc(displayTag)}</h1>
      <p class="tag-sub">${subSummary}</p>
    </div>
    <div class="tag-actions">
      <button type="button" class="pill-btn" id="shareTagBtn">Share Tag</button>
      <a href="/feed" class="pill-btn is-primary">All Feed →</a>
    </div>
  </div>
  <div class="tag-stats" aria-label="Tag counts">
    <span><strong>${stats.totalPosts}</strong> ${stats.totalPosts === 1 ? "post" : "posts"}</span>
    <span class="dot-sep" aria-hidden="true">·</span>
    <span><strong>${stats.videosCount}</strong> ${stats.videosCount === 1 ? "video" : "videos"}</span>
    <span class="dot-sep" aria-hidden="true">·</span>
    <span><strong>${stats.photosCount}</strong> ${stats.photosCount === 1 ? "photo" : "photos"}</span>
    <span class="dot-sep" aria-hidden="true">·</span>
    <span><strong>${stats.totalViews}</strong> views</span>
  </div>
  ${relatedHtml}
</section>
<section class="tag-gallery">
  <div class="tag-gallery-head">
    <div class="tag-tabs" role="tablist" aria-label="Filter posts by media type">
      <button type="button" class="tab-btn" data-kind="all" aria-pressed="true">All (${stats.postsCount})</button>
      <button type="button" class="tab-btn" data-kind="video" aria-pressed="false">Videos (${stats.videosCount})</button>
      <button type="button" class="tab-btn" data-kind="image" aria-pressed="false">Photos (${stats.photosCount})</button>
    </div>
    <div class="seg" role="group" aria-label="Layout view">
      <button type="button" data-tview="grid" aria-pressed="true">Grid</button>
      <button type="button" data-tview="stream" aria-pressed="false">Feed</button>
    </div>
  </div>
  <div class="pgrid" id="tagPostsGrid">${cardsHtml}</div>
  <div class="pstream" id="tagPostsStream" hidden></div>
  ${paginationHtml}
</section>`;
}

function buildNotFoundTagHtml(rawTag, esc) {
  const safeLabel = esc(rawTag ? `#${rawTag}` : "this tag");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Tag Not Found | falconspido.com</title>
<meta name="robots" content="noindex, follow">
<link rel="icon" href="/favicon.ico" sizes="any">
<style>
:root{--bg:#f4f7fb;--card:#fff;--ink:#0d2038;--mute:#53647c;--line:#dbe3ee;--blue:#1d4ed8}
@media(prefers-color-scheme:dark){:root{--bg:#0a1424;--card:#111f36;--ink:#eaf1fb;--mute:#9db0c8;--line:#22344f;--blue:#5b8cff}}
*{box-sizing:border-box;margin:0}
body{font:16px/1.55 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--ink);min-height:100dvh;display:grid;place-items:center;padding:24px}
.box{max-width:460px;width:100%;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:30px 24px;text-align:center}
h1{font-size:1.5rem;margin-bottom:8px}
p{color:var(--mute);margin-bottom:18px}
.acts{display:flex;justify-content:center;gap:10px;flex-wrap:wrap}
a{display:inline-flex;align-items:center;padding:9px 16px;border-radius:999px;font-weight:700;font-size:.9rem;text-decoration:none;border:1px solid var(--line);color:var(--ink)}
a.primary{background:var(--blue);border-color:var(--blue);color:#fff}
</style>
</head>
<body>
  <main class="box">
    <h1>No posts found for ${safeLabel}</h1>
    <p>This hashtag doesn&apos;t have any public photos or videos on falconspido.com yet.</p>
    <div class="acts">
      <a class="primary" href="/feed">Explore Feed →</a>
      <a href="/">Home</a>
    </div>
  </main>
</body>
</html>`;
}

function redirect301(res, location) {
  res.writeHead(301, {
    Location: location,
    "Cache-Control": "public, max-age=3600",
  });
  res.end();
  return true;
}

export async function handleTagRequest(req, res, reqUrl, pathname, deps) {
  // Consolidate legacy /feed?tag=... URLs straight into clean /tag/:slug (or /feed when empty)
  if (pathname === "/feed" && reqUrl.searchParams.has("tag")) {
    const rawTag = reqUrl.searchParams.get("tag") || "";
    const slug = cleanTagSlug(rawTag);
    if (!slug) {
      return redirect301(res, "/feed");
    }
    const pageNum = parseInt(reqUrl.searchParams.get("page") || "", 10);
    const pageSuffix = Number.isFinite(pageNum) && pageNum > 1 ? `?page=${pageNum}` : "";
    return redirect301(res, `/tag/${encodeURIComponent(slug)}${pageSuffix}`);
  }

  if (pathname === "/tag" || pathname === "/tag/" || pathname === "/tag.html") {
    return redirect301(res, "/feed");
  }

  if (pathname === "/api/tag") {
    const slug = cleanTagSlug(reqUrl.searchParams.get("tag") || "");
    const rawPage = parseInt(reqUrl.searchParams.get("page") || "1", 10);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, 50) : 1;
    if (!slug) {
      deps.sendNoStoreResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ success: false, message: "Invalid tag" }));
      return true;
    }
    const result = await fetchTagDataFromBackend(slug, page, deps);
    const jsonBody = JSON.stringify({
      success: result.status === 200,
      tag: result.model,
    });
    if (result.status !== 200) {
      deps.sendNoStoreResponse(res, result.status, "application/json; charset=utf-8", jsonBody);
      return true;
    }
    deps.sendCachedResponse(req, res, {
      contentType: "application/json; charset=utf-8",
      body: jsonBody,
      browserMaxAge: 60,
      browserSwr: 120,
      cdnMaxAge: 300,
      cdnSwr: 3600,
      tags: ["feed", `tag-${slug}`],
      robotsTag: "noindex",
    });
    return true;
  }

  if (!pathname.startsWith("/tag/")) {
    return false;
  }

  const rawRest = pathname.slice("/tag/".length);
  const trimmedRest = rawRest.replace(/\/+$/, "");
  if (!trimmedRest || trimmedRest.includes("/")) {
    return redirect301(res, "/feed");
  }

  const slug = cleanTagSlug(trimmedRest);
  if (!slug) {
    deps.sendNoStoreResponse(res, 404, "text/html; charset=utf-8", buildNotFoundTagHtml(trimmedRest, deps.escapeHtml), {
      robotsTag: "noindex, follow",
    });
    return true;
  }

  const rawPageParam = reqUrl.searchParams.get("page");
  const parsedPage = rawPageParam !== null ? parseInt(rawPageParam, 10) : 1;
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? Math.min(parsedPage, 50) : 1;

  // Canonicalize casing, trailing slash, leading #, and ?page=1 via permanent 301
  const needsSlugRedirect = rawRest !== slug;
  const needsPageRedirect =
    rawPageParam !== null && (!Number.isFinite(parsedPage) || parsedPage <= 1 || String(parsedPage) !== rawPageParam);
  if (needsSlugRedirect || needsPageRedirect) {
    const qs = page > 1 ? `?page=${page}` : "";
    return redirect301(res, `/tag/${encodeURIComponent(slug)}${qs}`);
  }

  const tagFile = deps.firstExistingFile(TAG_HTML_PATHS);
  if (!tagFile) {
    deps.sendNoStoreResponse(res, 404, "text/plain; charset=utf-8", "404 Not Found");
    return true;
  }

  const fetched = await fetchTagDataFromBackend(slug, page, deps);
  if (fetched.status === 404 || (fetched.status === 200 && !fetched.model)) {
    deps.sendNoStoreResponse(res, 404, "text/html; charset=utf-8", buildNotFoundTagHtml(slug, deps.escapeHtml), {
      robotsTag: "noindex, follow",
    });
    return true;
  }

  let html = fs.readFileSync(tagFile, "utf-8");
  if (!fetched.model) {
    deps.sendNoStoreResponse(res, 503, "text/html; charset=utf-8", html);
    return true;
  }

  const model = fetched.model;
  const pageUrl = `${deps.SITE_ORIGIN}/tag/${encodeURIComponent(model.slug)}${model.page > 1 ? `?page=${model.page}` : ""}`;
  const titleTag = buildTagSeoTitle(model.displayTag, model.page);
  const desc = buildTagSeoDescription(model.displayTag, model.stats, model.page);
  const firstMediaPost = model.posts.find((p) => /^https?:\/\//i.test(p.thumbUrl || p.mediaUrl));
  const ogImg = firstMediaPost ? firstMediaPost.thumbUrl || firstMediaPost.mediaUrl : deps.DEFAULT_COVER;
  const robotsValue = model.isIndexable
    ? "index, follow, max-image-preview:large, max-video-preview:-1, max-snippet:-1"
    : "noindex, follow";
  const esc = deps.escapeHtml;

  html = html.replace(
    /<title id="metaTitle">[\s\S]*?<\/title>/i,
    `<title id="metaTitle">${esc(titleTag)}</title>`
  );
  html = deps.replaceMetaTag(html, /(<meta name="description" id="metaDesc" content=")[^"]*(")/i, desc);
  html = deps.replaceMetaTag(html, /(<meta name="robots" id="robotsMeta" content=")[^"]*(")/i, robotsValue);
  html = deps.replaceMetaTag(html, /(<link rel="canonical" id="canonicalLink" href=")[^"]*(")/i, pageUrl);
  html = deps.replaceMetaTag(html, /(<meta property="og:url" id="ogUrlMeta" content=")[^"]*(")/i, pageUrl);
  html = deps.replaceMetaTag(html, /(<meta property="og:title" id="ogTitleMeta" content=")[^"]*(")/i, titleTag);
  html = deps.replaceMetaTag(html, /(<meta property="og:description" id="ogDescMeta" content=")[^"]*(")/i, desc);
  html = deps.replaceMetaTag(html, /(<meta property="og:image" id="ogImageMeta" content=")[^"]*(")/i, ogImg);
  html = deps.replaceMetaTag(html, /(<meta name="twitter:title" id="twTitleMeta" content=")[^"]*(")/i, titleTag);
  html = deps.replaceMetaTag(html, /(<meta name="twitter:description" id="twDescMeta" content=")[^"]*(")/i, desc);
  html = deps.replaceMetaTag(html, /(<meta name="twitter:image" id="twImageMeta" content=")[^"]*(")/i, ogImg);

  const relNavLinks = [];
  if (model.page > 1) {
    const prevUrl = `${deps.SITE_ORIGIN}/tag/${encodeURIComponent(model.slug)}${model.page === 2 ? "" : `?page=${model.page - 1}`}`;
    relNavLinks.push(`<link rel="prev" href="${esc(prevUrl)}">`);
  }
  if (model.page < model.totalPages) {
    const nextUrl = `${deps.SITE_ORIGIN}/tag/${encodeURIComponent(model.slug)}?page=${model.page + 1}`;
    relNavLinks.push(`<link rel="next" href="${esc(nextUrl)}">`);
  }
  html = html.replace("<!-- __SSR_PAGINATION_LINKS__ -->", relNavLinks.join("\n"));

  const jsonLd = buildTagJsonLd(model, pageUrl, deps.SITE_ORIGIN, deps.DEFAULT_COVER).replace(/<\/script/gi, "<\\/script");
  html = html.replace(
    /<script type="application\/ld\+json" id="tagSchemaJsonLd">[\s\S]*?<\/script>/i,
    `<script type="application/ld+json" id="tagSchemaJsonLd">\n${jsonLd}\n</script>`
  );

  html = html.replace(
    /<span id="crumbCurrent">[\s\S]*?<\/span>/i,
    `<span id="crumbCurrent">#${esc(model.displayTag)}</span>`
  );
  html = html.replace(
    /<span id="statusText">[\s\S]*?<\/span>/i,
    `<span id="statusText">${model.stats.totalPosts} ${model.stats.totalPosts === 1 ? "post" : "posts"} · #${esc(model.displayTag)} · Latest first</span>`
  );
  html = html.replace(
    '<div id="tagContainer" aria-live="polite"></div>',
    `<div id="tagContainer" aria-live="polite">${buildTagSsrHtml(model, esc)}</div>`
  );

  const boot = JSON.stringify(model).replace(/<\/script/gi, "<\\/script");
  html = html.replace(
    "<!-- __SSR_TAG_BOOTSTRAP__ -->",
    `<script>window.__INITIAL_TAG_DATA__=${boot};</script>`
  );

  deps.sendCachedResponse(req, res, {
    contentType: "text/html; charset=utf-8",
    body: html,
    browserMaxAge: 60,
    browserSwr: 120,
    cdnMaxAge: 300,
    cdnSwr: 3600,
    tags: ["feed", `tag-${model.slug}`],
    robotsTag: model.isIndexable ? "" : "noindex, follow",
  });
  return true;
}
