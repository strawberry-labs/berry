import { randomUUID } from "node:crypto";
import { localGmailCopyKey, scopedGmailDeliveryKey } from "@berry/local-agent/mcp";
import { z } from "zod";
import { GMAIL_SEARCH_MARGIN_SECONDS, gmailTriage } from "./google-tools.ts";

export class ScheduledConnectionRequired extends Error {}

const checkpointSchema = z.object({
  completedThrough: z.string().datetime({ offset: true }),
  activity: z.object({
    mailboxAddress: z.string().email(), hasPendingWork: z.boolean(),
    deliveryCheck: z.object({ requestId: z.string().uuid(), handled: z.array(z.boolean()).max(50) }).optional(),
  }),
});
const stableCheckpoint = checkpointSchema.extend({
  mailboxId: z.string().min(1), version: z.number().int().nonnegative(), activeScanId: z.null(),
});
const pageSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).optional(),
  nextPageToken: z.string().optional(), resultSizeEstimate: z.number().int().nonnegative().optional(),
});
const headersSchema = z.object({
  messages: z.array(z.object({
    id: z.string().min(1), internalDate: z.string().regex(/^\d+$/),
    headers: z.array(z.object({ name: z.string(), value: z.string() })),
  })),
});

type SharedDeliveryCheck = {
  tenantId: string;
  groupId: string;
  headers: (ids: string[]) => Promise<unknown>;
  onHandled?: (keys: string[]) => void;
  confirm: (requestId: string, keys: string[]) => Promise<unknown>;
};

// A delayed scanner can skip the model only for a complete, small result
// set. Verify the very same mailbox checkpoint again after reading Gmail.
// This read-only optimization never writes an exclusion or moves coverage.
async function allHandled(checkpoint: unknown, ids: string[], since: number, end: number, check: SharedDeliveryCheck, delayed: boolean) {
  const initial = stableCheckpoint.safeParse(checkpoint);
  if (!initial.success || !ids.length || ids.length > 250 || new Set(ids).size !== ids.length) return false;
  const keys = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 25) {
    const batch = ids.slice(i, i + 25);
    const metadata = headersSchema.safeParse(await check.headers(batch));
    if (!metadata.success || metadata.data.messages.length !== batch.length) return false;
    const expected = new Set(batch);
    for (const message of metadata.data.messages) {
      if (!expected.delete(message.id)) return false;
      const time = Number(message.internalDate);
      if (!Number.isSafeInteger(time) || !Number.isFinite(new Date(time).getTime())) return false;
      if (time < since || time >= end) continue;
      if (!delayed) return false; // An in-window message always wakes the primary.
      const { deliveryHash } = gmailTriage(message.headers);
      if (typeof deliveryHash !== "string") return false;
      const key = scopedGmailDeliveryKey(check.tenantId, check.groupId, deliveryHash);
      if (keys.has(key)) return false;
      keys.set(key, localGmailCopyKey(key, message.id, time));
    }
  }
  const deliveries = [...keys.keys()];
  const handled: string[] = [];
  for (let index = 0; index < deliveries.length; index += 50) {
    const batch = deliveries.slice(index, index + 50);
    const requestId = randomUUID();
    const verified = stableCheckpoint.safeParse(await check.confirm(requestId, batch));
    if (!verified.success) return false;
    const receipt = verified.data;
    const proof = receipt.activity.deliveryCheck;
    if (receipt.activity.hasPendingWork || receipt.mailboxId !== initial.data.mailboxId
      || receipt.version !== initial.data.version || receipt.completedThrough !== initial.data.completedThrough
      || receipt.activity.mailboxAddress !== initial.data.activity.mailboxAddress) return false;
    // A missing proof is never a match. A stale or partial response cannot
    // justify suppressing any messages.
    if (!proof) continue;
    if (proof.requestId !== requestId || proof.handled.length !== batch.length) return false;
    batch.forEach((key, i) => { if (proof.handled[i]) handled.push(keys.get(key)!); });
  }
  if (handled.length === deliveries.length) return true;
  if (handled.length) check.onHandled?.(handled);
  return false;
}

export async function idleMailboxSince(checkpoint: unknown, accountEmail: string | null,
  search: (args: Record<string, unknown>) => Promise<unknown>, timing: { overlapSeconds?: number; deliveryDelaySeconds?: number; through?: string } = {}, now = Date.now(), check?: SharedDeliveryCheck): Promise<boolean> {
  const parsed = checkpointSchema.safeParse(checkpoint);
  if (!parsed.success || !accountEmail) return false;
  const { activity, completedThrough } = parsed.data;
  const since = Date.parse(completedThrough);
  if (activity.hasPendingWork || !Number.isFinite(since) || since > now
      || activity.mailboxAddress.toLowerCase() !== accountEmail.toLowerCase()) return false;
  // Match the Gmail tool's discovery margin. Only verified receive times can dismiss edge hits.
  const overlap = timing.overlapSeconds ?? 0, delay = timing.deliveryDelaySeconds ?? 0;
  if (![overlap, delay].every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 86400)) return false;
  // A delayed or retried dispatch already has an effective end. Do not subtract its lag twice.
  const end = timing.through ? Date.parse(timing.through) : now - delay * 1000;
  if (!Number.isFinite(end) || end > now) return false;
  if (end <= since) return true;
  const upper = timing.through || delay ? ` before:${Math.ceil(end / 1000) + GMAIL_SEARCH_MARGIN_SECONDS}` : "";
  const verifyEdges = check && timing.through && !overlap;
  const page = pageSchema.safeParse(await search({ query: `after:${Math.max(0, Math.floor(since / 1_000) - overlap - GMAIL_SEARCH_MARGIN_SECONDS)}${upper} -in:spam -in:trash`,
    maxResults: verifyEdges ? (delay ? 250 : 25) : 1, includeSpamTrash: false }));
  if (!page.success || page.data.nextPageToken) return false;
  const ids = page.data.messages?.map(message => message.id);
  if (!ids?.length) return page.data.resultSizeEstimate === 0 || (ids !== undefined && page.data.resultSizeEstimate === undefined);
  if (!verifyEdges || !check || (page.data.resultSizeEstimate ?? ids.length) !== ids.length) return false;
  return allHandled(checkpoint, ids, since, end, check, delay > 0);
}
