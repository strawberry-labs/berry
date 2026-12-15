import yauzl, { type Entry, type ZipFile } from "yauzl";

const maxBytes = 4 * 1024 * 1024;
const formats: Record<string, string> = {
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  eml: "message/rfc822",
  msg: "application/vnd.ms-outlook",
  pdf: "application/pdf",
};

function utf8(bytes: Uint8Array): string {
  if (bytes.byteLength > maxBytes) throw new Error("Text limit");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

// Read the KML payloads only. Never expand paths onto disk or follow a NetworkLink.
async function readKmz(bytes: Buffer): Promise<string> {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (error, archive) => error || !archive ? reject(error) : resolve(archive));
  });
  try {
    if (zip.entryCount > 512) throw new Error("Entry limit");
    let size = 0;
    const documents: string[] = [];
    await new Promise<void>((resolve, reject) => {
      zip.once("error", reject);
      zip.once("end", resolve);
      zip.on("entry", (entry: Entry) => {
        if (!/\.kml$/i.test(entry.fileName)) return zip.readEntry();
        if (entry.isEncrypted() || size + entry.uncompressedSize > maxBytes || documents.length >= 32)
          return reject(new Error("KMZ limit"));
        zip.openReadStream(entry, (error, stream) => {
          if (error || !stream) return reject(error);
          const chunks: Buffer[] = [];
          stream.on("error", reject);
          stream.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) stream.destroy(new Error("KMZ limit"));
            else chunks.push(chunk);
          });
          stream.on("end", () => {
            try {
              const data = utf8(Buffer.concat(chunks));
              validateKml(data);
              documents.push(data);
              zip.readEntry();
            } catch (err) { reject(err); }
          });
        });
      });
      zip.readEntry();
    });
    return documents.join("\n");
  } finally { zip.close(); }
}

function validateKml(text: string) {
  if (/<!(DOCTYPE|ENTITY)/i.test(text) || !/<(?:[\w.-]+:)?kml\b/i.test(text) || !/<\/(?:[\w.-]+:)?kml>/i.test(text))
    throw new Error("Invalid KML");
}

type ReadText = (response: Response, limit: number, message: string) => Promise<string>;

async function extract(bytes: Buffer, filename: string, mime: string, read: ReadText) {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "kmz" || mime === "application/vnd.google-earth.kmz")
    return { text: await readKmz(bytes), partial: false };
  if (ext === "kml" || mime === "application/vnd.google-earth.kml+xml") {
    const text = utf8(bytes);
    validateKml(text);
    return { text, partial: false };
  }
  if (ext === "ics" || mime === "text/calendar") {
    const text = utf8(bytes).replace(/\r?\n[ \t]/g, "");
    if (!/BEGIN:VCALENDAR/i.test(text) || !/END:VCALENDAR/i.test(text)) throw new Error("Invalid calendar");
    return { text, partial: false };
  }
  if (["text/plain", "text/csv", "text/tab-separated-values"].includes(mime) && !Object.hasOwn(formats, ext)) {
    try { return { text: utf8(bytes), partial: false }; } catch { /* Try charset detection. */ }
  }
  const url = process.env.BERRY_TIKA_URL;
  if (!url) throw new Error("No document service");
  const type = Object.hasOwn(formats, ext) ? formats[ext]! : /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : "application/octet-stream";
  const suffix = /^[a-z0-9]{1,12}$/.test(ext) ? "." + ext : "";
  const response = await fetch(url.replace(/\/+$/, "") + "/rmeta/text", {
    method: "PUT", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Accept: "application/json", "Content-Type": type, "Content-Disposition": 'attachment; filename="file' + suffix + '"' },
    body: new Uint8Array(bytes),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Extraction failed");
  }
  const parts: Record<string, unknown>[] = JSON.parse(await read(response, maxBytes, "Extraction limit"));
  if (!Array.isArray(parts) || parts.length > 128) throw new Error("Embedded document limit");
  let partial = false;
  const text = parts.map((part) => {
    const body = typeof part["X-TIKA:content"] === "string" ? part["X-TIKA:content"].trim() : "";
    if (!body || Object.keys(part).some((key) => /^X-TIKA:(EXCEPTION|WARN)/i.test(key))) partial = true;
    const headers = ["Message-From", "Message-To", "Message-Subject", "Message-Date", "resourceName"]
      .filter((key) => typeof part[key] === "string").map((key) => key + ": " + String(part[key]));
    return body ? [...headers, body].join("\n") : "";
  }).join("\n\n");
  return { text, partial };
}

// Extraction is opt-in and independent of staging. Never lose an original on a parser failure.
export async function gmailAttachmentText(bytes: Buffer, filename: string, mime: string, offset: number, limit: number, read: ReadText) {
  try {
    const { text, partial } = await extract(bytes, filename, mime, read);
    if (!text.trim() || text.includes("\u0000")) return { state: "unreadable" };
    if (offset < 0 || offset >= text.length) return { state: "invalid_offset", totalCharacters: text.length };
    const end = Math.min(text.length, offset + Math.min(8000, Math.max(1, limit)));
    return { state: partial ? "partial" : "readable", text: text.slice(offset, end), offset,
      nextOffset: end < text.length ? end : null, totalCharacters: text.length };
  } catch { return { state: "unreadable" }; }
}
