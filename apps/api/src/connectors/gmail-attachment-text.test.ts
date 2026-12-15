import JSZip from "jszip";
import { afterEach, expect, it, vi } from "vitest";
import { gmailAttachmentText } from "./gmail-attachment-text.ts";

const text = (bytes: Buffer, filename: string, offset = 0, limit = 8000) =>
  gmailAttachmentText(bytes, filename, "application/octet-stream", offset, limit, (res) => res.text());
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("unfolds calendar invitations while preserving the local time and time zone", async () => {
  const data = Buffer.from("BEGIN:VCALENDAR\r\nDTSTART;TZID=Asia/Dubai:20261215T100000\r\nSUMMARY:Site \r\n visit\r\nEND:VCALENDAR");
  expect((await text(data, "invite.ics")).text).toContain("DTSTART;TZID=Asia/Dubai:20261215T100000\r\nSUMMARY:Site visit");
});

it("reads only KML from KMZ, preserves coordinates, never loads links and rejects unsafe content", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const zip = new JSZip();
  const xml = "<kml><name>Site</name><coordinates>55,25,0</coordinates><NetworkLink><href>https://example.invalid</href></NetworkLink></kml>";
  zip.file("map/doc.kml", xml).file("image.png", "discard image");
  expect((await text(await zip.generateAsync({ type: "nodebuffer" }), "plan.KMZ")).text).toBe(xml);
  zip.file("data.kml", "<!DOCTYPE doc>" + xml);
  expect((await text(await zip.generateAsync({ type: "nodebuffer" }), "plan.KMZ")).state).toBe("unreadable");
  zip.file("data.kml", "x".repeat(4194305));
  expect((await text(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), "plan.KMZ")).state).toBe("unreadable");
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["doc", "docx", "xls", "xlsx", "eml", "msg", "pdf"])("uses Berry's internal extractor for %s and returns bounded pages", async (ext) => {
  vi.stubEnv("BERRY_TIKA_URL", "http://tika:9998");
  const fetch = vi.fn().mockResolvedValueOnce(Response.json([{ "X-TIKA:content": "RFP" }, { "X-TIKA:content": "attached document" }]));
  vi.stubGlobal("fetch", fetch);
  expect(await text(Buffer.from("test"), "file." + ext, 5, 8)).toMatchObject({ text: "attached", state: "readable", nextOffset: 13 });
  expect(fetch).toHaveBeenCalledWith("http://tika:9998/rmeta/text", expect.objectContaining({ method: "PUT", redirect: "error" }));
});

it("distinguishes incomplete nested mail, failed extraction and invalid offsets", async () => {
  vi.stubEnv("BERRY_TIKA_URL", "http://tika:9998");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json([{ "X-TIKA:content": "Subject", "X-TIKA:EXCEPTION:embedded_exception": "error" }]))
    .mockResolvedValueOnce(new Response(null, { status: 422 })));
  expect((await text(Buffer.from("test"), "a.eml")).state).toBe("partial");
  expect(await text(Buffer.from("test"), "a.xls")).toEqual({state: "unreadable"});
  expect((await text(Buffer.from("<kml></kml>"), "a.kml", 30)).state).toBe("invalid_offset");
});
