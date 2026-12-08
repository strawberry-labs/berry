import { createPublicRemoteFetch, validatedPublicRemoteUrl } from "@berry/local-agent";

type McpFavicon = { bytes: Buffer; contentType: string };

const LIMIT = 128 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHED_ORIGINS = 128;
const IMAGE_TYPES = new Set([
  "image/avif", "image/gif", "image/jpeg", "image/png", "image/svg+xml",
  "image/vnd.microsoft.icon", "image/webp", "image/x-icon",
]);
const fetchPublic = createPublicRemoteFetch({ timeoutMs: 2_500 });
const cache = new Map<string, { expiresAt: number; icon: Promise<McpFavicon | null> }>();

export async function getMcpFavicon(endpoint: string): Promise<McpFavicon | null> {
  let origin: string;
  try {
    origin = validatedPublicRemoteUrl(endpoint).origin;
  } catch {
    return null;
  }

  const cached = cache.get(origin);
  if (cached && cached.expiresAt > Date.now()) return cached.icon;

  cache.delete(origin);
  if (cache.size >= MAX_CACHED_ORIGINS) cache.delete(cache.keys().next().value!);
  const icon = findMcpFavicon(origin);
  cache.set(origin, { expiresAt: Date.now() + CACHE_TTL_MS, icon });
  return icon;
}

async function findMcpFavicon(origin: string): Promise<McpFavicon | null> {
  const signal = AbortSignal.timeout(6_000);
  const homepage = await fetchPublic(origin, { headers: { Accept: "text/html" }, signal }).catch(() => null);
  const urls = new Set<string>();
  if (homepage?.ok && mediaType(homepage) === "text/html" && URL.parse(homepage.url)?.origin === origin) {
    const html = await readLimited(homepage, true).catch(() => null);
    if (html) {
      for (const href of iconLinks(html.toString("utf8"))) {
        const url = URL.parse(href, homepage.url);
        if (url?.origin === origin && !url.username && !url.password) urls.add(url.href);
        if (urls.size === 3) break;
      }
    }
  } else {
    await homepage?.body?.cancel().catch(() => undefined);
  }
  urls.add(new URL("/favicon.ico", origin).href);

  for (const url of urls) {
    if (signal.aborted) break;
    const response = await fetchPublic(url, { headers: { Accept: "image/*" }, signal }).catch(() => null);
    if (!response) continue;
    const contentType = mediaType(response);
    if (response.ok && URL.parse(response.url)?.origin === origin && IMAGE_TYPES.has(contentType)) {
      const bytes = await readLimited(response, false).catch(() => null);
      if (bytes?.length) return { bytes, contentType };
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
  }
  return null;
}

function iconLinks(html: string): string[] {
  const head = html.split(/<\/head\s*>/i, 1)[0]!
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  const urls: string[] = [];
  for (const [tag] of head.matchAll(/<link\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    const attributes = new Map<string, string>();
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of tag.slice(5, -1).matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
      if (name) attributes.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? unquoted ?? "");
    }
    const href = attributes.get("href");
    if (href && attributes.get("rel")?.toLowerCase().split(/\s+/).includes("icon")) {
      urls.push(href.replace(/&amp;/gi, "&"));
    }
  }
  return urls;
}

function mediaType(response: Response): string {
  return response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

async function readLimited(response: Response, allowPrefix: boolean): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let remaining = LIMIT;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      if (value.byteLength > remaining) {
        if (!allowPrefix) return null;
        chunks.push(value.subarray(0, remaining));
        return Buffer.concat(chunks);
      }
      chunks.push(value);
      remaining -= value.byteLength;
      if (allowPrefix && remaining === 0) return Buffer.concat(chunks);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
