// Link previews for shared reels and creator pages (Vercel Routing Middleware).
//
// Apps like iMessage, Instagram DMs, WhatsApp and Discord build a link preview by
// reading the <meta property="og:..."> tags in the page's HTML. They don't run
// JavaScript, so on a single-page site every link shows the same image and text.
//
// Vercel runs this before serving the home page. When the link is a shared reel
// (/?reel=<id>) or a creator page (/?u=<username>), it looks the reel or creator up
// in Supabase and swaps in that reel's thumbnail, caption and price. Every other
// request goes straight through untouched, and if anything goes wrong (Supabase slow
// or down, reel deleted, bad id) the normal page and preview are served.
//
// Lives at the root of the repo, next to index.html. No packages needed.

export const config = { matcher: ["/", "/index.html"] };

const SUPABASE_URL = "https://wsripxmargrwopwiqrkd.supabase.co";
// Same public key that's in index.html (safe to share; access is limited by the database's rules)
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndzcmlweG1hcmdyd29wd2lxcmtkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA4ODUxMDgsImV4cCI6MjEwNjQ2MTEwOH0.ho5Shz5eQZDyuiCWwlcd6V8qoc8rrstVXiu_-uFfhzU";
const SITE = "https://reelmonkey.io";
const LOOKUP_TIMEOUT_MS = 2500;
const INTERNAL = "x-reelmonkey-og"; // marks our own fetch of the page, so it isn't processed twice

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

export default async function middleware(request) {
  if (request.method !== "GET" || request.headers.get(INTERNAL)) return; // returning nothing = serve the page as normal
  const url = new URL(request.url);
  const reelId = url.searchParams.get("reel");
  const username = (url.searchParams.get("u") || "").replace(/^@/, "");
  const lookup = UUID_RE.test(reelId || "") ? reelPreview(reelId)
               : USERNAME_RE.test(username) ? creatorPreview(username)
               : null;
  if (!lookup) return;

  try {
    // Fetch the normal index.html (without the ?reel/?u part) and the preview details at the same time
    const [pageRes, meta] = await Promise.all([
      fetch(new URL("/", url), { headers: { [INTERNAL]: "1" } }),
      lookup.catch(() => null),
    ]);
    if (!meta || !pageRes.ok || !(pageRes.headers.get("content-type") || "").includes("text/html")) return;
    const html = withPreview(await pageRes.text(), meta, new URL(url.pathname + url.search, SITE).toString());
    return new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        // Previews change as prices and likes move; let link-preview bots re-check every few minutes
        "Cache-Control": "public, max-age=0, s-maxage=300",
      },
    });
  } catch {
    return; // any problem: fall back to the normal page
  }
}

// Swap the content="..." of each preview tag in index.html's <head>
function withPreview(html, meta, pageUrl) {
  const tags = [
    ["property", "og:title", meta.title], ["name", "twitter:title", meta.title],
    ["property", "og:description", meta.description], ["name", "twitter:description", meta.description],
    ["property", "og:image", meta.image], ["name", "twitter:image", meta.image],
    ["property", "og:image:type", meta.imageType],
    ["property", "og:image:width", String(meta.width)], ["property", "og:image:height", String(meta.height)],
    ["property", "og:image:alt", meta.alt], ["property", "og:type", meta.type],
  ];
  for (const [attr, key, value] of tags) {
    const re = new RegExp(`(<meta\\s+${attr}="${key.replace(/[.:]/g, "\\$&")}"\\s+content=")[^"]*(")`, "i");
    html = html.replace(re, (_, a, b) => a + escapeAttr(value) + b);
  }
  html = html.replace(/<title>[^<]*<\/title>/i, () => `<title>${escapeText(meta.title)}</title>`);
  return html.replace(/<\/head>/i, () => `<meta property="og:url" content="${escapeAttr(pageUrl)}">\n</head>`);
}

async function rpc(fn, args) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

// A frame from the video, cropped to the 1200x630 shape link previews use.
// Mux's "smartcrop" keeps the interesting part of the frame (usually the person) in view.
const reelImage = (playbackId) =>
  `https://image.mux.com/${encodeURIComponent(playbackId)}/thumbnail.jpg?width=1200&height=630&fit_mode=smartcrop&time=1`;

async function reelPreview(id) {
  const [rows, price] = await Promise.all([
    rpc("get_reels_public", { p_ids: [id] }),
    rpc("get_share_price", { p_reel_id: id }),
  ]);
  const reel = Array.isArray(rows) ? rows[0] : null;
  if (!reel || !reel.mux_playback_id) return null;

  const who = reel.owner_username ? `@${reel.owner_username}` : "A reel";
  const caption = clean(reel.caption);
  const stats = [
    price != null ? `${usd(price)}/share` : null,
    `${num(reel.likes)} ${Math.abs(reel.likes) === 1 ? "like" : "likes"}`,
  ].filter(Boolean).join(" · ");
  return {
    type: "video.other",
    title: caption ? `${who} on ReelMonkey: "${cut(caption, 70)}"` : `${who}'s reel on ReelMonkey`,
    description: `${stats}. Buy shares or bet on whether it goes viral. Free to play with $1,000 in play money.`,
    image: reelImage(reel.mux_playback_id),
    imageType: "image/jpeg",
    width: 1200,
    height: 630,
    alt: caption ? `${who}'s reel: ${cut(caption, 120)}` : `${who}'s reel on ReelMonkey`,
  };
}

async function creatorPreview(username) {
  const p = await rpc("get_creator_profile", { p_username: username });
  if (!p || !p.username) return null;

  const who = `@${p.username}`;
  const reels = Array.isArray(p.reels) ? p.reels : [];
  const latest = reels.find((r) => r && r.mux_playback_id);
  const bio = clean(p.bio);
  const stats = [
    `${num(p.reel_count)} ${Number(p.reel_count) === 1 ? "reel" : "reels"}`,
    `${num(p.followers)} ${Number(p.followers) === 1 ? "follower" : "followers"}`,
    `${num(p.total_likes)} likes`,
  ].join(" · ");
  // Their newest reel if they have one; otherwise their profile picture; otherwise the normal image
  let image = { image: `${SITE}/og-image.png`, imageType: "image/png", width: 1200, height: 630 };
  if (latest) image = { image: reelImage(latest.mux_playback_id), imageType: "image/jpeg", width: 1200, height: 630 };
  else if (p.avatar_path) image = {
    image: `${SUPABASE_URL}/storage/v1/object/public/avatars/${p.avatar_path.split("/").map(encodeURIComponent).join("/")}`,
    imageType: "image/jpeg", width: 400, height: 400,
  };
  return {
    type: "profile",
    title: `${who} on ReelMonkey${p.og_creator ? " 🍌 OG Creator" : ""}`,
    description: bio ? `${cut(bio, 140)} · ${stats}` : `${stats}. Trade ${who}'s reels on ReelMonkey.`,
    ...image,
    alt: `${who}'s ReelMonkey profile`,
  };
}

const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const num = (n) => Number(n || 0).toLocaleString("en-US");
const usd = (n) => Number(n).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const escapeAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeText = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
