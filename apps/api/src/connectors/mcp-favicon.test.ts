import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMcpFavicon } from "./mcp-favicon.ts";

const fetchPublic = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock("@berry/local-agent", async (importOriginal) => ({
  ...await importOriginal<typeof import("@berry/local-agent")>(),
  createPublicRemoteFetch: () => fetchPublic,
}));

function upstream(url: string, body: BodyInit, contentType: string): Response {
  const response = new Response(body, { headers: { "Content-Type": contentType } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

describe("MCP connector favicons", () => {
  beforeEach(() => fetchPublic.mockReset());

  it("uses the advertised icon at the endpoint origin and caches it by origin", async () => {
    const origin = "https://connect.example";
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"/>';
    fetchPublic
      .mockResolvedValueOnce(upstream(origin + "/", '<head><link href="/aesg-favicon.svg?v=1&amp;size=16" rel="shortcut icon"></head>', "text/html; charset=utf-8"))
      .mockResolvedValueOnce(upstream(origin + "/aesg-favicon.svg?v=1&size=16", svg, "image/svg+xml"));

    const icon = await getMcpFavicon(origin + "/mcp?secret=example");
    expect(icon).toEqual({ bytes: Buffer.from(svg), contentType: "image/svg+xml" });
    expect(await getMcpFavicon(origin + "/other/mcp")).toEqual(icon);
    expect(fetchPublic.mock.calls.map(([url]) => url)).toEqual([origin, origin + "/aesg-favicon.svg?v=1&size=16"]);
  });

  it("falls back to favicon.ico and ignores links outside the MCP origin", async () => {
    const origin = "https://standard.example";
    const ico = new Uint8Array([0, 0, 1, 0, 1, 0]);
    fetchPublic
      .mockResolvedValueOnce(upstream(origin + "/", '<head><!-- <link rel="icon" href="/comment.ico"> --><link rel="icon" href="https://other.example/icon.png"></head>', "text/html"))
      .mockResolvedValueOnce(upstream(origin + "/favicon.ico", ico, "image/x-icon"));

    expect(await getMcpFavicon(origin + "/mcp")).toEqual({ bytes: Buffer.from(ico), contentType: "image/x-icon" });
    expect(fetchPublic.mock.calls.map(([url]) => url)).toEqual([origin, origin + "/favicon.ico"]);
  });

  it("rejects HTML fallbacks, oversized images, and private endpoints", async () => {
    const origin = "https://no-icon.example";
    fetchPublic
      .mockResolvedValueOnce(upstream(origin + "/", '<head><link href="/huge.png" rel=icon></head>', "text/html"))
      .mockResolvedValueOnce(upstream(origin + "/huge.png", new Uint8Array(128 * 1024 + 1), "image/png"))
      .mockResolvedValueOnce(upstream(origin + "/favicon.ico", "<html>Not an icon</html>", "text/html"));

    expect(await getMcpFavicon(origin + "/mcp")).toBeNull();
    expect(await getMcpFavicon("https://127.0.0.1/mcp")).toBeNull();
    expect(fetchPublic).toHaveBeenCalledTimes(3);
  });
});
