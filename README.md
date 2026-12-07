# FalconSpido (`falconspidoweb`)

> Unified media feed, creator post viewer (`/feed`, `/post/:id`), public info pages (`/about`, `/terms`, `/privacy`), and optional account access (`/login`, `/signup`) for **[falconspido.com](https://www.falconspido.com)** — powered by a zero-dependency Node.js SSR server.

---

## Key Routes

| Route | Purpose |
|---|---|
| `/` | Landing showcase ([`index.html`](./index.html)) |
| `/feed` | Server-rendered & interactive photo/video feed ([`feed.html`](./feed.html)) |
| `/post/:id` | Dedicated photo/video watch & view page with SEO metadata & JSON-LD ([`post.html`](./post.html)) |
| `/api/feed`, `/api/post` | Same-origin JSON proxies backed by the configured API origin |
| `/sitemap.xml`, `/robots.txt` | Dynamic XML sitemap and crawler rules |
| `/api/health`, `/healthz` | Health-check endpoint |

---

## Quick Start (Local)

Requires **Node.js >= 18** (`package.json` uses zero external dependencies):

```bash
npm start
# or
node web/server.js
```

Open **[http://localhost:3000](http://localhost:3000)** (or `/feed`).

### Optional Environment Variables
- `PORT` — Listening port (defaults to `3000`)
- `BACKEND_API_BASE` / `API_BASE` — Upstream backend API URL used by SSR and `/api/*` proxies

---

## Project Structure

```text
falconspidoweb/
├── index.html               # Landing page
├── feed.html                # Feed UI (stream & grid views, video/photo filters)
├── post.html                # Single post / watch page UI & client fallback
├── server.js                # Root server entrypoint
├── package.json             # Zero-dependency Node >=18 config (start: node web/server.js)
├── Dockerfile               # Container deployment config
├── render.yaml              # Render blueprint
├── robots.txt               # Search crawler rules
├── sitemap.xml              # Static fallback sitemap
├── lib/
│   └── requestHandler.js    # SSR renderer, JSON-LD builder, proxies, HTTP 206 streaming
├── web/
│   ├── server.js            # Serverless/node server entrypoint
│   └── public/              # Static web bundle mirror
├── assets/                  # Logos, cover, and OG thumbnails
├── videos/                  # Showcase H.264/AAC MP4 clips
└── legacy-jobcopilot/       # Archived legacy project files
```

---

## Media Assets (`videos/`)

All 5 showcase clips use H.264 (AVC1) + AAC audio and stream via HTTP `206 Partial Content`:

| File | Size |
|---|---|
| `videos/ai-labs-debate.mp4` | ~2.4 MB |
| `videos/altman-uses-ai.mp4` | ~2.6 MB |
| `videos/garfield-poehler.mp4` | ~3.3 MB |
| `videos/gates-ezra.mp4` | ~1.5 MB |
| `videos/mrbeast-colin-samir.mp4` | ~4.7 MB |

---

## License
MIT © FalconSpido
