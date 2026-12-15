import { describe, expect, it, vi } from "vitest";
import { idleMailboxSince } from "./scheduled-mail-activity.ts";

function scenario() {
  const email = "secondary@example.test";
  const checkpoint = {
    activity: { mailboxAddress: email, hasPendingWork: false },
    completedThrough: "2026-12-15T03:00:00Z", mailboxId: "a", version: 6, activeScanId: null,
  };
  const timing = { deliveryDelaySeconds: 3600, through: "2026-12-15T05:00:00Z" };
  const message = (id: string) => ({
    id, internalDate: String(Date.parse("2026-12-15T04:10:00Z")), headers: [
      { name: "From", value: "bidder@example.test" }, { name: "Subject", value: "Fee invitation" },
      { name: "Date", value: "Tue, 15 Dec 2026 04:08:00 +0000" }, { name: "Message-ID", value: "<" + id + "@example.test>" },
    ],
  });
  const page = { messages: [{ id: "one" }, { id: "two" }], resultSizeEstimate: 2 };
  const search = vi.fn().mockResolvedValue(page);
  const headers = vi.fn().mockImplementation(async (ids: string[]) => ({ messages: ids.map(message) }));
  const confirm = vi.fn().mockImplementation(async (id: string) => ({
    ...checkpoint, activity: { ...checkpoint.activity, deliveryCheck: { requestId: id, handled: [true, true] } },
  }));
  const onHandled = vi.fn();
  const run = () => idleMailboxSince(checkpoint, email, search, timing, Date.parse("2026-12-15T06:00:00Z"),
    { tenantId: "tenant", groupId: "group", headers, confirm, onHandled });
  return { checkpoint, timing, page, message, search, headers, confirm, run, onHandled };
}

describe("no-model check on delayed Gmail schedules", () => {
  it("keeps exact bounds for a primary when Gmail search indexes a message in a neighboring minute", async () => {
    const { run, timing, message, headers, search, confirm, checkpoint } = scenario();
    timing.deliveryDelaySeconds = 0;
    const end = Date.parse(timing.through);
    const from = Date.parse(checkpoint.completedThrough);
    headers.mockResolvedValueOnce({ messages: [
      { ...message("one"), internalDate: String(from - 35_000) },
      { ...message("two"), internalDate: String(end) },
    ] });
    expect(await run()).toBe(true);
    expect(search.mock.calls[0]?.[0].query).toContain(`after:${from / 1000 - 120} before:${end / 1000 + 120}`);
    headers.mockResolvedValueOnce({ messages: [
      { ...message("one"), internalDate: String(end - 35_000) },
      { ...message("two"), internalDate: String(end + 10_000) },
    ] });
    expect(await run()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("skips a complete batch of shared copies using only opaque keys and a fresh receipt", async () => {
    const { run, search, headers, confirm } = scenario();
    expect(await run()).toBe(true);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ maxResults: 250, includeSpamTrash: false }));
    expect(headers).toHaveBeenCalledWith(["one", "two"]);
    expect(confirm.mock.calls[0]?.[1]).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/), expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(JSON.stringify(confirm.mock.calls)).not.toContain("example.test");
  });

  it("passes only verified local matches on a mixed page and rejects short receipts", async () => {
    const { run, confirm, checkpoint, onHandled } = scenario();
    const proof = (handled: boolean[]) => confirm.mockImplementation(async (requestId: string) => ({
      ...checkpoint, activity: { ...checkpoint.activity, deliveryCheck: { requestId, handled } },
    }));
    proof([true]);
    expect(await run()).toBe(false);
    expect(onHandled).not.toHaveBeenCalled();
    proof([true, false]);
    expect(await run()).toBe(false);
    expect(onHandled).toHaveBeenCalledWith([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(onHandled.mock.calls[0]?.[0][0]).not.toBe(confirm.mock.calls[1]?.[1][0]);
  });

  it("checks complete large pages in bounded batches and keeps unknown mail for the model", async () => {
    const { run, confirm, headers, search, checkpoint, onHandled } = scenario();
    const messages = Array.from({ length: 122 }, (_, i) => ({ id: "gmail-" + i }));
    search.mockResolvedValue({ messages, resultSizeEstimate: messages.length });
    confirm.mockImplementation(async (requestId: string, keys: string[]) => ({
      ...checkpoint, activity: { ...checkpoint.activity, deliveryCheck: { requestId, handled: keys.map((_, i) => i > 0) } },
    }));
    expect(await run()).toBe(false);
    expect(headers.mock.calls.map(([ids]) => ids.length)).toEqual([25, 25, 25, 25, 22]);
    expect(confirm.mock.calls.map(([, keys]) => keys.length)).toEqual([50, 50, 22]);
    expect(onHandled.mock.calls[0]?.[0]).toHaveLength(119);
  });

  it("skips empty results without header reads or extra Connect requests", async () => {
    const { run, search, headers, confirm } = scenario();
    search.mockResolvedValue({ resultSizeEstimate: 0 });
    expect(await run()).toBe(true);
    expect(headers).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("preserves an empty initial checkpoint and pending work for the normal scanner", async () => {
    const { run, search, checkpoint } = scenario();
    checkpoint.activity.hasPendingWork = true;
    expect(await run()).toBe(false);
    checkpoint.activity.hasPendingWork = false;
    checkpoint.completedThrough = "";
    expect(await run()).toBe(false);
    expect(search).not.toHaveBeenCalled();
  });

  it("does not suppress a primary scanner or a paginated or inconsistent result", async () => {
    const { run, search, page, timing, headers } = scenario();
    timing.deliveryDelaySeconds = 0;
    expect(await run()).toBe(false);
    expect(headers).toHaveBeenCalledExactlyOnceWith(["one", "two"]);
    headers.mockClear();
    timing.deliveryDelaySeconds = 3600;
    for (const value of [{ ...page, nextPageToken: "more" }, { ...page, resultSizeEstimate: 3 },
      { ...page, messages: [{ id: "one" }, { id: "one" }] }]) {
      search.mockResolvedValue(value);
      expect(await run()).toBe(false);
    }
    expect(headers).not.toHaveBeenCalled();
  });

  it("requires every ID and every matching header, including Message-ID", async () => {
    const { run, message, headers, confirm } = scenario();
    for (const messages of [[message("one")], [message("one"), message("wrong")],
      [message("one"), { ...message("two"), headers: message("two").headers.slice(0, 3) }],
      [message("one"), { ...message("one"), id: "two" }]]) {
      headers.mockResolvedValue({ messages });
      expect(await run()).toBe(false);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("runs the scanner if a delivery is unknown, Connect changed, new work arrived or the receipt was replayed", async () => {
    const { run, checkpoint, confirm } = scenario();
    confirm.mockResolvedValue(checkpoint);
    expect(await run()).toBe(false);
    for (const changes of [{ version: 7 }, { mailboxId: "other" }, { activeScanId: "busy" },
      { activity: { ...checkpoint.activity, hasPendingWork: true } },
      { activity: { ...checkpoint.activity, deliveryCheck: { requestId: "7ad3c7d2-71fb-4597-a683-e1e799a1a557", handled: [true, true] } } }]) {
      confirm.mockImplementation(async (id: string) => ({ ...checkpoint, ...changes,
        activity: { ...checkpoint.activity, deliveryCheck: { requestId: id, handled: [true, true] }, ...changes.activity } }));
      expect(await run()).toBe(false);
    }
  });
});
