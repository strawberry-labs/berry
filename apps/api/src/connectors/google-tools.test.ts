import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeBase64Url,
  executeGoogleTool,
  GOOGLE_DRIVE_IMPORT_TIMEOUT_MS,
  GoogleCalendarInsertRejected,
  googleConnectorScopes,
  googleToolCatalog,
  googleToolsRequiringApproval,
  type ConnectorArtifactImport,
} from "./google-tools.ts";

const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
const GMAIL_READ = "https://www.googleapis.com/auth/gmail.readonly";

const CALENDAR_EVENT = {
  summary: "Interview meeting",
  idempotencyKey: "interview-new-date",
  start: "2026-11-19T17:30:00+04:00",
  end: "2026-11-19T18:30:00+04:00",
  timeZone: "Asia/Dubai",
  attendees: ["guest@example.com"],
  createMeet: true,
  sendUpdates: "all",
};

describe("Gmail outgoing attachments", () => {
  const fileId = "00000000-0000-7000-8000-000000000123";
  const filename = "test.pdf";
  const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.from("\n%%EOF")]);
  const message = { to: ["test@example.com"], subject: "Document", body: "Review" };
  const readAttachment = vi.fn(async () => ({ name: filename, bytes: pdf, mediaType: "application/pdf" }));
  const request = vi.fn(async (_url: unknown, _options: RequestInit) => Response.json({ id: "draft" }));

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it.each([
    ["gmail_create_draft", "POST", "/drafts"],
    ["gmail_update_draft", "PUT", "/drafts/draft"],
    ["gmail_send_message", "POST", "/messages/send"],
    ["gmail_reply_to_thread", "POST", "/messages/send"],
  ])("builds %s from the exact verified bytes, preserving the approval requirement", async (name, method, route) => {
    vi.stubGlobal("fetch", request);
    const tool = googleToolCatalog("gmail", "full", [GMAIL_MODIFY]).find((item) => item.name === name);
    expect(tool?.inputSchema.properties).toMatchObject({
      attachments: { items: { properties: { fileId: { type: "string" } }, required: ["filename"] } },
    });
    expect(googleToolsRequiringApproval("gmail", "full", [GMAIL_MODIFY])).toContain(name);
    await executeGoogleTool("gmail", "full", name!, "token", {
      ...message, draftId: "draft", threadId: "thread", references: "<original>", inReplyTo: "<original>",
      attachments: [{ filename, fileId }, { filename: "note.txt", dataBase64: "SGVsbG8=", mimeType: "text/plain" }],
    }, null, [GMAIL_MODIFY], { readAttachment });
    expect(readAttachment).toHaveBeenCalledWith(fileId, 20 * 1024 * 1024);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0]!;
    expect(String(url).endsWith(route!)).toBe(true);
    expect(init.method).toBe(method);
    const payload = JSON.parse(String(init.body));
    const mime = Buffer.from((payload.message ?? payload).raw, "base64url").toString();
    const boundary = mime.match(/boundary="([^"]+)"/)![1];
    expect(mime).toContain(`boundary="${boundary}"\r\n\r\n--${boundary}\r\n`);
    expect(mime).toContain('Content-Disposition: attachment; filename="test.pdf"');
    const files = mime.split(`--${boundary}`).slice(2, -1).map((part) => Buffer.from(part.split("\r\n\r\n")[1]!, "base64"));
    expect(files).toEqual([pdf, Buffer.from("Hello")]);
    expect(mime).not.toContain(fileId);
  });

  it.each([
    { dataBase64: `/home/user/workspace/inputs/${fileId}/test.pdf` },
    { dataBase64: { fileId } },
    { dataBase64: "SGVsbG8=" },
    { dataBase64: "AA===" },
    { fileId: "google-id" },
    { fileId, dataBase64: "SGVsbG8=" },
    { path: "/home/user/workspace/test.pdf" },
    { fileId, filename: "other.pdf" },
  ])("rejects bad or ambiguous attachment input before dispatch %#", async (attachment) => {
    vi.stubGlobal("fetch", request);
    await expect(executeGoogleTool("gmail", "full", "gmail_update_draft", "token", {
      ...message, draftId: "draft", attachments: [{ filename, ...attachment }],
    }, null, [GMAIL_MODIFY], { readAttachment })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("does not send a partial message if a later file is unavailable or no scoped reader was supplied", async () => {
    vi.stubGlobal("fetch", request);
    const input = { ...message, attachments: [{ filename: "a.txt", dataBase64: "YQ==" }, { fileId, filename }] };
    const run = (context = {}) => executeGoogleTool("gmail", "full", "gmail_create_draft", "token", input, null, [GMAIL_MODIFY], context);
    await expect(run()).rejects.toThrow("task session");
    await expect(run({ readAttachment: async () => { throw new Error("unavailable"); } })).rejects.toThrow("unavailable");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("Google connector tool policy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps selected-file and workspace-wide Drive authorization visibly distinct", () => {
    const selected = googleConnectorScopes("google-workspace", "read", "selected_files");
    const selectedFull = googleConnectorScopes("google-workspace", "full", "selected_files");
    const workspace = googleConnectorScopes("google-workspace", "read", "search_workspace");
    expect(selected).toEqual(["https://www.googleapis.com/auth/drive.file"]);
    expect(selectedFull).toEqual(["https://www.googleapis.com/auth/drive.file"]);
    expect(selected).not.toContain("https://www.googleapis.com/auth/drive.readonly");
    expect(workspace).toContain("https://www.googleapis.com/auth/drive.readonly");
    expect(googleToolCatalog("google-workspace", "full", selectedFull).some((tool) => tool.name === "docs_insert_text")).toBe(true);
  });

  it("does not expose write tools below the administrator and user access ceiling", () => {
    const read = googleToolCatalog("gmail", "read", ["https://www.googleapis.com/auth/gmail.readonly"]);
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
    expect(read.some((tool) => tool.name === "gmail_send_message")).toBe(false);
    const fullWithoutScope = googleToolCatalog("gmail", "full", ["https://www.googleapis.com/auth/gmail.readonly"]);
    expect(fullWithoutScope.some((tool) => tool.name === "gmail_send_message")).toBe(false);
  });

  it("makes Drive downloads temporary unless the model explicitly saves them", () => {
    const readFile = googleToolCatalog(
      "google-workspace",
      "read",
      ["https://www.googleapis.com/auth/drive.readonly"],
    ).find((tool) => tool.name === "drive_read_file");
    const properties = readFile?.inputSchema.properties as Record<string, Record<string, unknown>>;

    expect(readFile?.description).toContain("By default it is staged temporarily");
    expect(properties.saveToLibrary).toMatchObject({
      type: "boolean",
      description: expect.stringContaining("Defaults to false"),
    });
    expect(readFile?.inputSchema.required).toEqual(["fileId"]);
  });

  it("batches selected Gmail headers, preserves received time and reports a missing ID", async () => {
    const fetcher = vi.fn(async (url: string) => {
      const u = new URL(url);
      expect(u.searchParams.get("format")).toBe("metadata");
      expect(u.searchParams.get("fields")).toBe("id,threadId,internalDate,payload(headers)");
      expect(u.searchParams.getAll("metadataHeaders")).toEqual(["From"]);
      if (u.pathname.endsWith("/missing")) return Response.json({ error: { message: "Not found" } }, { status: 404 });
      return Response.json({ id: "m", threadId: "t", internalDate: "123", payload: { headers: [
        { name: "FROM", value: "sender" }, { name: "Unrequested", value: "unused" },
      ] } });
    });
    vi.stubGlobal("fetch", fetcher);
    const read = () => executeGoogleTool("gmail", "read", "gmail_get_messages_metadata", "token", { messageIds: ["m", "missing", "m"], metadataHeaders: ["From"] }, null, [GMAIL_READ]);
    expect(await read()).toEqual({ messages: [{ id: "m", threadId: "t", internalDate: "123", headers: [{ name: "FROM", value: "sender" }] },
      { id: "missing", error: { status: 404, message: expect.any(String) } }] });
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 401 })));
    await expect(read()).rejects.toThrow("401");
  });

  it("pages a half-open Gmail window using verified receive times and explicit timezones", async () => {
    const start = Date.parse("2026-11-23T04:48:30.747Z");
    const end = start + 40 * 60_000;
    const times = { early: start - 1, first: start, last: end - 1, late: end };
    const fetcher = vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/messages")) {
        expect(request.searchParams.get("q")).toBe(`after:${Math.floor(start / 1000) - 120} before:${Math.ceil(end / 1000) + 120}`);
        expect(request.searchParams.get("pageToken")).toBe("prior");
        return Response.json({ messages: [...Object.keys(times), "last"].map(id => ({ id })), nextPageToken: "next" });
      }
      const id = request.pathname.split("/").at(-1)! as keyof typeof times;
      return Response.json({ id, internalDate: String(times[id]) });
    });
    vi.stubGlobal("fetch", fetcher);
    const read = (args: Record<string, unknown>) => executeGoogleTool("gmail", "read", "gmail_list_messages_in_window", "token", args, null, [GMAIL_READ]);
    const bounds = { windowStart: "2026-11-23T08:48:30.747+04:00", windowEnd: new Date(end).toISOString(), pageToken: "prior" };
    await expect(read(bounds)).resolves.toMatchObject({ listedCount: 5, uniqueCount: 4, inWindowCount: 2, nextPageToken: "next",
      messages: [{ id: "first", receivedAt: new Date(start).toISOString() }, { id: "last", receivedAt: new Date(end - 1).toISOString() }] });
    const ids = ["first", "outside"];
    const sha256 = createHash("sha256").update(JSON.stringify(ids)).digest("hex");
    await expect(read({ ...bounds, coveredThrough: new Date(start + 1).toISOString(), knownMessageBatches: [{ ids, sha256 }] }))
      .resolves.toMatchObject({ inWindowCount: 2, knownInWindowCount: 1, remainingCount: 1, overlapCount: 1, messages: [{ id: "last" }] });
    await expect(read({ ...bounds, knownMessageBatches: [{ ids: ["last"], sha256 }] })).rejects.toThrow("checksum");
    await expect(read({ ...bounds, windowStart: "2026-11-23T04:48:30" })).rejects.toThrow("timezone");
    await expect(executeGoogleTool("gmail", "read", "gmail_search_messages", "token", { query: "after=1790000000 before=1790100000" }, null, [GMAIL_READ])).rejects.toThrow("colon");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ messages: [{ id: "m" }] })).mockResolvedValueOnce(Response.json({ id: "m" })));
    await expect(read(bounds)).rejects.toThrow("verify every");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ resultSizeEstimate: 0 })));
    await expect(read(bounds)).resolves.toMatchObject({ messages: [], nextPageToken: null });
  });

  it("screens a Gmail page in one metadata pass and only matches complete shared headers", async () => {
    const ids = ["a", "b", "revision", "missing", "ambiguous", "bad"];
    const fetcher = vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/messages")) return Response.json({ messages: ids.map(id => ({ id })) });
      expect(request.searchParams.get("format")).toBe("metadata");
      expect(request.searchParams.getAll("metadataHeaders")).toEqual(["From", "Subject", "Message-ID", "Date"]);
      const id = request.pathname.split("/").at(-1)!;
      const headers = [
        { name: "FROM", value: "client@example.org" },
        { name: "Subject", value: id === "revision" ? "Revised" : "Invitation" },
        { name: "Date", value: "Thu, 1 Jan 1970 00:00:00 +0000" },
        { name: "To", value: id + "@private.test" },
      ];
      if (id !== "missing") headers.push({ name: "Message-ID", value: id === "bad" ? "bad" : "<unique@example.org>" });
      if (id === "ambiguous") headers.push({ name: "Message-ID", value: "<other@example.org>" });
      return Response.json({ id, internalDate: String(100 + ids.indexOf(id)), payload: { headers } });
    });
    vi.stubGlobal("fetch", fetcher);
    const result = await executeGoogleTool("gmail", "read", "gmail_list_messages_in_window", "token", {
      windowStart: new Date(0).toISOString(), windowEnd: new Date(200).toISOString(), triageHeaders: true,
    }, null, [GMAIL_READ]) as { messages: Array<{ deliveryHash?: string }> };
    expect(fetcher).toHaveBeenCalledTimes(ids.length + 1);
    expect(result.messages[0]).toMatchObject({ from: "client@example.org", subject: "Invitation", deliveryHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(result.messages[0]!.deliveryHash).toBe(result.messages[1]!.deliveryHash);
    expect(result.messages[2]!.deliveryHash).not.toBe(result.messages[0]!.deliveryHash);
    for (const message of result.messages.slice(3)) expect(message).not.toHaveProperty("deliveryHash");
    expect(JSON.stringify(result)).not.toContain("private.test");
  });

  it("accepts a complete Unicode body reported in characters, and rejects truncated text", async () => {
    const body = "The café is open.";
    const message = (size: number) => Response.json({ id: "m", internalDate: "123", payload: {
      partId: "", mimeType: "text/plain", body: { data: Buffer.from(body).toString("base64url"), size },
    } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(message(body.length)).mockResolvedValueOnce(message(body.length + 9)));
    const read = () => executeGoogleTool("gmail", "read", "gmail_read_message", "token", { messageId: "m" }, null, [GMAIL_READ]);
    await expect(read()).resolves.toMatchObject({ body: { text: body } });
    await expect(read()).rejects.toThrow("Incomplete Gmail text part");
  });

  it.each(["Windows-1252", "iso-8859-1"])("reads normalized Gmail text carrying the original %s charset", async (charset) => {
    const body = "Résumé — reçu";
    const message = (bytes: Buffer, size: number) => Response.json({ id: "m", payload: {
      partId: "", mimeType: "text/plain", headers: [{ name: "Content-Type", value: `text/plain; charset=${charset}` }],
      body: { data: bytes.toString("base64url"), size },
    } });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(message(Buffer.from(body), body.length))
      .mockResolvedValueOnce(message(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 4))
      .mockResolvedValueOnce(message(Buffer.from([0x63, 0x61, 0x66, 0xff]), 3)));
    const read = () => executeGoogleTool("gmail", "read", "gmail_read_message", "token", { messageId: "m" }, null, [GMAIL_READ]);
    await expect(read()).resolves.toMatchObject({ body: { text: body, charset: "utf-8" } });
    await expect(read()).resolves.toMatchObject({ body: { text: "café", charset } });
    await expect(read()).rejects.toThrow("Incomplete Gmail text part");
  });

  it("returns compact decoded parts, complete forwards and link targets without file bytes", async () => {
    const body = "a🔎b\n> forwarded exactly";
    const html = '<a href="https://example.com/f">file</a>';
    const enc = (s: string) => Buffer.from(s).toString("base64url");
    const file = "private-binary-sentinel";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/attachments/")) return Response.json({ data: enc(html), size: Buffer.byteLength(html) });
      return Response.json({ id: "m", threadId: "t", internalDate: "123", payload: { partId: "", mimeType: "multipart/mixed", parts: [
        { partId: "0", mimeType: "text/plain", body: { data: enc(body), size: Buffer.byteLength(body) } },
        { partId: "1", mimeType: "text/html", body: { attachmentId: "external", size: Buffer.byteLength(html) } },
        { partId: "2", mimeType: "application/pdf", filename: "document.pdf", body: { data: enc(file) } },
      ] } });
    }));
    const read = (args: Record<string, unknown>) => executeGoogleTool("gmail", "read", "gmail_read_message", "token", { messageId: "m", ...args }, null, [GMAIL_READ]);
    const overview = await read({ limit: 2 });
    expect(overview).toMatchObject({ id: "m", body: { text: "a🔎", nextOffset: 3 }, inventory: { total: 4 } });
    expect(JSON.stringify(overview)).not.toContain(enc(file));
    expect(await read({ view: "text", partId: "0", offset: 3 })).toMatchObject({ body: { text: "b\n> forwarded exactly", nextOffset: null } });
    expect(await read({ view: "text", partId: "1" })).toMatchObject({ body: { text: html } });
    expect(await read({ view: "parts", offset: 3 })).toMatchObject({ parts: [{ partId: "2", filename: "document.pdf" }], nextOffset: null });
    await expect(read({ view: "text", partId: "2" })).rejects.toThrow("gmail_get_attachment");
  });

  it("requires approval for native writes, including Gmail drafts", () => {
    const gmail = googleToolsRequiringApproval("gmail", "full", [GMAIL_MODIFY]);
    expect(gmail).toContain("gmail_send_message");
    expect(gmail).toContain("gmail_apply_labels");
    expect(gmail).toContain("gmail_create_draft");
    expect(gmail).toContain("gmail_update_draft");

    const calendar = googleToolsRequiringApproval("google-calendar", "full", [
      "https://www.googleapis.com/auth/calendar.events",
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events.freebusy",
    ]);
    expect(calendar).toContain("google_calendar_create_event");
    expect(calendar).toContain("google_calendar_respond_to_event");
  });

  it("sends the same valid Calendar event ID when reusing an idempotency key", async () => {
    const fetchMock = vi.fn(async (_url: string, _request: RequestInit) => Response.json({ status: "confirmed" }));
    vi.stubGlobal("fetch", fetchMock);
    const scopes = googleConnectorScopes("google-calendar", "full");

    await executeGoogleTool("google-calendar", "full", "google_calendar_create_event", "token", CALENDAR_EVENT, null, scopes);
    await executeGoogleTool("google-calendar", "full", "google_calendar_create_event", "token", CALENDAR_EVENT, null, scopes);

    const [first, second] = fetchMock.mock.calls;
    const body = JSON.parse(String(first![1].body));
    expect(body.id).toMatch(/^[0-9a-v]{5,1024}$/);
    expect(JSON.parse(String(second![1].body)).id).toBe(body.id);
    expect(body.attendees).toEqual([{ email: "guest@example.com" }]);
    expect(new URL(first![0]).searchParams.get("sendUpdates")).toBe("all");
    expect(new URL(first![0]).searchParams.get("conferenceDataVersion")).toBe("1");
  });

  it.each([400, 503])("keeps the provider's Calendar insert error and distinguishes HTTP %d", async (status) => {
    const error = status === 400 ? "Invalid resource id value." : "Service unavailable.";
    const fetchMock = vi.fn(async () => Response.json({ error: { message: error } }, { status }));
    vi.stubGlobal("fetch", fetchMock);
    const scopes = googleConnectorScopes("google-calendar", "full");
    const outcome = await executeGoogleTool("google-calendar", "full", "google_calendar_create_event", "token", CALENDAR_EVENT, null, scopes)
      .catch((failure: unknown) => failure);

    expect(outcome).toMatchObject({ message: `Google API ${status}: ${error}` });
    expect(outcome instanceof GoogleCalendarInsertRejected).toBe(status === 400);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("withholds a common time if a requested calendar has unknown availability", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ calendars: {
      primary: { busy: [] },
      "guest@example.com": { errors: [{ reason: "notFound" }] },
    } })));
    const scopes = googleConnectorScopes("google-calendar", "read");
    await expect(executeGoogleTool("google-calendar", "read", "google_calendar_suggest_times", "token", {
      timeMin: CALENDAR_EVENT.start,
      timeMax: CALENDAR_EVENT.end,
      calendarIds: ["primary", ...CALENDAR_EVENT.attendees, "missing@example.com"],
      durationMinutes: 60,
    }, null, scopes)).resolves.toMatchObject({
      suggestions: [], unavailableCalendarIds: ["guest@example.com", "missing@example.com"],
    });
  });

  it.each([
    {
      connector: "google-workspace",
      writes: ["drive_create_folder", "docs_insert_text", "sheets_update_values", "slides_add_slide", "forms_update_question"],
      deletions: ["drive_trash_file", "sheets_clear_values", "slides_delete_object", "forms_delete_item"],
    },
    {
      connector: "gmail",
      writes: ["gmail_create_draft", "gmail_send_message", "gmail_remove_labels"],
      deletions: ["gmail_trash_message"],
    },
    {
      connector: "google-calendar",
      writes: ["google_calendar_create_event", "google_calendar_update_event", "google_calendar_respond_to_event"],
      deletions: ["google_calendar_delete_event"],
    },
  ] as const)("allows $connector writes and denies deletion tools", async ({ connector, writes, deletions }) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const scopes = googleConnectorScopes(connector, "full");
    const tools = googleToolCatalog(connector, "full", scopes).map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining([...writes]));
    for (const name of deletions) {
      expect(tools).not.toContain(name);
      await expect(executeGoogleTool(connector, "full", name, "access-token", {}, null, scopes))
        .rejects.toThrow("not authorized");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends Gmail label removals in removeLabelIds, never addLabelIds", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "message-1" }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await executeGoogleTool("gmail", "full", "gmail_remove_labels", "access-token", { targetType: "message", id: "message-1", labelIds: ["STARRED"] }, "person@aesg.com", [GMAIL_MODIFY]);
    expect(fetchMock).toHaveBeenCalledOnce();
    const init = (fetchMock.mock.calls as unknown as Array<[unknown, RequestInit | undefined]>)[0]![1]!;
    expect(JSON.parse(String(init.body))).toEqual({ addLabelIds: [], removeLabelIds: ["STARRED"] });
  });

  it("uses the narrow Gmail modify scope instead of mail.google.com", () => {
    const scopes = googleConnectorScopes("gmail", "full");
    expect(scopes).toEqual([GMAIL_MODIFY]);
    expect(scopes).not.toContain("https://mail.google.com/");
  });

  it("streams Drive bytes to the artifact importer without returning Base64", async () => {
    const metadata = new Response(JSON.stringify({
      id: "file-1",
      name: "large.txt",
      mimeType: "text/plain",
      trashed: false,
      capabilities: { canAccessViaGenAi: true, canDownload: true },
    }), { status: 200, headers: { "content-type": "application/json" } });
    const chunk = new Uint8Array(1024 * 1024);
    let emitted = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted >= 11) {
          controller.close();
          return;
        }
        emitted += 1;
        controller.enqueue(chunk);
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce(new Response(body, { status: 200, headers: { "content-type": "text/plain" } }));
    vi.stubGlobal("fetch", fetchMock);

    let importedBytes = 0;
    const artifactImporter = vi.fn(async (artifact: { body: ReadableStream<Uint8Array>; name: string }) => {
      const reader = artifact.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        importedBytes += value.byteLength;
      }
      return { artifact: { fileId: "berry-file-1", name: artifact.name, mediaType: "text/plain", size: importedBytes } };
    });
    await expect(executeGoogleTool(
      "google-workspace",
      "read",
      "drive_read_file",
      "access-token",
      { fileId: "file-1" },
      "person@aesg.com",
      ["https://www.googleapis.com/auth/drive.readonly"],
      { artifactImporter },
    )).resolves.toEqual({ artifact: expect.objectContaining({ fileId: "berry-file-1", size: 11 * 1024 * 1024 }) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(emitted).toBe(11);
    expect(importedBytes).toBe(11 * 1024 * 1024);
    expect(artifactImporter).toHaveBeenCalledWith(expect.objectContaining({
      sourceFileId: "file-1",
      sourceRevision: "file-1",
      saveToLibrary: false,
      body: expect.any(ReadableStream),
    }));
  });

  it("rejects a declared Drive object above 100 MB before ingestion", async () => {
    const metadata = new Response(JSON.stringify({
      id: "file-1",
      name: "oversized.pdf",
      mimeType: "application/pdf",
      version: "7",
      trashed: false,
      capabilities: { canAccessViaGenAi: true, canDownload: true },
    }), { status: 200, headers: { "content-type": "application/json" } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce(new Response(new Uint8Array([1]), {
        status: 200,
        headers: { "content-type": "application/pdf", "content-length": String(101 * 1024 * 1024) },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const artifactImporter = vi.fn();
    await expect(executeGoogleTool(
      "google-workspace",
      "read",
      "drive_read_file",
      "access-token",
      { fileId: "file-1" },
      "person@aesg.com",
      ["https://www.googleapis.com/auth/drive.readonly"],
      { artifactImporter },
    )).rejects.toThrow("100 MB import limit");
    expect(artifactImporter).not.toHaveBeenCalled();
  });

  it("uses the long streaming timeout and appends the real Google export extension", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const metadata = new Response(JSON.stringify({
      id: "sheet-1",
      name: "Forecast.v2",
      mimeType: "application/vnd.google-apps.spreadsheet",
      version: "9",
      trashed: false,
      capabilities: { canAccessViaGenAi: true, canDownload: true },
    }), { status: 200, headers: { "content-type": "application/json" } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const artifactImporter = vi.fn(async (artifact: { name: string; body: ReadableStream<Uint8Array> }) => {
      await artifact.body.cancel();
      return { artifact: { fileId: "berry-sheet-1", name: artifact.name } };
    });

    await executeGoogleTool(
      "google-workspace",
      "read",
      "drive_read_file",
      "access-token",
      { fileId: "sheet-1", saveToLibrary: true },
      "person@aesg.com",
      ["https://www.googleapis.com/auth/drive.readonly"],
      { artifactImporter },
    );

    expect(timeout).toHaveBeenCalledWith(GOOGLE_DRIVE_IMPORT_TIMEOUT_MS);
    expect(artifactImporter).toHaveBeenCalledWith(expect.objectContaining({
      name: "Forecast.v2.xlsx",
      exportMimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      saveToLibrary: true,
    }));
  });

  it("stops streaming an oversized Google JSON response before parsing it", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let emitted = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += 1;
        controller.enqueue(chunk);
        if (emitted === 11) controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    })));

    await expect(executeGoogleTool(
      "gmail",
      "read",
      "gmail_search_messages",
      "access-token",
      {},
      "person@aesg.com",
      [GMAIL_READ],
    )).rejects.toThrow("Google API response exceeds Berry's 10 MB tool-output limit");
    expect(emitted).toBe(11);
  });
});

describe("Google Drive shared-drive scope", () => {
  const DRIVE_READ = "https://www.googleapis.com/auth/drive.readonly";
  const file = (id: string) => ({ id, name: `${id}.pdf`, mimeType: "application/pdf", trashed: false, capabilities: { canAccessViaGenAi: true } });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const requested = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([url]) => new URL(String(url)));
  const run = (name: string, input: Record<string, unknown>) => executeGoogleTool("google-workspace", "read", name, "token", input, null, [DRIVE_READ]);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("lists a shared-drive folder within that drive when the drive ID is not supplied", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ id: "folder-1", driveId: "0AShared" }))
      .mockResolvedValueOnce(json({ files: [file("spec")], nextPageToken: "page-2" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(run("drive_list_children", { folderId: "folder-1" })).resolves.toMatchObject({
      files: [{ id: "spec" }], searchScope: "drive", driveId: "0AShared", nextPageToken: "page-2",
    });
    const [metadata, listing] = requested(fetchMock);
    expect(metadata!.pathname).toContain("/files/folder-1");
    expect(listing!.searchParams.get("corpora")).toBe("drive");
    expect(listing!.searchParams.get("driveId")).toBe("0AShared");
    expect(listing!.searchParams.get("q")).toBe("'folder-1' in parents and trashed = false");
  });

  it("keeps the supplied drive ID through pagination without another lookup", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ files: [file("page-two")] }));
    vi.stubGlobal("fetch", fetchMock);

    await run("drive_list_children", { folderId: "folder-1", driveId: "0AShared", pageToken: "page-2" });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [listing] = requested(fetchMock);
    expect(listing!.searchParams.get("driveId")).toBe("0AShared");
    expect(listing!.searchParams.get("pageToken")).toBe("page-2");
  });

  it("retries an empty unscoped search once across the user's shared drives", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ files: [] }))
      .mockResolvedValueOnce(json({ files: [file("tender")], incompleteSearch: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(run("drive_search_files", { query: "name contains 'Tender'" })).resolves.toMatchObject({
      files: [{ id: "tender" }], searchScope: "allDrives", incompleteSearch: true,
    });
    expect(requested(fetchMock).map((url) => url.searchParams.get("corpora"))).toEqual(["user", "allDrives"]);
  });

  it.each([
    ["a search that already found files", { query: "name contains 'Spec'" }, [file("spec")]],
    ["a continuation page", { query: "name contains 'Spec'", pageToken: "next" }, []],
  ])("does not widen %s", async (_label, input, files) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ files }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(run("drive_search_files", input)).resolves.toMatchObject({ searchScope: "user" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("lists each file's identity without its full capability metadata (H-070)", async () => {
    const full = {
      ...file("spec"),
      size: "2048",
      modifiedTime: "2026-10-01T08:00:00.000Z",
      webViewLink: "https://drive.google.com/file/d/spec/view",
      parents: ["folder-1"],
      owners: [{ displayName: "Amal Haddad", emailAddress: "amal@example.com", photoLink: "https://example.com/p.png", kind: "drive#user" }],
      capabilities: { canAccessViaGenAi: true, canEdit: false, canDownload: true, canCopy: true, canComment: true, canShare: false, canTrash: false },
      contentRestrictions: [{ readOnly: false }],
      linkShareMetadata: { securityUpdateEligible: false },
      version: "42",
      md5Checksum: "abc",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ files: [full, { ...file("blocked"), capabilities: { canAccessViaGenAi: false } }], nextPageToken: "page-2" })));

    const result = await run("drive_search_files", { query: "name contains 'Spec'" }) as { files: unknown[]; nextPageToken: string; omittedIneligibleCount: number };
    expect(result.files).toEqual([{
      id: "spec",
      name: "spec.pdf",
      mimeType: "application/pdf",
      size: "2048",
      modifiedTime: "2026-10-01T08:00:00.000Z",
      webViewLink: "https://drive.google.com/file/d/spec/view",
      parents: ["folder-1"],
      owners: [{ displayName: "Amal Haddad", emailAddress: "amal@example.com" }],
      canEdit: false,
      canDownload: true,
      canCopy: true,
    }]);
    expect(result).toMatchObject({ nextPageToken: "page-2", omittedIneligibleCount: 1 });
  });

  describe("continuing a page found by the shared-drive retry", () => {
    const listing = (url: URL) => ({
      corpora: url.searchParams.get("corpora"),
      q: url.searchParams.get("q"),
      orderBy: url.searchParams.get("orderBy"),
      pageSize: url.searchParams.get("pageSize"),
      pageToken: url.searchParams.get("pageToken"),
    });

    it.each(["drive_search_files", "drive_list_recent_files", "drive_list_children"])("lets %s accept the returned searchScope", (name) => {
      const definition = googleToolCatalog("google-workspace", "read", [DRIVE_READ]).find((tool) => tool.name === name)!;
      expect(definition.inputSchema.additionalProperties).toBe(false);
      expect(definition.inputSchema.properties).toHaveProperty("searchScope");
    });

    it("keeps recent files in the same corpus, order and page size on the next page", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ files: [] }))
        .mockResolvedValueOnce(json({ files: [file("shared-1")], nextPageToken: "shared-page-2" }))
        .mockResolvedValueOnce(json({ files: [file("shared-2")] }));
      vi.stubGlobal("fetch", fetchMock);

      const first = await run("drive_list_recent_files", { pageSize: 1 }) as { searchScope: string; nextPageToken: string };
      expect(first).toMatchObject({ files: [{ id: "shared-1" }], searchScope: "allDrives", nextPageToken: "shared-page-2" });
      await expect(run("drive_list_recent_files", { pageSize: 1, pageToken: first.nextPageToken, searchScope: first.searchScope }))
        .resolves.toMatchObject({ files: [{ id: "shared-2" }], searchScope: "allDrives" });

      const [, retried, next] = requested(fetchMock).map(listing);
      expect(next).toEqual({ ...retried, pageToken: "shared-page-2" });
      expect(next).toMatchObject({ corpora: "allDrives", q: "trashed = false", orderBy: "modifiedTime desc", pageSize: "1" });
    });

    it("keeps a My Drive folder listing in the same corpus on the next page", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json({ id: "folder-1" }))
        .mockResolvedValueOnce(json({ files: [] }))
        .mockResolvedValueOnce(json({ files: [file("child-1")], nextPageToken: "children-2" }))
        .mockResolvedValueOnce(json({ id: "folder-1" }))
        .mockResolvedValueOnce(json({ files: [file("child-2")] }));
      vi.stubGlobal("fetch", fetchMock);

      const first = await run("drive_list_children", { folderId: "folder-1", pageSize: 2 }) as { searchScope: string; nextPageToken: string };
      expect(first).toMatchObject({ searchScope: "allDrives", nextPageToken: "children-2" });
      await run("drive_list_children", { folderId: "folder-1", pageSize: 2, pageToken: first.nextPageToken, searchScope: first.searchScope });

      const listings = requested(fetchMock).filter((url) => url.pathname.endsWith("/files")).map(listing);
      expect(listings.map((entry) => entry.corpora)).toEqual(["user", "allDrives", "allDrives"]);
      expect(listings[2]).toEqual({ ...listings[1], pageToken: "children-2" });
    });
  });

  it("searches only the named shared drive when a drive ID is given", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ files: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(run("drive_search_files", { query: "name contains 'Spec'", driveId: "0AShared" })).resolves.toMatchObject({ searchScope: "drive", files: [] });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(requested(fetchMock)[0]!.searchParams.get("corpora")).toBe("drive");
  });
});

describe("Gmail attachment import", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const pdf = Buffer.from("%PDF-1.7\nÿþ binary \u0000 bytes ~?>", "latin1");
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const message = (attachmentId = "attachment-fresh") => ({
    id: "message-1",
    threadId: "thread-1",
    internalDate: "1760000000000",
    payload: {
      partId: "",
      mimeType: "multipart/mixed",
      filename: "",
      body: { size: 0 },
      parts: [
        { partId: "0", mimeType: "text/plain", filename: "", body: { size: 5, data: Buffer.from("hello").toString("base64url") } },
        { partId: "1", mimeType: "application/pdf", filename: "RFP 2026.pdf", body: { size: pdf.byteLength, attachmentId } },
        { partId: "2", mimeType: "image/png", filename: "logo.png", body: { size: 3, attachmentId: "logo-attachment" } },
      ],
    },
  });
  const collect = async (body: ReadableStream<Uint8Array>) => Buffer.from(await new Response(body).arrayBuffer());
  const run = (input: Record<string, unknown>, artifactImporter?: (artifact: ConnectorArtifactImport) => Promise<unknown>) => executeGoogleTool(
    "gmail", "read", "gmail_get_attachment", "access-token", input, "person@aesg.com", [GMAIL_READ],
    artifactImporter ? { artifactImporter } : {},
  );

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("imports the decoded attachment as a Gmail file and never returns its Base64", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(message()))
      .mockResolvedValueOnce(json({ size: pdf.byteLength, data: pdf.toString("base64url") }));
    vi.stubGlobal("fetch", fetchMock);
    let imported: Buffer | null = null;
    const artifactImporter = vi.fn(async (artifact: ConnectorArtifactImport) => {
      imported = await collect(artifact.body);
      return { artifact: { fileId: "berry-file-1", name: artifact.name, mediaType: artifact.contentType, size: imported.byteLength } };
    });

    const result = await run({ messageId: "message-1", partId: "1" }, artifactImporter);

    expect(result).toEqual({ artifact: { fileId: "berry-file-1", name: "RFP 2026.pdf", mediaType: "application/pdf", size: pdf.byteLength } });
    expect(JSON.stringify(result)).not.toContain(pdf.toString("base64url"));
    expect(imported!.equals(pdf)).toBe(true);
    expect(artifactImporter).toHaveBeenCalledWith(expect.objectContaining({
      source: "gmail",
      sourceFileId: "message-1/1",
      sourceRevision: sha256,
      sourceMimeType: "application/pdf",
      exportMimeType: null,
      saveToLibrary: false,
      contentType: "application/pdf",
      declaredSize: pdf.byteLength,
      metadata: { messageId: "message-1", threadId: "thread-1", partId: "1", filename: "RFP 2026.pdf", modifiedTime: new Date(1760000000000).toISOString() },
    }));
    const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls[0]!.pathname).toBe("/gmail/v1/users/me/messages/message-1");
    expect(urls[0]!.searchParams.get("format")).toBe("full");
    expect(urls[1]!.pathname).toBe("/gmail/v1/users/me/messages/message-1/attachments/attachment-fresh");
  });

  it("preserves the staged file and checksum on an unreadable document", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(message()))
      .mockResolvedValueOnce(json({ size: pdf.byteLength, data: pdf.toString("base64url") }))
      .mockRejectedValueOnce(new Error("encrypted")));
    const result = await run({ messageId: "message-1", partId: "1", textLimit: 1000 },
      async (artifact) => ({ path: "task/file.pdf", sha256: artifact.sourceRevision }));
    expect(result).toEqual({ path: "task/file.pdf", sha256, extraction: { state: "unreadable" } });
  });

  it("finds the attachment by its decoded size when Gmail has issued a new attachment ID", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(message("attachment-reissued")))
      .mockResolvedValueOnce(json({ size: pdf.byteLength, data: pdf.toString("base64") }));
    vi.stubGlobal("fetch", fetchMock);
    const artifactImporter = vi.fn(async (artifact: ConnectorArtifactImport) => {
      await artifact.body.cancel();
      return { artifact: { fileId: "berry-file-1" } };
    });

    await run({ messageId: "message-1", attachmentId: "attachment-from-earlier-read" }, artifactImporter);

    expect(new URL(String(fetchMock.mock.calls[1]![0])).pathname).toBe("/gmail/v1/users/me/messages/message-1/attachments/attachment-from-earlier-read");
    expect(artifactImporter).toHaveBeenCalledWith(expect.objectContaining({ name: "RFP 2026.pdf", sourceFileId: "message-1/1", sourceRevision: sha256 }));
  });

  it("refuses data that decodes to fewer bytes than Gmail declared", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json(message()))
      .mockResolvedValueOnce(json({ size: pdf.byteLength, data: pdf.subarray(0, 12).toString("base64url") })));
    const artifactImporter = vi.fn();

    await expect(run({ messageId: "message-1", partId: "1" }, artifactImporter))
      .rejects.toThrow(`Gmail attachment data is incomplete: expected ${pdf.byteLength} bytes, decoded 12`);
    expect(artifactImporter).not.toHaveBeenCalled();
  });

  it("refuses attachment data that is not base64url", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json(message()))
      .mockResolvedValueOnce(json({ data: "SGVsbG8$IQ" })));
    const artifactImporter = vi.fn();

    await expect(run({ messageId: "message-1", partId: "1" }, artifactImporter)).rejects.toThrow("not valid base64url");
    expect(artifactImporter).not.toHaveBeenCalled();
  });

  it("decodes a small part Gmail returns inline and refuses a MIME container", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(message()))
      .mockResolvedValueOnce(json(message()));
    vi.stubGlobal("fetch", fetchMock);
    let imported: Buffer | null = null;
    const artifactImporter = vi.fn(async (artifact: ConnectorArtifactImport) => {
      imported = await collect(artifact.body);
      return { artifact: { fileId: "berry-file-2" } };
    });

    await run({ messageId: "message-1", partId: "0" }, artifactImporter);
    expect(imported!.toString()).toBe("hello");
    expect(artifactImporter).toHaveBeenCalledWith(expect.objectContaining({ name: "attachment-0.txt", contentType: "text/plain" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(run({ messageId: "message-1" }, artifactImporter)).rejects.toThrow("partId or attachmentId is required");
    await expect(run({ messageId: "message-1", partId: "" }, artifactImporter)).rejects.toThrow("is a container");
    fetchMock.mockResolvedValueOnce(json({ ...message(), payload: { partId: "", mimeType: "text/plain", body: { size: 5, data: "aGVsbG8" } } }));
    await run({ messageId: "message-1", partId: "" }, artifactImporter);
    expect(imported!.toString()).toBe("hello");
    fetchMock.mockReset().mockResolvedValueOnce(json({ ...message(), payload: { ...message().payload, partId: "9" } }));
    await expect(run({ messageId: "message-1", partId: "9" }, artifactImporter)).rejects.toThrow("is a container, not an attachment");
  });

  it("keeps Gmail's own response when no task file storage is available", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ size: 5, data: "aGVsbG8" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(run({ messageId: "message-1", attachmentId: "attachment-1" })).resolves.toEqual({ size: 5, data: "aGVsbG8" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("advertises partId and saveToLibrary instead of Base64 output", () => {
    const tool = googleToolCatalog("gmail", "read", [GMAIL_READ]).find((candidate) => candidate.name === "gmail_get_attachment");
    expect(tool?.inputSchema.required).toEqual(["messageId"]);
    expect(Object.keys(tool?.inputSchema.properties as Record<string, unknown>)).toEqual(["messageId", "partId", "attachmentId", "textLimit", "textOffset", "saveToLibrary"]);
    expect(tool?.description).toContain("File bytes are never placed directly in model context");
    expect(tool?.description).not.toContain("base64url data");
  });

  it("decodes base64url strictly", () => {
    expect(decodeBase64Url("aGVsbG8_Pndvcmxkfg").toString()).toBe("hello?>world~");
    expect(decodeBase64Url("aGVsbG8/Pndvcmxkfg==").toString()).toBe("hello?>world~");
    expect(decodeBase64Url("").byteLength).toBe(0);
    expect(() => decodeBase64Url("aGVs bG8")).toThrow("not valid base64url");
    expect(() => decodeBase64Url("aGVsb")).toThrow("not valid base64url");
    expect(() => decodeBase64Url("aG=Vs")).toThrow("not valid base64url");
  });
});
