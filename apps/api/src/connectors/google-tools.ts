import { normalizeMediaType } from "../files/file-response-security.ts";
import { gmailAttachmentText } from "./gmail-attachment-text.ts";
import { createHash, randomUUID } from "node:crypto";
import type { McpCachedTool } from "@berry/local-agent";
import type { ConnectorWorkspaceAccessMode } from "@berry/shared";

export type GoogleConnectorKey = "google-workspace" | "gmail" | "google-calendar";
export const DEFAULT_GOOGLE_CONNECTOR_ACCESS_LEVEL = "full";
export type GoogleAccessLevel = "read" | "full";

const SCOPE = {
  driveFile: "https://www.googleapis.com/auth/drive.file",
  driveRead: "https://www.googleapis.com/auth/drive.readonly",
  docs: "https://www.googleapis.com/auth/documents",
  sheets: "https://www.googleapis.com/auth/spreadsheets",
  slides: "https://www.googleapis.com/auth/presentations",
  formsBody: "https://www.googleapis.com/auth/forms.body",
  formsResponses: "https://www.googleapis.com/auth/forms.responses.readonly",
  gmailRead: "https://www.googleapis.com/auth/gmail.readonly",
  gmailModify: "https://www.googleapis.com/auth/gmail.modify",
  calendarEventsRead: "https://www.googleapis.com/auth/calendar.events.readonly",
  calendarEvents: "https://www.googleapis.com/auth/calendar.events",
  calendarListRead: "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  calendarFreeBusy: "https://www.googleapis.com/auth/calendar.events.freebusy",
} as const;

const GOOGLE_TOOL_OUTPUT_LIMIT_BYTES = 10 * 1024 * 1024;
export const GOOGLE_DRIVE_IMPORT_LIMIT_BYTES = 100 * 1024 * 1024;
export const GOOGLE_DRIVE_IMPORT_TIMEOUT_MS = 30 * 60 * 1000;
const GOOGLE_ERROR_BODY_LIMIT_BYTES = 1024 * 1024;
// Gmail accepts messages up to 50 MB, so no attachment is larger. The JSON
// response carries it as base64url: four characters for every three bytes.
export const GMAIL_ATTACHMENT_LIMIT_BYTES = 50 * 1024 * 1024;
const GMAIL_ATTACHMENT_RESPONSE_LIMIT_BYTES = Math.ceil(GMAIL_ATTACHMENT_LIMIT_BYTES / 3) * 4 + 64 * 1024;
const GMAIL_FILE_BYTES = 20 * 1024 * 1024;
const GMAIL_TOTAL_FILE_BYTES = 25 * 1024 * 1024;
const BERRY_FILE_ID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const GMAIL_ATTACHMENT_TIMEOUT_MS = 5 * 60 * 1000;

type ScopeRequirement = { all?: string[]; any?: string[] };
export type ConnectorArtifactSource = "google-drive" | "gmail";
export type ConnectorArtifactImport = {
  source: ConnectorArtifactSource;
  sourceFileId: string;
  sourceRevision: string;
  sourceMimeType: string;
  exportMimeType: string | null;
  saveToLibrary: boolean;
  name: string;
  contentType: string;
  declaredSize: number | null;
  metadata: Record<string, unknown>;
  body: ReadableStream<Uint8Array>;
};
export type ConnectorArtifactImporter = (input: ConnectorArtifactImport) => Promise<unknown>;
export type ConnectorAttachmentReader = (fileId: string, maxBytes: number) => Promise<{ name: string; mediaType: string; bytes: Uint8Array }>;
type ToolContext = {
  accountEmail: string | null;
  artifactImporter?: ConnectorArtifactImporter;
  readAttachment?: ConnectorAttachmentReader;
};
type ToolDefinition = McpCachedTool & {
  access: GoogleAccessLevel;
  approvalRequired: boolean;
  scopes: ScopeRequirement;
  run: (token: string, input: Record<string, unknown>, context: ToolContext) => Promise<unknown>;
};

const object = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false,
});
const string = (description: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "string", description, ...extra });
const integer = (description: string, minimum = 1, maximum = 1000): Record<string, unknown> => ({ type: "integer", description, minimum, maximum });
const number = (description: string): Record<string, unknown> => ({ type: "number", description });
const boolean = (description: string): Record<string, unknown> => ({ type: "boolean", description });
const stringArray = (description: string, maxItems = 100): Record<string, unknown> => ({ type: "array", description, maxItems, items: { type: "string" } });
const twoDimensionalValues = (): Record<string, unknown> => ({ type: "array", maxItems: 10_000, items: { type: "array", maxItems: 1_000, items: { type: ["string", "number", "boolean", "null"] } } });

function tool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  access: GoogleAccessLevel,
  scopes: ScopeRequirement,
  run: ToolDefinition["run"],
  options: { destructive?: boolean; idempotent?: boolean; openWorld?: boolean } = {},
): ToolDefinition {
  return {
    name, description, inputSchema, access, scopes, run,
    approvalRequired: access === "full",
    annotations: {
      readOnlyHint: access === "read",
      destructiveHint: options.destructive ?? false,
      idempotentHint: options.idempotent ?? access === "read",
      openWorldHint: options.openWorld ?? false,
    },
  };
}

const driveReadScopes = { any: [SCOPE.driveFile, SCOPE.driveRead] };

const workspaceTools: ToolDefinition[] = [
  tool("drive_search_files", "Search eligible Google Drive files. Results that Google marks unavailable for generative AI are omitted.", object({
    query: string("Drive files.list q expression."), pageSize: integer("Maximum results.", 1, 100), pageToken: string("Continuation token."),
    orderBy: string("Drive orderBy expression."), driveId: string("Optional shared drive ID."),
    searchScope: string("Return the searchScope from the previous page here when continuing with pageToken."),
  }), "read", driveReadScopes, searchDriveFiles),
  tool("drive_list_recent_files", "List recently modified eligible Drive files.", object({
    pageSize: integer("Maximum results.", 1, 100), pageToken: string("Continuation token."),
    searchScope: string("Return the searchScope from the previous page here when continuing with pageToken."),
  }), "read", driveReadScopes,
    (token, input) => searchDriveFiles(token, { ...input, query: "trashed = false", orderBy: "modifiedTime desc" })),
  tool("drive_get_file_metadata", "Get safe metadata and current capabilities for one Drive file.", object({ fileId: string("Drive file ID.") }, ["fileId"]), "read", driveReadScopes,
    async (token, input) => driveFilePreflight(token, requiredString(input.fileId, "fileId"), "read")),
  tool("drive_read_file", "Download an eligible Drive file for use in the current task. By default it is staged temporarily in the task sandbox and is not added to the Berry Library or searchable knowledge. Set saveToLibrary=true only when the user explicitly asks to keep it or clearly intends to reuse it in future tasks, project reference material, or recurring work. Do not save it merely because it is needed for the current answer. File bytes are never placed directly in model context.", object({
    fileId: string("Drive file ID."),
    exportMimeType: string("Optional export MIME type for Google-native files."),
    saveToLibrary: boolean("Save the file to the Berry Library and queue searchable extraction. Defaults to false. Use true only for clear durable user intent, never only because the current task needs the file."),
  }, ["fileId"]), "read", driveReadScopes, readDriveFile),
  tool("drive_list_children", "List eligible files directly inside a Drive folder, including folders in shared drives.", object({
    folderId: string("Folder ID."), pageSize: integer("Maximum results.", 1, 100), pageToken: string("Continuation token."),
    driveId: string("Optional shared drive ID of the folder; found automatically when omitted."),
    searchScope: string("Return the searchScope from the previous page here when continuing with pageToken."),
  }, ["folderId"]), "read", driveReadScopes,
    listDriveChildren),
  tool("drive_list_permissions", "List existing Drive permissions without changing sharing.", object({ fileId: string("Drive file ID."), pageSize: integer("Maximum permissions.", 1, 100), pageToken: string("Continuation token.") }, ["fileId"]), "read", driveReadScopes, async (token, input) => {
    const fileId = requiredString(input.fileId, "fileId");
    await driveFilePreflight(token, fileId, "read");
    return googleJson(token, driveUrl(`files/${encodeURIComponent(fileId)}/permissions`, { pageSize: boundedInteger(input.pageSize, 100, 1, 100), pageToken: optionalString(input.pageToken), supportsAllDrives: true, fields: "nextPageToken,permissions(id,type,role,emailAddress,displayName,domain,allowFileDiscovery,expirationTime,pendingOwner,deleted)" }));
  }),
  tool("drive_create_folder", "Create a folder in Drive.", object({ name: string("Folder name."), parentId: string("Optional parent folder ID.") }, ["name"]), "full", { all: [SCOPE.driveFile] }, async (token, input) => googleJson(token, driveUrl("files", { supportsAllDrives: true, fields: DRIVE_FIELDS }), { method: "POST", body: jsonBody(compact({ name: requiredString(input.name, "name"), mimeType: "application/vnd.google-apps.folder", parents: optionalString(input.parentId) ? [optionalString(input.parentId)] : undefined })) }), { openWorld: true }),
  tool("drive_upload_file", "Upload a new file. Uploads above 5 MB use a resumable session.", object({ name: string("File name."), mimeType: string("Content MIME type."), parentId: string("Optional parent folder ID."), content: string("Text or base64 content."), contentEncoding: string("Content encoding.", { enum: ["text", "base64"] }) }, ["name", "content"]), "full", { all: [SCOPE.driveFile] }, uploadDriveFile, { openWorld: true }),
  tool("drive_copy_file", "Copy a Drive file into an optional folder.", object({ fileId: string("Source file ID."), name: string("Optional new name."), parentId: string("Optional destination folder ID.") }, ["fileId"]), "full", { all: [SCOPE.driveFile] }, async (token, input) => {
    const fileId = requiredString(input.fileId, "fileId"); await driveFilePreflight(token, fileId, "copy");
    return googleJson(token, driveUrl(`files/${encodeURIComponent(fileId)}/copy`, { supportsAllDrives: true, fields: DRIVE_FIELDS }), { method: "POST", body: jsonBody(compact({ name: optionalString(input.name), parents: optionalString(input.parentId) ? [optionalString(input.parentId)] : undefined })) });
  }, { openWorld: true }),
  tool("drive_move_file", "Move a Drive file between folders.", object({ fileId: string("File ID."), addParentId: string("Destination folder ID."), removeParentIds: stringArray("Parent IDs to remove.", 20) }, ["fileId", "addParentId"]), "full", { all: [SCOPE.driveFile] }, async (token, input) => updateDriveMetadata(token, input, {}, optionalString(input.addParentId), optionalStringArray(input.removeParentIds)), { idempotent: true }),
  tool("drive_rename_file", "Rename a Drive file.", object({ fileId: string("File ID."), name: string("New name.") }, ["fileId", "name"]), "full", { all: [SCOPE.driveFile] }, (token, input) => updateDriveMetadata(token, input, { name: requiredString(input.name, "name") }), { idempotent: true }),
  tool("drive_restore_file", "Restore a Drive file from trash.", object({ fileId: string("File ID.") }, ["fileId"]), "full", { all: [SCOPE.driveFile] }, (token, input) => updateDriveMetadata(token, input, { trashed: false }), { idempotent: true }),

  tool("docs_read_document", "Read all tabs and structural content in a Google Doc.", object({ documentId: string("Document ID.") }, ["documentId"]), "read", driveReadScopes,
    (token, input) => googleJson(token, docsUrl(`documents/${encodeURIComponent(requiredString(input.documentId, "documentId"))}`, { includeTabsContent: true }))),
  tool("docs_create_document", "Create a Google Doc.", object({ title: string("Document title.") }, ["title"]), "full", { any: [SCOPE.driveFile, SCOPE.docs] }, (token, input) => googleJson(token, docsUrl("documents"), { method: "POST", body: jsonBody({ title: requiredString(input.title, "title") }) }), { openWorld: true }),
  tool("docs_insert_text", "Insert text at a document index.", object({ documentId: string("Document ID."), text: string("Text to insert."), index: integer("One-based insertion index.", 1, 10_000_000), tabId: string("Optional tab ID."), revisionId: string("Optional required revision ID.") }, ["documentId", "text", "index"]), "full", { any: [SCOPE.driveFile, SCOPE.docs] }, (token, input) => docsBatch(token, input, [{ insertText: { text: requiredString(input.text, "text"), location: compact({ index: boundedInteger(input.index, 1, 1, 10_000_000), tabId: optionalString(input.tabId) }) } }]), { idempotent: false }),
  tool("docs_append_text", "Append text to the end of a document or tab.", object({ documentId: string("Document ID."), text: string("Text to append."), tabId: string("Optional tab ID."), revisionId: string("Optional required revision ID.") }, ["documentId", "text"]), "full", { any: [SCOPE.driveFile, SCOPE.docs] }, (token, input) => docsBatch(token, input, [{ insertText: { text: requiredString(input.text, "text"), endOfSegmentLocation: compact({ segmentId: "", tabId: optionalString(input.tabId) }) } }]), { idempotent: false }),
  tool("docs_replace_text", "Replace all matching text in a Google Doc.", object({ documentId: string("Document ID."), find: string("Text to find."), replace: string("Replacement text."), matchCase: boolean("Match case."), tabIds: stringArray("Optional tab IDs.", 100), revisionId: string("Optional required revision ID.") }, ["documentId", "find", "replace"]), "full", { any: [SCOPE.driveFile, SCOPE.docs] }, (token, input) => docsBatch(token, input, [{ replaceAllText: { containsText: { text: requiredString(input.find, "find"), matchCase: optionalBoolean(input.matchCase) ?? true }, replaceText: stringValue(input.replace), ...(optionalStringArray(input.tabIds)?.length ? { tabsCriteria: { tabIds: optionalStringArray(input.tabIds) } } : {}) } }]), { idempotent: true }),
  tool("docs_apply_text_style", "Apply a limited text style to a range.", object({ documentId: string("Document ID."), startIndex: integer("Start index.", 1, 10_000_000), endIndex: integer("End index.", 1, 10_000_000), bold: boolean("Bold."), italic: boolean("Italic."), underline: boolean("Underline."), fontSizePt: number("Optional font size in points."), tabId: string("Optional tab ID."), revisionId: string("Optional required revision ID.") }, ["documentId", "startIndex", "endIndex"]), "full", { any: [SCOPE.driveFile, SCOPE.docs] }, styleDocumentText, { idempotent: true }),
  tool("docs_insert_table", "Insert an empty table at a document index.", object({ documentId: string("Document ID."), rows: integer("Rows.", 1, 100), columns: integer("Columns.", 1, 20), index: integer("Insertion index.", 1, 10_000_000), tabId: string("Optional tab ID."), revisionId: string("Optional required revision ID.") }, ["documentId", "rows", "columns", "index"]), "full", { any: [SCOPE.driveFile, SCOPE.docs] }, (token, input) => docsBatch(token, input, [{ insertTable: { rows: boundedInteger(input.rows, 1, 1, 100), columns: boundedInteger(input.columns, 1, 1, 20), location: compact({ index: boundedInteger(input.index, 1, 1, 10_000_000), tabId: optionalString(input.tabId) }) } }]), { idempotent: false }),

  tool("sheets_get_spreadsheet", "Get spreadsheet metadata without unbounded grid data.", object({ spreadsheetId: string("Spreadsheet ID."), ranges: stringArray("Optional bounded A1 ranges.", 100), includeGridData: boolean("Include grid data only for the supplied ranges.") }, ["spreadsheetId"]), "read", driveReadScopes, async (token, input) => {
    const ranges = optionalStringArray(input.ranges); if (input.includeGridData === true && !ranges?.length) throw new Error("includeGridData requires at least one bounded range");
    return googleJson(token, sheetsUrl(`spreadsheets/${encodeURIComponent(requiredString(input.spreadsheetId, "spreadsheetId"))}`, { ranges, includeGridData: input.includeGridData === true }));
  }),
  tool("sheets_get_values", "Read values from one bounded A1 range.", valuesReadSchema(false), "read", driveReadScopes, (token, input) => googleJson(token, sheetsUrl(`spreadsheets/${encodeURIComponent(requiredString(input.spreadsheetId, "spreadsheetId"))}/values/${encodeURIComponent(requiredString(input.range, "range"))}`, { majorDimension: optionalString(input.majorDimension), valueRenderOption: optionalString(input.valueRenderOption) }))),
  tool("sheets_batch_get_values", "Read values from several bounded A1 ranges in one request.", valuesReadSchema(true), "read", driveReadScopes, (token, input) => googleJson(token, sheetsUrl(`spreadsheets/${encodeURIComponent(requiredString(input.spreadsheetId, "spreadsheetId"))}/values:batchGet`, { ranges: requiredStringArray(input.ranges, "ranges").slice(0, 100), majorDimension: optionalString(input.majorDimension), valueRenderOption: optionalString(input.valueRenderOption) }))),
  tool("sheets_create_spreadsheet", "Create a spreadsheet with optional sheet titles.", object({ title: string("Spreadsheet title."), sheetTitles: stringArray("Optional initial sheet titles.", 20) }, ["title"]), "full", { any: [SCOPE.driveFile, SCOPE.sheets] }, (token, input) => googleJson(token, sheetsUrl("spreadsheets"), { method: "POST", body: jsonBody({ properties: { title: requiredString(input.title, "title") }, ...(optionalStringArray(input.sheetTitles)?.length ? { sheets: optionalStringArray(input.sheetTitles)!.map((title) => ({ properties: { title } })) } : {}) }) }), { openWorld: true }),
  tool("sheets_update_values", "Replace values in a bounded A1 range.", valuesWriteSchema(false), "full", { any: [SCOPE.driveFile, SCOPE.sheets] }, (token, input) => googleJson(token, sheetsUrl(`spreadsheets/${encodeURIComponent(requiredString(input.spreadsheetId, "spreadsheetId"))}/values/${encodeURIComponent(requiredString(input.range, "range"))}`, { valueInputOption: optionalString(input.valueInputOption) ?? "USER_ENTERED" }), { method: "PUT", body: jsonBody({ range: requiredString(input.range, "range"), majorDimension: optionalString(input.majorDimension) ?? "ROWS", values: boundedValues(input.values) }) }), { idempotent: true }),
  tool("sheets_append_values", "Append rows after a table in a bounded A1 range.", valuesWriteSchema(false), "full", { any: [SCOPE.driveFile, SCOPE.sheets] }, (token, input) => googleJson(token, sheetsUrl(`spreadsheets/${encodeURIComponent(requiredString(input.spreadsheetId, "spreadsheetId"))}/values/${encodeURIComponent(requiredString(input.range, "range"))}:append`, { valueInputOption: optionalString(input.valueInputOption) ?? "USER_ENTERED", insertDataOption: "INSERT_ROWS" }), { method: "POST", body: jsonBody({ range: requiredString(input.range, "range"), majorDimension: optionalString(input.majorDimension) ?? "ROWS", values: boundedValues(input.values) }) }), { idempotent: false }),
  tool("sheets_add_sheet", "Add a sheet tab.", object({ spreadsheetId: string("Spreadsheet ID."), title: string("New sheet title."), rowCount: integer("Initial rows.", 1, 100_000), columnCount: integer("Initial columns.", 1, 1_000) }, ["spreadsheetId", "title"]), "full", { any: [SCOPE.driveFile, SCOPE.sheets] }, (token, input) => sheetsBatch(token, input, [{ addSheet: { properties: { title: requiredString(input.title, "title"), gridProperties: { rowCount: boundedInteger(input.rowCount, 1000, 1, 100_000), columnCount: boundedInteger(input.columnCount, 26, 1, 1_000) } } } }]), { openWorld: true }),
  tool("sheets_format_range", "Apply basic bold, italic, background, and number formatting to a grid range.", gridRangeSchema({ bold: boolean("Bold text."), italic: boolean("Italic text."), backgroundColorHex: string("Six-digit hex RGB."), numberPattern: string("Optional number-format pattern.") }), "full", { any: [SCOPE.driveFile, SCOPE.sheets] }, formatSheetRange, { idempotent: true }),
  tool("sheets_insert_dimension", "Insert rows or columns before a bounded index.", object({ spreadsheetId: string("Spreadsheet ID."), sheetId: integer("Numeric sheet ID.", 0, 2_147_483_647), dimension: string("ROWS or COLUMNS.", { enum: ["ROWS", "COLUMNS"] }), startIndex: integer("Zero-based start index.", 0, 1_000_000), count: integer("Number to insert.", 1, 1_000) }, ["spreadsheetId", "sheetId", "dimension", "startIndex", "count"]), "full", { any: [SCOPE.driveFile, SCOPE.sheets] }, (token, input) => sheetsBatch(token, input, [{ insertDimension: { range: { sheetId: boundedInteger(input.sheetId, 0, 0, 2_147_483_647), dimension: requiredEnum(input.dimension, ["ROWS", "COLUMNS"], "dimension"), startIndex: boundedInteger(input.startIndex, 0, 0, 1_000_000), endIndex: boundedInteger(input.startIndex, 0, 0, 1_000_000) + boundedInteger(input.count, 1, 1, 1_000) }, inheritFromBefore: false } }]), { idempotent: false }),

  tool("slides_read_presentation", "Read a Google Slides presentation.", object({ presentationId: string("Presentation ID.") }, ["presentationId"]), "read", driveReadScopes, (token, input) => googleJson(token, slidesUrl(`presentations/${encodeURIComponent(requiredString(input.presentationId, "presentationId"))}`))),
  tool("slides_get_page_thumbnail", "Get a temporary thumbnail URL for one slide.", object({ presentationId: string("Presentation ID."), pageObjectId: string("Slide object ID."), size: string("Thumbnail size.", { enum: ["SMALL", "MEDIUM", "LARGE"] }) }, ["presentationId", "pageObjectId"]), "read", driveReadScopes, (token, input) => googleJson(token, slidesUrl(`presentations/${encodeURIComponent(requiredString(input.presentationId, "presentationId"))}/pages/${encodeURIComponent(requiredString(input.pageObjectId, "pageObjectId"))}/thumbnail`, { "thumbnailProperties.mimeType": "PNG", "thumbnailProperties.thumbnailSize": optionalString(input.size) ?? "MEDIUM" }))),
  tool("slides_create_presentation", "Create a presentation.", object({ title: string("Presentation title.") }, ["title"]), "full", { any: [SCOPE.driveFile, SCOPE.slides] }, (token, input) => googleJson(token, slidesUrl("presentations"), { method: "POST", body: jsonBody({ title: requiredString(input.title, "title") }) }), { openWorld: true }),
  tool("slides_add_slide", "Add a slide using a predefined layout.", object({ presentationId: string("Presentation ID."), layout: string("Predefined layout.", { enum: ["BLANK", "TITLE", "TITLE_AND_BODY", "TITLE_ONLY", "SECTION_HEADER", "ONE_COLUMN_TEXT", "MAIN_POINT"] }), insertionIndex: integer("Optional zero-based insertion index.", 0, 10_000) }, ["presentationId"]), "full", { any: [SCOPE.driveFile, SCOPE.slides] }, addSlide, { openWorld: true }),
  tool("slides_add_text", "Add a text box to a slide.", object({ presentationId: string("Presentation ID."), pageObjectId: string("Target slide object ID."), text: string("Text."), x: number("X position in points."), y: number("Y position in points."), width: number("Width in points."), height: number("Height in points.") }, ["presentationId", "pageObjectId", "text"]), "full", { any: [SCOPE.driveFile, SCOPE.slides] }, addSlideText, { openWorld: true }),
  tool("slides_replace_text", "Replace all matching text in a presentation.", object({ presentationId: string("Presentation ID."), find: string("Text to find."), replace: string("Replacement."), matchCase: boolean("Match case."), pageObjectIds: stringArray("Optional slides to limit replacement.", 100) }, ["presentationId", "find", "replace"]), "full", { any: [SCOPE.driveFile, SCOPE.slides] }, (token, input) => slidesBatch(token, input, [{ replaceAllText: { containsText: { text: requiredString(input.find, "find"), matchCase: optionalBoolean(input.matchCase) ?? true }, replaceText: stringValue(input.replace), ...(optionalStringArray(input.pageObjectIds)?.length ? { pageObjectIds: optionalStringArray(input.pageObjectIds) } : {}) } }]), { idempotent: true }),
  tool("slides_add_image", "Add an image from a public HTTPS URL. Google requires PNG, JPEG, or GIF under 50 MB and 25 MP.", object({ presentationId: string("Presentation ID."), pageObjectId: string("Target slide object ID."), imageUrl: string("Public HTTPS image URL."), x: number("X points."), y: number("Y points."), width: number("Width points."), height: number("Height points.") }, ["presentationId", "pageObjectId", "imageUrl"]), "full", { any: [SCOPE.driveFile, SCOPE.slides] }, addSlideImage, { openWorld: true }),

  tool("forms_get_form", "Read a Google Form and its questions.", object({ formId: string("Form ID.") }, ["formId"]), "read", driveReadScopes, (token, input) => googleJson(token, formsUrl(`forms/${encodeURIComponent(requiredString(input.formId, "formId"))}`))),
  tool("forms_list_responses", "List form responses with an optional timestamp filter.", object({ formId: string("Form ID."), filter: string("Only timestamp > or >= filters are supported."), pageSize: integer("Maximum responses.", 1, 500), pageToken: string("Continuation token.") }, ["formId"]), "read", { any: [SCOPE.driveFile, SCOPE.formsResponses] }, (token, input) => googleJson(token, formsUrl(`forms/${encodeURIComponent(requiredString(input.formId, "formId"))}/responses`, { filter: optionalString(input.filter), pageSize: boundedInteger(input.pageSize, 100, 1, 500), pageToken: optionalString(input.pageToken) }))),
  tool("forms_get_response", "Get one form response.", object({ formId: string("Form ID."), responseId: string("Response ID.") }, ["formId", "responseId"]), "read", { any: [SCOPE.driveFile, SCOPE.formsResponses] }, (token, input) => googleJson(token, formsUrl(`forms/${encodeURIComponent(requiredString(input.formId, "formId"))}/responses/${encodeURIComponent(requiredString(input.responseId, "responseId"))}`))),
  tool("forms_create_form", "Create an empty Google Form.", object({ title: string("Form title."), documentTitle: string("Optional Drive file title.") }, ["title"]), "full", { any: [SCOPE.driveFile, SCOPE.formsBody] }, (token, input) => googleJson(token, formsUrl("forms"), { method: "POST", body: jsonBody({ info: compact({ title: requiredString(input.title, "title"), documentTitle: optionalString(input.documentTitle) }) }) }), { openWorld: true }),
  tool("forms_add_question", "Add a text, paragraph, choice, checkbox, dropdown, scale, date, or time question.", formQuestionSchema(false), "full", { any: [SCOPE.driveFile, SCOPE.formsBody] }, addFormQuestion, { openWorld: true }),
  tool("forms_update_question", "Replace an existing question item.", formQuestionSchema(true), "full", { any: [SCOPE.driveFile, SCOPE.formsBody] }, updateFormQuestion, { idempotent: true }),
  tool("forms_move_item", "Move a form item to a new zero-based index.", object({ formId: string("Form ID."), originalIndex: integer("Current index.", 0, 10_000), newIndex: integer("New index.", 0, 10_000), revisionId: string("Optional required revision ID.") }, ["formId", "originalIndex", "newIndex"]), "full", { any: [SCOPE.driveFile, SCOPE.formsBody] }, (token, input) => formsBatch(token, input, [{ moveItem: { originalLocation: { index: boundedInteger(input.originalIndex, 0, 0, 10_000) }, newLocation: { index: boundedInteger(input.newIndex, 0, 0, 10_000) } } }]), { idempotent: true }),
  tool("forms_set_publish_state", "Publish, unpublish, open, or close a form.", object({ formId: string("Form ID."), isPublished: boolean("Whether the form is published."), isAcceptingResponses: boolean("Whether responses are accepted.") }, ["formId", "isPublished", "isAcceptingResponses"]), "full", { any: [SCOPE.driveFile, SCOPE.formsBody] }, setFormPublishState, { destructive: true, idempotent: true, openWorld: true }),
];

const gmailTools: ToolDefinition[] = [
  tool("gmail_search_threads", "Search Gmail threads using Gmail API search syntax.", gmailSearchSchema("threads"), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl("users/me/threads", gmailSearchQuery(input)))),
  tool("gmail_search_messages", "Search individual Gmail messages using Gmail API search syntax.", gmailSearchSchema("messages"), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl("users/me/messages", gmailSearchQuery(input)))),
  tool("gmail_list_messages_in_window", "List one page of individual messages received in an exact time window. Copy the supplied ISO timestamps. Berry builds the Gmail query and checks each message's internal receive time. Follow nextPageToken using the same bounds. Spam and trash are excluded.", object({
    windowStart: string("Inclusive ISO 8601 timestamp with timezone.", { format: "date-time" }),
    windowEnd: string("Exclusive ISO 8601 timestamp with timezone.", { format: "date-time" }),
    pageToken: string("Continuation token from the previous page."),
    knownMessageBatches: { type: "array", items: object({ ids: stringArray("Previously recorded message IDs.", 100), sha256: string("SHA-256 of the JSON array of IDs.") }, ["ids", "sha256"]), description: "Optional exact receipt batches from a prior processing step. Copy each ids and sha256 pair unchanged. Matching messages count toward coverage and are omitted from the remaining work." },
    coveredThrough: string("Optional previous checkpoint, used to count messages before it in this window.", { format: "date-time" }),
    triageHeaders: boolean("Return compact From and Subject with each remaining ID for initial screening. Missing or ambiguous headers require review. No body, files or recipients."),
    maxResults: integer("Maximum Gmail results per page. Defaults to 100.", 1, 100),
  }, ["windowStart", "windowEnd"]), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, listGmailMessagesInWindow),
  tool("gmail_get_thread", "Get a Gmail thread and its messages.", gmailGetSchema("threadId"), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl(`users/me/threads/${encodeURIComponent(requiredString(input.threadId, "threadId"))}`, gmailGetQuery(input)))),
  tool("gmail_get_messages_metadata", "Read IDs, receive times and selected headers for up to 25 messages in one call. Use after gmail_search_messages. Each requested ID has its own result or error.", object({
    messageIds: { ...stringArray("Gmail message IDs from this account.", 25), minItems: 1 },
    metadataHeaders: stringArray("Header names. Defaults to From, To, Subject, Date, Reply-To and Message-ID.", 32),
  }, ["messageIds"]), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, getGmailMetadataBatch),
  tool("gmail_read_message", "Read a Gmail message as decoded text with its headers and MIME part inventory. Quoted and forwarded text stays intact. Choose an explicit text/HTML part for alternate representations and links. For long parts or files, use gmail_get_attachment to stage their complete bytes.", object({
    messageId: string("Gmail message ID."),
    view: string("overview (default): headers, first inventory page and preferred body. parts: page through the inventory. text: a decoded text part.", { enum: ["overview", "parts", "text"] }),
    partId: string("Exact MIME part ID for text, including the empty string for the root. Defaults to an unnamed plain-text body, then HTML."),
    metadataHeaders: stringArray("Root header names for the overview. Request Authentication-Results when needed. A single asterisk requests every original root header.", 32),
    offset: integer("UTF-16 offset for text or entry offset for parts. Follow nextOffset.", 0, 100_000_000),
    limit: integer("Text characters (default 3000, maximum 8000) or inventory entries (default 25, maximum 50).", 1, 8000),
  }, ["messageId"]), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, readGmailMessage),
  tool("gmail_get_message", "Get the original Gmail API representation. Prefer gmail_read_message for readable content and gmail_get_messages_metadata for headers.", gmailGetSchema("messageId", true), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl(`users/me/messages/${encodeURIComponent(requiredString(input.messageId, "messageId"))}`, gmailGetQuery(input)))),
  tool("gmail_get_attachment", "Download one Gmail attachment as a file for use in the current task. Berry decodes it and stages the original file in the task sandbox; the result gives its sandbox path, media type, size and SHA-256. File bytes are never placed directly in model context. Identify the attachment by messageId plus the partId shown for it by gmail_get_message (attachment IDs can change between reads), or by its attachmentId. By default the file is temporary and is not added to the Berry Library. Set saveToLibrary=true only when the user explicitly asks to keep it or clearly intends to reuse it in future tasks.", object({
    messageId: string("Message ID."),
    partId: string("Exact MIME part ID, e.g. 1, 2.1, or the empty string for a root file or text body. Preferred over attachmentId."),
    attachmentId: string("Attachment ID from the message payload. Used when partId is not supplied."),
    textLimit: integer("Opt in to untrusted document text alongside the staged original, including Word, Excel, PDF, mail, calendar and KMZ. Check extraction.state and nextOffset.", 1, 8000),
    textOffset: integer("UTF-16 offset from extraction.nextOffset. Defaults to 0.", 0, 4194304),
    saveToLibrary: boolean("Save the file to the Berry Library and queue searchable extraction. Defaults to false. Use true only for clear durable user intent, never only because the current task needs the file."),
  }, ["messageId"]), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, getGmailAttachment),
  tool("gmail_list_labels", "List Gmail labels.", object({}), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, (token) => googleJson(token, gmailUrl("users/me/labels"))),
  tool("gmail_list_drafts", "List Gmail drafts.", gmailSearchSchema("drafts"), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl("users/me/drafts", gmailSearchQuery(input)))),
  tool("gmail_get_draft", "Get one Gmail draft.", object({ draftId: string("Draft ID."), format: string("Message format.", { enum: ["full", "metadata", "minimal", "raw"] }) }, ["draftId"]), "read", { any: [SCOPE.gmailRead, SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl(`users/me/drafts/${encodeURIComponent(requiredString(input.draftId, "draftId"))}`, { format: optionalString(input.format) ?? "full" }))),
  tool("gmail_create_draft", "Create a reviewable Gmail draft. This does not send it.", mailSchema(), "full", { all: [SCOPE.gmailModify] }, async (token, input, context) => googleJson(token, gmailUrl("users/me/drafts"), { method: "POST", body: jsonBody({ message: compact({ raw: await encodeMail(input, context), threadId: optionalString(input.threadId) }) }) }), { openWorld: true }),
  tool("gmail_update_draft", "Replace the content of a Gmail draft.", mailSchema({ draftId: string("Draft ID.") }, ["draftId"]), "full", { all: [SCOPE.gmailModify] }, async (token, input, context) => googleJson(token, gmailUrl(`users/me/drafts/${encodeURIComponent(requiredString(input.draftId, "draftId"))}`), { method: "PUT", body: jsonBody({ id: requiredString(input.draftId, "draftId"), message: compact({ raw: await encodeMail(input, context), threadId: optionalString(input.threadId) }) }) }), { idempotent: true, openWorld: true }),
  tool("gmail_send_draft", "Send an existing Gmail draft.", object({ draftId: string("Draft ID.") }, ["draftId"]), "full", { all: [SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl("users/me/drafts/send"), { method: "POST", body: jsonBody({ id: requiredString(input.draftId, "draftId") }) }), { destructive: true, openWorld: true }),
  tool("gmail_send_message", "Send an email from the connected Gmail account.", mailSchema(), "full", { all: [SCOPE.gmailModify] }, async (token, input, context) => googleJson(token, gmailUrl("users/me/messages/send"), { method: "POST", body: jsonBody(compact({ raw: await encodeMail(input, context), threadId: optionalString(input.threadId) })) }), { destructive: true, openWorld: true }),
  tool("gmail_reply_to_thread", "Send a correctly threaded reply. Supply the parent Message-ID and References headers from the thread.", mailSchema({ threadId: string("Thread ID."), inReplyTo: string("Parent Message-ID header."), references: string("References header."), subject: string("Matching subject.") }, ["threadId", "inReplyTo", "references"]), "full", { all: [SCOPE.gmailModify] }, async (token, input, context) => googleJson(token, gmailUrl("users/me/messages/send"), { method: "POST", body: jsonBody({ raw: await encodeMail(input, context), threadId: requiredString(input.threadId, "threadId") }) }), { destructive: true, openWorld: true }),
  tool("gmail_apply_labels", "Apply labels to a message or thread.", gmailLabelsSchema(true), "full", { all: [SCOPE.gmailModify] }, (token, input) => modifyGmailLabels(token, { ...input, remove: false }), { idempotent: true }),
  tool("gmail_remove_labels", "Remove labels from a message or thread.", gmailLabelsSchema(false), "full", { all: [SCOPE.gmailModify] }, (token, input) => modifyGmailLabels(token, { ...input, remove: true }), { idempotent: true }),
  tool("gmail_mark_read", "Mark a message or thread read.", gmailTargetSchema(), "full", { all: [SCOPE.gmailModify] }, (token, input) => modifyGmailLabels(token, { ...input, labelIds: ["UNREAD"], remove: true }), { idempotent: true }),
  tool("gmail_mark_unread", "Mark a message or thread unread.", gmailTargetSchema(), "full", { all: [SCOPE.gmailModify] }, (token, input) => modifyGmailLabels(token, { ...input, labelIds: ["UNREAD"], remove: false }), { idempotent: true }),
  tool("gmail_untrash_message", "Restore a Gmail message from trash.", object({ messageId: string("Message ID.") }, ["messageId"]), "full", { all: [SCOPE.gmailModify] }, (token, input) => googleJson(token, gmailUrl(`users/me/messages/${encodeURIComponent(requiredString(input.messageId, "messageId"))}/untrash`), { method: "POST", body: "{}" }), { idempotent: true }),
];

const calendarTools: ToolDefinition[] = [
  tool("google_calendar_list_calendars", "List calendars visible to the connected account.", object({ maxResults: integer("Maximum calendars.", 1, 250), pageToken: string("Continuation token."), showHidden: boolean("Include hidden calendars.") }), "read", { all: [SCOPE.calendarListRead] }, (token, input) => googleJson(token, calendarUrl("users/me/calendarList", { maxResults: boundedInteger(input.maxResults, 100, 1, 250), pageToken: optionalString(input.pageToken), showHidden: optionalBoolean(input.showHidden) }))),
  tool("google_calendar_list_events", "List or search events on one calendar.", calendarListEventsSchema(), "read", { any: [SCOPE.calendarEventsRead, SCOPE.calendarEvents] }, listCalendarEvents),
  tool("google_calendar_get_event", "Get one Calendar event.", object({ calendarId: string("Calendar ID, normally primary."), eventId: string("Event ID.") }, ["eventId"]), "read", { any: [SCOPE.calendarEventsRead, SCOPE.calendarEvents] }, (token, input) => googleJson(token, calendarUrl(`calendars/${encodeURIComponent(optionalString(input.calendarId) ?? "primary")}/events/${encodeURIComponent(requiredString(input.eventId, "eventId"))}`))),
  tool("google_calendar_query_freebusy", "Query free/busy data for up to 50 calendars.", freeBusySchema(), "read", { all: [SCOPE.calendarFreeBusy] }, queryFreeBusy),
  tool("google_calendar_suggest_times", "Find available slots shared by the supplied calendars.", object({ ...freeBusySchema().properties as Record<string, unknown>, durationMinutes: integer("Required slot length.", 5, 480), intervalMinutes: integer("Candidate step.", 5, 120) }, ["timeMin", "timeMax", "calendarIds", "durationMinutes"]), "read", { all: [SCOPE.calendarFreeBusy] }, suggestCalendarTimes),
  tool("google_calendar_create_event", "Create a Calendar event with explicit invitation-email behavior.", calendarEventSchema(false), "full", { all: [SCOPE.calendarEvents] }, createCalendarEvent, { openWorld: true }),
  tool("google_calendar_update_event", "Update a Calendar event by reading and safely replacing the current resource.", calendarEventSchema(true), "full", { all: [SCOPE.calendarEvents] }, updateCalendarEvent, { openWorld: true }),
  tool("google_calendar_respond_to_event", "Accept, decline, or tentatively accept an invitation.", object({ calendarId: string("Calendar ID."), eventId: string("Event ID."), responseStatus: string("Response.", { enum: ["accepted", "declined", "tentative"] }), sendUpdates: string("Invitation email behavior.", { enum: ["all", "externalOnly", "none"] }) }, ["eventId", "responseStatus"]), "full", { all: [SCOPE.calendarEvents] }, respondToEvent, { openWorld: true }),
];

const toolsByConnector: Record<GoogleConnectorKey, ToolDefinition[]> = { "google-workspace": workspaceTools, gmail: gmailTools, "google-calendar": calendarTools };

export const GOOGLE_CONNECTOR_SERVICES: Record<GoogleConnectorKey, string[]> = {
  "google-workspace": ["Google Drive", "Google Docs", "Google Sheets", "Google Slides", "Google Forms"],
  gmail: ["Gmail"],
  "google-calendar": ["Google Calendar"],
};

export function googleConnectorScopes(connector: GoogleConnectorKey, access: GoogleAccessLevel, workspaceMode: ConnectorWorkspaceAccessMode = "selected_files"): string[] {
  if (connector === "gmail") return [access === "full" ? SCOPE.gmailModify : SCOPE.gmailRead];
  if (connector === "google-calendar") return [access === "full" ? SCOPE.calendarEvents : SCOPE.calendarEventsRead, SCOPE.calendarListRead, SCOPE.calendarFreeBusy];
  if (workspaceMode === "selected_files") return [SCOPE.driveFile];
  return access === "read"
    ? [SCOPE.driveRead, SCOPE.formsResponses]
    : [SCOPE.driveRead, SCOPE.driveFile, SCOPE.docs, SCOPE.sheets, SCOPE.slides, SCOPE.formsBody, SCOPE.formsResponses];
}

export function googleToolCatalog(connector: GoogleConnectorKey, access: GoogleAccessLevel, grantedScopes?: readonly string[]): McpCachedTool[] {
  return availableGoogleTools(connector, access, grantedScopes)
    .map(({ access: _access, approvalRequired: _approvalRequired, scopes: _scopes, run: _run, ...item }) => item);
}

export function googleToolsRequiringApproval(connector: GoogleConnectorKey, access: GoogleAccessLevel, grantedScopes?: readonly string[]): string[] {
  return availableGoogleTools(connector, access, grantedScopes)
    .filter((item) => item.approvalRequired)
    .map((item) => item.name);
}

export async function executeGoogleTool(connector: GoogleConnectorKey, access: GoogleAccessLevel, name: string, token: string, input: Record<string, unknown>, accountEmail: string | null, grantedScopes: readonly string[], context: Omit<ToolContext, "accountEmail"> = {}): Promise<unknown> {
  const definition = toolsByConnector[connector].find((candidate) => candidate.name === name);
  if (!definition || (access === "read" && definition.access === "full") || !scopeAllows(definition.scopes, grantedScopes)) throw new Error(`Tool ${name} is not authorized for this connection`);
  return definition.run(token, input, { accountEmail, ...context });
}

function scopeAllows(requirement: ScopeRequirement, granted: readonly string[]): boolean {
  const values = new Set(granted);
  return (requirement.all?.every((scope) => values.has(scope)) ?? true) && (!requirement.any?.length || requirement.any.some((scope) => values.has(scope)));
}

function availableGoogleTools(connector: GoogleConnectorKey, access: GoogleAccessLevel, grantedScopes?: readonly string[]): ToolDefinition[] {
  return toolsByConnector[connector]
    .filter((item) => (access === "full" || item.access === "read") && (!grantedScopes || scopeAllows(item.scopes, grantedScopes)));
}

const DRIVE_FIELDS = "id,name,mimeType,size,version,headRevisionId,md5Checksum,sha256Checksum,modifiedTime,createdTime,webViewLink,iconLink,owners,parents,trashed,driveId,capabilities,contentRestrictions,downloadRestrictions,linkShareMetadata,copyRequiresWriterPermission,viewersCanCopyContent,hasAugmentedPermissions,resourceKey";
function driveUrl(path: string, query: Record<string, QueryValue> = {}) { return apiUrl("https://www.googleapis.com/drive/v3/", path, query); }
function docsUrl(path: string, query: Record<string, QueryValue> = {}) { return apiUrl("https://docs.googleapis.com/v1/", path, query); }
function sheetsUrl(path: string, query: Record<string, QueryValue> = {}) { return apiUrl("https://sheets.googleapis.com/v4/", path, query); }
function slidesUrl(path: string, query: Record<string, QueryValue> = {}) { return apiUrl("https://slides.googleapis.com/v1/", path, query); }
function formsUrl(path: string, query: Record<string, QueryValue> = {}) { return apiUrl("https://forms.googleapis.com/v1/", path, query); }
function gmailUrl(path: string, query: Record<string, QueryValue> = {}) { return apiUrl("https://gmail.googleapis.com/gmail/v1/", path, query); }
function calendarUrl(path: string, query: Record<string, QueryValue> = {}) { return apiUrl("https://www.googleapis.com/calendar/v3/", path, query); }
type QueryValue = string | number | boolean | string[] | undefined;
function apiUrl(base: string, path: string, query: Record<string, QueryValue>): string { const url = new URL(path, base); for (const [key, value] of Object.entries(query)) { if (value === undefined) continue; for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item)); } return url.toString(); }

async function googleJson(token: string, url: string, init: RequestInit = {}, outputLimit = GOOGLE_TOOL_OUTPUT_LIMIT_BYTES): Promise<unknown> {
  const response = await googleFetch(token, url, init);
  if (response.status === 204) return { ok: true };
  const text = await readBoundedText(
    response,
    response.ok ? outputLimit : GOOGLE_ERROR_BODY_LIMIT_BYTES,
    response.ok
      ? (outputLimit === GOOGLE_TOOL_OUTPUT_LIMIT_BYTES ? "Google API response exceeds Berry's 10 MB tool-output limit" : "Gmail message exceeds the supported size")
      : "Google API error response exceeds Berry's 1 MB limit",
  );
  if (!response.ok) throw googleError(response.status, text);
  if (!text) return { ok: true };
  try { return JSON.parse(text) as unknown; } catch { return { text: text.slice(0, 2_000_000) }; }
}

async function googleFetch(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers); headers.set("authorization", `Bearer ${token}`); if (init.body && !headers.has("content-type") && !(init.body instanceof FormData)) headers.set("content-type", "application/json");
  let last: Response | null = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(url, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(30_000) }); last = response;
    if (![429, 500, 502, 503, 504].includes(response.status) && !(response.status === 403 && response.headers.get("retry-after"))) return response;
    if (attempt === 3 || (init.method && !["GET", "HEAD", "PUT", "DELETE"].includes(init.method.toUpperCase()))) return response;
    const retryAfter = Number(response.headers.get("retry-after")); const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(8_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 300);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return last!;
}
class GoogleApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(`Google API ${status}: ${message.slice(0, 500)}`);
  }
}

export class GoogleCalendarInsertRejected extends Error {}

function googleError(status: number, text: string): GoogleApiError {
  let message = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string; status?: string } };
    const detail = parsed?.error?.message ?? parsed?.error?.status;
    if (typeof detail === "string") message = detail;
  } catch { /* redacted fallback */ }
  return new GoogleApiError(status, message);
}

async function searchDriveFiles(token: string, input: Record<string, unknown>): Promise<unknown> {
  const driveId = optionalString(input.driveId);
  const pageToken = optionalString(input.pageToken);
  const requestedScope = optionalString(input.searchScope) === "allDrives" ? "allDrives" : "user";
  const search = async (corpora: "drive" | "user" | "allDrives") => {
    const result = await googleJson(token, driveUrl("files", { q: optionalString(input.query), pageSize: boundedInteger(input.pageSize, 50, 1, 100), pageToken, orderBy: optionalString(input.orderBy), spaces: "drive", corpora, driveId: corpora === "drive" ? driveId : undefined, includeItemsFromAllDrives: true, supportsAllDrives: true, fields: `nextPageToken,incompleteSearch,files(${DRIVE_FIELDS})` })) as Record<string, unknown>;
    const files = Array.isArray(result.files)
      ? result.files.filter((file) => eligibleDriveFile(file)).map((file) => driveListingEntry(file as Record<string, unknown>))
      : [];
    return {
      ...result,
      files,
      omittedIneligibleCount: Math.max(0, (Array.isArray(result.files) ? result.files.length : 0) - files.length),
      // Pass searchScope (and driveId) back unchanged with nextPageToken.
      searchScope: corpora === "drive" ? "drive" : corpora,
      ...(corpora === "drive" && driveId ? { driveId } : {}),
      incompleteSearch: result.incompleteSearch === true,
    };
  };
  if (driveId) return search("drive");
  const first = await search(requestedScope);
  // corpora=user covers files the user created, opened or was directly shared,
  // not every file in their shared drives. One bounded retry across the user's
  // drives (Google still applies the user's permissions) avoids a false miss.
  if (requestedScope === "user" && !pageToken && first.files.length === 0) return search("allDrives");
  return first;
}

async function listDriveChildren(token: string, input: Record<string, unknown>): Promise<unknown> {
  const folderId = requiredString(input.folderId, "folderId");
  // A shared-drive folder's children are only listed reliably within that drive.
  const driveId = optionalString(input.driveId)
    ?? optionalString(record(await googleJson(token, driveUrl(`files/${encodeURIComponent(folderId)}`, { fields: "id,driveId", supportsAllDrives: true })))?.driveId);
  return searchDriveFiles(token, { query: `'${escapeDriveQuery(folderId)}' in parents and trashed = false`, pageSize: input.pageSize, pageToken: input.pageToken, searchScope: input.searchScope, driveId });
}
/**
 * A listing gives each eligible file's identity and the three permissions a
 * next step needs, not its full capability and restriction metadata: 100 full
 * records ran past the tool-result limit and cut off the next-page token
 * (H-070). drive_get_file_metadata still returns one file's full metadata.
 */
function driveListingEntry(file: Record<string, unknown>): Record<string, unknown> {
  const capabilities = record(file.capabilities) ?? {};
  const owners = Array.isArray(file.owners)
    ? file.owners.flatMap((owner) => {
        const value = record(owner);
        const entry = compact({ displayName: optionalString(value?.displayName), emailAddress: optionalString(value?.emailAddress) });
        return Object.keys(entry).length > 0 ? [entry] : [];
      })
    : undefined;
  return compact({
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size,
    createdTime: file.createdTime,
    modifiedTime: file.modifiedTime,
    webViewLink: file.webViewLink,
    parents: file.parents,
    driveId: file.driveId,
    resourceKey: file.resourceKey,
    owners,
    canEdit: typeof capabilities.canEdit === "boolean" ? capabilities.canEdit : undefined,
    canDownload: typeof capabilities.canDownload === "boolean" ? capabilities.canDownload : undefined,
    canCopy: typeof capabilities.canCopy === "boolean" ? capabilities.canCopy : undefined,
  });
}
function eligibleDriveFile(value: unknown): boolean { if (!value || typeof value !== "object" || Array.isArray(value)) return false; const file = value as Record<string, unknown>; const capabilities = record(file.capabilities); return file.trashed !== true && capabilities?.canAccessViaGenAi !== false; }
async function driveFilePreflight(token: string, fileId: string, operation: "read" | "download" | "edit" | "copy"): Promise<Record<string, unknown>> {
  const file = await googleJson(token, driveUrl(`files/${encodeURIComponent(fileId)}`, { fields: DRIVE_FIELDS, supportsAllDrives: true })) as Record<string, unknown>;
  const capabilities = record(file.capabilities) ?? {};
  if (file.trashed === true && operation !== "edit") throw new Error("Drive file is in trash");
  if (capabilities.canAccessViaGenAi === false) throw new Error("Google policy does not allow this file to be used with generative AI");
  if (operation === "download" && capabilities.canDownload === false) throw new Error("Drive download is restricted for this file");
  if (operation === "copy" && capabilities.canCopy === false) throw new Error("Drive copy is restricted for this file");
  if (operation === "edit" && capabilities.canEdit === false) throw new Error("The connected account cannot edit this Drive file");
  if (Array.isArray(file.contentRestrictions) && file.contentRestrictions.some((item) => record(item)?.readOnly === true) && operation === "edit") throw new Error("Drive file is read-only due to a content restriction");
  return file;
}
async function readDriveFile(token: string, input: Record<string, unknown>, context: ToolContext): Promise<unknown> {
  const fileId = requiredString(input.fileId, "fileId"); const metadata = await driveFilePreflight(token, fileId, "download"); const mimeType = requiredString(metadata.mimeType, "mimeType");
  if (mimeType === "application/vnd.google-apps.folder") throw new Error("Drive folders cannot be downloaded");
  if (!context.artifactImporter) throw new Error("Drive artifact storage is unavailable for this task");
  const googleMime = mimeType.startsWith("application/vnd.google-apps."); const exportMimeType = optionalString(input.exportMimeType) ?? defaultExportMime(mimeType);
  const response = await googleFetch(
    token,
    googleMime
      ? driveUrl(`files/${encodeURIComponent(fileId)}/export`, { mimeType: exportMimeType })
      : driveUrl(`files/${encodeURIComponent(fileId)}`, { alt: "media", supportsAllDrives: true }),
    { signal: AbortSignal.timeout(GOOGLE_DRIVE_IMPORT_TIMEOUT_MS) },
  );
  if (!response.ok) throw googleError(response.status, await readBoundedText(response, GOOGLE_ERROR_BODY_LIMIT_BYTES, "Google API error response exceeds Berry's 1 MB limit"));
  if (!response.body) throw new Error("Google Drive returned an empty response body");
  const declaredSize = optionalContentLength(response.headers.get("content-length"));
  if (declaredSize !== null && declaredSize > GOOGLE_DRIVE_IMPORT_LIMIT_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("Drive content exceeds Berry's 100 MB import limit");
  }
  const contentType = response.headers.get("content-type")?.split(";")[0] ?? exportMimeType ?? mimeType;
  const sourceRevision = driveSourceRevision(metadata);
  return context.artifactImporter({
    source: "google-drive",
    sourceFileId: fileId,
    sourceRevision,
    sourceMimeType: mimeType,
    exportMimeType: googleMime ? exportMimeType : null,
    saveToLibrary: optionalBoolean(input.saveToLibrary) ?? false,
    name: driveArtifactName(requiredString(metadata.name, "name"), contentType, googleMime),
    contentType,
    declaredSize,
    metadata,
    body: response.body,
  });
}

async function readBoundedText(response: Response, maximumBytes: number, limitMessage: string): Promise<string> {
  return new TextDecoder().decode(await readBoundedBody(response, maximumBytes, limitMessage));
}

async function readBoundedBody(response: Response, maximumBytes: number, limitMessage: string): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(limitMessage);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(limitMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
async function uploadDriveFile(token: string, input: Record<string, unknown>): Promise<unknown> {
  const metadata = compact({ name: requiredString(input.name, "name"), mimeType: optionalString(input.mimeType), parents: optionalString(input.parentId) ? [optionalString(input.parentId)] : undefined }); const content = requiredString(input.content, "content"); const bytes = (optionalString(input.contentEncoding) ?? "text") === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
  if (bytes.byteLength <= 5 * 1024 * 1024) { const form = new FormData(); form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" })); form.append("file", new Blob([bytes], { type: optionalString(input.mimeType) ?? "application/octet-stream" })); return googleJson(token, apiUrl("https://www.googleapis.com/upload/drive/v3/", "files", { uploadType: "multipart", supportsAllDrives: true, fields: DRIVE_FIELDS }), { method: "POST", body: form }); }
  const start = await googleFetch(token, apiUrl("https://www.googleapis.com/upload/drive/v3/", "files", { uploadType: "resumable", supportsAllDrives: true, fields: DRIVE_FIELDS }), { method: "POST", headers: { "content-type": "application/json", "x-upload-content-type": optionalString(input.mimeType) ?? "application/octet-stream", "x-upload-content-length": String(bytes.byteLength) }, body: JSON.stringify(metadata) });
  if (!start.ok) throw googleError(start.status, await readBoundedText(start, GOOGLE_ERROR_BODY_LIMIT_BYTES, "Google API error response exceeds Berry's 1 MB limit"));
  const location = start.headers.get("location"); if (!location) throw new Error("Google did not return a resumable upload URL");
  return googleJson(token, location, { method: "PUT", headers: { "content-type": optionalString(input.mimeType) ?? "application/octet-stream", "content-length": String(bytes.byteLength) }, body: bytes });
}
async function updateDriveMetadata(token: string, input: Record<string, unknown>, metadata: Record<string, unknown>, addParent?: string, removeParents?: string[]): Promise<unknown> { const fileId = requiredString(input.fileId, "fileId"); await driveFilePreflight(token, fileId, "edit"); return googleJson(token, driveUrl(`files/${encodeURIComponent(fileId)}`, { supportsAllDrives: true, addParents: addParent, removeParents: removeParents?.join(","), fields: DRIVE_FIELDS }), { method: "PATCH", body: jsonBody(metadata) }); }

function writeControl(input: Record<string, unknown>): Record<string, unknown> | undefined { return optionalString(input.revisionId) ? { requiredRevisionId: optionalString(input.revisionId) } : undefined; }
function docsBatch(token: string, input: Record<string, unknown>, requests: unknown[]) { return googleJson(token, docsUrl(`documents/${encodeURIComponent(requiredString(input.documentId, "documentId"))}:batchUpdate`), { method: "POST", body: jsonBody(compact({ requests, writeControl: writeControl(input) })) }); }
function styleDocumentText(token: string, input: Record<string, unknown>) { const style = compact({ bold: optionalBoolean(input.bold), italic: optionalBoolean(input.italic), underline: optionalBoolean(input.underline), fontSize: typeof input.fontSizePt === "number" ? { magnitude: input.fontSizePt, unit: "PT" } : undefined }); const fields = Object.keys(style).join(","); if (!fields) throw new Error("At least one style must be supplied"); return docsBatch(token, input, [{ updateTextStyle: { range: compact({ startIndex: boundedInteger(input.startIndex, 1, 1, 10_000_000), endIndex: boundedInteger(input.endIndex, 1, 1, 10_000_000), tabId: optionalString(input.tabId) }), textStyle: style, fields } }]); }

function valuesReadSchema(batch: boolean): Record<string, unknown> { return object({ spreadsheetId: string("Spreadsheet ID."), ...(batch ? { ranges: stringArray("A1 ranges.", 100) } : { range: string("A1 range.") }), majorDimension: string("ROWS or COLUMNS.", { enum: ["ROWS", "COLUMNS"] }), valueRenderOption: string("Value rendering.", { enum: ["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"] }) }, ["spreadsheetId", batch ? "ranges" : "range"]); }
function valuesWriteSchema(_batch: boolean): Record<string, unknown> { return object({ spreadsheetId: string("Spreadsheet ID."), range: string("A1 range."), values: twoDimensionalValues(), valueInputOption: string("RAW or USER_ENTERED.", { enum: ["RAW", "USER_ENTERED"] }), majorDimension: string("ROWS or COLUMNS.", { enum: ["ROWS", "COLUMNS"] }) }, ["spreadsheetId", "range", "values"]); }
function boundedValues(value: unknown): unknown[][] { const rows = requiredArray(value, "values"); if (rows.length > 10_000) throw new Error("values exceeds 10,000 rows"); const normalized = rows.map((row) => { if (!Array.isArray(row) || row.length > 1_000) throw new Error("Each values row must contain at most 1,000 cells"); return row; }); if (Buffer.byteLength(JSON.stringify(normalized)) > 2 * 1024 * 1024) throw new Error("Sheets payload exceeds the 2 MB connector limit"); return normalized; }
function sheetsBatch(token: string, input: Record<string, unknown>, requests: unknown[]) { return googleJson(token, sheetsUrl(`spreadsheets/${encodeURIComponent(requiredString(input.spreadsheetId, "spreadsheetId"))}:batchUpdate`), { method: "POST", body: jsonBody({ requests, includeSpreadsheetInResponse: false }) }); }
function gridRangeSchema(extra: Record<string, unknown>): Record<string, unknown> { return object({ spreadsheetId: string("Spreadsheet ID."), sheetId: integer("Numeric sheet ID.", 0, 2_147_483_647), startRowIndex: integer("Zero-based start row.", 0, 1_000_000), endRowIndex: integer("Exclusive end row.", 1, 1_000_000), startColumnIndex: integer("Zero-based start column.", 0, 100_000), endColumnIndex: integer("Exclusive end column.", 1, 100_000), ...extra }, ["spreadsheetId", "sheetId", "startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex"]); }
function formatSheetRange(token: string, input: Record<string, unknown>) { const textFormat = compact({ bold: optionalBoolean(input.bold), italic: optionalBoolean(input.italic) }); const hex = optionalString(input.backgroundColorHex); const backgroundColor = hex ? hexColor(hex) : undefined; const numberFormat = optionalString(input.numberPattern) ? { type: "NUMBER", pattern: optionalString(input.numberPattern) } : undefined; const userEnteredFormat = compact({ textFormat: Object.keys(textFormat).length ? textFormat : undefined, backgroundColor, numberFormat }); const fields = Object.keys(userEnteredFormat).map((key) => `userEnteredFormat.${key}`).join(","); if (!fields) throw new Error("At least one format must be supplied"); return sheetsBatch(token, input, [{ repeatCell: { range: { sheetId: boundedInteger(input.sheetId, 0, 0, 2_147_483_647), startRowIndex: boundedInteger(input.startRowIndex, 0, 0, 1_000_000), endRowIndex: boundedInteger(input.endRowIndex, 1, 1, 1_000_000), startColumnIndex: boundedInteger(input.startColumnIndex, 0, 0, 100_000), endColumnIndex: boundedInteger(input.endColumnIndex, 1, 1, 100_000) }, cell: { userEnteredFormat }, fields } }]); }

function slidesBatch(token: string, input: Record<string, unknown>, requests: unknown[]) { return googleJson(token, slidesUrl(`presentations/${encodeURIComponent(requiredString(input.presentationId, "presentationId"))}:batchUpdate`), { method: "POST", body: jsonBody({ requests }) }); }
function addSlide(token: string, input: Record<string, unknown>) { const objectId = googleObjectId("slide"); return slidesBatch(token, input, [{ createSlide: compact({ objectId, insertionIndex: optionalInteger(input.insertionIndex), slideLayoutReference: { predefinedLayout: optionalString(input.layout) ?? "BLANK" } }) }]); }
function points(value: unknown, fallback: number): { magnitude: number; unit: "PT" } { return { magnitude: typeof value === "number" && Number.isFinite(value) ? value : fallback, unit: "PT" }; }
function transform(x: unknown, y: unknown) { return { scaleX: 1, scaleY: 1, translateX: points(x, 36).magnitude, translateY: points(y, 36).magnitude, unit: "PT" }; }
function addSlideText(token: string, input: Record<string, unknown>) { const objectId = googleObjectId("text"); return slidesBatch(token, input, [{ createShape: { objectId, shapeType: "TEXT_BOX", elementProperties: { pageObjectId: requiredString(input.pageObjectId, "pageObjectId"), size: { width: points(input.width, 648), height: points(input.height, 72) }, transform: transform(input.x, input.y) } } }, { insertText: { objectId, text: requiredString(input.text, "text") } }]); }
function addSlideImage(token: string, input: Record<string, unknown>) { const imageUrl = new URL(requiredString(input.imageUrl, "imageUrl")); if (imageUrl.protocol !== "https:" || imageUrl.toString().length > 2_000) throw new Error("imageUrl must be a public HTTPS URL no longer than 2,000 characters"); return slidesBatch(token, input, [{ createImage: { objectId: googleObjectId("image"), url: imageUrl.toString(), elementProperties: { pageObjectId: requiredString(input.pageObjectId, "pageObjectId"), size: { width: points(input.width, 320), height: points(input.height, 180) }, transform: transform(input.x, input.y) } } }]); }

function formQuestionSchema(update: boolean): Record<string, unknown> { return object({ formId: string("Form ID."), index: integer(update ? "Current item index." : "Insertion index.", 0, 10_000), ...(update ? { itemId: string("Existing item ID.") } : {}), title: string("Question title."), description: string("Optional description."), required: boolean("Whether required."), type: string("Question type.", { enum: ["text", "paragraph", "radio", "checkbox", "dropdown", "scale", "date", "time"] }), options: stringArray("Choice labels.", 200), low: integer("Scale low value.", 0, 10), high: integer("Scale high value.", 1, 10), lowLabel: string("Scale low label."), highLabel: string("Scale high label."), revisionId: string("Optional required revision ID.") }, ["formId", ...(update ? ["itemId", "index"] : []), "title", "type"]); }
function formQuestion(input: Record<string, unknown>): Record<string, unknown> { const type = requiredEnum(input.type, ["text", "paragraph", "radio", "checkbox", "dropdown", "scale", "date", "time"], "type"); const required = optionalBoolean(input.required) ?? false; const options = optionalStringArray(input.options) ?? []; let question: Record<string, unknown>; if (type === "text" || type === "paragraph") question = { required, textQuestion: { paragraph: type === "paragraph" } }; else if (["radio", "checkbox", "dropdown"].includes(type)) { if (!options.length) throw new Error("Choice questions require options"); question = { required, choiceQuestion: { type: type === "radio" ? "RADIO" : type === "checkbox" ? "CHECKBOX" : "DROP_DOWN", options: options.map((value) => ({ value })) } }; } else if (type === "scale") question = { required, scaleQuestion: compact({ low: boundedInteger(input.low, 1, 0, 10), high: boundedInteger(input.high, 5, 1, 10), lowLabel: optionalString(input.lowLabel), highLabel: optionalString(input.highLabel) }) }; else if (type === "date") question = { required, dateQuestion: { includeTime: false, includeYear: true } }; else question = { required, timeQuestion: { duration: false } }; return { title: requiredString(input.title, "title"), description: optionalString(input.description), questionItem: { question } }; }
function formsBatch(token: string, input: Record<string, unknown>, requests: unknown[]) { return googleJson(token, formsUrl(`forms/${encodeURIComponent(requiredString(input.formId, "formId"))}:batchUpdate`), { method: "POST", body: jsonBody(compact({ requests, includeFormInResponse: true, writeControl: writeControl(input) })) }); }
function addFormQuestion(token: string, input: Record<string, unknown>) { return formsBatch(token, input, [{ createItem: { item: formQuestion(input), location: { index: boundedInteger(input.index, 0, 0, 10_000) } } }]); }
function updateFormQuestion(token: string, input: Record<string, unknown>) { return formsBatch(token, input, [{ updateItem: { item: { itemId: requiredString(input.itemId, "itemId"), ...formQuestion(input) }, location: { index: boundedInteger(input.index, 0, 0, 10_000) }, updateMask: "title,description,questionItem" } }]); }
function setFormPublishState(token: string, input: Record<string, unknown>) { const published = requiredBoolean(input.isPublished, "isPublished"); const accepting = requiredBoolean(input.isAcceptingResponses, "isAcceptingResponses"); if (!published && accepting) throw new Error("A form cannot accept responses while unpublished"); return googleJson(token, formsUrl(`forms/${encodeURIComponent(requiredString(input.formId, "formId"))}:setPublishSettings`), { method: "POST", body: jsonBody({ publishSettings: { publishState: { isPublished: published, isAcceptingResponses: accepting } }, updateMask: "publishState" }) }); }

function gmailSearchSchema(noun: string): Record<string, unknown> { return object({ query: string("Gmail search query."), maxResults: integer(`Maximum ${noun}.`, 1, 500), pageToken: string("Continuation token."), includeSpamTrash: boolean("Include spam and trash.") }); }
function gmailSearchQuery(input: Record<string, unknown>): Record<string, QueryValue> {
  const q = optionalString(input.query);
  if (q && /(?:^|\s)-?(?:after|before|older|newer)\s*=\s*\d/i.test(q.replace(/"[^"]*"/g, ""))) {
    throw new Error("Gmail date operators take a colon. Use gmail_list_messages_in_window for exact time ranges.");
  }
  return { q, maxResults: boundedInteger(input.maxResults, 50, 1, 500), pageToken: optionalString(input.pageToken), includeSpamTrash: optionalBoolean(input.includeSpamTrash) };
}
function gmailGetSchema(id: string, raw = false): Record<string, unknown> { return object({ [id]: string("Gmail resource ID."), format: string("Response format.", { enum: raw ? ["full", "metadata", "minimal", "raw"] : ["full", "metadata", "minimal"] }), metadataHeaders: stringArray("Headers returned with metadata format.", 100) }, [id]); }
function gmailGetQuery(input: Record<string, unknown>): Record<string, QueryValue> { return { format: optionalString(input.format) ?? "full", metadataHeaders: optionalStringArray(input.metadataHeaders) }; }
function mailSchema(extra: Record<string, unknown> = {}, extraRequired: string[] = []): Record<string, unknown> {
  return object({
    to: stringArray("To recipients.", 500),
    cc: stringArray("CC recipients.", 500),
    bcc: stringArray("BCC recipients.", 500),
    subject: string("Email subject."),
    body: string("Email body."),
    contentType: string("Body format.", { enum: ["text/plain", "text/html"] }),
    attachments: {
      type: "array", maxItems: 20,
      description: "For each task file use {filename, fileId}. Berry reads the original verified bytes. Use exactly one of fileId or dataBase64.",
      items: {
        ...object({
          filename: string("Original filename shown for review."),
          fileId: string("Preferred. Berry artifact.fileId from this task, the UUID after /inputs/ in its sandbox path. Never use a Google ID or a path.", { pattern: BERRY_FILE_ID }),
          mimeType: string("MIME type for inline data."),
          dataBase64: string("Only for actual base64 bytes. Never supply a path, object, URL, placeholder or checksum. Use fileId for task files."),
        }, ["filename"]),
        oneOf: [{ required: ["fileId"] }, { required: ["dataBase64"] }],
      },
    },
    threadId: string("Optional thread ID."),
    inReplyTo: string("Optional parent Message-ID."),
    references: string("Optional References header."),
    ...extra,
  }, ["to", "subject", "body", ...extraRequired]);
}

function inlineMailBytes(value: unknown, maxBytes: number): Buffer {
  const invalid = "Invalid Gmail attachment data. Use fileId for a Berry task file or provide actual base64 bytes.";
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(maxBytes / 3) * 4 + 1024 * 1024) throw new Error(invalid);
  const encoded = value.replace(/[\r\n\t ]/g, "");
  if (!encoded || encoded.length > Math.ceil(maxBytes / 3) * 4 || /[^a-zA-Z0-9+/=]/.test(encoded)) throw new Error(invalid);
  // Buffer.from alone silently drops invalid characters and decodes paths as corrupt files.
  const bytes = Buffer.from(encoded, "base64");
  const canonical = bytes.toString("base64");
  if (encoded !== canonical && encoded !== canonical.replace(/=+$/, "")) throw new Error(invalid);
  return bytes;
}

async function mailAttachment(value: unknown, context: ToolContext, maxBytes: number) {
  const item = requiredObject(value, "attachment");
  const filename = requiredString(item.filename, "attachment filename");
  if (/[\r\n\0]/.test(filename)) throw new Error("Invalid attachment filename");
  if (("fileId" in item) === ("dataBase64" in item)) throw new Error("Supply exactly one of fileId or dataBase64 per attachment");
  let data: Buffer;
  let mediaType: string;
  if ("fileId" in item) {
    const fileId = requiredString(item.fileId, "Berry fileId");
    if (!new RegExp(BERRY_FILE_ID).test(fileId)) throw new Error("Use the Berry fileId UUID from this task");
    if (!context.readAttachment) throw new Error("Berry attachments require a task session");
    const file = await context.readAttachment(fileId, maxBytes);
    if (filename !== file.name) throw new Error("Attachment filename must match the selected Berry file. Check the fileId and original filename.");
    data = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
    mediaType = normalizeMediaType(file.mediaType) ?? "application/octet-stream";
  } else {
    data = inlineMailBytes(item.dataBase64, maxBytes);
    mediaType = normalizeMediaType(item.mimeType ?? "application/octet-stream") ?? "";
    if (!mediaType) throw new Error("Invalid attachment MIME type");
  }
  if (!data.length || data.length > maxBytes) throw new Error("Attachment is empty or exceeds the Gmail attachment limit");
  if ((mediaType === "application/pdf" || /\.pdf$/i.test(filename)) && !data.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new Error("Attachment is missing its PDF header. Use fileId for the original Berry file.");
  }
  return { filename: filename.replace(/["\\]/g, "_"), data, mediaType };
}

async function encodeMail(input: Record<string, unknown>, context: ToolContext): Promise<string> {
  const to = requiredStringArray(input.to, "to");
  const cc = optionalStringArray(input.cc) ?? [];
  const bcc = optionalStringArray(input.bcc) ?? [];
  if (to.length + cc.length + bcc.length > 500) throw new Error("Gmail allows at most 500 recipients per message");
  const attachments = input.attachments === undefined ? [] : input.attachments;
  if (!Array.isArray(attachments) || attachments.length > 20) throw new Error("Supply an array of at most 20 Gmail attachments");
  const inReplyTo = optionalString(input.inReplyTo);
  const references = optionalString(input.references);
  const headers = [
    `To: ${safeHeaderList(to)}`,
    ...(cc.length ? [`Cc: ${safeHeaderList(cc)}`] : []),
    ...(bcc.length ? [`Bcc: ${safeHeaderList(bcc)}`] : []),
    `Subject: ${safeHeader(requiredString(input.subject, "subject"))}`,
    "MIME-Version: 1.0",
    ...(inReplyTo ? [`In-Reply-To: ${safeHeader(inReplyTo)}`] : []),
    ...(references ? [`References: ${safeHeader(references)}`] : []),
  ];
  const contentType = requiredEnum(input.contentType ?? "text/plain", ["text/plain", "text/html"], "contentType");
  const body = `Content-Type: ${contentType}; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${stringValue(input.body)}`;
  if (!attachments.length) return Buffer.from([...headers, body].join("\r\n")).toString("base64url");

  const boundary = `berry_${randomUUID().replace(/-/g, "")}`;
  const parts = [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", `--${boundary}`, body];
  let remaining = GMAIL_TOTAL_FILE_BYTES;
  for (const attachment of attachments) {
    const { filename, data, mediaType } = await mailAttachment(attachment, context, Math.min(remaining, GMAIL_FILE_BYTES));
    remaining -= data.length;
    parts.push(
      `--${boundary}`,
      `Content-Type: ${mediaType}; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      data.toString("base64").replace(/(.{76})(?=.)/g, "$1\r\n"),
    );
  }
  parts.push(`--${boundary}--`, "");
  return Buffer.from(parts.join("\r\n")).toString("base64url");
}

function gmailTargetSchema(): Record<string, unknown> { return object({ targetType: string("Message or thread.", { enum: ["message", "thread"] }), id: string("Message or thread ID.") }, ["targetType", "id"]); }
function gmailLabelsSchema(apply: boolean): Record<string, unknown> { return object({ ...gmailTargetSchema().properties as Record<string, unknown>, labelIds: stringArray(`${apply ? "Apply" : "Remove"} these label IDs.`, 100) }, ["targetType", "id", "labelIds"]); }
function modifyGmailLabels(token: string, input: Record<string, unknown>) { const target = requiredEnum(input.targetType, ["message", "thread"], "targetType"); const labels = requiredStringArray(input.labelIds, "labelIds").slice(0, 100); const remove = input.remove === true || input.targetAction === "remove" || false; const method = target === "message" ? "messages" : "threads"; return googleJson(token, gmailUrl(`users/me/${method}/${encodeURIComponent(requiredString(input.id, "id"))}/modify`), { method: "POST", body: jsonBody({ addLabelIds: remove ? [] : labels, removeLabelIds: remove ? labels : [] }) }); }

type GmailPart = {
  partId: string; filename: string; mimeType: string; attachmentId: string | null;
  size: number | null; data: string | null; contentType: string; disposition: string | null; contentId: string | null;
};

const DEFAULT_GMAIL_HEADERS = ["From", "To", "Subject", "Date", "Reply-To", "Message-ID"];

function gmailHeaderSelection(value: unknown, allowAll = false): string[] {
  if (value === undefined) return DEFAULT_GMAIL_HEADERS;
  if (allowAll && Array.isArray(value) && value.length === 1 && value[0] === "*") return ["*"];
  if (!Array.isArray(value) || value.length > 32 || value.some((h) => typeof h !== "string" || !/^[a-z0-9-]{1,100}$/i.test(h))) {
    throw new Error("Request up to 32 header names");
  }
  return [...new Set(value as string[])];
}

function gmailHeaders(payload: Record<string, unknown> | null): Array<{ name: string; value: string }> {
  if (!Array.isArray(payload?.headers)) return [];
  return payload.headers.flatMap((item: unknown) => {
    const h = record(item);
    return typeof h?.name === "string" && typeof h.value === "string" ? [{ name: h.name, value: h.value }] : [];
  });
}

function gmailMessageSummary(message: Record<string, unknown>, names: string[]) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return { id: message.id, threadId: message.threadId, internalDate: message.internalDate,
    headers: gmailHeaders(record(message.payload)).filter((h) => wanted.has("*") || wanted.has(h.name.toLowerCase())) };
}

async function getGmailMetadataBatch(token: string, input: Record<string, unknown>) {
  const requested = requiredStringArray(input.messageIds, "messageIds");
  if (requested.length > 25) throw new Error("Request up to 25 message IDs");
  const ids = [...new Set(requested)];
  const headers = gmailHeaderSelection(input.metadataHeaders);
  const messages = [];
  for (let index = 0; index < ids.length; index += 4) {
    const group = await Promise.all(ids.slice(index, index + 4).map(async (id) => {
      try {
        const message = record(await googleJson(token, gmailUrl(`users/me/messages/${encodeURIComponent(id)}`, {
          format: "metadata", metadataHeaders: headers, fields: headers.length ? "id,threadId,internalDate,payload(headers)" : "id,threadId,internalDate",
        })));
        if (!message || message.id !== id) throw new Error("Gmail returned an unexpected message identity");
        return gmailMessageSummary(message, headers);
      } catch (error) {
        if (!(error instanceof GoogleApiError) || error.status === 401 || error.status === 403) throw error;
        return { id, error: { status: error.status, message: error.message } };
      }
    }));
    messages.push(...group);
  }
  return { messages };
}

// Keep delivery-specific fields (To, BCC, Gmail ID and internalDate) out of the
// match. Never generate a shared identity from a subject or sender alone.
export function gmailTriage(headers: Array<{ name: string; value: string }>) {
  const single = (name: string) => {
    const matches = headers.filter(header => header.name.toLowerCase() === name);
    return matches.length === 1 ? matches[0]!.value.trim() : undefined;
  };
  const from = single("from");
  const subject = single("subject");
  const sent = single("date");
  const messageId = single("message-id");
  const deliveryHash = messageId && /^<[^<>@\s]+@[^<>@\s]+>$/.test(messageId)
    && from && subject !== undefined && sent && Number.isFinite(Date.parse(sent))
    ? createHash("sha256").update(JSON.stringify([messageId, from, subject, sent])).digest("hex")
    : undefined;
  return compact({ from, subject, deliveryHash });
}

// Gmail can index a message in a different minute from its internalDate.
// Widen only discovery. The half-open internalDate check below owns coverage.
export const GMAIL_SEARCH_MARGIN_SECONDS = 120;

async function listGmailMessagesInWindow(token: string, input: Record<string, unknown>) {
  const timestamp = (key: string) => {
    const text = requiredString(input[key], key);
    const ms = Date.parse(text);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/i.test(text) || !Number.isFinite(ms)) {
      throw new Error(`${key} must be an ISO timestamp with an explicit timezone and at most millisecond precision`);
    }
    return ms;
  };
  const start = timestamp("windowStart");
  const end = timestamp("windowEnd");
  if (end <= start) throw new Error("windowEnd must be later than windowStart");
  const coveredThrough = input.coveredThrough === undefined ? start : timestamp("coveredThrough");
  const known = new Set<string>();
  const batches = input.knownMessageBatches ?? [];
  if (!Array.isArray(batches)) throw new Error("knownMessageBatches must be an array");
  for (const entry of batches) {
    const batch = record(entry);
    const ids = batch?.ids;
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== "string" || !id || id.length > 512)
        || createHash("sha256").update(JSON.stringify(ids)).digest("hex") !== batch?.sha256) {
      throw new Error("Invalid known message batch. Copy its IDs and checksum together from the saved receipt.");
    }
    for (const id of ids) known.add(id);
  }
  const pageToken = optionalString(input.pageToken);
  const result = requiredObject(await googleJson(token, gmailUrl("users/me/messages", {
    q: `after:${Math.max(0, Math.floor(start / 1000) - GMAIL_SEARCH_MARGIN_SECONDS)} before:${Math.ceil(end / 1000) + GMAIL_SEARCH_MARGIN_SECONDS}`,
    includeSpamTrash: false, maxResults: boundedInteger(input.maxResults, 100, 1, 100),
    pageToken, fields: "messages(id),nextPageToken,resultSizeEstimate",
  })), "Gmail result");
  if (result.messages !== undefined && !Array.isArray(result.messages)) throw new Error("Gmail returned an invalid message list");
  const listed = (result.messages as unknown[] | undefined) ?? [];
  if (!listed.length && result.messages === undefined && result.resultSizeEstimate !== 0 && !result.nextPageToken) {
    throw new Error("Gmail did not confirm an empty page");
  }
  const nextPageToken = optionalString(result.nextPageToken) ?? null;
  if (nextPageToken && nextPageToken === pageToken) throw new Error("Gmail repeated the same continuation token");
  const ids = [...new Set(listed.map((message) => requiredString(record(message)?.id, "Gmail message ID")))];
  const metadataHeaders = optionalBoolean(input.triageHeaders) ? ["From", "Subject", "Message-ID", "Date"] : [];
  const messages: Array<{ id: string; receivedAt: string }> = [];
  for (let index = 0; index < ids.length; index += 25) {
    const batch = await getGmailMetadataBatch(token, { messageIds: ids.slice(index, index + 25), metadataHeaders });
    for (const message of batch.messages) {
      if (!("internalDate" in message) || typeof message.internalDate !== "string" || !/^\d+$/.test(message.internalDate)) {
        throw new Error("Could not verify every Gmail receive time. Retry this page before completing coverage.");
      }
      const received = Number(message.internalDate);
      if (!Number.isSafeInteger(received) || !Number.isFinite(new Date(received).getTime())) throw new Error("Gmail returned an invalid receive time");
      if (received < start || received >= end) continue;
      const id = String(message.id);
      messages.push({
        id,
        receivedAt: new Date(received).toISOString(),
        ...(metadataHeaders.length && !known.has(id) ? gmailTriage(message.headers) : {}),
      });
    }
  }
  const remaining = messages.filter(message => !known.has(message.id));
  return { windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(),
    listedCount: listed.length, uniqueCount: ids.length, inWindowCount: messages.length,
    knownInWindowCount: messages.length - remaining.length, remainingCount: remaining.length,
    overlapCount: messages.filter(message => Date.parse(message.receivedAt) < coveredThrough).length,
    messages: remaining, nextPageToken };
}

async function getGmailPayload(token: string, messageId: string) {
  const result = await googleJson(token, gmailUrl(`users/me/messages/${encodeURIComponent(messageId)}`, {
    format: "full", fields: "id,threadId,internalDate,payload",
  }), {}, GMAIL_ATTACHMENT_RESPONSE_LIMIT_BYTES);
  return requiredObject(result, "Gmail message");
}

function gmailPartList(parts: GmailPart[], offset: number, limit: number) {
  const page = parts.slice(offset, offset + limit).map((p) => compact({
    partId: p.partId, mimeType: p.mimeType, filename: p.filename || undefined, size: p.size,
    disposition: p.disposition ?? undefined, contentId: p.contentId ?? undefined,
    charset: gmailCharset(p.contentType), downloadable: !/^multipart\//i.test(p.mimeType) && (p.attachmentId !== null || p.data !== null || p.size === 0),
  }));
  return { parts: page, total: parts.length, nextOffset: offset + page.length < parts.length ? offset + page.length : null };
}

function gmailCharset(contentType: string): string | undefined {
  return /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)?.slice(1).find(Boolean);
}

// Gmail can return normalized UTF-8 text with the original MIME charset and
// a character count. Accept that representation only when strict decoding
// reproduces the reported length. Files must still match their byte count.
function gmailCharsetForSize(bytes: Buffer, declared: number | null, part?: GmailPart): string | null {
  const charset = gmailCharset(part?.contentType ?? "") ?? "utf-8";
  if (declared === null || bytes.byteLength === declared) return charset;
  if (!part || bytes.byteLength < declared || !/^text\/(plain|html)$/i.test(part.mimeType)
      || part.filename || /^attachment\b/i.test(part.disposition ?? "")) return null;
  for (const candidate of new Set([charset, "utf-8"])) {
    try {
      const text = new TextDecoder(candidate, { fatal: true, ignoreBOM: true }).decode(bytes);
      if (text.length === declared) return candidate;
    } catch {
      // The normalized representation can be valid even when the MIME label is stale.
    }
  }
  return null;
}

async function gmailTextPage(token: string, messageId: string, part: GmailPart, offset: number, limit: number) {
  if (!/^text\//i.test(part.mimeType)) throw new Error("This MIME part is a file. Use gmail_get_attachment with its partId.");
  let data = part.data;
  if (part.attachmentId && !data) {
    const body = record(await googleJson(token, gmailAttachmentUrl(messageId, part.attachmentId), {}, GMAIL_ATTACHMENT_RESPONSE_LIMIT_BYTES));
    data = typeof body?.data === "string" ? body.data : null;
  }
  if (data === null && part.size !== 0) throw new Error("Gmail returned no text for this part");
  const bytes = decodeBase64Url(data ?? "");
  const charset = gmailCharsetForSize(bytes, part.size, part);
  if (!charset) throw new Error("Incomplete Gmail text part");
  let text: string;
  try { text = new TextDecoder(charset, { fatal: true }).decode(bytes); }
  catch { throw new Error("Cannot decode this text part with its declared charset. Read its original bytes with gmail_get_attachment."); }
  let start = Math.min(offset, text.length);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  let end = Math.min(start + limit, text.length);
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end++;
  return { partId: part.partId, mimeType: part.mimeType, charset, text: text.slice(start, end), offset: start,
    totalCharacters: text.length, nextOffset: end < text.length ? end : null };
}

async function readGmailMessage(token: string, input: Record<string, unknown>) {
  const messageId = requiredString(input.messageId, "messageId");
  const view = requiredEnum(input.view ?? "overview", ["overview", "parts", "text"], "view");
  const offset = boundedInteger(input.offset, 0, 0, 100_000_000);
  const limit = view === "parts" ? boundedInteger(input.limit, 25, 1, 50) : boundedInteger(input.limit, 3_000, 1, 8_000);
  const selectedHeaders = gmailHeaderSelection(input.metadataHeaders, true);
  const message = await getGmailPayload(token, messageId);
  if (message.id !== messageId || !record(message.payload)) throw new Error("Gmail returned no matching message payload");
  const parts = gmailParts(record(message.payload), true);
  if (view === "parts") return { id: messageId, ...gmailPartList(parts, offset, limit) };
  const part = input.partId !== undefined ? parts.find((p) => p.partId === input.partId)
    : ["text/plain", "text/html"].map((type) => parts.find((p) => p.mimeType.toLowerCase() === type && !p.filename && !/^attachment\b/i.test(p.disposition ?? ""))).find(Boolean);
  if (input.partId !== undefined && !part) throw new Error("Unknown Gmail MIME part ID");
  const body = part ? await gmailTextPage(token, messageId, part, offset, limit) : null;
  if (view === "text") return { id: messageId, body };
  return { ...gmailMessageSummary(message, selectedHeaders), inventory: gmailPartList(parts, 0, 25), body };
}

/**
 * Imports one attachment as a Berry file: the model gets its path, size and
 * SHA-256, never its bytes. The MIME part ID and the content hash identify
 * it, because Gmail can issue a new attachment ID on every read, so finding
 * the same attachment again reuses the file already stored.
 */
async function getGmailAttachment(token: string, input: Record<string, unknown>, context: ToolContext): Promise<unknown> {
  const messageId = requiredString(input.messageId, "messageId");
  const partId = typeof input.partId === "string" ? input.partId : undefined;
  const requestedAttachmentId = optionalString(input.attachmentId);
  if (partId === undefined && requestedAttachmentId === undefined) throw new Error("partId or attachmentId is required");
  // Outside a task there is no file storage; keep Gmail's own response.
  if (!context.artifactImporter && partId === undefined) return googleJson(token, gmailAttachmentUrl(messageId, requestedAttachmentId!));
  const message = await getGmailPayload(token, messageId);
  const parts = gmailParts(record(message.payload));
  let part = partId !== undefined ? parts.find((candidate) => candidate.partId === partId) : parts.find((candidate) => candidate.attachmentId === requestedAttachmentId);
  if (partId !== undefined && !part) throw new Error(`Gmail message ${messageId} has no MIME part ${partId}`);
  if (part?.mimeType.toLowerCase().startsWith("multipart/")) throw new Error(`MIME part ${part.partId} of Gmail message ${messageId} is a container, not an attachment`);
  const attachmentId = part ? part.attachmentId : requestedAttachmentId!;
  if (!context.artifactImporter) {
    if (!attachmentId) throw new Error("Gmail attachment storage is unavailable outside a task");
    return googleJson(token, gmailAttachmentUrl(messageId, attachmentId));
  }
  let encoded: string;
  const partSize = part?.size ?? null;
  let responseSize: number | null = null;
  if (attachmentId) {
    const response = await googleFetch(token, gmailAttachmentUrl(messageId, attachmentId), { signal: AbortSignal.timeout(GMAIL_ATTACHMENT_TIMEOUT_MS) });
    const text = await readBoundedText(
      response,
      response.ok ? GMAIL_ATTACHMENT_RESPONSE_LIMIT_BYTES : GOOGLE_ERROR_BODY_LIMIT_BYTES,
      response.ok ? "Gmail attachment exceeds Berry's 50 MB limit" : "Google API error response exceeds Berry's 1 MB limit",
    );
    if (!response.ok) throw googleError(response.status, text);
    let body: Record<string, unknown> | null;
    try { body = record(JSON.parse(text)); } catch { body = null; }
    if (typeof body?.data !== "string") throw new Error("Gmail returned no attachment data");
    encoded = body.data;
    responseSize = typeof body.size === "number" && Number.isSafeInteger(body.size) ? body.size : null;
  } else if (part?.data !== null && part?.data !== undefined) {
    encoded = part.data;
  } else if (part?.size === 0) {
    encoded = "";
  } else {
    throw new Error(`MIME part ${part?.partId ?? partId} of Gmail message ${messageId} is not an attachment`);
  }
  const bytes = decodeBase64Url(encoded);
  if (bytes.byteLength > GMAIL_ATTACHMENT_LIMIT_BYTES) throw new Error("Gmail attachment exceeds Berry's 50 MB limit");
  for (const declaredSize of [partSize, responseSize]) {
    if (!gmailCharsetForSize(bytes, declaredSize, part)) {
      throw new Error(`Gmail attachment data is incomplete: expected ${declaredSize} bytes, decoded ${bytes.byteLength}`);
    }
  }
  // An attachment ID from an earlier read may no longer appear in the message;
  // the decoded size then picks the attachment if exactly one matches.
  if (!part) {
    const matches = parts.filter((candidate) => (candidate.attachmentId || candidate.filename) && candidate.size === bytes.byteLength);
    if (matches.length !== 1) throw new Error(`Could not match attachment ${requestedAttachmentId} to a part of Gmail message ${messageId}. Read the message again and pass the attachment's partId.`);
    part = matches[0]!;
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const mediaType = part.mimeType.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
  const internalDate = Number(message.internalDate);
  const staged = await context.artifactImporter({
    source: "gmail",
    sourceFileId: `${messageId}/${part.partId || "root"}`,
    sourceRevision: sha256,
    sourceMimeType: mediaType,
    exportMimeType: null,
    saveToLibrary: optionalBoolean(input.saveToLibrary) ?? false,
    name: part.filename.trim() || `attachment-${part.partId || "root"}${MEDIA_TYPE_EXTENSIONS[mediaType] ?? ""}`,
    contentType: mediaType,
    declaredSize: bytes.byteLength,
    metadata: compact({
      messageId,
      threadId: optionalString(message.threadId),
      partId: part.partId,
      filename: part.filename || undefined,
      modifiedTime: Number.isFinite(internalDate) && internalDate > 0 ? new Date(internalDate).toISOString() : undefined,
    }),
    body: new ReadableStream<Uint8Array>({ start(controller) { if (bytes.byteLength) controller.enqueue(bytes); controller.close(); } }),
  });
  const limit = optionalInteger(input.textLimit);
  if (limit === undefined) return staged;
  const extraction = await gmailAttachmentText(Buffer.from(bytes), part.filename, mediaType, optionalInteger(input.textOffset) ?? 0, limit, readBoundedText);
  return { ...(record(staged) ?? { artifact: staged }), extraction };
}
function gmailAttachmentUrl(messageId: string, attachmentId: string): string { return gmailUrl(`users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`); }
function gmailParts(payload: Record<string, unknown> | null, requireComplete = false): GmailPart[] {
  const parts: GmailPart[] = [];
  const visit = (part: Record<string, unknown> | null, depth: number): void => {
    if (!part) return;
    if (depth > 32 || parts.length >= 1_000) {
      if (requireComplete) throw new Error("Gmail MIME inventory exceeds the compact viewer limit. Use gmail_get_message for the original.");
      return;
    }
    const headers = gmailHeaders(part);
    const header = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value;
    const body = record(part.body) ?? {};
    parts.push({
      partId: typeof part.partId === "string" ? part.partId : "",
      filename: typeof part.filename === "string" ? part.filename : "",
      mimeType: optionalString(part.mimeType) ?? "application/octet-stream",
      attachmentId: optionalString(body.attachmentId) ?? null,
      size: typeof body.size === "number" && Number.isSafeInteger(body.size) && body.size >= 0 ? body.size : null,
      data: typeof body.data === "string" ? body.data : null,
      contentType: header("content-type") ?? "", disposition: header("content-disposition") ?? null, contentId: header("content-id") ?? null,
    });
    if (Array.isArray(part.parts)) for (const child of part.parts) visit(record(child), depth + 1);
  };
  visit(payload, 0);
  return parts;
}
/** Strict base64url (the standard alphabet is accepted too): no whitespace, no impossible length. */
export function decodeBase64Url(value: string): Buffer {
  const unpadded = value.replace(/={1,2}$/, "");
  if (!/^[A-Za-z0-9_\-+/]*$/.test(unpadded) || unpadded.length % 4 === 1) throw new Error("Gmail returned attachment data that is not valid base64url");
  return Buffer.from(unpadded, "base64url");
}
const MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/zip": ".zip",
  "message/rfc822": ".eml",
  "text/calendar": ".ics",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/plain": ".txt",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
};

function calendarListEventsSchema(): Record<string, unknown> { return object({ calendarId: string("Calendar ID, normally primary."), query: string("Free-text query."), timeMin: string("RFC3339 lower bound."), timeMax: string("RFC3339 upper bound."), maxResults: integer("Maximum events.", 1, 2500), pageToken: string("Continuation token."), singleEvents: boolean("Expand recurring events."), orderBy: string("Ordering.", { enum: ["startTime", "updated"] }) }); }
function listCalendarEvents(token: string, input: Record<string, unknown>) { const singleEvents = optionalBoolean(input.singleEvents) ?? true; const orderBy = optionalString(input.orderBy) ?? (singleEvents ? "startTime" : "updated"); if (orderBy === "startTime" && !singleEvents) throw new Error("startTime ordering requires singleEvents=true"); return googleJson(token, calendarUrl(`calendars/${encodeURIComponent(optionalString(input.calendarId) ?? "primary")}/events`, { q: optionalString(input.query), timeMin: optionalString(input.timeMin), timeMax: optionalString(input.timeMax), maxResults: boundedInteger(input.maxResults, 100, 1, 2500), pageToken: optionalString(input.pageToken), singleEvents, orderBy })); }
function freeBusySchema(): Record<string, unknown> { return object({ timeMin: string("RFC3339 start."), timeMax: string("RFC3339 end."), timeZone: string("IANA time zone."), calendarIds: stringArray("Calendar IDs or attendee emails, maximum 50.", 50) }, ["timeMin", "timeMax", "calendarIds"]); }
function queryFreeBusy(token: string, input: Record<string, unknown>) { const ids = requiredStringArray(input.calendarIds, "calendarIds"); if (ids.length > 50) throw new Error("Free/busy supports at most 50 calendars per query"); return googleJson(token, calendarUrl("freeBusy"), { method: "POST", body: jsonBody(compact({ timeMin: requiredDate(input.timeMin, "timeMin").toISOString(), timeMax: requiredDate(input.timeMax, "timeMax").toISOString(), timeZone: optionalString(input.timeZone), groupExpansionMax: 100, calendarExpansionMax: 50, items: ids.map((id) => ({ id })) })) }); }
async function suggestCalendarTimes(token: string, input: Record<string, unknown>): Promise<unknown> {
  const response = await queryFreeBusy(token, input) as Record<string, unknown>;
  const calendars = record(response.calendars) ?? {};
  const groups = record(response.groups) ?? {};
  const requested = requiredStringArray(input.calendarIds, "calendarIds");
  const hasAvailability = (id: string) => {
    const calendar = record(calendars[id]);
    return Array.isArray(calendar?.busy) && !(Array.isArray(calendar.errors) && calendar.errors.length > 0);
  };
  // An incomplete calendar or group result leaves its availability unknown.
  const unavailableCalendarIds = requested.filter((id) => {
    const group = record(groups[id]);
    if (!group) return !hasAvailability(id);
    const members = optionalStringArray(group.calendars);
    return !members?.length || (Array.isArray(group.errors) && group.errors.length > 0) || !members.every(hasAvailability);
  });
  if (unavailableCalendarIds.length > 0) return { suggestions: [], unavailableCalendarIds, busySource: response };
  const busy = Object.values(calendars).flatMap((calendar) => {
    const slots = record(calendar)?.busy;
    return Array.isArray(slots) ? slots.flatMap((slot: unknown) => {
      const start = Date.parse(String(record(slot)?.start));
      const end = Date.parse(String(record(slot)?.end));
      return Number.isFinite(start) && Number.isFinite(end) ? [{ start, end }] : [];
    }) : [];
  }).sort((a, b) => a.start - b.start);
  const min = requiredDate(input.timeMin, "timeMin").getTime();
  const max = requiredDate(input.timeMax, "timeMax").getTime();
  const duration = boundedInteger(input.durationMinutes, 30, 5, 480) * 60_000;
  const step = boundedInteger(input.intervalMinutes, 15, 5, 120) * 60_000;
  const suggestions: Array<{ start: string; end: string }> = [];
  for (let start = min; start + duration <= max && suggestions.length < 20; start += step) {
    if (!busy.some((slot) => start < slot.end && start + duration > slot.start)) {
      suggestions.push({ start: new Date(start).toISOString(), end: new Date(start + duration).toISOString() });
    }
  }
  return { suggestions, busySource: response };
}
function calendarEventSchema(update: boolean): Record<string, unknown> { return object({ calendarId: string("Calendar ID, normally primary."), ...(update ? { eventId: string("Event ID.") } : { idempotencyKey: string("Stable idempotency key for retries.") }), summary: string("Event title."), description: string("Description."), location: string("Location."), start: string("RFC3339 date-time."), end: string("RFC3339 date-time."), timeZone: string("IANA time zone."), attendees: stringArray("Attendee emails.", 200), sendUpdates: string("Invitation email behavior.", { enum: ["all", "externalOnly", "none"] }), createMeet: boolean("Create Google Meet conference."), recurrence: stringArray("RFC5545 recurrence rules.", 20) }, [update ? "eventId" : "idempotencyKey", "summary", "start", "end"]); }
function eventResource(input: Record<string, unknown>): Record<string, unknown> { const start = requiredDate(input.start, "start"); const end = requiredDate(input.end, "end"); if (end <= start) throw new Error("Event end must be after start"); const meet = input.createMeet === true ? { createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } } } : undefined; return compact({ summary: requiredString(input.summary, "summary"), description: optionalString(input.description), location: optionalString(input.location), start: compact({ dateTime: start.toISOString(), timeZone: optionalString(input.timeZone) }), end: compact({ dateTime: end.toISOString(), timeZone: optionalString(input.timeZone) }), attendees: optionalStringArray(input.attendees)?.map((email) => ({ email })), recurrence: optionalStringArray(input.recurrence), conferenceData: meet }); }
async function createCalendarEvent(token: string, input: Record<string, unknown>) {
  const event = eventResource(input);
  const id = createHash("sha256").update(requiredString(input.idempotencyKey, "idempotencyKey")).digest("hex");
  const url = calendarUrl(`calendars/${encodeURIComponent(optionalString(input.calendarId) ?? "primary")}/events`, {
    sendUpdates: optionalString(input.sendUpdates) ?? "none",
    conferenceDataVersion: input.createMeet === true ? 1 : undefined,
  });
  try {
    return await googleJson(token, url, { method: "POST", body: jsonBody({ id, ...event }) });
  } catch (error) {
    // A 400 from this single insert request confirms that Calendar rejected the event.
    if (error instanceof GoogleApiError && error.status === 400) {
      throw new GoogleCalendarInsertRejected(error.message, { cause: error });
    }
    throw error;
  }
}
async function updateCalendarEvent(token: string, input: Record<string, unknown>): Promise<unknown> { const calendarId = optionalString(input.calendarId) ?? "primary"; const eventId = requiredString(input.eventId, "eventId"); const current = await googleJson(token, calendarUrl(`calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`)) as Record<string, unknown>; if (current.recurringEventId && optionalStringArray(input.recurrence)?.length) throw new Error("Changing recurrence on one occurrence is not supported"); const updated = { ...current, ...eventResource(input), id: current.id, etag: current.etag }; return googleJson(token, calendarUrl(`calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { sendUpdates: optionalString(input.sendUpdates) ?? "none", conferenceDataVersion: input.createMeet === true || current.conferenceData ? 1 : undefined }), { method: "PUT", ...(typeof current.etag === "string" ? { headers: { "if-match": current.etag } } : {}), body: jsonBody(updated) }); }
async function respondToEvent(token: string, input: Record<string, unknown>, context: ToolContext): Promise<unknown> { const calendarId = optionalString(input.calendarId) ?? "primary"; const eventId = requiredString(input.eventId, "eventId"); const event = await googleJson(token, calendarUrl(`calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`)) as Record<string, unknown>; const attendees = Array.isArray(event.attendees) ? event.attendees.map((value) => ({ ...requiredObject(value, "attendee") })) : []; const attendee = attendees.find((value) => value.self === true || (context.accountEmail && value.email === context.accountEmail)); if (!attendee) throw new Error("The connected account is not an attendee on this event"); attendee.responseStatus = requiredEnum(input.responseStatus, ["accepted", "declined", "tentative"], "responseStatus"); return googleJson(token, calendarUrl(`calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { sendUpdates: optionalString(input.sendUpdates) ?? "none" }), { method: "PUT", ...(typeof event.etag === "string" ? { headers: { "if-match": event.etag } } : {}), body: jsonBody({ ...event, attendees }) }); }

function defaultExportMime(mimeType: string): string {
  if (mimeType === "application/vnd.google-apps.document") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (mimeType === "application/vnd.google-apps.spreadsheet") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (mimeType === "application/vnd.google-apps.presentation") return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  return "application/pdf";
}
function optionalContentLength(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}
function driveSourceRevision(metadata: Record<string, unknown>): string {
  return optionalString(metadata.headRevisionId)
    ?? optionalString(metadata.version)
    ?? optionalString(metadata.sha256Checksum)
    ?? optionalString(metadata.md5Checksum)
    ?? optionalString(metadata.modifiedTime)
    ?? requiredString(metadata.id, "id");
}
function driveArtifactName(name: string, mediaType: string, exported: boolean): string {
  if (!exported) return name;
  const extension = mediaType === "application/pdf" ? ".pdf"
    : mediaType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ? ".docx"
      : mediaType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ? ".xlsx"
        : mediaType === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ? ".pptx"
          : mediaType === "text/csv" ? ".csv"
            : mediaType.startsWith("text/") ? ".txt"
              : "";
  if (!extension || name.toLowerCase().endsWith(extension)) return name;
  return `${name}${extension}`;
}
function escapeDriveQuery(value: string): string { return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'"); }
function jsonBody(value: unknown): string { return JSON.stringify(value); }
function compact<T extends Record<string, unknown>>(value: T): T { return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T; }
function record(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function requiredObject(value: unknown, name: string): Record<string, unknown> { const result = record(value); if (!result) throw new Error(`${name} is required`); return result; }
function requiredArray(value: unknown, name: string): unknown[] { if (!Array.isArray(value)) throw new Error(`${name} is required`); return value; }
function requiredString(value: unknown, name: string): string { if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`); return value.trim(); }
function stringValue(value: unknown): string { return typeof value === "string" ? value : ""; }
function optionalString(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function requiredStringArray(value: unknown, name: string): string[] { const values = optionalStringArray(value); if (!values?.length) throw new Error(`${name} is required`); return values; }
function optionalStringArray(value: unknown): string[] | undefined { return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim()) ? value.map((item) => item.trim()) : undefined; }
function requiredBoolean(value: unknown, name: string): boolean { if (typeof value !== "boolean") throw new Error(`${name} is required`); return value; }
function optionalBoolean(value: unknown): boolean | undefined { return typeof value === "boolean" ? value : undefined; }
function optionalInteger(value: unknown): number | undefined { return typeof value === "number" && Number.isInteger(value) ? value : undefined; }
function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number { const result = optionalInteger(value) ?? fallback; if (result < minimum || result > maximum) throw new Error(`Integer must be between ${minimum} and ${maximum}`); return result; }
function requiredEnum<const T extends readonly string[]>(value: unknown, values: T, name: string): T[number] { if (typeof value !== "string" || !values.includes(value)) throw new Error(`${name} must be one of ${values.join(", ")}`); return value as T[number]; }
function requiredDate(value: unknown, name: string): Date { const date = new Date(requiredString(value, name)); if (!Number.isFinite(date.getTime())) throw new Error(`${name} must be an RFC3339 date-time`); return date; }
function safeHeader(value: string): string { return value.replace(/[\r\n]+/g, " ").trim(); }
function safeHeaderList(values: string[]): string { return values.map(safeHeader).join(", "); }
function googleObjectId(prefix: string): string { return `${prefix}_${randomUUID().replace(/-/g, "")}`.slice(0, 50); }
function hexColor(value: string): Record<string, number> { const match = /^#?([0-9a-f]{6})$/i.exec(value); if (!match) throw new Error("backgroundColorHex must be six hexadecimal digits"); const hex = match[1]!; return { red: parseInt(hex.slice(0, 2), 16) / 255, green: parseInt(hex.slice(2, 4), 16) / 255, blue: parseInt(hex.slice(4, 6), 16) / 255 }; }
