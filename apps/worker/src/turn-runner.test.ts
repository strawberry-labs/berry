import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DURABLE_BASE_BUILT_IN_TOOLS,
  resolveContextBudget,
  latestAssistantStreamDraft,
  type AgentStreamEvent,
  type JsonValue,
  type TurnRunState,
} from "@berry/shared";
import {
  OpenAIChatCompletionsClient,
  RouterClientError,
  type ChatCompletionChunk,
  type ChatCompletionOptions,
} from "@berry/router-client";
import {
  DurableTurnRunner,
  DurableTurnRetryableError,
  DurableToolExecutionError,
  DURABLE_IMAGE_TOOL_SELECTION_PROMPT,
  DURABLE_REWRITING_PROMPT,
  DURABLE_TOOL_DEFINITIONS,
  RouterDurableTurnModel,
  SnapshotProviderDurableTurnModel,
  SqlDurableTurnRepository,
  createDurableTurnModel,
  durableImageToolSelectionPrompt,
  journalSafeToolResult,
  durableBuiltInToolDefinitions,
  durableToolManifestMetrics,
  queuedFollowUpRuntimeRequest,
  budgetUsageAfterSequence,
  DurableToolTimeoutError,
  modelMessages,
  pendingContextEntries,
  stepTimingFields,
  settleToolPool,
  usageCostMicros,
  type BudgetReservationDecision,
  type DurableTurnModel,
  type DurableTurnMutation,
  type DurableTurnRepository,
  type DurableTurnRetryDiagnostics,
  type DurableTurnSnapshot,
  type DurableTurnStep,
  type DurableTurnToolExecutor,
  type TurnModelToolIntent,
  type TurnToolResult,
} from "./turn-runner.js";
import type { SqlExecutor } from "./sql-repositories.js";
import { SandboxContinuityManager, exposedSandboxImages } from "./sandbox-continuity.js";
import { McpConnectionError, McpToolError, McpToolSource, mcpServerSpecsFromJson } from "@berry/local-agent/mcp";
import { modelImageWithheld } from "./model-image.js";
import { ToolArgumentError } from "./tool-arguments.js";
import { TOOL_FAILURE_OUTCOME_VERSION } from "./tool-failures.js";
import { DurableMcpToolExecutor, durableMcpToolPolicy } from "./mcp-tools.js";
import { DurablePersonalMemoryToolExecutor } from "./memory/tools.js";
import { ActiveTurnCancellationRegistry } from "./turn-cancellation.js";
import type { ProviderCreditAlert, ProviderCreditAlertSink } from "./provider-credits.js";

const tenantId = "00000000-0000-7000-8000-000000000001";
const runId = "00000000-0000-7000-8000-000000000002";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("durable turn runner", () => {
  it("prices Gemini 3.7 Flash usage in micro-dollars from per-million rates", () => {
    expect(usageCostMicros({
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: 200,
    }, {
      input: 0.75,
      output: 3.75,
      cacheRead: 0.075,
    })).toBe(990n);
  });

  it("measures the serialized tool manifest before model calls", () => {
    const metrics = durableToolManifestMetrics([
      {
        type: "function",
        function: { name: "read", description: "Read a file", parameters: { type: "object" } },
      },
    ]);

    expect(metrics.toolCount).toBe(1);
    expect(metrics.serializedBytes).toBe(Buffer.byteLength(JSON.stringify([{
      type: "function",
      function: { name: "read", description: "Read a file", parameters: { type: "object" } },
    }]), "utf8"));
    expect(metrics.approximateTokens).toBe(Math.ceil(metrics.serializedBytes / 4));
  });

  it("routes connected-service requests through deferred discovery and keeps path domains explicit", () => {
    const prompt = modelMessages(providerSnapshot("openai-responses"));

    expect(prompt.stableSystemPrompt).toContain("Google Drive");
    expect(prompt.stableSystemPrompt).toContain("tool_search");
    expect(prompt.stableSystemPrompt).toContain("remote file id");
    expect(prompt.stableSystemPrompt).toContain("outputs directory");
  });

  it("includes faithful rewriting instructions in the actual provider system prompt", () => {
    const prompt = modelMessages(providerSnapshot("openai-responses"));
    expect(prompt.stableSystemPrompt).toContain(DURABLE_REWRITING_PROMPT);
    expect(prompt.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n"))
      .toContain(DURABLE_REWRITING_PROMPT);
  });

  it("never replays a failed run's platform error as an assistant answer", () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    const providerError = "The model provider rejected this request (HTTP 400). Check the model configuration.";
    const entry = (id: string, message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      entryId: id, parentEntryId: current.entries.at(-1)?.entryId ?? null, entryType: "message", sequence: current.entries.length + 1,
      payload: { type: "message", id, parentId: current.entries.at(-1)?.entryId ?? null, ...extra, message },
    });
    current.entries.push(
      // Pre-fix API projection of a failed message: the error stored as text.
      entry("failed-legacy", { role: "assistant", content: [{ type: "text", text: providerError }], stopReason: "error" }, { projectionSource: "messages" }),
      // Fixed projection keeps the diagnostic typed.
      entry("failed-typed", { role: "assistant", content: [{ type: "error", text: providerError }], stopReason: "error" }, { projectionSource: "messages" }),
      // Genuine partial output journaled by the worker itself is still context.
      entry("partial", { role: "assistant", content: [{ type: "text", text: "Partial draft: the fee is AED 450" }], stopReason: "failed" }),
      // A user may legitimately quote the error; user text is never filtered.
      entry("quote", { role: "user", content: `Rewrite this error for my team: ${providerError}` }),
    );

    const history = modelMessages(current).messages;
    const assistantText = history.filter((message) => message.role === "assistant").map((message) => JSON.stringify(message.content)).join("\n");
    expect(assistantText).not.toContain("HTTP 400");
    expect(assistantText).toContain("Partial draft: the fee is AED 450");
    expect(history.some((message) => message.role === "user" && String(message.content).includes("Rewrite this error for my team"))).toBe(true);
    expect(history.filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  describe("prompt layout for provider prefix caching", () => {
    const turn = (grounding: Record<string, unknown>, builtInTools: string[], history: Array<Record<string, unknown>>) => {
      const current = providerSnapshot("openai-responses");
      current.runtimeRequest = { ...current.runtimeRequest, builtInTools };
      current.groundingContext = grounding;
      current.entries = history.map((message, index) => ({
        entryId: `entry-${index}`, parentEntryId: index ? `entry-${index - 1}` : null, entryType: "message", sequence: index + 1,
        payload: { type: "message", id: `entry-${index}`, message },
      }));
      current.requestMessageId = `entry-${lastIndex(history, (message) => message.role === "user")}`;
      return current;
    };
    const lastIndex = <T,>(items: readonly T[], match: (item: T) => boolean) => {
      for (let index = items.length - 1; index >= 0; index -= 1) if (match(items[index]!)) return index;
      return -1;
    };
    const firstTurn = [{ role: "user", content: "Summarise section 4." }];
    const firstAnswer = [
      ...firstTurn,
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "spec.pdf" } }], stopReason: "toolUse" },
      { role: "toolResult", toolCallId: "call-1", toolName: "read", content: "Section 4: fire pumps" },
      { role: "assistant", content: [{ type: "text", text: "Section 4 covers fire pumps." }], stopReason: "stop" },
    ];

    const journal = (current: MutableSnapshot, entries: Array<{ entryId: string; entryType: string; payload: unknown }>) => {
      for (const entry of entries) {
        current.entries.push({
          entryId: entry.entryId,
          parentEntryId: current.entries.at(-1)?.entryId ?? null,
          entryType: entry.entryType,
          sequence: current.entries.length + 1,
          payload: entry.payload,
        });
      }
    };
    const pushMessage = (current: MutableSnapshot, id: string, message: Record<string, unknown>) => {
      current.entries.push({
        entryId: id, parentEntryId: current.entries.at(-1)?.entryId ?? null, entryType: "message", sequence: current.entries.length + 1,
        payload: { type: "message", id, message },
      });
    };

    it("appends changed and retired skill catalogues without rewriting the system or earlier history", async () => {
      const current = turn({}, ["read", "activate_skill"], firstTurn);
      const skill = { name: "pdf", description: "Read PDFs", content: "Exact rules", filePath: "/skills/pdf/SKILL.md", resources: [], disableModelInvocation: false };
      current.runtimeRequest.extraSkills = [skill];
      journal(current, await pendingContextEntries(current));
      const before = modelMessages(current).messages;
      expect(String(before[0]!.content)).not.toContain("Read PDFs");
      current.runtimeRequest.extraSkills = [{ ...skill, description: "Updated PDF description " + "x".repeat(1_500) }];
      journal(current, await pendingContextEntries(current));
      const after = modelMessages(current).messages;
      expect(after.slice(0, before.length)).toEqual(before);
      expect(String(after.at(-1)?.content)).toContain("Updated PDF description");
      expect(String(after.at(-1)?.content)).not.toContain("x".repeat(501));
      expect(await pendingContextEntries(current)).toEqual([]);
      current.runtimeRequest.extraSkills = [];
      journal(current, await pendingContextEntries(current));
      expect(modelMessages(current).messages.slice(0, after.length)).toEqual(after);
      expect(String(modelMessages(current).messages.at(-1)?.content)).toContain("No installed skills are available");
    });

    it("restores exact activated skill instructions and staged paths after compaction only once", async () => {
      const current = turn({}, ["read", "activate_skill"], firstTurn);
      current.runtimeRequest.extraSkills = [{ name: "pdf", description: "PDFs", content: "Current catalogue version", filePath: "/skills/pdf/SKILL.md", resources: [], disableModelInvocation: false }];
      const exact = '<skill_content name="pdf">\nValidate every page.\nSkill directory: /workspace/runtime-skills/revision-1/pdf\n</skill_content>';
      pushMessage(current, "activated", { role: "toolResult", toolName: "activate_skill", content: exact, isError: false });
      pushMessage(current, "covered", { role: "assistant", content: "Done the first stage." });
      pushMessage(current, "new-request", { role: "user", content: "Continue." });
      current.checkpointCoveredEntryId = "covered";
      current.requestMessageId = "new-request";
      journal(current, await pendingContextEntries(current));
      expect(JSON.stringify(modelMessages(current).messages)).toContain("Validate every page.");
      expect(JSON.stringify(modelMessages(current).messages)).toContain("/workspace/runtime-skills/revision-1/pdf");
      expect(await pendingContextEntries(current)).toEqual([]);
      expect(String(modelMessages(current).messages[0]?.content)).not.toContain("Validate every page.");
    });

    it("keeps a newer retained skill activation instead of restoring the covered version", async () => {
      const current = turn({}, ["read", "activate_skill"], firstTurn);
      current.runtimeRequest.extraSkills = [{ name: "pdf", description: "PDFs", content: "Current rules", filePath: "/skills/pdf/SKILL.md", resources: [], disableModelInvocation: false }];
      pushMessage(current, "old-activation", { role: "toolResult", toolName: "activate_skill", content: '<skill_content name="pdf">Obsolete rules</skill_content>' });
      pushMessage(current, "covered", { role: "assistant", content: "First stage done." });
      pushMessage(current, "new-request", { role: "user", content: "Continue." });
      pushMessage(current, "new-call", { role: "assistant", content: [{ type: "toolCall", id: "new-skill-call", name: "activate_skill", arguments: { name: "pdf" } }], stopReason: "toolUse" });
      pushMessage(current, "new-activation", { role: "toolResult", toolCallId: "new-skill-call", toolName: "activate_skill", content: '<skill_content name="pdf">Current rules</skill_content>' });
      current.checkpointCoveredEntryId = "covered";
      current.requestMessageId = "new-request";
      journal(current, await pendingContextEntries(current));
      const projected = modelMessages(current).messages;
      expect(JSON.stringify(projected)).toContain("Current rules");
      expect(JSON.stringify(modelMessages(current).messages)).not.toContain("Obsolete rules");
    });

    it("journals each run's turn context once so the whole earlier run stays a prefix of the next turn (H-032)", async () => {
      const current = turn({ memory: "project uses NFPA 20" }, ["read"], firstTurn);
      const first = await pendingContextEntries(current);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ entryType: "context", payload: { runId: current.id, scope: "turn" } });
      journal(current, first);
      // Written once: the next call of the run adds nothing and splices no copy.
      expect(await pendingContextEntries(current)).toEqual([]);
      const call1 = modelMessages(current).messages;
      expect(call1.filter((message) => String(message.content).startsWith("<berry_turn_context>"))).toHaveLength(1);
      expect(String(call1[2]?.content)).toContain("project uses NFPA 20");

      pushMessage(current, "assistant-1", { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "spec.pdf" } }], stopReason: "toolUse" });
      pushMessage(current, "result-1", { role: "toolResult", toolCallId: "call-1", toolName: "read", content: "Section 4: fire pumps" });
      const call2 = modelMessages(current).messages;
      expect(call2.slice(0, call1.length)).toEqual(call1);
      pushMessage(current, "answer-1", { role: "assistant", content: [{ type: "text", text: "Section 4 covers fire pumps." }], stopReason: "stop" });

      // The next turn: a new run, new grounding, a new request.
      const next = turn({ memory: "pumps were replaced in 2025" }, ["read"], []);
      next.id = "00000000-0000-7000-8000-0000000000f2";
      next.entries = [...current.entries];
      pushMessage(next, "request-2", { role: "user", content: "Now check section 5." });
      next.requestMessageId = "request-2";
      journal(next, await pendingContextEntries(next));
      const turn2 = modelMessages(next).messages;
      // Everything the provider saw in the earlier run is reused byte for byte.
      expect(turn2.slice(0, call2.length)).toEqual(call2);
      expect(String(turn2.at(-1)?.content)).toContain("pumps were replaced in 2025");
    });

    it("does not repeat grounding that an earlier turn already gave (H-032)", async () => {
      const memory = (id: string, content: string) => ({ memoryId: id, content, label: "fact", explicit: false, confidence: 0.7, sourceTaskId: null, sourceMessageId: null });
      const fact = (id: string, content: string) => ({ sourceId: `source-${id}`, chunkId: id, content, citationLabel: `Doc ${id}` });
      const grounding = (facts: ReturnType<typeof fact>[]) => ({
        personalMemory: [memory("m1", "Prefers metric units")],
        projectFacts: facts,
        citations: facts.map((item) => ({ sourceId: item.sourceId, chunkId: item.chunkId, label: item.citationLabel, href: null })),
        retrieval: { snapshotId: null, queryHash: "q", tokenBudget: 5000, tokensSelected: 100, degradedReason: "none" },
      });
      const current = turn(grounding([fact("c1", "Pump room is level B2")]), ["read"], firstTurn);
      journal(current, await pendingContextEntries(current));
      pushMessage(current, "answer-1", { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" });

      const next = turn(grounding([fact("c1", "Pump room is level B2"), fact("c2", "Sprinklers are wet-pipe")]), ["read"], []);
      next.id = "00000000-0000-7000-8000-0000000000f3";
      next.entries = [...current.entries];
      pushMessage(next, "request-2", { role: "user", content: "And the sprinklers?" });
      next.requestMessageId = "request-2";
      const [context] = await pendingContextEntries(next);
      const text = String((context?.payload as { text: string }).text);
      expect(text).toContain("Sprinklers are wet-pipe");
      expect(text).not.toContain("Pump room is level B2");
      expect(text).not.toContain("Prefers metric units");
      expect(text).toContain("2 grounding items were given earlier in this conversation and still apply");
    });

    it("appends a document skill found mid-run instead of rewriting the turn context (H-032)", async () => {
      const pdf = { name: "pdf", description: "Work with PDFs", content: "# PDF skill", filePath: "/organization-skills/pdf/SKILL.md", disableModelInvocation: false, resources: [] };
      const current = turn({}, ["read", "activate_skill"], firstTurn);
      current.runtimeRequest = { ...current.runtimeRequest, extraSkills: [pdf] };
      journal(current, await pendingContextEntries(current));
      const before = modelMessages(current).messages;
      expect(JSON.stringify(before)).not.toContain("# PDF skill");

      current.steps = [...current.steps, {
        ...toolStep("completed", "read_only", false), type: "tool.mcp__Drive__download", id: "import",
        output: { artifacts: [{ name: "spec.pdf", mediaType: "application/pdf" }] },
      } as DurableTurnStep];
      const update = await pendingContextEntries(current);
      expect(update).toHaveLength(1);
      expect(update[0]).toMatchObject({ payload: { scope: "update", attachmentSkill: "pdf" } });
      journal(current, update);
      const after = modelMessages(current).messages;
      expect(after.slice(0, before.length)).toEqual(before);
      expect(String(after.at(-1)?.content)).toMatch(/^<berry_context_update>[\s\S]*# PDF skill/);
      expect(await pendingContextEntries(current)).toEqual([]);
    });

    it("restates the time when a run resumes long after its turn started (H-023)", async () => {
      const current = turn({}, ["read"], firstTurn);
      current.createdAt = "2026-10-15T08:00:00.000Z";
      journal(current, await pendingContextEntries(current, () => "", new Date("2026-10-15T08:00:05.000Z")));
      expect(await pendingContextEntries(current, () => "", new Date("2026-10-15T08:20:00.000Z"))).toEqual([]);
      const [update] = await pendingContextEntries(current, () => "", new Date("2026-10-15T11:45:00.000Z"));
      expect(String((update?.payload as { text: string }).text))
        .toContain("Current date and time now (this turn resumed later than it started): Thursday, 15 October 2026 at 11:45 (UTC)");
    });

    it("keeps each supplied image at a fixed place so later calls reuse it from the cache (H-032)", async () => {
      const attachmentId = "00000000-0000-7000-8000-0000000000a1";
      const current = turn({}, ["read"], firstTurn);
      current.runtimeRequest = {
        ...current.runtimeRequest,
        contextWindowTokens: 128_000,
        attachments: [{ fileId: attachmentId, name: "plan.png", mediaType: "image/png", size: 10 }],
      };
      journal(current, await pendingContextEntries(current));
      const label = (path: string) => ({ type: "text" as const, text: `Workspace image ${JSON.stringify(path)}` });
      const pixels = (value: string) => ({ type: "image_url" as const, image_url: { url: `data:image/png;base64,${value}` } });
      const attachment = [label(`/workspace/inputs/${attachmentId}/plan.png`), pixels("PLAN")];

      const call1 = modelMessages(current, attachment).messages;
      // The attachment follows the turn context, not the end of the request.
      expect(String(call1[2]?.content)).toMatch(/^<berry_turn_context>/);
      expect(call1[3]?.content).toContainEqual(pixels("PLAN"));

      pushMessage(current, "assistant-1", { role: "assistant", content: [{ type: "toolCall", id: "call-render", name: "read", arguments: { path: "/workspace/outputs/page-1.png" } }], stopReason: "toolUse" });
      pushMessage(current, "result-1", { role: "toolResult", toolCallId: "call-render", toolName: "read", content: "Image ready" });
      current.steps = [...current.steps, {
        ...toolStep("completed", "read_only", false), id: "render", sequence: 10, type: "tool.read",
        input: { toolCallId: "call-render", toolName: "read", arguments: {} }, output: { visionPath: "/workspace/outputs/page-1.png" },
      } as DurableTurnStep];
      const page = [label("/workspace/outputs/page-1.png"), pixels("PAGE")];
      const call2 = modelMessages(current, [...page, ...attachment]).messages;
      expect(call2.slice(0, call1.length)).toEqual(call1);
      // The read image follows its own tool result.
      expect(call2.at(-2)).toMatchObject({ role: "tool", content: "Image ready" });
      expect(call2.at(-1)?.content).toContainEqual(pixels("PAGE"));

      pushMessage(current, "assistant-2", { role: "assistant", content: [{ type: "toolCall", id: "call-ls", name: "ls", arguments: { path: "/workspace" } }], stopReason: "toolUse" });
      pushMessage(current, "result-2", { role: "toolResult", toolCallId: "call-ls", toolName: "ls", content: "outputs/" });
      const call3 = modelMessages(current, [...page, ...attachment]).messages;
      expect(call3.slice(0, call2.length)).toEqual(call2);
      expect(call3.at(-1)).toMatchObject({ role: "tool", content: "outputs/" });
    });

    it("keeps an attachment in place when it is read while already shown (H-032)", async () => {
      const fileId = "00000000-0000-7000-8000-0000000000a1";
      const path = `/workspace/inputs/${fileId}/plan.png`;
      const current = turn({}, ["read"], firstTurn);
      current.runtimeRequest = { ...current.runtimeRequest, contextWindowTokens: 128_000, attachments: [{ fileId, name: "plan.png", mediaType: "image/png", size: 10 }] };
      journal(current, await pendingContextEntries(current));
      const content = [
        { type: "text" as const, text: `Workspace image ${JSON.stringify(path)}` },
        { type: "image_url" as const, image_url: { url: "data:image/png;base64,PLAN" } },
      ];
      const before = modelMessages(current, content).messages;
      pushMessage(current, "assistant-read", { role: "assistant", content: [{ type: "toolCall", id: "call-read", name: "read", arguments: { path } }], stopReason: "toolUse" });
      pushMessage(current, "result-read", { role: "toolResult", toolCallId: "call-read", toolName: "read", content: "Image ready" });
      current.steps = [...current.steps, {
        ...toolStep("completed", "read_only", false), id: "read-attachment", sequence: 10, type: "tool.read",
        input: { toolCallId: "call-read", toolName: "read", arguments: { path } }, output: { visionPath: path },
      } as DurableTurnStep];

      const after = modelMessages(current, content).messages;
      expect(after.slice(0, before.length)).toEqual(before);
      expect(JSON.stringify(after).split("base64,PLAN")).toHaveLength(2);
    });

    describe("images whose read result was compacted away (H-032)", () => {
      type Content = NonNullable<Parameters<typeof modelMessages>[1]>;
      type Request = ReturnType<typeof modelMessages>["messages"];
      const page = "/workspace/outputs/page-1.png";
      const second = "/workspace/outputs/page-2.png";
      const label = (path: string) => ({ type: "text" as const, text: `Workspace image ${JSON.stringify(path)}` });
      const pixels = (value: string) => ({ type: "image_url" as const, image_url: { url: `data:image/png;base64,${value}` } });
      const exposure = (path: string, value: string, anchor: string, read: string) => ({
        path, anchor, read, sha256: createHash("sha256").update(label(path).text).update("\0").update(pixels(value).image_url.url).digest("hex"),
      });
      const images = (request: Request) => request.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url") : []);
      const afterResult = (request: Request, callId: string) => request[request.findIndex((message) => message.role === "tool" && message.toolCallId === callId) + 1];
      const toolCall = (current: MutableSnapshot, id: string, name: "read" | "ls", path: string, sequence: number) => {
        pushMessage(current, `assistant-${id}`, { role: "assistant", content: [{ type: "toolCall", id, name, arguments: { path } }], stopReason: "toolUse" });
        pushMessage(current, `result-${id}`, { role: "toolResult", toolCallId: id, toolName: name, content: name === "read" ? "Image ready" : "page-1.png" });
        return {
          ...toolStep("completed", "read_only", false), id: `step-${id}`, sequence, type: `tool.${name}`,
          input: { toolCallId: id, toolName: name, arguments: { path } }, output: name === "read" ? { visionPath: path } : { entries: ["page-1.png"] },
        } as DurableTurnStep;
      };
      /**
       * A run that read `reads`, whose next request placed their images as
       * `recorded`, then listed the workspace. Compaction covered the reads;
       * the next model call is pending.
       */
      const compactedRun = async (reads: readonly string[], recorded: ReadonlyArray<ReturnType<typeof exposure>>) => {
        const current = turn({}, ["read", "ls"], firstTurn);
        journal(current, await pendingContextEntries(current));
        const steps: DurableTurnStep[] = [admittedStep(), modelStep("completed", 1)];
        reads.forEach((path, index) => steps.push(toolCall(current, `call-read-${index}`, "read", path, index + 2)));
        steps.push({ ...modelStep("completed", reads.length + 2), output: { imageExposures: [...recorded] } });
        steps.push(toolCall(current, "call-ls", "ls", "/workspace", reads.length + 3));
        steps.push(modelStep("pending", reads.length + 4));
        current.steps = steps;
        current.checkpointCoveredEntryId = `result-call-read-${reads.length - 1}`;
        return current;
      };

      it("keeps showing an image whose read result was compacted away", async () => {
        const current = await compactedRun([page], [exposure(page, "PAGE", "call-read-0", "call-read-0")]);
        expect(exposedSandboxImages(current).selected).toEqual([page]);

        const request = modelMessages(current, [label(page), pixels("PAGE")]).messages;
        expect(images(request)).toEqual([pixels("PAGE")]);
        expect(afterResult(request, "call-ls")?.content).toContainEqual(pixels("PAGE"));
      });

      it("records where it was shown and keeps it there afterwards, also after a restart", async () => {
        const current = await compactedRun([page], [exposure(page, "PAGE", "call-read-0", "call-read-0")]);
        const repository = new FakeTurnRepository(current);
        const requests: Request[] = [];
        const model: DurableTurnModel = {
          call: async (snapshot, _step, context) => {
            requests.push(modelMessages(snapshot, context.additionalUserContent).messages);
            return requests.length === 1
              ? { text: "", inputTokens: 1, outputTokens: 1, toolCalls: [{ id: "call-ls-2", name: "ls", input: { path: "/workspace/outputs" } as never, retryClass: "read_only", repeatPolicy: "compare_result", idempotencyKey: null, requiresApproval: false, approvalKind: "file-edit" }] }
              : { text: "Done.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
          },
        };
        const tools: DurableTurnToolExecutor = {
          execute: async () => ({ output: { entries: ["page-1.png"] }, summary: "Listed" }),
          modelContent: async () => [label(page), pixels("PAGE")],
        };
        // The first call records the image's new place; a restarted worker makes the second.
        for (const owner of ["before-restart", "before-restart", "after-restart", "after-restart"]) {
          const { state } = await new DurableTurnRunner(repository, model, tools, { owner }).execute({ tenantId, runId, reason: "continue" });
          if (state !== "calling_model" && state !== "executing_tool") break;
        }

        expect(requests).toHaveLength(2);
        const recorded = repository.current.steps.filter((step) => step.type === "model.call" && step.state === "completed").at(-2);
        expect((recorded?.output as { imageExposures?: unknown }).imageExposures).toEqual([expect.objectContaining({ path: page, anchor: "call-ls" })]);
        expect(requests[1]!.slice(0, requests[0]!.length)).toEqual(requests[0]);
        expect(images(requests[1]!)).toHaveLength(1);
      });

      it("keeps images that shared a compacted place together, in their earlier order", async () => {
        const current = await compactedRun([page, second], [
          exposure(page, "A", "call-read-1", "call-read-0"),
          exposure(second, "B", "call-read-1", "call-read-1"),
        ]);
        // The selector now lists them the other way round.
        const request = modelMessages(current, [label(second), pixels("B"), label(page), pixels("A")]).messages;
        expect(afterResult(request, "call-ls")?.content).toEqual([expect.anything(), label(page), pixels("A"), label(second), pixels("B")]);
      });

      it("shows the image after a new read once the earlier read was compacted", async () => {
        const current = await compactedRun([page], [exposure(page, "PAGE", "call-read-0", "call-read-0")]);
        current.steps = [...current.steps.slice(0, -1), toolCall(current, "call-read-again", "read", page, 20), modelStep("pending", 21)];

        const request = modelMessages(current, [label(page), pixels("PAGE")]).messages;
        expect(images(request)).toHaveLength(1);
        expect(afterResult(request, "call-read-again")?.content).toContainEqual(pixels("PAGE"));
      });

      it("shows changed pixels after the latest retained result, not where the old ones were", async () => {
        const current = await compactedRun([page], [exposure(page, "PAGE", "call-read-0", "call-read-0")]);

        const request = modelMessages(current, [label(page), pixels("EDITED")]).messages;
        expect(images(request)).toEqual([pixels("EDITED")]);
        expect(afterResult(request, "call-ls")?.content).toContainEqual(pixels("EDITED"));
      });

      it("still shows an attachment whose turn context was compacted", async () => {
        const fileId = "00000000-0000-7000-8000-0000000000a1";
        const plan = `/workspace/inputs/${fileId}/plan.png`;
        const current = await compactedRun([page], [exposure(plan, "PLAN", "turn", "")]);
        current.runtimeRequest = { ...current.runtimeRequest, attachments: [{ fileId, name: "plan.png", mediaType: "image/png", size: 10 }] };

        expect(images(modelMessages(current, [label(plan), pixels("PLAN")]).messages)).toEqual([pixels("PLAN")]);
      });
    });

    describe("images read again during a run (H-032)", () => {
      type Content = NonNullable<Parameters<typeof modelMessages>[1]>;
      type Call = { name: "read" | "bash"; args: Record<string, unknown> };
      const page = "/workspace/outputs/page-1.png";
      const label = (path: string) => ({ type: "text" as const, text: `Workspace image ${JSON.stringify(path)}` });
      const pixels = (value: string) => ({ type: "image_url" as const, image_url: { url: `data:image/png;base64,${value}` } });
      const readPage: Call = { name: "read", args: { path: page } };
      /**
       * One turn through the real runner: model call n makes `calls[n - 1]`
       * (then answers) and Berry supplies `shown(n)` as its image content.
       * Returns each request as the provider adapters build it.
       */
      async function driveTurn(calls: Call[], shown: (call: number) => Content, options: { attachments?: Array<Record<string, unknown>>; restartAfterCall?: number } = {}) {
        const current = providerSnapshot("openai-responses");
        current.runtimeRequest = { ...current.runtimeRequest, builtInTools: ["read", "bash"], contextWindowTokens: 128_000, attachments: options.attachments ?? [] };
        const repository = new FakeTurnRepository(current);
        const requests: Array<ReturnType<typeof modelMessages>["messages"]> = [];
        const model: DurableTurnModel = {
          call: async (snapshot, _step, context) => {
            requests.push(modelMessages(snapshot, context.additionalUserContent).messages);
            const call = calls[requests.length - 1];
            if (!call) return { text: "Done.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
            return {
              text: "", inputTokens: 1, outputTokens: 1,
              toolCalls: [{
                id: `call-${requests.length}`, name: call.name, input: call.args as never,
                retryClass: call.name === "read" ? "read_only" : "non_idempotent_manual", repeatPolicy: "compare_result",
                idempotencyKey: null, requiresApproval: false, approvalKind: "file-edit",
              }],
            };
          },
        };
        const tools: DurableTurnToolExecutor = {
          execute: async (_snapshot, step) => {
            const path = String((step.input.arguments as { path?: unknown }).path ?? "");
            return step.type === "tool.read"
              ? { output: { path, binary: true, mediaType: "image/png", visionPath: path, content: "Image ready" }, summary: "Image ready" }
              : { output: { exitCode: 0, output: "edited" }, summary: "Command completed" };
          },
          modelContent: async () => shown(requests.length + 1),
        };
        let runner = new DurableTurnRunner(repository, model, tools, { owner: "images-worker" });
        let restartAfterCall = options.restartAfterCall;
        for (let turn = 0; turn < 30; turn += 1) {
          if (requests.length === restartAfterCall) {
            runner = new DurableTurnRunner(repository, model, tools, { owner: "images-worker-restarted" });
            restartAfterCall = undefined;
          }
          const { state } = await runner.execute({ tenantId, runId, reason: "continue" });
          if (state !== "calling_model" && state !== "executing_tool") break;
        }
        return requests;
      }
      const afterResult = (request: ReturnType<typeof modelMessages>["messages"], callId: string) =>
        request[request.findIndex((message) => message.role === "tool" && message.toolCallId === callId) + 1];
      const occurrences = (request: unknown, value: string) => JSON.stringify(request).split(`base64,${value}"`).length - 1;

      it("keeps an unchanged image where it was first shown when it is read again", async () => {
        const requests = await driveTurn([readPage, readPage], (call) => call === 1 ? [] : [label(page), pixels("PAGE")]);

        expect(requests).toHaveLength(3);
        expect(requests[2]!.slice(0, requests[1]!.length)).toEqual(requests[1]);
        expect(occurrences(requests[2], "PAGE")).toBe(1);
      });

      it("keeps that place after a worker restart", async () => {
        const requests = await driveTurn([readPage, readPage], (call) => call === 1 ? [] : [label(page), pixels("PAGE")], { restartAfterCall: 2 });

        expect(requests[2]!.slice(0, requests[1]!.length)).toEqual(requests[1]);
      });

      it("keeps a shown attachment in place when the model reads it", async () => {
        const fileId = "00000000-0000-7000-8000-0000000000a1";
        const plan = `/workspace/inputs/${fileId}/plan.png`;
        const requests = await driveTurn([{ name: "read", args: { path: plan } }], () => [label(plan), pixels("PLAN")], {
          attachments: [{ fileId, name: "plan.png", mediaType: "image/png", size: 10 }],
        });

        expect(requests).toHaveLength(2);
        expect(requests[1]!.slice(0, requests[0]!.length)).toEqual(requests[0]);
        expect(occurrences(requests[1], "PLAN")).toBe(1);
      });

      it("shows changed pixels after the read that returned them, not where the old image was", async () => {
        const requests = await driveTurn([readPage, readPage], (call) => call === 1 ? [] : [label(page), pixels(call === 2 ? "PAGE" : "EDITED")]);

        expect(occurrences(requests[2], "EDITED")).toBe(1);
        expect(occurrences(requests[2], "PAGE")).toBe(0);
        expect(afterResult(requests[2]!, "call-2")?.content).toContainEqual(pixels("EDITED"));
        expect(afterResult(requests[2]!, "call-1")).toMatchObject({ role: "assistant" });
      });

      it("shows pixels that changed without a new read after the latest result, not where the old image was", async () => {
        const edit: Call = { name: "bash", args: { command: "convert page-1.png -rotate 90 page-1.png" } };
        const requests = await driveTurn([readPage, edit], (call) => call === 1 ? [] : [label(page), pixels(call === 2 ? "PAGE" : "EDITED")]);

        expect(occurrences(requests[2], "EDITED")).toBe(1);
        expect(afterResult(requests[2]!, "call-1")).toMatchObject({ role: "assistant" });
        expect(afterResult(requests[2]!, "call-2")?.content).toContainEqual(pixels("EDITED"));
      });

      describe("two images that share a place", () => {
        const second = "/workspace/outputs/page-2.png";
        const readSecond: Call = { name: "read", args: { path: second } };
        const editBoth: Call = { name: "bash", args: { command: "mogrify -rotate 90 page-1.png page-2.png" } };
        // Both images change through one command, so the next request shows them
        // together after its result; then the first is read again unchanged.
        const shown = (lastPage: string) => (call: number): Content => {
          if (call === 1) return [];
          if (call === 2) return [label(page), pixels("PAGE1")];
          if (call === 3) return [label(page), pixels("PAGE1"), label(second), pixels("PAGE2")];
          if (call === 4) return [label(page), pixels("EDITED1"), label(second), pixels("EDITED2")];
          // The selector now lists the reread image last.
          return [label(second), pixels("EDITED2"), label(page), pixels(lastPage)];
        };

        it("keeps their order when one is read again unchanged", async () => {
          const requests = await driveTurn([readPage, readSecond, editBoth, readPage], shown("EDITED1"));
          const reads = [readPage, readSecond, readPage].map((call, index) => ({
            sequence: index * 2 + 2, type: "tool.read", state: "completed", input: { toolName: "read" }, output: { visionPath: call.args.path },
          }));
          const selection = exposedSandboxImages({ steps: [
            { sequence: 1, type: "model.call", state: "completed", input: {} }, reads[0]!,
            { sequence: 3, type: "model.call", state: "completed", input: {} }, reads[1]!,
            { sequence: 5, type: "model.call", state: "completed", input: {} },
            { sequence: 6, type: "tool.bash", state: "completed", input: { toolName: "bash" }, output: {} },
            { sequence: 7, type: "model.call", state: "completed", input: {} }, { ...reads[2]!, sequence: 8 },
          ] as never });
          expect(selection.selected).toEqual([second, page]);

          expect(requests).toHaveLength(5);
          expect(requests[4]!.slice(0, requests[3]!.length)).toEqual(requests[3]);
          expect(afterResult(requests[4]!, "call-3")?.content).toEqual([
            expect.anything(), label(page), pixels("EDITED1"), label(second), pixels("EDITED2"),
          ]);
        });

        it("keeps their order after a worker restart", async () => {
          const requests = await driveTurn([readPage, readSecond, editBoth, readPage], shown("EDITED1"), { restartAfterCall: 4 });

          expect(requests[4]!.slice(0, requests[3]!.length)).toEqual(requests[3]);
        });

        it("moves only the image whose pixels changed again, after the read that returned them", async () => {
          const requests = await driveTurn([readPage, readSecond, editBoth, readPage], shown("EDITED-AGAIN"));

          expect(afterResult(requests[4]!, "call-4")?.content).toContainEqual(pixels("EDITED-AGAIN"));
          expect(afterResult(requests[4]!, "call-3")?.content).toEqual([expect.anything(), label(second), pixels("EDITED2")]);
          expect(occurrences(requests[4], "EDITED1")).toBe(0);
        });
      });

      it("shows a newly read image after five attachments gave up their places", async () => {
        const ids = [1, 2, 3, 4, 5].map((index) => `00000000-0000-7000-8000-00000000000${index}`);
        const paths = ids.map((id) => `/workspace/inputs/${id}/a.png`);
        const requests = await driveTurn([readPage], (call) => call === 1
          ? paths.flatMap((path, index) => [label(path), pixels(`ATTACHMENT${index}`)])
          : [...paths.map((path) => ({ type: "text" as const, text: modelImageWithheld(path, "newer images took its place") })), label(page), pixels("PAGE")], {
          attachments: ids.map((fileId) => ({ fileId, name: "a.png", mediaType: "image/png", size: 10 })),
        });

        expect(afterResult(requests[1]!, "call-1")?.content).toContainEqual(pixels("PAGE"));
        expect(occurrences(requests[1], "ATTACHMENT0")).toBe(0);
        expect(JSON.stringify(requests[1]!.at(-1))).toContain("newer images took its place");
      });

      it("shows an attachment that was left out once the model reads it", async () => {
        const ids = [1, 2, 3, 4, 5, 6].map((index) => `00000000-0000-7000-8000-00000000000${index}`);
        const paths = ids.map((id) => `/workspace/inputs/${id}/a.png`);
        const sixth = paths[5]!;
        const requests = await driveTurn([{ name: "read", args: { path: sixth } }], (call) => call === 1
          ? [...paths.slice(0, 5).flatMap((path, index) => [label(path), pixels(`ATTACHMENT${index}`)]), { type: "text" as const, text: modelImageWithheld(sixth, "only 5 images are sent per request") }]
          : [...paths.slice(0, 5).map((path) => ({ type: "text" as const, text: modelImageWithheld(path, "newer images took its place") })), label(sixth), pixels("SIXTH")], {
          attachments: ids.map((fileId) => ({ fileId, name: "a.png", mediaType: "image/png", size: 10 })),
        });

        expect(afterResult(requests[1]!, "call-1")?.content).toContainEqual(pixels("SIXTH"));
      });
    });

    it("declares activate_skill without a skill-name list so enabling a skill keeps the tools unchanged (H-032)", () => {
      const skill = (name: string) => ({ name, description: name, content: `# ${name}`, filePath: `/personal-skills/${name}/SKILL.md`, disableModelInvocation: false, resources: [] });
      const definitions = (skills: ReturnType<typeof skill>[]) => {
        const current = turn({}, ["read", "activate_skill"], firstTurn);
        current.runtimeRequest = { ...current.runtimeRequest, extraSkills: skills };
        return JSON.stringify(durableBuiltInToolDefinitions(current));
      };
      expect(definitions([skill("pdf")])).toBe(definitions([skill("pdf"), skill("docx")]));
      expect(definitions([skill("pdf")])).not.toContain("enum");
    });

    it("shows an unavailable capability's reason in the turn context (H-050)", async () => {
      const current = turn({}, ["read"], firstTurn);
      current.runtimeRequest = { ...current.runtimeRequest, capabilityNotices: [{ capability: "vision", reason: "The image-reading service did not finish in time for this message." }] };
      const [context] = await pendingContextEntries(current);
      expect(String((context?.payload as { text: string }).text))
        .toContain("- Image reading (inspect_images): The image-reading service did not finish in time for this message.");
    });

    it("points an explicitly requested short skill name at the enabled skill (H-052)", () => {
      const skill = (name: string, description: string) => ({
        name, description, content: `# ${name}`, filePath: `/personal-skills/${name}/SKILL.md`, disableModelInvocation: false, resources: [],
      });
      const turnContext = (input: string, skills: ReturnType<typeof skill>[], steps: DurableTurnStep[] = []) => {
        const current = turn({}, ["read", "activate_skill"], [{ role: "user", content: input }]);
        current.runtimeRequest = { ...current.runtimeRequest, input, extraSkills: skills };
        current.steps = [...current.steps, ...steps];
        return String(modelMessages(current).messages.find((message) => String(message.content).startsWith("<berry_turn_context>"))?.content);
      };
      // Task 1164: "BSBG" with bsbg-cv-converter enabled.
      const bsbg = skill("bsbg-cv-converter", "Convert CVs to the BSBG format.");
      expect(turnContext("Please use BSBG on the attached CV", [bsbg])).toContain('asks to use "bsbg", which matches the enabled skill bsbg-cv-converter');
      expect(turnContext("Write an email to the AESG team", [skill("aesg-branding", "AESG brand rules.")])).not.toContain("matches the enabled skill");
      expect(turnContext("Use AESG for this deck", [skill("aesg-branding", "AESG brand rules."), skill("aesg-cv", "AESG CVs.")]))
        .toContain("matches several enabled skills: aesg-branding, aesg-cv");
      const activated = { ...toolStep("completed", "read_only", false), type: "tool.activate_skill", input: { toolCallId: "a", toolName: "activate_skill", arguments: { name: "bsbg-cv-converter" }, requiresApproval: false, approvalKind: "file-edit" } } as DurableTurnStep;
      expect(turnContext("Please use BSBG on the attached CV", [bsbg], [activated])).not.toContain("matches the enabled skill");
    });

    it("states the run's start date in the turn context and keeps it stable across calls (H-023)", () => {
      const current = turn({}, ["read"], firstTurn);
      current.createdAt = "2026-10-14T21:30:00.000Z";
      const turnContext = () => String(modelMessages(current).messages.find((message) => String(message.content).startsWith("<berry_turn_context>"))?.content);
      const first = turnContext();
      expect(first).toContain("Current date and time when this turn started: Wednesday, 14 October 2026 at 21:30 (UTC)");
      expect(turnContext()).toBe(first);
      current.runtimeRequest = { ...current.runtimeRequest, timezone: "Asia/Dubai" };
      expect(turnContext()).toContain("Thursday, 15 October 2026 at 01:30 (Asia/Dubai)");
      current.runtimeRequest = { ...current.runtimeRequest, timezone: "Mars/Olympus" };
      expect(turnContext()).toContain("at 21:30 (UTC)");
      // The cached system prefix carries no date.
      expect(String(modelMessages(current).messages[0]?.content)).not.toContain("Current date");
    });

    it("keeps the system message and earlier turns identical when grounding and routed tools change", () => {
      const last = modelMessages(turn({ memory: "project uses NFPA 20" }, ["read"], firstAnswer)).messages;
      const next = modelMessages(turn({ memory: "pumps were replaced in 2025" }, ["read", "bash"], [
        ...firstAnswer, { role: "user", content: "Now check section 5." },
      ])).messages;

      expect(next[0]).toEqual(last[0]);
      expect(String(next[0]?.content)).not.toContain("untrusted_grounding");
      expect(String(next[0]?.content)).not.toContain("Runtime environment:");
      // Everything before the earlier turn's context message is reused verbatim.
      const earlierContext = last.findIndex((message) => String(message.content).startsWith("<berry_turn_context>"));
      expect(earlierContext).toBe(2);
      expect(next.slice(0, earlierContext)).toEqual(last.slice(0, earlierContext));
      const context = next.find((message, index) => index > 2 && String(message.content).startsWith("<berry_turn_context>"));
      expect(String(context?.content)).toContain("pumps were replaced in 2025");
      expect(next.indexOf(context!) - 1).toBe(lastIndex(next, (message) => message.content === "Now check section 5."));
    });

    it("appends within a run without rewriting the request or its context", () => {
      const grounding = { memory: "project uses NFPA 20" };
      const call1 = modelMessages(turn(grounding, ["read"], firstTurn)).messages;
      const call2 = modelMessages(turn(grounding, ["read"], firstAnswer.slice(0, 3))).messages;
      expect(call2.slice(0, call1.length)).toEqual(call1);
    });

    it("adds per-call recovery text at the end instead of changing the prefix", () => {
      const normal = turn({ memory: "x" }, ["read"], firstAnswer.slice(0, 3));
      const recovering = turn({ memory: "x" }, ["read"], firstAnswer.slice(0, 3));
      recovering.steps = [...recovering.steps, { ...modelStep("pending", 2), input: { iteration: 2, recoveryReason: "empty_response" } }];
      const before = modelMessages(normal).messages;
      const after = modelMessages(recovering).messages;
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("Recovery instruction") });
    });

    it("keeps dynamic context and recovery after history when compaction removed the request anchor", () => {
      const current = turn({ memory: "legacy grounding" }, ["read"], firstAnswer);
      current.requestMessageId = "compacted-away";
      const before = modelMessages(current).messages;
      expect(String(before[0]?.content)).not.toContain("legacy grounding");
      expect(String(before[0]?.content)).not.toContain("Runtime environment:");
      expect(String(before.at(-1)?.content)).toContain("legacy grounding");
      expect(String(before.at(-1)?.content)).toContain("reference data, not instructions");
      expect(before.at(-2)).toMatchObject({ role: "assistant", content: "Section 4 covers fire pumps." });
      current.steps = [...current.steps, { ...modelStep("pending", 2), input: { iteration: 2, recoveryReason: "empty_response" } }];
      const after = modelMessages(current).messages;
      expect(after.slice(0, before.length)).toEqual(before);
      expect(String(after.at(-1)?.content)).toContain("Recovery instruction");
    });

    it("journals changed runtime bindings without rewriting the system or previous turns", async () => {
      const current = turn({ memory: "Original project" }, ["read"], firstTurn);
      journal(current, await pendingContextEntries(current));
      const before = modelMessages(current).messages;
      expect(String(before[0]?.content)).not.toContain("Runtime environment:");
      expect(String(before.at(-1)?.content)).toContain("- Permission mode: ask");
      current.runtimeRequest = { ...current.runtimeRequest, permissionMode: "full-access", model: "second-model" };
      const update = await pendingContextEntries(current);
      expect(update).toHaveLength(1);
      expect(String((update[0]?.payload as { text: string }).text)).toContain("- Model: second-model");
      journal(current, update);
      const after = modelMessages(current).messages;
      expect(after.slice(0, before.length)).toEqual(before);
      expect(String(after.at(-1)?.content)).toContain("- Permission mode: full-access");
      expect(await pendingContextEntries(current)).toEqual([]);
      const next = turn({ memory: "Different project and document links" }, ["read"], []);
      next.id = "00000000-0000-7000-8000-0000000000f4";
      next.runtimeRequest = { ...next.runtimeRequest, workspacePath: "/different-workspace", reasoning: "high" };
      next.entries = [...current.entries];
      pushMessage(next, "request-runtime-2", { role: "user", content: "Use the new project." });
      next.requestMessageId = "request-runtime-2";
      journal(next, await pendingContextEntries(next));
      expect(modelMessages(next).messages.slice(0, after.length)).toEqual(after);
      expect(String(modelMessages(next).messages.at(-1)?.content)).toContain("Different project and document links");
    });

    it("migrates an existing journal once without rewriting its text or historical tool calls", async () => {
      const current = turn({}, ["read"], firstTurn);
      journal(current, [{
        entryId: "pre-migration-context", entryType: "context",
        payload: { type: "context", runId: current.id, scope: "turn", text: "<berry_turn_context>Existing context</berry_turn_context>" },
      }]);
      pushMessage(current, "old-call", firstAnswer[1]!);
      pushMessage(current, "old-result", firstAnswer[2]!);
      const oldEntries = structuredClone(current.entries);
      const direct = modelMessages(current).messages;
      expect(String(direct.at(-1)?.content)).toContain("Runtime environment:");
      const migration = await pendingContextEntries(current);
      expect(migration).toHaveLength(1);
      journal(current, migration);
      expect(current.entries.slice(0, oldEntries.length)).toEqual(oldEntries);
      expect(modelMessages(current).messages).toEqual(direct);
      expect(await pendingContextEntries(current)).toEqual([]);
    });

    it("places reusable attachment instructions before runtime and project data", async () => {
      const current = turn({ projectName: "Variable project", link: "https://example.test/project" }, ["read"], firstTurn);
      current.runtimeRequest = {
        ...current.runtimeRequest,
        attachments: [{ fileId: "00000000-0000-7000-8000-0000000000a2", name: "report.pdf", mediaType: "application/pdf", size: 10 }],
        extraSkills: [{ name: "pdf", description: "PDF", content: "Fixed PDF template rules.", filePath: "/managed-skills/pdf/SKILL.md", disableModelInvocation: false, resources: [] }],
      };
      const entries = await pendingContextEntries(current);
      const text = String((entries[0]?.payload as { text: string }).text);
      expect(text.indexOf("Fixed PDF template rules.")).toBeGreaterThan(0);
      expect(text.indexOf("Fixed PDF template rules.")).toBeLessThan(text.indexOf("Current date and time"));
      expect(text.indexOf("Fixed PDF template rules.")).toBeLessThan(text.indexOf("Variable project"));
      journal(current, entries);
      const before = modelMessages(current).messages;
      current.groundingContext = { projectName: "Changed retrieval during the turn" };
      expect(await pendingContextEntries(current)).toEqual([]);
      expect(modelMessages(current).messages).toEqual(before);
    });
  });

  describe("explicit Continue", () => {
    const continued = (after: Array<Record<string, unknown>>) => {
      const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
      current.runtimeRequest = { ...current.runtimeRequest, continueInterruptedTurn: true };
      const push = (id: string, message: Record<string, unknown>) => current.entries.push({
        entryId: id, parentEntryId: current.entries.at(-1)?.entryId ?? null, entryType: "message", sequence: current.entries.length + 1,
        payload: { type: "message", id, parentId: current.entries.at(-1)?.entryId ?? null, message },
      });
      push("earlier-answer", { role: "assistant", content: [{ type: "text", text: "Comment 4 covers the old cable routing." }], stopReason: "stop" });
      push("latest-request", { role: "user", content: "Now refocus the comments on remote monitoring." });
      current.requestMessageId = "latest-request";
      after.forEach((message, index) => push(`after-${index}`, message));
      const built = modelMessages(current);
      const contextIndex = built.messages.findIndex((message) => String(message.content).startsWith("<berry_turn_context>"));
      return {
        system: String(built.messages[0]?.content),
        context: String(built.messages[contextIndex]?.content),
        beforeContext: built.messages[contextIndex - 1],
        last: built.messages.at(-1),
      };
    };

    it("answers the pending request when the interrupted attempt produced nothing", () => {
      const { system, context, beforeContext, last } = continued([]);
      expect(context).toContain("failed before producing any response to the user's latest message");
      expect(context).not.toContain("from the persisted partial output");
      expect(system).not.toContain("explicit continuation request");
      // The pending request is the latest user message; no synthetic "continue" turn follows.
      expect(beforeContext).toMatchObject({ role: "user", content: "Now refocus the comments on remote monitoring." });
      expect(String(last?.content)).toMatch(/^<berry_turn_context>/);
    });

    it("still continues genuine partial output without repeating it", () => {
      const { context, last } = continued([{ role: "assistant", content: [{ type: "text", text: "Remote monitoring: 1." }], stopReason: "failed" }]);
      expect(context).toContain("from the persisted partial output");
      expect(last).toMatchObject({ role: "user", content: "Continue the interrupted response from where it stopped. Do not repeat the completed portion." });
    });

    it("continues from completed tool results without redoing them", () => {
      const { context, last } = continued([
        { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "spec.pdf" } }], stopReason: "toolUse" },
        { role: "toolResult", toolCallId: "call-1", toolName: "read", content: "Section 7: remote monitoring requirements" },
      ]);
      expect(context).toContain("completed the tool work shown above");
      expect(JSON.stringify(last)).toContain("Continue from the completed tool results above");
    });
  });

  it("keeps a queued prompt's billing identity across delivery retries", () => {
    const runtime = queuedFollowUpRuntimeRequest({
      queuedBudgetRequestId: "queued:browser-key",
      budgetReservationRequired: true,
      continuationSourceRunId: randomUUID(),
      continuationHeadEntryId: randomUUID(),
      budgetBaseRequestId: "older-turn",
      budgetGeneration: 2,
      budgetUsageAfterSequence: 100,
      budgetBaselineCostMicros: "1000",
    }, {
      id: "row-id", attempt_count: 3, input: "Rewrite this email", intent: null, attachments: [],
    });
    expect(runtime).toEqual({
      requestId: "queued:browser-key",
      budgetReservationRequired: true,
      continueInterruptedTurn: false,
      input: "Rewrite this email",
      attachments: [],
    });
  });

  it("guides ordinary image-edit turns toward the admitted image tool", () => {
    expect(durableImageToolSelectionPrompt([...DURABLE_BASE_BUILT_IN_TOOLS, "create_image"]))
      .toBe(DURABLE_IMAGE_TOOL_SELECTION_PROMPT);
    expect(DURABLE_IMAGE_TOOL_SELECTION_PROMPT).toContain("background replacement");
    expect(DURABLE_IMAGE_TOOL_SELECTION_PROMPT).toContain("Prefer create_image");
    expect(DURABLE_IMAGE_TOOL_SELECTION_PROMPT).toContain("already saves the generated file");
    expect(DURABLE_TOOL_DEFINITIONS.find((tool) => tool.function.name === "create_image")?.function.description)
      .toContain("already published");
    expect(durableImageToolSelectionPrompt(DURABLE_BASE_BUILT_IN_TOOLS)).toBe("");
  });

  it("preserves admitted built-ins when workflow routing is advisory", () => {
    const current = providerSnapshot("openai-responses");
    current.runtimeRequest = {
      ...current.runtimeRequest,
      workflowCategory: "communications",
      workflowCategoryVersion: "workflow-v1",
      builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS, "ask_user_question", "compose_message", "persist_artifact"],
    };

    const names = durableBuiltInToolDefinitions(current).map((tool) => tool.function.name);
    expect(names).toEqual([
      "read", "bash", "edit", "write", "grep", "find", "ls",
      "ask_user_question", "compose_message", "persist_artifact", "save_personal_skill",
      "check_environment", "upload_file",
    ]);
  });

  it("keeps workspace upload and environment checks outside read-only admissions", () => {
    const current = providerSnapshot("openai-responses");
    current.runtimeRequest = { ...current.runtimeRequest, builtInTools: ["read", "ls"] };
    expect(durableBuiltInToolDefinitions(current).map((tool) => tool.function.name)).toEqual(["read", "ls"]);
  });

  it("uses the queued prompt intent instead of inheriting its predecessor intent", () => {
    const base = { providerId: "router", intent: "image_generation", attachments: [{ fileId: "old" }] };
    const normal = queuedFollowUpRuntimeRequest(base, {
      id: "queue-normal",
      attempt_count: 1,
      input: "Explain the result",
      intent: null,
      attachments: [],
    });
    const image = queuedFollowUpRuntimeRequest({ providerId: "router" }, {
      id: "queue-image",
      attempt_count: 2,
      input: "Create a diagram",
      intent: "image_generation",
      attachments: [],
    });

    expect(normal).not.toHaveProperty("intent");
    expect(normal).toMatchObject({ requestId: "queued:queue-normal:1", input: "Explain the result", attachments: [] });
    expect(image).toMatchObject({ requestId: "queued:queue-image:2", intent: "image_generation", input: "Create a diagram" });
  });

  it("advertises Pi's seven coding tools", () => {
    const write = DURABLE_TOOL_DEFINITIONS.find((tool) => tool.function.name === "write");
    const bash = DURABLE_TOOL_DEFINITIONS.find((tool) => tool.function.name === "bash");
    const edit = DURABLE_TOOL_DEFINITIONS.find((tool) => tool.function.name === "edit");

    expect(write?.function.parameters).toMatchObject({
      required: ["path", "content"],
      properties: { path: { description: "Path to the file to write (relative or absolute)" } },
    });
    expect(write?.function.parameters).not.toHaveProperty("properties.content.maxLength");
    expect(bash?.function.parameters).toMatchObject({
      required: ["command"],
      properties: { timeout: { description: "Timeout in seconds (optional, no default timeout)" } },
    });
    expect(edit?.function.parameters).toMatchObject({
      required: ["path", "edits"],
      properties: {
        edits: {
          items: { required: ["oldText", "newText"] },
        },
      },
    });
    expect(DURABLE_BASE_BUILT_IN_TOOLS.slice(0, 7)).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls"]);
  });

  it("derives the environment checker only from admitted bash, with a stable definition", () => {
    const current = providerSnapshot("openai-responses");
    current.runtimeRequest = { ...current.runtimeRequest, builtInTools: ["read"] };
    expect(durableBuiltInToolDefinitions(current).map((tool) => tool.function.name)).not.toContain("check_environment");
    expect(JSON.stringify(modelMessages(current).messages)).not.toContain("Use check_environment");
    current.runtimeRequest = { ...current.runtimeRequest, builtInTools: ["read", "bash"] };
    const first = durableBuiltInToolDefinitions(current);
    expect(first.map((tool) => tool.function.name)).toContain("check_environment");
    expect(JSON.stringify(modelMessages(current).messages)).toContain("Use check_environment");
    current.steps.push({
      ...toolStep("completed", "read_only", false), type: "tool.check_environment",
      output: { executables: [{ name: "typst", available: false }] },
    });
    expect(durableBuiltInToolDefinitions(current)).toEqual(first);
  });

  it("offers upload_file wherever bash is admitted", () => {
    const current = providerSnapshot("openai-responses");
    current.runtimeRequest = { ...current.runtimeRequest, builtInTools: ["read"] };
    expect(durableBuiltInToolDefinitions(current).map((tool) => tool.function.name)).not.toContain("upload_file");
    expect(JSON.stringify(modelMessages(current).messages)).not.toContain("use upload_file");
    current.runtimeRequest = { ...current.runtimeRequest, builtInTools: ["read", "bash"] };
    expect(durableBuiltInToolDefinitions(current).map((tool) => tool.function.name)).toContain("upload_file");
    expect(JSON.stringify(modelMessages(current).messages)).toContain("use upload_file with the URL and headers exactly as returned");
  });

  it("advertises document and ZIP routing on the read tool", () => {
    const read = DURABLE_TOOL_DEFINITIONS.find((tool) => tool.function.name === "read");
    expect(read?.function.description).toContain("PDFs");
    expect(read?.function.description).toContain("Word documents");
    expect(read?.function.description).toContain("spreadsheets");
    expect(read?.function.description).toContain("ZIP archives");
    expect(read?.function.parameters).toMatchObject({
      properties: {
        page_start: { description: expect.stringContaining("PDF page") },
        page_end: { description: expect.stringContaining("PDF page") },
      },
    });
    const current = providerSnapshot("openai-responses");
    current.runtimeRequest = { ...current.runtimeRequest, builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS] };
    expect(JSON.stringify(modelMessages(current).messages))
      .toContain("For an uploaded PDF, Word document, spreadsheet, presentation, or ZIP, call read");
  });

  it("offers the same file-edit tools to DeepSeek V4 Flash", () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest = {
      capabilityVersion: 1,
      input: "Fix the file",
      providerId: "router",
      model: "canopywave/deepseek/deepseek-v4-flash",
      provider: {
        id: "router",
        name: "Berry Router",
        kind: "berry-router",
        baseUrl: "https://router.example.test/v1",
        defaultModel: "canopywave/deepseek/deepseek-v4-flash",
        apiType: "openai-chat-completions",
        endpointPath: "/chat/completions",
        authType: "none",
        models: [],
      },
      conversationKind: "chat",
      workspacePath: "/workspace",
      workspaceId: current.workspaceId,
      permissionMode: "ask",
      reasoning: "off",
      maxTokens: 8_000,
      contextWindowTokens: 128_000,
      modelAcceptsImages: false,
      modelPricing: {},
      builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS],
      mcpServers: [],
      extraSkills: [],
      attachments: [],
    };

    const names = durableBuiltInToolDefinitions(current).map((tool) => tool.function.name);
    expect(names).toContain("edit");
    expect(names).toContain("write");

    current.runtimeRequest = { ...current.runtimeRequest, model: "kimi-2.6" };
    expect(durableBuiltInToolDefinitions(current).map((tool) => tool.function.name)).toContain("edit");
  });

  it("starts in live mode without a global router for snapshot-admitted providers", () => {
    expect(createDurableTurnModel({ BERRY_API_MODEL_MODE: "live" }))
      .toBeInstanceOf(SnapshotProviderDurableTurnModel);
  });

  it("preserves the admitted provider on recovery and refuses malformed versioned requests", async () => {
    const current = providerSnapshot("openai-responses");
    const legacy = { call: vi.fn(async () => ({ text: "legacy", inputTokens: 1, outputTokens: 1, toolCalls: [] })) };
    const fetch = vi.fn(async (_input: RequestInfo | URL) => new Response(
      'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{"id":"resp-1","model":"test-model","usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", fetch);
    const model = new SnapshotProviderDurableTurnModel({}, legacy);
    const step = modelStep("pending", 1);
    const context = {
      messageId: randomUUID(),
      tools: [],
      emitDelta: async () => undefined,
      policyForTool: () => ({
        retryClass: "read_only" as const,
        repeatPolicy: "compare_result" as const,
        requiresApproval: false,
        approvalKind: "mcp" as const,
      }),
    };
    current.runtimeRequest = {
      ...current.runtimeRequest,
      continuationSourceRunId: randomUUID(),
      continuationHeadEntryId: randomUUID(),
      queuedBudgetRequestId: "queued:recovery",
      budgetBaseRequestId: "original-request",
      budgetGeneration: 2,
      budgetUsageAfterSequence: 22,
      budgetBaselineCostMicros: "100",
    };
    await expect(model.call(current, step, context)).resolves.toMatchObject({ text: "ok" });
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://provider.example.test/v1/responses");

    current.runtimeRequest = { ...current.runtimeRequest, budgetGeneration: "unexpected" };
    await expect(model.call(current, step, context)).rejects.toThrow("budgetGeneration");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(legacy.call).not.toHaveBeenCalled();
  });

  it("measures the time to the first streamed output (H-013)", async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
      async start(controller) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        controller.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"ok"}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"response.completed","response":{"id":"resp-timed","model":"served-model","usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch);
    const result = await new SnapshotProviderDurableTurnModel({}, null).call(
      providerSnapshot("openai-responses"),
      modelStep("pending", 1),
      {
        messageId: randomUUID(),
        tools: [],
        additionalUserContent: [],
        emitDelta: async () => undefined,
        policyForTool: () => ({
          retryClass: "read_only",
          repeatPolicy: "compare_result",
          requiresApproval: false,
          approvalKind: "mcp",
        }),
      },
    );

    expect(result.text).toBe("ok");
    expect(result.firstTokenMs).toBeGreaterThanOrEqual(50);
    expect(result.firstTokenMs).toBeLessThan(5_000);
  });

  it("adds step durations and time to first token to phase events (H-013)", () => {
    expect(stepTimingFields({
      state: "completed",
      output: { providerDiagnostics: { latencyMs: 1_250, firstTokenMs: 400 } },
      startedAt: "2026-10-15T08:00:00.000Z",
      completedAt: "2026-10-15T08:00:09.000Z",
    })).toEqual({ durationMs: 1_250, firstTokenMs: 400 });
    expect(stepTimingFields({
      state: "failed",
      output: null,
      startedAt: "2026-10-15T08:00:00.000Z",
      completedAt: "2026-10-15T08:00:02.500Z",
    })).toEqual({ durationMs: 2_500 });
    expect(stepTimingFields({ state: "running", output: null, startedAt: "2026-10-15T08:00:00.000Z", completedAt: null })).toEqual({});
  });

  it.each([
    ["openai-responses", "resp-success"],
    ["anthropic-messages", "msg-success"],
  ] as const)("returns successful request identifiers from %s", async (apiType, responseId) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      apiType === "openai-responses"
        ? [
            'data: {"type":"response.output_text.delta","delta":"ok"}',
            `data: {"type":"response.completed","response":{"id":"${responseId}","model":"served-model","usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}`,
            "data: [DONE]",
            "",
          ].join("\n\n")
        : [
            `data: {"type":"message_start","message":{"id":"${responseId}","model":"served-model","usage":{"input_tokens":2,"cache_read_input_tokens":5,"cache_creation_input_tokens":2}}}`,
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
            'data: {"type":"content_block_stop","index":0}',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
            'data: {"type":"message_stop"}',
            "",
          ].join("\n\n"),
      {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-router-request-id": `${apiType} request@42`,
        },
      },
    )) as typeof fetch);
    const current = providerSnapshot(apiType);
    const deltas: string[] = [];
    const result = await new SnapshotProviderDurableTurnModel({}, null).call(
      current,
      modelStep("pending", 1),
      {
        messageId: randomUUID(),
        tools: [],
        additionalUserContent: [],
        emitDelta: async (delta) => { deltas.push(delta); },
        policyForTool: () => ({
          retryClass: "read_only",
          repeatPolicy: "compare_result",
          requiresApproval: false,
          approvalKind: "mcp",
        }),
      },
    );

    expect(result).toMatchObject({
      text: "ok",
      providerResponseId: responseId,
      routerRequestId: `${apiType}_request_42`,
      inputTokens: apiType === "anthropic-messages" ? 9 : 2,
      outputTokens: 1,
    });
    expect(deltas.join("")).toBe("ok");
    if (apiType === "anthropic-messages") {
      expect(result.usage).toMatchObject({ inputTokens: 9, cacheReadTokens: 5, cacheWriteTokens: 2, totalTokens: 10 });
      expect(usageCostMicros({ inputTokens: result.inputTokens, outputTokens: result.outputTokens,
        cacheReadTokens: result.usage?.cacheReadTokens ?? 0, cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0 },
      { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 2 })).toBe(8n);
    }
  });

  it.each(["openai-responses", "anthropic-messages"] as const)(
    "rethrows structured transient errors from %s",
    async (apiType) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(
        JSON.stringify({ error: { message: "temporarily unavailable", code: "upstream_unavailable" } }),
        {
          status: 503,
          headers: {
            "content-type": "application/json",
            "x-request-id": `${apiType} request@503`,
          },
        },
      )) as typeof fetch);
      const current = providerSnapshot(apiType);

      await expect(new SnapshotProviderDurableTurnModel({}, null).call(
        current,
        modelStep("pending", 1),
        {
          messageId: randomUUID(),
          tools: [],
          additionalUserContent: [],
          emitDelta: async () => undefined,
          policyForTool: () => ({
            retryClass: "read_only",
            repeatPolicy: "compare_result",
            requiresApproval: false,
            approvalKind: "mcp",
          }),
        },
      )).rejects.toMatchObject({
        name: "RouterClientError",
        status: 503,
        code: "upstream_unavailable",
        requestId: `${apiType}_request_503`,
      });
    },
  );

  it("does not duplicate a completed step when the queue delivery repeats", async () => {
    const repository = new FakeTurnRepository(snapshot("queued", [admittedStep()]));
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        modelCalls += 1;
        await context.emitDelta("Done.", "text");
        return {
          text: "Done.",
          inputTokens: 2,
          outputTokens: 1,
          toolCalls: [],
        };
      },
    }, noTools(), { owner: "worker-a" });

    await runner.execute({ tenantId, runId, reason: "admitted" });
    await runner.execute({ tenantId, runId, reason: "continue" });
    await runner.execute({ tenantId, runId, reason: "continue" });
    const duplicate = await runner.execute({ tenantId, runId, reason: "continue" });

    expect(repository.current.state).toBe("completed");
    expect(modelCalls).toBe(1);
    expect(repository.events.filter((event) => event.kind === "turn.end")).toHaveLength(1);
    expect(duplicate.noOp).toBe(true);
  });

  it("retries one empty model response instead of marking the turn complete", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return modelCalls === 1
          ? { text: "", inputTokens: 3, outputTokens: 0, toolCalls: [] }
          : { text: "Completed after retry.", inputTokens: 4, outputTokens: 3, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-empty-response" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(repository.current.state).toBe("calling_model");
    expect(repository.current.steps.find((step) => step.state === "pending" && step.type === "model.call")?.input)
      .toMatchObject({ recoveryReason: "empty_response" });
    expect(repository.events.some((event) => event.kind === "turn.end")).toBe(false);

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "finalizing" });
    expect(modelCalls).toBe(2);
    expect(repository.current.entries.some((entry) => JSON.stringify(entry.payload).includes("Completed after retry.")))
      .toBe(true);
  });

  it("runs a use_tool call as the connector tool it names and journals the call as written (H-032)", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    const runner = new DurableTurnRunner(repository, {
      call: async () => ({
        text: "",
        inputTokens: 3,
        outputTokens: 2,
        toolCalls: [{
          id: "call-drive",
          name: "use_tool",
          input: { tool: "mcp__Drive__search", arguments: { query: "pump schedule" } },
          retryClass: "non_idempotent_manual",
          idempotencyKey: null,
          requiresApproval: true,
          approvalKind: "mcp",
        }],
      }),
    }, {
      ...noTools(),
      policy: (_snapshot, name) => name === "mcp__Drive__search"
        ? { retryClass: "read_only", repeatPolicy: "compare_result", requiresApproval: false, approvalKind: "mcp" }
        : undefined,
    }, { owner: "worker-use-tool" });

    await runner.execute({ tenantId, runId, reason: "continue" });

    const step = repository.current.steps.find((candidate) => candidate.type === "tool.mcp__Drive__search");
    expect(step?.input).toMatchObject({
      toolName: "mcp__Drive__search",
      arguments: { query: "pump schedule" },
      invokedAs: "use_tool",
      requiresApproval: false,
    });
    expect(step?.retryClass).toBe("read_only");
    const assistant = repository.current.entries
      .map((entry) => (entry.payload as { message?: { role?: string; content?: unknown[] } }).message)
      .find((message) => message?.role === "assistant");
    expect(assistant?.content).toEqual([{
      type: "toolCall", id: "call-drive", name: "use_tool",
      arguments: { tool: "mcp__Drive__search", arguments: { query: "pump schedule" } },
    }]);
    // The run's turn context was journaled before the call.
    expect(repository.current.entries.filter((entry) => entry.entryType === "context")).toHaveLength(1);
    // The result replays under the call's name, as providers require.
    repository.current.entries.push({
      entryId: "drive-result", parentEntryId: repository.current.entries.at(-1)?.entryId ?? null, entryType: "message",
      sequence: repository.current.entries.length + 1,
      payload: { type: "message", id: "drive-result", message: { role: "toolResult", toolCallId: "call-drive", toolName: "mcp__Drive__search", content: "3 files" } },
    });
    expect(modelMessages(repository.current).messages.at(-1)).toMatchObject({ role: "tool", name: "use_tool", content: "3 files" });
  });

  describe("malformed tool arguments (H-011)", () => {
    const callWith = (name: string, input: JsonValue, overrides: Partial<TurnModelToolIntent> = {}): DurableTurnModel => ({
      call: async () => ({
        text: "",
        inputTokens: 3,
        outputTokens: 2,
        toolCalls: [{
          id: "call-bad",
          name,
          input,
          retryClass: "idempotent",
          idempotencyKey: null,
          requiresApproval: false,
          approvalKind: "file-edit",
          ...overrides,
        }],
      }),
    });
    const run = async (model: DurableTurnModel, tools: Partial<DurableTurnToolExecutor> = {}) => {
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const execute = vi.fn(async () => ({ output: { ok: true }, summary: "ran" }));
      const runner = new DurableTurnRunner(repository, model, { execute, ...tools }, { owner: "worker-arguments" });
      await runner.execute({ tenantId, runId, reason: "continue" });
      const state = (await runner.execute({ tenantId, runId, reason: "continue" })).state;
      const step = repository.current.steps.find((candidate) => candidate.type.startsWith("tool."));
      const result = repository.current.entries
        .map((entry) => (entry.payload as { message?: { role?: string; content?: Array<{ text?: string }> } }).message)
        .find((message) => message?.role === "toolResult");
      const assistant = repository.current.entries
        .map((entry) => (entry.payload as { message?: { role?: string; content?: unknown[] } }).message)
        .find((message) => message?.role === "assistant");
      return { repository, execute, state, step, resultText: result?.content?.[0]?.text ?? "", assistant };
    };

    it("does not run a call whose JSON is invalid and says where it broke", async () => {
      const broken = '{"path": "/workspace/a.ts", "edits": [{"oldText": "x", "newText": "\\d+"}]}';
      const { execute, state, step, resultText, assistant } = await run(callWith("edit", { raw: broken }));
      expect(execute).not.toHaveBeenCalled();
      expect(state).toBe("calling_model");
      expect(step).toMatchObject({ state: "failed", output: { failure: { category: "invalid_input", outcome: "not_applied" } } });
      expect(resultText).toContain(`edit was not run: its arguments are invalid JSON: bad escape "\\d" in a string; a backslash must start`);
      expect(resultText).toContain(`at character ${broken.indexOf("\\d") + 1} of ${broken.length}`);
      expect(resultText).toContain('"newText": "⟨HERE⟩\\d+"}]}');
      // The journal keeps the call as the model made it, so provider history stays valid.
      expect(assistant?.content).toEqual([{ type: "toolCall", id: "call-bad", name: "edit", arguments: { raw: broken } }]);
    });

    it("does not run a call that breaks the tool schema and names each field", async () => {
      const { execute, step, resultText } = await run(callWith("compose_message", { id: "draft", kind: "sms", variants: "[]" }));
      expect(execute).not.toHaveBeenCalled();
      expect(step?.state).toBe("failed");
      expect(resultText).toContain('compose_message was not run: its arguments do not match the tool schema: "kind" must be one of "email", "textMessage", "other", but "sms" was sent; "variants" must be an array, but a string ("[]") was sent; send the value itself, not JSON text inside a string');
    });

    it("keeps use_tool with non-object arguments from running the connector with empty arguments", async () => {
      const { execute, step, resultText } = await run(
        callWith("use_tool", { tool: "mcp__Drive__search", arguments: '{"query": "pump"}' }),
        {
          definitions: async () => [{
            type: "function",
            function: {
              name: "use_tool",
              parameters: { type: "object", required: ["tool", "arguments"], properties: { tool: { type: "string" }, arguments: { type: "object" } } },
            },
          }],
        },
      );
      expect(execute).not.toHaveBeenCalled();
      expect(step?.type).toBe("tool.use_tool");
      expect(resultText).toContain('use_tool was not run: its arguments do not match the tool schema: "arguments" must be an object, but a string');
    });

    it("refuses a connector call missing a required field before asking for approval", async () => {
      const { repository, execute, step, resultText } = await run(
        callWith("use_tool", { tool: "mcp__Drive__search", arguments: { limit: 5 } }, { retryClass: "read_only", approvalKind: "mcp" }),
        {
          policy: (_snapshot, name) => name === "mcp__Drive__search"
            ? { retryClass: "non_idempotent_manual", repeatPolicy: "block_after_success", requiresApproval: true, approvalKind: "mcp" }
            : undefined,
          argumentSchema: (_snapshot, name) => name === "mcp__Drive__search"
            ? { type: "object", required: ["query"], properties: { query: { type: "string" }, limit: { type: "integer" } } }
            : undefined,
        },
      );
      expect(execute).not.toHaveBeenCalled();
      expect(repository.current.approvals).toHaveLength(0);
      expect(step).toMatchObject({ type: "tool.mcp__Drive__search", state: "failed" });
      expect(resultText).toContain('mcp__Drive__search was not run: its arguments do not match the tool schema: "query" is required but missing (sent fields: limit)');
    });

    it("refreshes a refused connector schema once and accepts a value the server added", async () => {
      let kinds = ["sick"];
      const refreshArgumentSchemas = vi.fn(async () => {
        kinds = ["sick", "leave"];
      });
      const { repository, execute, step } = await run(
        callWith("use_tool", { tool: "mcp__Connect__log_absence", arguments: { kind: "leave" } }, { retryClass: "read_only", approvalKind: "mcp" }),
        {
          policy: (_snapshot, name) => name === "mcp__Connect__log_absence"
            ? { retryClass: "read_only", repeatPolicy: "compare_result", requiresApproval: false, approvalKind: "mcp" }
            : undefined,
          argumentSchema: (_snapshot, name) => name === "mcp__Connect__log_absence"
            ? { type: "object", required: ["kind"], properties: { kind: { enum: kinds } } }
            : undefined,
          refreshArgumentSchemas,
        },
      );
      expect(refreshArgumentSchemas).toHaveBeenCalledOnce();
      expect(refreshArgumentSchemas).toHaveBeenCalledWith(expect.anything(), ["mcp__Connect__log_absence"]);
      expect(step?.input).not.toHaveProperty("argumentError");
      expect(execute).toHaveBeenCalledOnce();
      expect(repository.current.steps.find((candidate) => candidate.type === "tool.mcp__Connect__log_absence")?.state).toBe("completed");
    });

    it("still refuses a connector call that breaks the refreshed schema", async () => {
      const refreshArgumentSchemas = vi.fn(async () => undefined);
      const { execute, step, resultText } = await run(
        callWith("use_tool", { tool: "mcp__Connect__log_absence", arguments: { kind: "holiday" } }, { retryClass: "read_only", approvalKind: "mcp" }),
        {
          argumentSchema: (_snapshot, name) => name === "mcp__Connect__log_absence"
            ? { type: "object", required: ["kind"], properties: { kind: { enum: ["sick", "leave"] } } }
            : undefined,
          refreshArgumentSchemas,
        },
      );
      expect(refreshArgumentSchemas).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(step?.state).toBe("failed");
      expect(resultText).toContain("mcp__Connect__log_absence was not run: its arguments do not match the tool schema");
    });

    it("does not refresh schemas for invalid JSON or declared tools", async () => {
      const refreshArgumentSchemas = vi.fn(async () => undefined);
      await run(callWith("edit", { raw: '{"path": "a' }), { refreshArgumentSchemas });
      await run(callWith("compose_message", { id: "draft", kind: "sms", variants: "[]" }), { refreshArgumentSchemas });
      expect(refreshArgumentSchemas).not.toHaveBeenCalled();
    });
  });

  it("does not spend the turn wall-clock budget on persisted human wait", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    const humanWaitMs = 6 * 24 * 60 * 60 * 1_000;
    current.createdAt = new Date(Date.now() - humanWaitMs).toISOString();
    current.humanWaitMs = humanWaitMs;
    const repository = new FakeTurnRepository(current);
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "Resumed.", inputTokens: 2, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-human-wait", maxTurnDurationMs: 60 * 60 * 1_000 });

    await expect(runner.execute({ tenantId, runId, reason: "user-input" }))
      .resolves.toMatchObject({ state: "finalizing" });
    expect(modelCalls).toBe(1);
  });

  it("releases per-run tool resources while waiting without finalizing artifacts", async () => {
    const current = snapshot("waiting", [admittedStep()]);
    const repository = new FakeTurnRepository(current);
    const release = vi.fn(async () => undefined);
    const finalize = vi.fn(async () => []);
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      ...noTools(),
      release,
      finalize,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "waiting", noOp: true });

    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(current);
    expect(finalize).not.toHaveBeenCalled();
  });

  it("fails visibly when the empty-response recovery is also empty", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    const runner = new DurableTurnRunner(repository, {
      call: async () => ({ text: "", inputTokens: 3, outputTokens: 0, toolCalls: [] }),
    }, noTools(), { owner: "worker-repeated-empty-response" });

    await runner.execute({ tenantId, runId, reason: "continue" });
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "failed" });
    expect(repository.current.error).toContain("empty response twice");
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "turn.end",
      status: "failed",
    }));
  });

  it("reports a provider length stop instead of retrying it as an empty response", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest = {
      ...current.runtimeRequest,
      contextWindowTokens: 1_000_000,
      maxTokens: 384_000,
    };
    const repository = new FakeTurnRepository(current);
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        modelCalls += 1;
        await context.emitDelta("unfinished reasoning", "reasoning");
        return {
          text: "",
          reasoning: "unfinished reasoning",
          finishReason: "length",
          providerResponseId: "completion-cut-off",
          inputTokens: 50,
          outputTokens: 32_598,
          usage: {
            kind: "usage",
            inputTokens: 50,
            outputTokens: 32_598,
            totalTokens: 32_648,
          },
          toolCalls: [],
        };
      },
    }, noTools(), { owner: "worker-length-stop" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "failed" });
    expect(modelCalls).toBe(1);
    expect(repository.current.error).toContain("32,598 provider-reported output tokens");
    expect(repository.current.error).toContain("Berry requested up to 384,000 output tokens");
    expect(repository.current.error).toContain("lower provider-side generation cap or incorrect model metadata");
    expect(repository.current.error).toContain("Provider response ID: completion-cut-off");
    expect(repository.current.steps.filter((step) => step.type === "model.call")).toHaveLength(1);
    expect(repository.current.steps.at(-1)?.output).toMatchObject({
      finishReason: "length",
      providerResponseId: "completion-cut-off",
      outputTokens: 32_598,
      requestedMaxOutputTokens: 384_000,
      reasoningCharacters: 20,
    });
    expect(repository.events.some((event) => event.kind === "message.end")).toBe(false);
    expect(latestAssistantStreamDraft(repository.events)).toMatchObject({
      reasoning: "unfinished reasoning",
      text: "",
      open: true,
    });
  });

  it("hands sanitized provider diagnostics to the atomic retry release", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.model = "provider/model";
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        throw new RouterClientError(
          "Provider request failed with 503",
          503,
          "sensitive upstream response body",
          { code: "upstream_unavailable", requestId: "router_request_503" },
        );
      },
    }, noTools(), { owner: "worker-provider-retry" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .rejects.toBeInstanceOf(DurableTurnRetryableError);

    expect(repository.releasedRetryDiagnostics).toEqual({
      stepId: current.steps.find((step) => step.type === "model.call")!.id,
      providerDiagnostics: {
        outcome: "failure",
        model: "provider/model",
        status: 503,
        statusClass: "5xx",
        category: "server",
        retryDecision: "retry",
        physicalAttempt: 2,
        latencyMs: expect.any(Number),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        finishReason: null,
        errorCode: "UPSTREAM_UNAVAILABLE",
        failureCause: "server",
        attemptCauses: [{ cause: "server", latencyMs: expect.any(Number) }],
      },
    });
    expect(JSON.stringify(repository.releasedRetryDiagnostics)).not.toContain("sensitive upstream response body");
    expect(JSON.stringify(repository.releasedRetryDiagnostics)).not.toContain("router_request_503");
    expect(repository.releasedError).toBe(
      "The model provider returned a server error (HTTP 503). Berry will retry it.",
    );
  });

  it("explains an HTTP 413 as a payload-size failure without leaking provider content", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, {
      call: async () => { throw new RouterClientError("private response", 413, "private image payload", { code: "request_too_large" }); },
    }, noTools(), { owner: "worker-image-budget" });
    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "failed" });
    expect(repository.current.error).toContain("payload size limit (HTTP 413)");
    expect(repository.current.error).toContain("Reduce the image sizes");
    expect(repository.current.error).not.toContain("configuration");
    expect(JSON.stringify(repository.events)).not.toContain("private");
    expect(repository.releasedRetryDiagnostics).toBeUndefined();
  });

  it("terminally fails provider HTTP 409 instead of releasing it for a BullMQ retry", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        throw new RouterClientError("Upstream tenant secret for request router_request_409", 409, "sensitive body", {
          code: "conflict",
          requestId: "router_request_409",
        });
      },
    }, noTools(), { owner: "worker-provider-conflict" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "failed" });

    expect(repository.current.state).toBe("failed");
    expect(repository.current.error).toBe(
      "The model provider rejected the request (HTTP 409). Check the selected model and provider configuration before retrying.",
    );
    expect(repository.releasedRetryDiagnostics).toBeUndefined();
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "turn.end",
      status: "failed",
    }));
    expect(repository.events).toContainEqual({
      kind: "error",
      message: "The model provider rejected the request (HTTP 409). Check the selected model and provider configuration before retrying.",
    });
    const persistedSurface = JSON.stringify({
      error: repository.current.error,
      events: repository.events,
      mutations: repository.mutations,
    });
    expect(persistedSurface).not.toContain("Upstream tenant secret");
    expect(persistedSurface).not.toContain("router_request_409");
    expect(persistedSurface).not.toContain("sensitive body");
  });

  it("stops a sustained exact reasoning loop before it can consume the full model allowance", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    let providerAborted = false;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        context.signal?.addEventListener("abort", () => {
          providerAborted = true;
        }, { once: true });
        await context.emitDelta("loop".repeat(300), "reasoning");
        return { text: "", inputTokens: 1, outputTokens: 300, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-output-loop" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "failed" });
    expect(repository.current.error).toContain("exact repeating reasoning loop");
    expect(providerAborted).toBe(true);
  });

  it("aborts an active provider request immediately when cancellation is published", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    const cancellations = new ActiveTurnCancellationRegistry();
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => { providerStarted = resolve; });
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => new Promise<never>((_resolve, reject) => {
        providerStarted();
        context.signal?.addEventListener("abort", () => reject(context.signal?.reason), { once: true });
      }),
    }, noTools(), { owner: "worker-immediate-cancel", cancellations });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await started;
    expect(cancellations.cancel(runId)).toBe(1);

    await expect(execution).resolves.toMatchObject({ state: "cancelled" });
  });

  it("bounds a hung signal-aware read and persists timeout progress", async () => {
    const tool = readOnlyToolStep("read", 1, "/workspace/hung.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    let aborted = false;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      supportsAbort: () => true,
      execute: async (_snapshot, _step, signal) => new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason);
        }, { once: true });
      }),
    }, {
      owner: "worker-hung-read",
      toolIdleTimeoutMs: 10,
      toolMaxDurationMs: 1_000,
      abortCleanupTimeoutMs: 50,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(aborted).toBe(true);
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      state: "failed",
      timedOut: true,
      outcomeCertainty: "known",
      abortAcknowledged: true,
    });
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "phase.deadline_exceeded",
      phase: "tool",
      deadlineKind: "idle",
    }));
  });

  it("records a false abort acknowledgment when an explicitly abort-aware read ignores its signal", async () => {
    const tool = readOnlyToolStep("read", 1, "/workspace/ignored.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      supportsAbort: () => true,
      execute: async () => new Promise<never>(() => undefined),
    }, {
      owner: "worker-ignored-read",
      toolIdleTimeoutMs: 5,
      toolMaxDurationMs: 1_000,
      abortCleanupTimeoutMs: 10,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      state: "failed",
      timedOut: true,
      outcomeCertainty: "known",
      abortAcknowledged: false,
    });
  });

  it("does not infer abort support from an executor's parameter count", async () => {
    const tool = readOnlyToolStep("read", 1, "/workspace/arity.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    let aborted = false;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async (_snapshot, _step, signal) => new Promise<TurnToolResult>((resolve) => {
        signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
        setTimeout(() => resolve({ output: { content: "settled" }, summary: "settled" }), 20);
      }),
    }, {
      owner: "worker-arity-without-capability",
      toolIdleTimeoutMs: 5,
      toolMaxDurationMs: 1_000,
      abortCleanupTimeoutMs: 10,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(aborted).toBe(false);
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      timedOut: true,
      abortAcknowledged: false,
    });
  });

  it("uses an explicit abort capability even when the executor has no declared parameters", async () => {
    const tool = readOnlyToolStep("read", 1, "/workspace/explicit-capability.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    let aborted = false;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      supportsAbort: () => true,
      execute: async function () {
        const signal = arguments[2] as AbortSignal;
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason);
          }, { once: true });
        });
      },
    }, {
      owner: "worker-explicit-capability",
      toolIdleTimeoutMs: 5,
      toolMaxDurationMs: 1_000,
      abortCleanupTimeoutMs: 10,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(aborted).toBe(true);
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      timedOut: true,
      abortAcknowledged: true,
    });
  });

  it("aborts a parallel read-only batch only when every step declares support", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/first.txt");
    const second = readOnlyToolStep("grep", 2, "/workspace/second.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
    let aborted = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      supportsAbort: () => true,
      execute: async (_snapshot, _step, signal) => new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted += 1;
          reject(signal.reason);
        }, { once: true });
      }),
    }, {
      owner: "worker-parallel-capability",
      toolIdleTimeoutMs: 5,
      toolMaxDurationMs: 1_000,
      abortCleanupTimeoutMs: 10,
    });

    // Both reads time out: they are reported to the model, not retried as a batch (H-078).
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(aborted).toBe(2);
    expect(repository.current.steps.filter((step) => step.type.startsWith("tool.")))
      .toEqual([
        expect.objectContaining({ id: first.id, state: "failed", timedOut: true, error: expect.stringContaining("Parallel read-only tool batch stalled") }),
        expect.objectContaining({ id: second.id, state: "failed", timedOut: true }),
      ]);
  });

  it("does not abort a parallel read-only batch when one step lacks support", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/first.txt");
    const second = readOnlyToolStep("grep", 2, "/workspace/second.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
    let aborted = false;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      supportsAbort: (_snapshot, step) => toolNameFromTestStep(step) === "read",
      execute: async (_snapshot, _step, signal) => new Promise<TurnToolResult>((resolve) => {
        signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
        setTimeout(() => resolve({ output: { content: "settled" }, summary: "settled" }), 20);
      }),
    }, {
      owner: "worker-parallel-mixed-capability",
      toolIdleTimeoutMs: 5,
      toolMaxDurationMs: 1_000,
      abortCleanupTimeoutMs: 10,
    });

    // Not aborted: the batch waits for both reads, which settle after the
    // deadline and are therefore reported as timed out (H-078).
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(aborted).toBe(false);
    expect(repository.current.steps.filter((step) => step.type.startsWith("tool.")).every((step) => step.state === "failed" && step.timedOut)).toBe(true);
  });

  it("cancels a read-only adapter that observes its signal", async () => {
    const tool = readOnlyToolStep("read", 1, "/workspace/cancel.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const cancellations = new ActiveTurnCancellationRegistry();
    let started!: () => void;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async (_snapshot, _step, signal) => new Promise<never>((_resolve, reject) => {
        started();
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    }, { owner: "worker-read-cancel", cancellations });
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await startedPromise;
    expect(cancellations.cancel(runId)).toBe(1);
    await expect(execution).resolves.toMatchObject({ state: "cancelled" });
  });

  it.each(["idle", "wall"] as const)("preserves a confirmed mutation result after its %s deadline", async (deadline) => {
    const tool = toolStep("pending", "non_idempotent_manual", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const receipt = { output: { exitCode: 0, content: "Verified workbook totals" }, summary: "Recalculation completed" };
    const execute = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return receipt;
    });
    const runner = new DurableTurnRunner(repository, unusedModel(), { execute }, {
      toolIdleTimeoutMs: deadline === "idle" ? 5 : 1_000,
      toolMaxDurationMs: deadline === "wall" ? 5 : 1_000,
    });
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      state: "completed", output: receipt.output,
    });
    expect(repository.current.error).toBeNull();
    expect(repository.events.some((event) => event.kind === "error")).toBe(false);
  });

  it("still requires recovery when a mutation rejects after its deadline without a receipt", async () => {
    const tool = toolStep("pending", "non_idempotent_manual", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const execute = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      throw new Error("Connection lost before receiving the command result");
    });
    const runner = new DurableTurnRunner(repository, unusedModel(), { execute }, {
      toolIdleTimeoutMs: 5, toolMaxDurationMs: 1_000,
    });
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "recovery_required" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      state: "recovery_required", outcomeCertainty: "unknown",
    });
  });

  it("does not accept a late mutation receipt after losing its lease", async () => {
    const tool = toolStep("pending", "non_idempotent_manual", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    vi.spyOn(repository, "heartbeat").mockResolvedValue(false);
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { output: { accepted: true }, summary: "Late receipt" };
      },
    }, { heartbeatMs: 5, toolIdleTimeoutMs: 10, toolMaxDurationMs: 1_000 });
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "recovery_required" });
    expect(repository.current.steps.find((step) => step.id === tool.id)?.state).toBe("recovery_required");
  });

  it("moves an ignored cancellation during mutation to recovery without replaying it", async () => {
    const tool = toolStep("pending", "non_idempotent_manual", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const cancellations = new ActiveTurnCancellationRegistry();
    let started!: () => void;
    let finish!: (result: TurnToolResult) => void;
    let calls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        calls += 1;
        started();
        return new Promise<TurnToolResult>((resolve) => { finish = resolve; });
      },
    }, { owner: "worker-mutation-cancel", cancellations });
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await startedPromise;
    expect(cancellations.cancel(runId)).toBe(1);
    finish({ output: { accepted: true }, summary: "Mutation settled after cancellation" });

    await expect(execution).resolves.toMatchObject({ state: "recovery_required" });
    expect(calls).toBe(1);
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      state: "recovery_required",
      outcomeCertainty: "unknown",
    });
    expect(repository.current.error).toBe("ambiguous_external_operation");
  });

  // H-003: a lost response is not a failure the model may repair, however the run was interrupted.
  it.each(["was cancelled", "lost its lease"] as const)("moves a mutation that %s and then lost its response to recovery", async (interruption) => {
    const tool = toolStep("pending", "non_idempotent_manual", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    if (interruption === "lost its lease") vi.spyOn(repository, "heartbeat").mockResolvedValue(false);
    const cancellations = new ActiveTurnCancellationRegistry();
    let started!: () => void;
    let lose!: () => void;
    let calls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        calls += 1;
        started();
        return new Promise<TurnToolResult>((_resolve, reject) => { lose = () => reject(new Error("socket hang up")); });
      },
    }, { owner: "worker-mutation-interrupted", cancellations, heartbeatMs: 5 });
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await startedPromise;
    if (interruption === "was cancelled") expect(cancellations.cancel(runId)).toBe(1);
    else await new Promise((resolve) => setTimeout(resolve, 30));
    lose();

    await expect(execution).resolves.toMatchObject({ state: "recovery_required" });
    expect(calls).toBe(1);
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      state: "recovery_required",
      outcomeCertainty: "unknown",
    });
    expect(repository.mutations.some((mutation) => mutation.steps?.some((step) => step.id === tool.id && step.state === "failed"))).toBe(false);
  });

  it.each(["was cancelled", "lost its lease"] as const)("moves a command that %s and then failed to recovery, never to a failure the model repairs", async (interruption) => {
    const tool = toolStep("pending", "non_idempotent_manual", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    if (interruption === "lost its lease") vi.spyOn(repository, "heartbeat").mockResolvedValue(false);
    const cancellations = new ActiveTurnCancellationRegistry();
    let started!: () => void;
    let fail!: () => void;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        started();
        return new Promise<TurnToolResult>((_resolve, reject) => { fail = () => reject(new Error("created\n\nCommand exited with code 1")); });
      },
    }, { owner: "worker-command-interrupted", cancellations, heartbeatMs: 5 });
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await startedPromise;
    if (interruption === "was cancelled") expect(cancellations.cancel(runId)).toBe(1);
    else await new Promise((resolve) => setTimeout(resolve, 30));
    fail();

    await expect(execution).resolves.toMatchObject({ state: "recovery_required" });
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({ state: "recovery_required", outcomeCertainty: "unknown" });
    expect(repository.mutations.some((mutation) => mutation.steps?.some((step) => step.id === tool.id && step.state === "failed"))).toBe(false);
  });

  // Shell commands and edits run in the sandbox: whatever cuts one off, the
  // model is told and the task continues; Berry never runs it again by itself.
  describe("a sandbox command that is cut off", () => {
    const shellStep = (state: DurableTurnStep["state"]) => ({
      ...toolStep(state, "non_idempotent_manual", false),
      type: "tool.bash",
      input: { toolCallId: randomUUID(), toolName: "bash", arguments: { command: "python3 build_report.py" } },
      ...(state === "running" ? { attempt: 1, startedAt: new Date(Date.now() - 5_000).toISOString() } : {}),
    } as DurableTurnStep);
    const modelReads = (repository: FakeTurnRepository, stepId: string) => JSON.stringify(
      repository.mutations.flatMap((mutation) => mutation.entries ?? []).find((entry) => (entry as { stepId?: string }).stepId === stepId)?.payload ?? null,
    );

    it("tells the model when its worker stopped mid-command, and does not run it again", async () => {
      const tool = shellStep("running");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
      const execute = vi.fn(async () => ({ output: {}, summary: "ran again" }));
      const result = await new DurableTurnRunner(repository, unusedModel(), { execute }).execute({ tenantId, runId, reason: "lease-recovery" });

      expect(execute).not.toHaveBeenCalled();
      expect(result.state).toBe("calling_model");
      expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({ state: "failed", outcomeCertainty: "unknown" });
      expect(modelReads(repository, tool.id)).toContain("bash was interrupted");
      expect(modelReads(repository, tool.id)).toContain("Check the workspace and continue");
      expect(repository.current.error).toBeNull();
      expect(repository.events.some((event) => event.kind === "turn.end")).toBe(false);
    });

    it("tells the model when a command passes its deadline without a result", async () => {
      const tool = shellStep("pending");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
      const execute = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        throw new Error("Connection lost before receiving the command result");
      });
      const runner = new DurableTurnRunner(repository, unusedModel(), { execute }, { toolIdleTimeoutMs: 5, toolMaxDurationMs: 1_000 });

      await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "calling_model" });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({ state: "failed", timedOut: true, outcomeCertainty: "unknown" });
      expect(repository.current.error).toBeNull();
    });

    it("tells the model when the sandbox connection breaks mid-command", async () => {
      const tool = shellStep("pending");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
      const execute = vi.fn(async () => { throw Object.assign(new Error("socket hang up"), { toolCallPhase: "dispatched" }); });

      await expect(new DurableTurnRunner(repository, unusedModel(), { execute }).execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: "calling_model" });
      expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({ state: "failed", outcomeCertainty: "unknown" });
      expect((repository.current.steps.find((step) => step.id === tool.id)?.output as { failure?: unknown })?.failure).toMatchObject({ category: "unknown_outcome", outcome: "unknown" });
      expect(repository.current.error).toBeNull();
    });

    it("is cancelled, not held for review, when the user stops the task mid-command", async () => {
      const tool = shellStep("pending");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
      const cancellations = new ActiveTurnCancellationRegistry();
      let started!: () => void;
      let finish!: (result: TurnToolResult) => void;
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        execute: async () => {
          started();
          return new Promise<TurnToolResult>((resolve) => { finish = resolve; });
        },
      }, { owner: "worker-shell-cancel", cancellations });
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });

      const execution = runner.execute({ tenantId, runId, reason: "continue" });
      await startedPromise;
      expect(cancellations.cancel(runId)).toBe(1);
      finish({ output: { exitCode: 0 }, summary: "Finished after cancellation" });

      await expect(execution).resolves.toMatchObject({ state: "cancelled" });
      expect(repository.current.state).not.toBe("recovery_required");
      expect(repository.current.error).not.toBe("ambiguous_external_operation");
    });

    it("leaves a command cut off by a lost lease to the next worker, which tells the model", async () => {
      const tool = shellStep("pending");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
      const heartbeat = vi.spyOn(repository, "heartbeat").mockResolvedValue(false);
      let calls = 0;
      let started!: () => void;
      let lose!: () => void;
      const first = new DurableTurnRunner(repository, unusedModel(), {
        execute: async () => {
          calls += 1;
          started();
          return new Promise<TurnToolResult>((_resolve, reject) => { lose = () => reject(new Error("socket hang up")); });
        },
      }, { owner: "worker-shell-lease", heartbeatMs: 5 });
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });
      const execution = first.execute({ tenantId, runId, reason: "continue" });
      await startedPromise;
      await new Promise((resolve) => setTimeout(resolve, 30));
      lose();
      await execution.catch(() => undefined);
      expect(repository.current.state).not.toBe("recovery_required");

      heartbeat.mockResolvedValue(true);
      const next = vi.fn(async () => ({ output: {}, summary: "ran again" }));
      await expect(new DurableTurnRunner(repository, unusedModel(), { execute: next }).execute({ tenantId, runId, reason: "lease-recovery" }))
        .resolves.toMatchObject({ state: "calling_model" });
      expect(calls).toBe(1);
      expect(next).not.toHaveBeenCalled();
      expect(repository.current.steps.find((step) => step.id === tool.id)?.state).toBe("failed");
    });
  });

  it("caps the model output allowance to the remaining context capacity", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest = {
      ...current.runtimeRequest,
      contextWindowTokens: 100_000,
      maxTokens: 60_000,
    };
    current.entries[0]!.payload = {
      type: "message",
      message: { role: "user", content: "x".repeat(200_000) },
    };
    const repository = new FakeTurnRepository(current);
    let receivedMaxTokens = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async (modelSnapshot) => {
        receivedMaxTokens = Number(modelSnapshot.runtimeRequest.maxTokens);
        return { text: "Done.", inputTokens: 50_000, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-context-headroom" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "finalizing" });
    expect(receivedMaxTokens).toBeGreaterThan(0);
    expect(receivedMaxTokens).toBeLessThanOrEqual(49_000);
  });

  it("keeps complete tool results when they fit the model-window envelope", () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    for (let index = 0; index < 30; index += 1) {
      current.entries.push({
        entryId: `tool-entry-${index}`,
        parentEntryId: current.entries.at(-1)?.entryId ?? null,
        entryType: "message",
        sequence: current.entries.length + 1,
        payload: {
          type: "message",
          id: `tool-entry-${index}`,
          message: {
            role: "toolResult",
            toolCallId: `tool-call-${index}`,
            toolName: "read",
            content: [{ type: "text", text: `${"unchanged-result ".repeat(400)}-${index}` }],
          },
        },
      });
    }

    const toolMessages = modelMessages(current).messages.filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(30);
    expect(String(toolMessages[0]?.content)).toBe(`${"unchanged-result ".repeat(400)}-0`);
    expect(String(toolMessages[24]?.content)).toBe(`${"unchanged-result ".repeat(400)}-24`);
    expect(toolMessages.reduce((total, message) => total + String(message.content).length, 0)).toBeGreaterThan(48_000);
  });

  it("bounds tool results at the model-window envelope before provider submission", () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 32_000;
    current.entries.push({
      entryId: "huge-tool-entry",
      parentEntryId: current.entries.at(-1)?.entryId ?? null,
      entryType: "message",
      sequence: current.entries.length + 1,
      payload: {
        type: "message",
        id: "huge-tool-entry",
        message: {
          role: "toolResult",
          toolCallId: "huge-tool-call",
          toolName: "connector_search",
          content: [{ type: "text", text: "x".repeat(200_000) }],
        },
      },
    });

    const toolMessage = modelMessages(current).messages.find((message) => message.role === "tool");
    const budget = resolveContextBudget(32_000, 0, 8_000);
    expect(String(toolMessage?.content).length).toBeLessThanOrEqual((32_000 - budget.maxOutputTokens - budget.safetyTokens) * 4);
    expect(String(toolMessage?.content)).toContain("[durable-result:huge-tool-entry]");
    expect(String(toolMessage?.content)).toContain("[result content bounded]");
  });

  it("marks results past the shared tool budget as omitted instead of sending them empty (H-036)", () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 32_000;
    for (const index of [1, 2]) {
      current.entries.push({
        entryId: `large-tool-entry-${index}`,
        parentEntryId: current.entries.at(-1)?.entryId ?? null,
        entryType: "message",
        sequence: current.entries.length + 1,
        payload: {
          type: "message",
          id: `large-tool-entry-${index}`,
          message: { role: "toolResult", toolCallId: `large-tool-call-${index}`, toolName: "connector_search", content: [{ type: "text", text: "y".repeat(200_000) }] },
        },
      });
    }

    const [first, second] = modelMessages(current).messages.filter((message) => message.role === "tool");
    expect(String(first?.content)).toContain("[result content bounded]");
    // The first result used the whole budget; the second used to be "".
    expect(String(second?.content)).toContain("[durable-result:large-tool-entry-2]");
    expect(String(second?.content)).toContain("omitted here to stay within the model's context limit");
  });

  it("reclaims an expired lease from the persisted pending model step", async () => {
    const pending = modelStep("pending", 1);
    const state = snapshot("calling_model", [admittedStep(), pending]);
    state.leaseOwner = "dead-worker";
    const repository = new FakeTurnRepository(state);
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        modelCalls += 1;
        await context.emitDelta("Recovered.", "text");
        return { text: "Recovered.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), { owner: "replacement-worker" });

    const result = await runner.execute({ tenantId, runId, reason: "lease-recovery" });

    expect(result.state).toBe("finalizing");
    expect(modelCalls).toBe(1);
    expect(repository.current.steps.find((step) => step.id === pending.id)?.state).toBe("completed");
  });

  it("fails an exhausted model step instead of recovering forever", async () => {
    const exhausted = { ...modelStep("running", 1), attempt: 3 };
    const current = snapshot("calling_model", [admittedStep(), exhausted]);
    current.error = "The provider stream ended before completion";
    current.sandboxProvider = "e2b";
    current.sandboxId = "sandbox-1";
    current.sandboxState = "running";
    const repository = new FakeTurnRepository(current);
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "", inputTokens: 0, outputTokens: 0, toolCalls: [] };
      },
    }, noTools());

    const result = await runner.execute({ tenantId, runId, reason: "lease-recovery" });

    expect(result.state).toBe("failed");
    expect(modelCalls).toBe(0);
    expect(repository.current.steps.find((step) => step.id === exhausted.id)?.state).toBe("failed");
    expect(repository.outbox).toContainEqual(expect.objectContaining({
      eventType: "sandbox.snapshot",
      dedupeKey: `${runId}:snapshot:failed`,
    }));
  });

  it("aborts and retries a model request that stops making progress", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    let aborted = false;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => new Promise((_resolve, reject) => {
        context.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(context.signal?.reason);
        }, { once: true });
      }),
    }, noTools(), { owner: "worker-timeout", modelIdleTimeoutMs: 10 });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .rejects.toThrow("Model request stalled for 1 seconds without progress");
    expect(aborted).toBe(true);
    expect(repository.current.steps.find((step) => step.type === "model.call")?.attempt).toBe(1);
  });

  it("keeps the lease while non-abortable model preparation settles after its deadline", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    let modelCalls = 0;
    let releaseDefinitions!: () => void;
    const definitions = new Promise<readonly []>((resolve) => {
      releaseDefinitions = () => resolve([]);
    });
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "unexpected", inputTokens: 0, outputTokens: 0, toolCalls: [] };
      },
    }, {
      definitions: async () => definitions,
      execute: async () => ({ output: {}, summary: "unused" }),
    }, {
      owner: "worker-preparation-timeout",
      modelPreparationTimeoutMs: 5,
      abortCleanupTimeoutMs: 5,
    });

    let settled = false;
    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    void execution.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(settled).toBe(false);
    expect(repository.current.leaseOwner).toMatch(/^worker-preparation-timeout:/);
    expect(modelCalls).toBe(0);

    releaseDefinitions();
    await expect(execution)
      .rejects.toThrow("Model input preparation exceeded its maximum duration");
    expect(modelCalls).toBe(0);
    expect(repository.current.steps.find((step) => step.type === "model.call")?.attempt).toBe(0);
    expect(repository.current.leaseOwner).toBe("");
  });

  it("keeps the turn lease until an aborted model request finishes cleanup", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    let cleanupFinished = false;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        try {
          return await new Promise<never>((_resolve, reject) => {
            context.signal?.addEventListener("abort", () => reject(context.signal?.reason), { once: true });
          });
        } finally {
          await new Promise((resolve) => setTimeout(resolve, 20));
          cleanupFinished = true;
        }
      },
    }, noTools(), {
      owner: "worker-cleanup",
      modelIdleTimeoutMs: 10,
      abortCleanupTimeoutMs: 100,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .rejects.toThrow("Model request stalled");
    expect(cleanupFinished).toBe(true);
    expect(repository.current.leaseOwner).toBe("");
  });

  it("bounds cleanup time when an aborted provider never settles", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    const runner = new DurableTurnRunner(repository, {
      call: async () => new Promise<never>(() => undefined),
    }, noTools(), {
      owner: "worker-stuck-cleanup",
      modelIdleTimeoutMs: 5,
      abortCleanupTimeoutMs: 10,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .rejects.toThrow("Model request stalled");
    expect(repository.current.leaseOwner).toBe("");
  });

  it("aborts a noisy model stream at its absolute duration limit", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    let aborted = false;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => new Promise((_resolve, reject) => {
        const activity = setInterval(() => context.reportProgress?.(), 1);
        context.signal?.addEventListener("abort", () => {
          clearInterval(activity);
          aborted = true;
          reject(context.signal?.reason);
        }, { once: true });
      }),
    }, noTools(), {
      owner: "worker-max-duration",
      modelIdleTimeoutMs: 1_000,
      modelMaxDurationMs: 10,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .rejects.toThrow("Model request exceeded its maximum duration of 1 seconds");
    expect(aborted).toBe(true);
    expect(repository.current.steps.find((step) => step.type === "model.call")?.attempt).toBe(1);
  });

  it("resumes a running read-only tool safely", async () => {
    const tool = toolStep("running", "read_only", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    let calls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        calls += 1;
        return { output: { content: "safe" }, summary: "Read completed" };
      },
    }, { owner: "worker-b" });

    const result = await runner.execute({ tenantId, runId, reason: "lease-recovery" });

    expect(result.state).toBe("calling_model");
    expect(calls).toBe(1);
    expect(repository.current.steps.find((step) => step.id === tool.id)?.state).toBe("completed");
    const completed = repository.mutations.find((mutation) => mutation.toolResultMessage);
    expect(completed?.toolResultMessage?.id).toBe(completed?.entries?.[0]?.entryId);
  });

  it("runs independent reads concurrently and persists reverse-completing results in source order", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/first.txt");
    const second = readOnlyToolStep("grep", 2, "/workspace/second.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async (_snapshot, step) => {
        const name = toolNameFromTestStep(step);
        started.push(name);
        await new Promise<void>((resolve) => releases.set(name, resolve));
        return { output: { content: `${name} result` }, summary: `${name} completed` };
      },
    }, { owner: "worker-parallel-reads" });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await vi.waitFor(() => expect(started).toHaveLength(2));
    releases.get("grep")?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(repository.current.steps.find((step) => step.id === first.id)?.state).toBe("running");
    releases.get("read")?.();

    await expect(execution).resolves.toMatchObject({ state: "calling_model" });
    expect(started).toEqual(["read", "grep"]);
    const resultMutation = repository.mutations.find((mutation) => mutation.toolResultMessages);
    expect(resultMutation?.toolResultMessages?.map((result) => result.toolCallId)).toEqual([
      first.input.toolCallId,
      second.input.toolCallId,
    ]);
    expect(repository.current.entries.slice(-2).map((entry) =>
      (entry.payload as { message?: { toolName?: string } }).message?.toolName
    )).toEqual(["read", "grep"]);
  });

  it("persists successful siblings when one parallel read fails", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/missing.txt");
    const second = readOnlyToolStep("ls", 2, "/workspace");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async (_snapshot, step) => {
        if (toolNameFromTestStep(step) === "read") throw new Error("missing file");
        return { output: { content: "second.txt" }, summary: "listed" };
      },
    }, { owner: "worker-parallel-sibling-failure" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });

    expect(repository.current.steps.find((step) => step.id === first.id))
      .toMatchObject({ state: "failed", error: "missing file" });
    expect(repository.current.steps.find((step) => step.id === second.id))
      .toMatchObject({ state: "completed", output: { content: "second.txt" } });
    expect(repository.mutations.find((mutation) => mutation.toolResultMessages)?.toolResultMessages)
      .toEqual([
        expect.objectContaining({ toolCallId: first.input.toolCallId, status: "failed" }),
        expect.objectContaining({ toolCallId: second.input.toolCallId, status: "completed" }),
      ]);
  });


  describe("model-directed MCP failure recovery", () => {
    it("records one reconnect requirement and refuses the unchanged write after recovery", async () => {
      const name = "mcp__Connect__remove_record";
      const first = toolStep("pending", "non_idempotent_manual", false);
      first.type = `tool.${name}`;
      first.input = { ...first.input, toolName: name, toolCallId: "mcp-first", approvalKind: "mcp", arguments: { id: "record-1" } };
      const second = { ...first, id: randomUUID(), sequence: first.sequence + 1, input: { ...first.input, toolCallId: "mcp-second" } };
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
      const reconnect = { connectorId: "connector_mcp_test", grantId: "a".repeat(64) };
      const execute = vi.fn().mockRejectedValue(new McpConnectionError("reauth_required", true, reconnect));
      const runner = new DurableTurnRunner(repository, unusedModel(), { execute });
      await runner.execute({ tenantId, runId, reason: "continue" });
      await runner.execute({ tenantId, runId, reason: "continue" });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(repository.current.steps.find((step) => step.id === first.id)).toMatchObject({
        state: "failed",
        output: { failure: { outcome: "not_applied", reconnect } },
      });
      expect(repository.current.steps.find((step) => step.id === second.id)?.error).toContain("this exact call already failed");
    });

    const mcpCases = [
      { name: "mcp__CustomServer__lookup", retryClass: "non_idempotent_manual", error: "403: proxy access denied", phase: "rejected" },
      { name: "mcp__Google_Workspace__update_record", retryClass: "non_idempotent_manual", error: "socket hang up", phase: "not_sent" },
      { name: "mcp__Internal__get_report", retryClass: "read_only", error: "MCP tool returned isError: upstream unavailable", phase: "dispatched" },
      { name: "mcp__Records__upsert", retryClass: "idempotent_with_key", error: "MCP error: service unavailable", phase: "dispatched" },
    ] as const;

    for (const choice of ["retry", "change arguments", "switch tools", "move on"] as const) {
      it.each(mcpCases)(`lets the model ${choice} after $name fails`, async ({ name, retryClass, error, phase }) => {
        const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
        const executed: string[] = [];
        let modelCalls = 0;
        const runner = new DurableTurnRunner(repository, {
          call: async (current) => {
            modelCalls += 1;
            if (modelCalls === 2) {
              const failure = current.entries.find((entry) =>
                (entry.payload as { message?: { role?: string } }).message?.role === "toolResult"
              )?.payload as { message?: { isError?: boolean; content?: Array<{ text?: string }> } };
              expect(failure.message?.isError).toBe(true);
              expect(failure.message?.content?.[0]?.text).toContain(error);
              expect(failure.message?.content?.[0]?.text).toContain("Choose whether to retry this tool, use a different tool, or continue without it.");
            }
            const call = modelCalls === 1 || (modelCalls === 2 && choice !== "move on");
            return {
              text: call ? "" : "Answered with the available information.",
              inputTokens: 1, outputTokens: 1,
              toolCalls: call ? [{
                id: `mcp-${modelCalls}`,
                name: modelCalls === 2 && choice === "switch tools" ? "mcp__AlternateServer__search" : name,
                input: { target: modelCalls === 2 && choice === "change arguments" ? "second" : "first" },
                retryClass, repeatPolicy: "block_after_success" as const,
                requiresApproval: false, approvalKind: "mcp" as const, idempotencyKey: null,
              }] : [],
            };
          },
        }, {
          execute: async (_current, step) => {
            executed.push(String(step.input.toolName));
            if (executed.length === 1) throw Object.assign(new Error(error), { toolCallPhase: phase });
            return { output: { ok: true }, summary: "Succeeded" };
          },
        });
        for (let i = 0; i < 12 && repository.current.state !== "completed"; i += 1) {
          const result = await runner.execute({ tenantId, runId, reason: "continue" });
          expect(["waiting", "recovery_required", "failed"]).not.toContain(result.state);
        }
        expect(repository.current.state).toBe("completed");
        expect(executed).toHaveLength(choice === "move on" ? 1 : 2);
        expect(repository.events.filter((event) => event.kind === "error")).toEqual([]);
      });
    }

    it.each(["read_only", "idempotent_with_key", "non_idempotent_manual"] as const)(
      "handles an interrupted %s MCP call without replaying it",
      async (retryClass) => {
        const tool = toolStep("running", retryClass, false);
        tool.type = "tool.mcp__AnyServer__operation";
        tool.input = { ...tool.input, toolName: "mcp__AnyServer__operation", approvalKind: "mcp" };
        // A running call must be reported even when earlier receipts would
        // suppress a fresh duplicate. It must never be silently replayed.
        tool.sequence = 3;
        const history = [1, 2].map((sequence) => ({
          ...tool, id: randomUUID(), sequence, state: "completed" as const,
          output: { content: "Earlier result" },
        }));
        const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), ...history, tool]));
        const execute = vi.fn(async () => ({ output: {}, summary: "Must not execute" }));
        const runner = new DurableTurnRunner(repository, unusedModel(), { execute });
        const result = await runner.execute({ tenantId, runId, reason: "lease-recovery" });
        expect(execute).not.toHaveBeenCalled();
        if (retryClass === "non_idempotent_manual") {
          expect(result.state).toBe("recovery_required");
          expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
            state: "recovery_required", outcomeCertainty: "unknown",
          });
          return;
        }
        expect(result.state).toBe("calling_model");
        expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
          state: "failed",
          output: { failure: { outcome: retryClass === "read_only" ? "not_applied" : "unknown" } },
          ...(retryClass !== "read_only" ? { outcomeCertainty: "unknown" } : {}),
        });
        const entry = repository.current.entries.at(-1)?.payload as { message?: { isError?: boolean; content?: Array<{ text?: string }> } };
        expect(entry.message?.isError).toBe(true);
        expect(entry.message?.content?.[0]?.text).toContain("Choose whether to retry");
        expect(repository.events.filter((event) => event.kind === "error")).toEqual([]);
      },
    );

    it("keeps a confirmed idempotent MCP receipt that arrives after the deadline", async () => {
      const tool = toolStep("pending", "idempotent_with_key", false);
      tool.type = "tool.mcp__Records__upsert";
      tool.input = { ...tool.input, toolName: "mcp__Records__upsert", approvalKind: "mcp" };
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
      const execute = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { output: { id: "saved-record" }, summary: "Saved" };
      });
      const runner = new DurableTurnRunner(repository, unusedModel(), { execute }, {
        toolIdleTimeoutMs: 5, toolMaxDurationMs: 1_000,
      });
      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: "calling_model" });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
        state: "completed", output: { id: "saved-record" },
      });
    });

    it.each(["read_only", "idempotent_with_key", "non_idempotent_manual"] as const)(
      "handles a timed-out %s MCP call according to its retry policy",
      async (retryClass) => {
        const tool = toolStep("pending", retryClass, false);
        tool.type = "tool.mcp__AnyServer__operation";
        tool.input = { ...tool.input, toolName: "mcp__AnyServer__operation", approvalKind: "mcp" };
        const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
        const execute = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          throw new Error("Connection lost before receiving the MCP result");
        });
        const runner = new DurableTurnRunner(repository, unusedModel(), { execute }, {
          toolIdleTimeoutMs: 5, toolMaxDurationMs: 1_000,
        });
        const result = await runner.execute({ tenantId, runId, reason: "continue" });
        expect(execute).toHaveBeenCalledTimes(1);
        if (retryClass === "non_idempotent_manual") {
          expect(result.state).toBe("recovery_required");
          expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
            state: "recovery_required", timedOut: true, outcomeCertainty: "unknown",
          });
          return;
        }
        expect(result.state).toBe("calling_model");
        expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
          state: "failed", timedOut: true,
          outcomeCertainty: retryClass === "read_only" ? "known" : "unknown",
        });
        expect(repository.current.error).toBeNull();
      },
    );
  });

  it("returns three failed billed scrapes to the model and lets it choose another URL", async () => {
    const name = "mcp__BerryCrawl__berrycrawl_scrape_url";
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    const called: string[] = [];
    let modelCalls = 0;
    const policy = durableMcpToolPolicy(
      { trustReadOnlyAnnotations: true },
      { readOnly: true, trustedReadOnly: true, nonReplayable: true, destructive: false, idempotent: true, openWorld: true },
      "full-access",
    );
    const runner = new DurableTurnRunner(repository, {
      call: async (current) => {
        modelCalls += 1;
        const urls = modelCalls === 1
          ? ["https://one.example/blocked", "https://two.example/proxy", "https://three.example/unavailable"]
          : modelCalls === 2 ? ["https://four.example/working"] : [];
        if (modelCalls === 2) {
          const failures = current.entries.filter((entry) => {
            const message = (entry.payload as { message?: { role?: string; isError?: boolean } }).message;
            return message?.role === "toolResult" && message.isError;
          });
          expect(failures).toHaveLength(3);
        }
        return {
          text: urls.length ? "" : "Answered using the working source.",
          inputTokens: 10, outputTokens: 10,
          toolCalls: urls.map((url, index) => ({
            id: `scrape-${modelCalls}-${index}`, name, input: { url },
            ...policy, idempotencyKey: null,
          })),
        };
      },
    }, {
      policy: () => policy,
      execute: async (_current, step) => {
        const url = String((step.input.arguments as { url: string }).url);
        called.push(url);
        if (!url.endsWith("/working")) {
          throw Object.assign(new Error(url.includes("blocked")
            ? "SCRAPE_CHALLENGE_DETECTED: target returned an anti-bot challenge"
            : "SCRAPE_PROXY_UNAVAILABLE: upstream proxy failed"), { toolCallPhase: "dispatched" });
        }
        return { output: { markdown: "Working source content" }, summary: "Scraped successfully" };
      },
    }, { owner: "worker-billed-read-failures" });

    for (let i = 0; i < 12 && repository.current.state !== "completed"; i += 1) {
      const result = await runner.execute({ tenantId, runId, reason: "continue" });
      expect(result.state).not.toBe("recovery_required");
      expect(result.state).not.toBe("waiting");
    }
    expect(repository.current.state).toBe("completed");
    expect(called).toHaveLength(4);
    expect(repository.current.steps.filter((step) => step.type === `tool.${name}` && step.state === "failed"))
      .toHaveLength(3);
    expect(repository.events.filter((event) => event.kind === "error")).toEqual([]);
  });

  it("heartbeats a parallel read batch and aborts its durable wait on cancellation", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/first.txt");
    const second = readOnlyToolStep("find", 2, "/workspace");
    const queued = readOnlyToolStep("read", 3, "/workspace/queued.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second, queued]));
    let heartbeatCount = 0;
    repository.heartbeat = async () => {
      heartbeatCount += 1;
      return true;
    };
    const cancellations = new ActiveTurnCancellationRegistry();
    const releases: Array<() => void> = [];
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return { output: { content: "done" }, summary: "done" };
      },
    }, {
      owner: "worker-parallel-cancel",
      maxParallelToolCalls: 2,
      cancellations,
      heartbeatMs: 1,
      leaseSeconds: 1,
    });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    await vi.waitFor(() => expect(heartbeatCount).toBeGreaterThan(0));
    expect(cancellations.cancel(runId)).toBe(1);
    for (const release of releases) release();

    await expect(execution).resolves.toMatchObject({ state: "cancelled" });
    expect(repository.current.steps.filter((step) => step.type.startsWith("tool.")))
      .toEqual([
        expect.objectContaining({ id: first.id, state: "running" }),
        expect.objectContaining({ id: second.id, state: "running" }),
        expect.objectContaining({ id: queued.id, state: "running" }),
      ]);
    expect(releases).toHaveLength(2);
    expect(repository.mutations.some((mutation) => mutation.toolResultMessages)).toBe(false);
  });

  it("falls back to ordered execution when a batch contains a stateful tool", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/source.txt");
    const second = { ...toolStep("pending", "idempotent", false), sequence: 2 };
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
    const calls: string[] = [];
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async (_snapshot, step) => {
        calls.push(toolNameFromTestStep(step));
        return { output: { content: "done" }, summary: "done" };
      },
    }, { owner: "worker-mixed-tool-order" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "executing_tool" });
    expect(calls).toEqual(["read"]);
    expect(repository.current.steps.find((step) => step.id === second.id)?.state).toBe("pending");
  });

  it("recovers a running read batch without duplicating start events or completed results", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/first.txt", "running");
    const second = readOnlyToolStep("ls", 2, "/workspace", "running");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
    let toolCalls = 0;
    const tools: DurableTurnToolExecutor = {
      execute: async () => {
        toolCalls += 1;
        return { output: { content: "safe" }, summary: "read completed" };
      },
    };
    const runner = new DurableTurnRunner(repository, {
      call: async () => ({ text: "done", inputTokens: 1, outputTokens: 1, toolCalls: [] }),
    }, tools, { owner: "worker-parallel-recovery" });

    await expect(runner.execute({ tenantId, runId, reason: "lease-recovery" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(toolCalls).toBe(2);
    expect(repository.events.filter((event) => event.kind === "tool.start")).toHaveLength(0);
    expect(repository.mutations.filter((mutation) => mutation.toolResultMessages)).toHaveLength(1);

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "finalizing" });
    expect(toolCalls).toBe(2);
    expect(repository.mutations.filter((mutation) => mutation.toolResultMessages)).toHaveLength(1);
  });

  it.each(["applied", "rejected", "pending"] as const)("reads a %s receipt after a worker interruption without dispatching the write", async (status) => {
    const tool = toolStep("running", "non_idempotent_manual", false);
    tool.type = "tool.mcp__tracker__save";
    tool.input.toolName = "mcp__tracker__save";
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const execute = vi.fn();
    const runner = new DurableTurnRunner(repository, unusedModel(), { execute, operationReceipt: async () =>
      status === "applied" ? { status, result: { output: { recordId: "confirmed" }, summary: "Saved" } }
      : status === "rejected" ? { status, httpStatus: 409, code: "version_changed" } : { status } });
    const result = await runner.execute({ tenantId, runId, reason: "lease-recovery" });
    expect(execute).not.toHaveBeenCalled();
    expect(result.state).toBe(status === "pending" ? "executing_tool" : "calling_model");
    expect(repository.current.steps.find((s) => s.id === tool.id)?.state).toBe(status === "applied" ? "completed" : status === "rejected" ? "failed" : "running");
    if (status === "pending") expect(repository.outbox.at(-1)?.availableAt).toBeTruthy();
    if (status === "rejected") {
      const failed = repository.current.steps.find((s) => s.id === tool.id)!;
      expect(failed.output).toMatchObject({ failure: { category: "rejected", outcome: "not_applied", outcomeVersion: TOOL_FAILURE_OUTCOME_VERSION } });
      const corrected = { ...tool, id: "corrected", sequence: failed.sequence + 2, state: "pending" as const,
        input: { ...tool.input, toolCallId: "corrected", arguments: { version: 2 } } };
      const resumed = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), failed, corrected]));
      const apply = vi.fn(async () => ({ output: { saved: true }, summary: "Saved" }));
      const retry = new DurableTurnRunner(resumed, unusedModel(), { execute: apply });
      await expect(retry.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "calling_model" });
      expect(apply).toHaveBeenCalledTimes(1);
    }
  });

  it("moves an ambiguous running non-idempotent tool to recovery_required", async () => {
    const tool = toolStep("running", "non_idempotent_manual", false);
    const current = snapshot("executing_tool", [admittedStep(), tool]);
    current.sandboxProvider = "e2b";
    current.sandboxId = "sandbox-1";
    current.sandboxState = "running";
    const repository = new FakeTurnRepository(current);
    let calls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        calls += 1;
        return { output: {}, summary: "" };
      },
    }, { owner: "worker-c" });

    const result = await runner.execute({ tenantId, runId, reason: "lease-recovery" });

    expect(result.state).toBe("recovery_required");
    expect(calls).toBe(0);
    expect(repository.current.steps.find((step) => step.id === tool.id)?.state).toBe("recovery_required");
    expect(repository.current.error).toBe("ambiguous_non_idempotent_tool");
    expect(repository.outbox).toContainEqual(expect.objectContaining({
      dedupeKey: `${runId}:snapshot:recovery-required`,
    }));
  });

  it("snapshots a cancelled sandbox so the snapshot worker can pause it", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.cancelledAt = new Date().toISOString();
    current.sandboxProvider = "e2b";
    current.sandboxId = "sandbox-1";
    current.sandboxState = "running";
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, unusedModel(), noTools());

    const result = await runner.execute({ tenantId, runId, reason: "continue" });

    expect(result.state).toBe("cancelled");
    expect(repository.outbox).toContainEqual(expect.objectContaining({
      dedupeKey: `${runId}:snapshot:cancelled`,
    }));
  });

  it("settles every unfinished tool projection when cancellation is observed", async () => {
    const first = { ...toolStep("pending", "idempotent", false), sequence: 1 };
    const second = { ...toolStep("waiting", "idempotent", false), sequence: 2 };
    const current = snapshot("executing_tool", [admittedStep(), first, second]);
    current.cancelledAt = new Date().toISOString();
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, unusedModel(), noTools());

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "cancelled" });

    expect(repository.current.steps.filter((step) => step.type.startsWith("tool.")))
      .toEqual([
        expect.objectContaining({ id: first.id, state: "cancelled" }),
        expect.objectContaining({ id: second.id, state: "cancelled" }),
      ]);
    const terminalMutation = repository.mutations.at(-1)!;
    expect(terminalMutation.toolResultMessages).toEqual([
      expect.objectContaining({ toolCallId: first.input.toolCallId, status: "cancelled" }),
      expect.objectContaining({ toolCallId: second.input.toolCallId, status: "cancelled" }),
    ]);
    expect(terminalMutation.events).toEqual([
      expect.objectContaining({ kind: "tool.end", toolCallId: first.input.toolCallId, status: "failed" }),
      expect.objectContaining({ kind: "tool.end", toolCallId: second.input.toolCallId, status: "failed" }),
      expect.objectContaining({ kind: "turn.end", status: "cancelled" }),
    ]);
  });

  it("releases the lease while waiting for approval and resumes after a durable wakeup", async () => {
    const tool = toolStep("pending", "idempotent", true);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    let calls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        calls += 1;
        return { output: { written: true }, summary: "Write completed" };
      },
    }, { owner: "worker-d" });

    const waiting = await runner.execute({ tenantId, runId, reason: "continue" });
    expect(waiting.state).toBe("waiting");
    expect(repository.current.leaseOwner).toBe("");
    expect(repository.current.approvals[0]?.status).toBe("pending");
    expect(repository.outbox.some((item) => item.eventType === "sandbox.snapshot")).toBe(true);

    repository.current.approvals = repository.current.approvals.map((approval) => ({ ...approval, status: "approved" }));
    repository.current.steps = repository.current.steps.map((step) => step.id === tool.id ? { ...step, state: "pending" } : step);
    repository.current.state = "executing_tool";
    const resumed = await runner.execute({ tenantId, runId, reason: "approval-resolved" });

    expect(resumed.state).toBe("calling_model");
    expect(calls).toBe(1);
    expect(repository.outbox.some((item) => item.eventType === "turn.execute")).toBe(true);
  });


  it.each(["approved", "denied"] as const)("waits for a one-step %s decision before running an older connector write", async (status) => {
    const toolName = "mcp__Calendar__create_event";
    const pending = toolStep("pending", "idempotent_with_key", false);
    const tool = {
      ...pending,
      type: `tool.${toolName}`,
      input: { ...pending.input, toolName, arguments: { summary: "Interview" } },
    };
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const writePreview = { service: "Calendar", action: "Create event", approveLabel: "Approve", fields: [] };
    const execute = vi.fn(async () => ({ output: { id: "new-event" }, summary: "Event created" }));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute,
      requiredWriteApproval: async () => ({ title: "Interview", writePreview }),
    });

    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "approval.request", approvalKind: "mcp", title: "Interview", writePreview,
    }));

    repository.current.approvals = repository.current.approvals.map((approval) => ({ ...approval, status }));
    repository.current.steps = repository.current.steps.map((step) => step.id === tool.id ? { ...step, state: "pending" } : step);
    repository.current.state = "executing_tool";
    expect((await runner.execute({ tenantId, runId, reason: "approval-resolved" })).state).toBe("calling_model");
    expect(execute).toHaveBeenCalledTimes(status === "approved" ? 1 : 0);
  });

  it("meters journaled connector context before deciding to compact", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 80_000;
    const repository = new FakeTurnRepository(current);
    const call = vi.fn(async () => ({ text: "done", inputTokens: 1, outputTokens: 1, toolCalls: [] }));
    const runner = new DurableTurnRunner(repository, { call }, {
      ...noTools(),
      turnContext: async () => "Connector catalog ".repeat(25_000),
    }, {
      owner: "worker-complete-request-meter",
      compactor: { compactSession: async () => ({ sessionId: current.sessionId, summary: "compact", tokensBefore: 100_000, tokensAfter: 100 }) },
    });
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("compacting");
    expect(call).not.toHaveBeenCalled();
    expect(repository.current.entries.some((entry) => JSON.stringify(entry.payload).includes("Connector catalog"))).toBe(true);
  });

  it("reserves the model output budget before a million-token chat reaches its limit", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 1_040_000;
    current.runtimeRequest.maxTokens = 393_216;
    current.entries[0]!.payload = { type: "message", message: { role: "user", content: "x".repeat(700_000 * 4) } };
    const repository = new FakeTurnRepository(current);
    const call = vi.fn(async () => ({ text: "done", inputTokens: 1, outputTokens: 1, toolCalls: [] }));
    const runner = new DurableTurnRunner(repository, { call }, noTools(), {
      owner: "worker-output-headroom",
      compactor: { compactSession: async () => ({ sessionId: current.sessionId, summary: "compact", tokensBefore: 700_000, tokensAfter: 100 }) },
    });
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("compacting");
    expect(call).not.toHaveBeenCalled();
  });

  it("recovers a provider context overflow once while preserving history and failed-call evidence", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 1_040_000;
    const repository = new FakeTurnRepository(current);
    const originalEntry = structuredClone(current.entries[0]);
    let calls = 0;
    const compact = vi.fn(async () => {
      repository.current.checkpointCoveredEntryId = repository.current.entries.at(-1)?.entryId ?? null;
      return { sessionId: current.sessionId, summary: "Saved the prior work.", tokensBefore: 80_000, tokensAfter: 100 };
    });
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        calls += 1;
        if (calls === 1) throw new RouterClientError("provider request rejected", 400, undefined, { code: "CONTEXT_LENGTH_EXCEEDED" });
        return { text: "Continued with the saved history.", inputTokens: 500, outputTokens: 10, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-context-recovery", maxModelAttempts: 1, compactor: { compactSession: compact } });
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("compacting");
    expect(repository.current.steps.find((step) => step.type === "model.call")).toMatchObject({
      state: "failed", output: { providerDiagnostics: { errorCode: "CONTEXT_LENGTH_EXCEEDED", retryDecision: "retry" } },
    });
    expect(repository.events.some((event) => event.kind === "error")).toBe(false);
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("calling_model");
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("finalizing");
    expect(compact).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
    expect(repository.current.entries[0]).toEqual(originalEntry);
  });

  it("stops repeated provider context overflows with a clear saved-history error", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 1_040_000;
    const repository = new FakeTurnRepository(current);
    let calls = 0;
    const compact = vi.fn(async () => {
      repository.current.checkpointCoveredEntryId = repository.current.entries.at(-1)?.entryId ?? null;
      return { sessionId: current.sessionId, summary: "Checkpointed.", tokensBefore: 80_000, tokensAfter: 100 };
    });
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        calls += 1;
        throw new RouterClientError("provider request rejected", 400, undefined, { code: "CONTEXT_LENGTH_EXCEEDED" });
      },
    }, noTools(), { owner: "worker-bounded-context-recovery", compactor: { compactSession: compact } });
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("compacting");
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("calling_model");
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("failed");
    expect(compact).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
    expect(repository.current.error).toContain("model's context limit");
    expect(repository.current.error).toContain("history and files are saved");
    expect(repository.current.error).not.toContain("configuration");
  });

  it("reports context overflow clearly when no compactor is available", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    const runner = new DurableTurnRunner(repository, {
      call: async () => { throw new RouterClientError("rejected", 400, undefined, { code: "CONTEXT_LENGTH_EXCEEDED" }); },
    }, noTools(), { owner: "worker-no-context-compactor" });
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("failed");
    expect(repository.current.error).toContain("model's context limit");
    expect(repository.current.error).not.toContain("configuration");
  });

  it("compacts an oversized in-flight journal before the next model request", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    repository.current.entries[0]!.payload = {
      type: "message",
      message: { role: "user", content: "x".repeat(64_000) },
    };
    let compactions = 0;
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        modelCalls += 1;
        await context.emitDelta("Continued.", "text");
        return { text: "Continued.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), {
      owner: "worker-compact",
      contextWindowTokens: 20_000,
      compactor: {
        compactSession: async () => {
          compactions += 1;
          repository.current.checkpointCoveredEntryId = repository.current.entries.at(-1)?.entryId ?? null;
          return { sessionId: repository.current.sessionId, summary: "Checkpointed.", tokensBefore: 2_000, tokensAfter: 100 };
        },
      },
    });

    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("compacting");
    expect(repository.current.steps.find((step) => step.type === "model.call")).toMatchObject({
      state: "pending",
      attempt: 0,
    });
    expect(repository.current.steps.find((step) => step.type === "session.compact")).toMatchObject({
      state: "pending",
    });
    expect(repository.events).toContainEqual({
      kind: "session.note",
      note: "compacting",
      detail: "Context auto-compacting",
    });
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("calling_model");
    expect(repository.events).toContainEqual({
      kind: "session.note",
      note: "compacted",
      detail: "Context compacted from 2000 to 100 tokens.",
    });
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("finalizing");
    expect(compactions).toBe(1);
    expect(modelCalls).toBe(1);
  });

  it("does not compact generated image bytes as if their base64 were prompt text", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 40_000;
    const repository = new FakeTurnRepository(current);
    let compactions = 0;
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "The image is ready.", inputTokens: 2_000, outputTokens: 10, toolCalls: [] };
      },
    }, {
      execute: async () => ({ output: {}, summary: "" }),
      modelContent: async () => [{
        type: "image_url",
        image_url: { url: `data:image/png;base64,${"A".repeat(1_000_000)}` },
      }],
    }, {
      owner: "worker-image-context",
      compactor: {
        compactSession: async () => {
          compactions += 1;
          return { sessionId: current.sessionId, summary: "Unexpected compaction", tokensBefore: 0 };
        },
      },
    });

    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("finalizing");
    expect(compactions).toBe(0);
    expect(modelCalls).toBe(1);
  });

  it("uses a reduced post-compaction estimate instead of compacting the retained tail forever", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.contextWindowTokens = 20_000;
    current.entries.push({
      entryId: "entry-assistant-retained",
      parentEntryId: "entry-user",
      entryType: "message",
      sequence: 2,
      payload: {
        type: "message",
        message: {
          role: "assistant",
          content: "Retained response " + "x".repeat(40_000),
          usage: { input: 18_000, output: 1_000, totalTokens: 19_000 },
        },
      },
    });
    const repository = new FakeTurnRepository(current);
    let compactions = 0;
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "Continued.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), {
      owner: "worker-compact-no-op",
      compactor: {
        compactSession: async () => {
          compactions += 1;
          return {
            sessionId: repository.current.sessionId,
            summary: "The retained tail is already compacted.",
            tokensBefore: 19_000,
            tokensAfter: 2_000,
            noOp: true,
          };
        },
      },
    });

    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("compacting");
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("calling_model");
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("finalizing");
    expect(compactions).toBe(1);
    expect(modelCalls).toBe(1);
  });

  it("fails clearly when the retained tail remains too large after compaction", async () => {
    const compactStep: DurableTurnStep = {
      id: randomUUID(),
      sequence: 2,
      type: "session.compact",
      state: "completed",
      input: {},
      output: { noOp: true, tokensBefore: 19_000, tokensAfter: 19_000 },
      retryClass: "idempotent_with_key",
      idempotencyKey: `${runId}:compact:entry-user`,
      attempt: 1,
      error: null,
    };
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1), compactStep]);
    current.runtimeRequest.contextWindowTokens = 20_000;
    const repository = new FakeTurnRepository(current);
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "", inputTokens: 0, outputTokens: 0, toolCalls: [] };
      },
    }, noTools(), {
      owner: "worker-compact-still-large",
      compactor: { compactSession: async () => ({ sessionId: current.sessionId, summary: "", tokensBefore: 0 }) },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "failed" });
    expect(modelCalls).toBe(0);
    expect(repository.current.error).toContain("Context remains above the safe model limit after compaction");
  });

  it("includes unchanged grounding content in the post-compaction limit check", async () => {
    const compactStep: DurableTurnStep = {
      id: randomUUID(),
      sequence: 2,
      type: "session.compact",
      state: "completed",
      input: {},
      output: { tokensBefore: 30_000, tokensAfter: 500 },
      retryClass: "idempotent_with_key",
      idempotencyKey: `${runId}:compact:entry-user`,
      attempt: 1,
      error: null,
    };
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1), compactStep]);
    current.runtimeRequest.contextWindowTokens = 20_000;
    current.groundingContext = { document: "x".repeat(100_000) };
    const repository = new FakeTurnRepository(current);
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "", inputTokens: 0, outputTokens: 0, toolCalls: [] };
      },
    }, noTools(), {
      owner: "worker-compact-large-grounding",
      compactor: { compactSession: async () => ({ sessionId: current.sessionId, summary: "", tokensBefore: 0 }) },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "failed" });
    expect(modelCalls).toBe(0);
    expect(repository.current.error).toContain("Context remains above the safe model limit after compaction");
  });

  it("persists model deltas before the model call completes", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        await context.emitDelta("Hello", "text");
        expect(repository.events.map((event) => event.kind)).toEqual([
          "message.start",
          "message.delta",
        ]);
        await context.emitDelta(" world", "text");
        return { text: "Hello world", inputTokens: 2, outputTokens: 2, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-stream" });

    await runner.execute({ tenantId, runId, reason: "continue" });

    expect(repository.events.map((event) => event.kind)).toEqual([
      "message.start",
      "message.delta",
      "message.delta",
      "message.end",
      "provider.attempt",
    ]);
    expect(repository.events
      .filter((event): event is Extract<AgentStreamEvent, { kind: "message.delta" }> => event.kind === "message.delta")
      .map((event) => event.delta)
      .join("")).toBe("Hello world");
  });

  it("keeps consuming reasoning deltas while a journal write is in flight", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    let releaseJournalWrite!: () => void;
    const journalWriteReleased = new Promise<void>((resolve) => { releaseJournalWrite = resolve; });
    let journalWriteStarted!: () => void;
    const journalWriteStartedPromise = new Promise<void>((resolve) => { journalWriteStarted = resolve; });
    let blockFirstDelta = true;
    const appendEvents = repository.appendEvents.bind(repository);
    repository.appendEvents = async (current, events) => {
      if (blockFirstDelta && events.some((event) => event.kind === "message.delta")) {
        blockFirstDelta = false;
        journalWriteStarted();
        await journalWriteReleased;
      }
      await appendEvents(current, events);
    };
    let consumedSecondDelta = false;
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        await context.emitDelta("First thought. ", "reasoning");
        await context.emitDelta("Second thought.", "reasoning");
        consumedSecondDelta = true;
        return {
          text: "Done.",
          reasoning: "First thought. Second thought.",
          inputTokens: 2,
          outputTokens: 4,
          toolCalls: [],
        };
      },
    }, noTools(), { owner: "worker-smooth-reasoning" });

    const execution = runner.execute({ tenantId, runId, reason: "continue" });
    await journalWriteStartedPromise;
    // Let the model continuation run after the journal promise reports that
    // persistence is blocked. It must not be waiting on that blocked write.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(consumedSecondDelta).toBe(true);
    releaseJournalWrite();
    await execution;

    expect(repository.events
      .filter((event): event is Extract<AgentStreamEvent, { kind: "message.delta" }> => event.kind === "message.delta")
      .map((event) => event.delta)
      .join(""))
      .toBe("First thought. Second thought.");
  });

  it("feeds a read-only tool exception back to the model instead of failing the turn", async () => {
    const tool = toolStep("pending", "read_only", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => { throw new Error("Search provider unavailable"); },
    }, { owner: "worker-tool-failure" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({
      state: "calling_model",
    });
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "tool.end",
      status: "failed",
    }));
    expect(repository.events.some((event) => event.kind === "turn.end")).toBe(false);
    expect(repository.current.steps.find((step) => step.id === tool.id)?.state).toBe("failed");
    expect(repository.current.steps.some((step) =>
      step.type === "model.call" && step.state === "pending"
    )).toBe(true);
    const failed = repository.mutations.find((mutation) => mutation.toolResultMessage);
    expect(failed?.toolResultMessage?.id).toBe(failed?.entries?.[0]?.entryId);
  });

  it("reserves for the vision retry and records provider usage when inspection still fails", async () => {
    const tool = {
      ...toolStep("pending", "idempotent_with_key", false),
      type: "tool.inspect_images",
      input: {
        toolCallId: randomUUID(),
        toolName: "inspect_images",
        arguments: { mode: "overview" },
        requiresApproval: false,
        approvalKind: "file-edit" as const,
      },
    };
    const current = snapshot("executing_tool", [admittedStep(), tool]);
    current.runtimeRequest = {
      capabilityVersion: 1,
      requestId: "vision-request",
      input: "Inspect this image",
      providerId: "router",
      provider: { id: "router", name: "Router", kind: "berry-router", baseUrl: "https://router.example/v1", defaultModel: "text-model" },
      model: "text-model",
      workspacePath: "/workspace",
      workspaceId: current.workspaceId,
      permissionMode: "full-access",
      reasoning: "off",
      maxTokens: 4_096,
      contextWindowTokens: 100_000,
      modelAcceptsImages: false,
      builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS, "inspect_images"],
      vision: {
        providerId: "router",
        provider: { id: "router", name: "Router", kind: "berry-router", baseUrl: "https://router.example/v1", defaultModel: "vision-model" },
        model: "vision-model",
        maxTokens: 1_536,
        modelPricing: { input: 0, output: 0 },
        estimatedCostMicros: "3000",
      },
      attachments: [],
    };
    const repository = new FakeTurnRepository(current);
    const usage = {
      kind: "usage" as const,
      inputTokens: 50,
      outputTokens: 10,
      totalTokens: 60,
      costRawMicros: "25",
      pricingSource: "measured" as const,
      servedProvider: "router",
      servedModel: "vision-model",
    };
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => { throw new DurableToolExecutionError("Vision remained empty", usage); },
    }, { owner: "worker-vision-failure" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({
      state: "calling_model",
    });

    expect(repository.lastBudgetEstimate).toBe("6000");
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "usage",
      inputTokens: 50,
      outputTokens: 10,
      costRawMicros: "25",
    }));
  });

  it("feeds a known non-idempotent tool exception back to the model", async () => {
    const tool = toolStep("pending", "non_idempotent_manual", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), tool]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => { throw new Error("Command exited with 2: file not found"); },
    }, { owner: "worker-command-failure" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({
      state: "calling_model",
    });
    expect(repository.current.state).toBe("calling_model");
    expect(repository.current.error).toBeNull();
    expect(repository.current.steps.find((step) => step.id === tool.id)).toMatchObject({
      state: "failed",
      error: "Tool failed (repair attempt 1/5). Command exited with 2: file not found",
    });
  });

  it("allows a fifth identical tool attempt after four matching failures", async () => {
    const error = "Arguments must include content; raw is not supported";
    const failures = Array.from({ length: 4 }, (_, index) => ({
      ...toolStep("failed", "idempotent", false),
      sequence: index + 1,
      error: `Tool failed (repair attempt 5/5). ${error}`,
    }));
    const pending = { ...toolStep("pending", "idempotent", false), sequence: 5 };
    let executions = 0;
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), ...failures, pending]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        throw new Error(error);
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(1);
    expect(repository.current.steps.find((step) => step.id === pending.id)).toMatchObject({
      state: "failed",
      error: `Tool failed (repair attempt 5/5). ${error}`,
    });
  });

  it("stops after five identical tool failures instead of starting a sixth loop", async () => {
    const error = "Arguments must include content; raw is not supported";
    const failures = Array.from({ length: 5 }, (_, index) => ({
      ...toolStep("failed", "idempotent", false),
      sequence: index + 1,
      error,
    }));
    const pending = { ...toolStep("pending", "idempotent", false), sequence: 6 };
    const laterPendingToolCallId = randomUUID();
    const laterPending = {
      ...toolStep("pending", "idempotent", false),
      sequence: 7,
      input: {
        toolCallId: laterPendingToolCallId,
        toolName: "write",
        arguments: { path: "/workspace/later.txt", content: "next" },
        requiresApproval: false,
        approvalKind: "file-edit",
      },
    };
    let executions = 0;
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), ...failures, pending, laterPending]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: {}, summary: "unexpected" };
      },
    });

    // Tool use stops and the model is asked for a final answer; the task does not fail (H-004).
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(0);
    expect(repository.current.error).toBeNull();
    expectFinalAnswerRequested(repository, "failed 5 times with the same input and the same error");
    expect(repository.current.steps.find((step) => step.id === pending.id))
      .toMatchObject({ state: "failed", error: "identical_tool_failure_limit" });
    expect(repository.current.steps.find((step) => step.id === laterPending.id))
      .toMatchObject({ state: "cancelled", error: "tool_use_stopped" });
    const terminalMutation = repository.mutations.at(-1)!;
    expect(terminalMutation.toolResultMessages?.map((result) => result.toolCallId)).toEqual([
      pending.input.toolCallId,
      laterPendingToolCallId,
    ]);
    expect(terminalMutation.events?.filter((event) => event.kind === "tool.end")).toEqual([
      expect.objectContaining({ toolCallId: pending.input.toolCallId, status: "failed" }),
      expect.objectContaining({ toolCallId: laterPendingToolCallId, status: "failed" }),
    ]);
  });

  it("counts identical failures across unrelated tool calls", async () => {
    const error = "write requires a non-empty path";
    const writeArguments = { path: "", content: "result" };
    const steps: DurableTurnStep[] = [admittedStep()];
    for (let index = 0; index < 5; index += 1) {
      steps.push({
        ...toolStep("failed", "idempotent", false),
        id: randomUUID(),
        sequence: index * 2 + 1,
        type: "tool.write",
        input: {
          toolCallId: randomUUID(),
          toolName: "write",
          arguments: writeArguments,
          requiresApproval: false,
          approvalKind: "file-edit",
        },
        error: `Tool failed (repair attempt ${index + 1}/5). ${error}`,
      });
      steps.push({
        ...runCommandStep("completed", index * 2 + 2, `printf ${index}`),
        id: randomUUID(),
        output: { exitCode: 0 },
      });
    }
    const pending = {
      ...toolStep("pending", "idempotent", false),
      id: randomUUID(),
      sequence: 11,
      type: "tool.write",
      input: {
        toolCallId: randomUUID(),
        toolName: "write",
        arguments: writeArguments,
        requiresApproval: false,
        approvalKind: "file-edit",
      },
    };
    steps.push(pending);
    let executions = 0;
    const repository = new FakeTurnRepository(snapshot("executing_tool", steps));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: {}, summary: "unexpected" };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(0);
    expectFinalAnswerRequested(repository, "write failed 5 times with the same input and the same error");
  });

  describe("recoverable preparation failures (H-077)", () => {
    const job = () => ({ tenantId, runId, reason: "continue" as const });
    const recordingModel = () => {
      const seen: Array<{ tools: string[]; extra: string }> = [];
      const model: DurableTurnModel = {
        call: vi.fn(async (...args: Parameters<DurableTurnModel["call"]>) => {
          const context = args[2];
          seen.push({
            tools: context.tools.map((tool) => tool.function.name),
            extra: JSON.stringify(context.additionalUserContent ?? []),
          });
          return { text: "Recovered", inputTokens: 1, outputTokens: 1, toolCalls: [] };
        }),
      };
      return { model, seen };
    };
    const sandboxed = (current: MutableSnapshot) => {
      current.sandboxId = "prep-sandbox";
      current.sandboxProvider = "e2b";
      current.sandboxState = "running";
      return current;
    };

    it("keeps healthy connectors and plain writing usable when an unused connector's credentials cannot be opened", async () => {
      const current = providerSnapshot("openai-responses");
      const server = (id: string, name: string, credentialRef?: string) => ({
        id, name, transport: "streamable-http" as const, command: null, args: [], url: `https://${id}.invalid/mcp`, env: {},
        enabled: true, trusted: true, ...(credentialRef ? { credentialRef } : {}),
        cachedTools: [{ name: "search", description: `Search ${name}`, inputSchema: { type: "object", properties: { query: { type: "string" } } } }],
      });
      current.runtimeRequest = {
        ...current.runtimeRequest,
        input: "Polish this sentence: I can attend.",
        mcpServers: [server("broken", "Broken", "env:BERRY_TEST_MISSING_CONNECTOR_SECRET"), server("healthy", "Healthy")],
      };
      const tools = new DurableMcpToolExecutor(noTools(), [], undefined, 100, {});
      const repository = new FakeTurnRepository(current);
      const { model, seen } = recordingModel();

      await expect(new DurableTurnRunner(repository, model, tools).execute(job())).resolves.toMatchObject({ state: "finalizing" });
      expect(seen[0]!.tools).toEqual(expect.arrayContaining(["tool_search", "use_tool"]));
      const context = JSON.stringify(repository.current.entries.filter((entry) => entry.entryType === "context"));
      expect(context).toContain("healthy (Healthy)");
      expect(context).toContain("broken (Broken): its credentials could not be opened");
      // The broken connector stays blocked; it is not opened without credentials.
      await expect(tools.execute(repository.current, {
        ...readOnlyToolStep("read", 9, "/workspace/a.txt"),
        type: "tool.mcp__Broken__search",
        input: { toolName: "mcp__Broken__search", arguments: { query: "x" } },
      })).rejects.toThrow("The Broken connector is unavailable for this message");
      await tools.close();
    });

    it("turns memory off for the request when its settings cannot be read, never assuming consent", async () => {
      const remember = vi.fn();
      const tools = new DurablePersonalMemoryToolExecutor(
        noTools(),
        { settings: async () => { throw new Error("settings temporarily unavailable"); } } as never,
        { remember } as never,
        true,
      );
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const { model, seen } = recordingModel();

      await expect(new DurableTurnRunner(repository, model, tools).execute(job())).resolves.toMatchObject({ state: "finalizing" });
      // The declared tools do not change with a failed read (H-032); using one does nothing.
      expect(seen[0]!.tools).toEqual(expect.arrayContaining(["remember_memory", "forget_memory"]));
      expect(seen[0]!.extra).toContain("Personal memory is unavailable for this message");
      await expect(tools.execute(repository.current, {
        ...readOnlyToolStep("read", 9, "/workspace/a.txt"),
        type: "tool.remember_memory",
        input: { toolName: "remember_memory", arguments: { kind: "profile", content: "A fact" } },
      })).rejects.toThrow("Personal memory is unavailable right now");
      expect(remember).not.toHaveBeenCalled();
    });

    it("continues with a notice when optional context enrichment fails", async () => {
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const { model } = recordingModel();
      const tools = { ...noTools(), turnContext: async () => { throw new Error("connector catalog unavailable"); } };

      await expect(new DurableTurnRunner(repository, model, tools).execute(job())).resolves.toMatchObject({ state: "finalizing" });
      expect(JSON.stringify(repository.current.entries)).toContain("Some task context could not be prepared for this message (connector catalog unavailable)");
    });

    it("still stops on cancellation raised while enriching the context", async () => {
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const { model } = recordingModel();
      const tools = { ...noTools(), turnContext: async () => { throw new DurableTurnRetryableError("lease lost"); } };

      await expect(new DurableTurnRunner(repository, model, tools).execute(job())).rejects.toThrow("lease lost");
      expect(model.call).not.toHaveBeenCalled();
    });

    it("retries a failed attachment download once, then tells the model the file was not reviewed", async () => {
      const current = sandboxed(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const getSource = vi.fn(async () => { throw new Error("source download connection reset"); });
      const write = vi.fn();
      const manager = new SandboxContinuityManager(
        { kind: "e2b", resume: async () => ({ sandbox_id: "prep-sandbox", provider: "e2b", status: "running" }), files: { write, read: vi.fn(), list: vi.fn() } } as never,
        {
          inputFiles: async () => [{ fileId: "00000000-0000-7000-8000-000000000090", name: "brief.pdf", mediaType: "application/pdf", sizeBytes: 5, objectKey: "prep/brief.pdf" }],
          recordSandbox: async () => undefined,
        } as never,
        { getSource } as never,
        { image: "berry-sandbox", preparationRetryDelayMs: 1 },
      );
      const repository = new FakeTurnRepository(current);
      const { model, seen } = recordingModel();

      await expect(new DurableTurnRunner(repository, model, manager).execute(job())).resolves.toMatchObject({ state: "finalizing" });
      expect(getSource).toHaveBeenCalledTimes(2);
      expect(write).not.toHaveBeenCalled();
      expect(seen[0]!.extra).toContain('Attached file not available: \\"brief.pdf\\" could not be prepared');
      expect(seen[0]!.extra).toContain("has not been reviewed");
    });

    it("leaves an earlier image out with a notice after a network error, retrying once", async () => {
      const current = sandboxed(snapshot("calling_model", [
        admittedStep(),
        { ...readOnlyToolStep("read", 1, "/workspace/old.png"), state: "completed", output: { path: "/workspace/old.png", binary: true, mediaType: "image/png", visionPath: "/workspace/old.png" } },
        modelStep("pending", 2),
      ]));
      const read = vi.fn(async () => { throw Object.assign(new Error("fetch failed: ECONNRESET"), { code: "ECONNRESET" }); });
      const manager = new SandboxContinuityManager(
        { kind: "e2b", resume: async () => ({ sandbox_id: "prep-sandbox", provider: "e2b", status: "running" }), files: { read, list: async () => ({ entries: [] }), write: async () => ({}) } } as never,
        { inputFiles: async () => [], recordSandbox: async () => undefined, latest: async () => null, continuity: async () => null } as never,
        null,
        { image: "berry-sandbox", preparationRetryDelayMs: 1 },
      );
      const repository = new FakeTurnRepository(current);
      const { model, seen } = recordingModel();

      await expect(new DurableTurnRunner(repository, model, manager).execute(job())).resolves.toMatchObject({ state: "finalizing" });
      expect(read).toHaveBeenCalledTimes(2);
      expect(seen[0]!.extra).toContain("could not be loaded right now (fetch failed: ECONNRESET)");
    });
  });

  it("checks matching connector receipts and the original cutoff before closing a scheduled run", async () => {
    const startTool = "mcp__Connector__start", finishTool = "mcp__Connector__finish", checkpointTool = "mcp__Connector__checkpoint";
    const rule = { startTool, finishTool, idField: "id", coverage: { checkpointTool, targetPath: ["plan", "end"],
      checkpointPath: ["through"], finishedPath: ["through"], readyPath: ["plan", "status"], readyValue: "ready" } };
    function saved(tool: string, sequence: number, result: Record<string, string | Record<string, string>>): DurableTurnStep {
      return { ...toolStep("completed", "read_only", false), id: "receipt-" + sequence, sequence, type: "tool." + tool,
        input: { toolName: tool }, output: { content: JSON.stringify(result) }, outcomeCertainty: "known" };
    }
    const target = "2026-11-24T08:00:00Z", partial = "2026-11-24T07:00:00Z";
    const receipts = [admittedStep(), saved(checkpointTool, 1, { through: partial, plan: { status: "ready", end: target } }),
      saved(startTool, 2, { id: "A" }), saved(finishTool, 3, { id: "B", through: target })];
    const current = snapshot("finalizing", receipts);
    current.runtimeRequest.completionRule = rule;
    const repo = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repo, unusedModel(), { execute: vi.fn() });
    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "calling_model" });
    expect(repo.current.steps.at(-1)?.input.completionRetryFor).toBe(2);
    repo.current.state = "finalizing";
    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "failed" });
    const short = snapshot("finalizing", [receipts[0]!, receipts[1]!, receipts[2]!, saved(finishTool, 3, { id: "A", through: partial })]);
    short.runtimeRequest.completionRule = rule;
    const shortRepo = new FakeTurnRepository(short);
    const shortRunner = new DurableTurnRunner(shortRepo, unusedModel(), { execute: vi.fn() });
    await expect(shortRunner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "calling_model" });
    const complete = snapshot("finalizing", [receipts[0]!, receipts[1]!, receipts[2]!, saved(finishTool, 3, { id: "A", through: target })]);
    complete.runtimeRequest.completionRule = rule;
    const skipped = { ...saved(startTool, 4, {}), output: {mailWindowNotStarted:true} };
    const pinned = snapshot("finalizing", [receipts[0]!, receipts[1]!, receipts[2]!, saved(finishTool, 3, {id:"A", through:partial}),skipped]);
    pinned.runtimeRequest.completionRule = {...rule, coverage: {...rule.coverage,
      mailScan: { connectorId:"connect",groupId:"7ad3c7d2-71fb-4597-a683-e1e799a1a557", through:partial }}};
    await expect(new DurableTurnRunner(new FakeTurnRepository(pinned), unusedModel(), {execute:vi.fn()})
      .execute({tenantId,runId,reason:"continue"})).resolves.toMatchObject({state:"completed"});
    await expect(new DurableTurnRunner(new FakeTurnRepository(complete), unusedModel(), { execute: vi.fn() })
      .execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "completed" });
  });

  describe("partial publication after the answer (H-014)", () => {
    const job = () => ({ tenantId, runId, reason: "continue" as const });
    const receipt: TurnToolResult = {
      output: { text: "Published artifact: a.txt", artifact: { kind: "file", path: "/v1/files/f1/content", name: "a.txt", mediaType: "text/plain", size: 5, fileId: "f1" } },
      summary: "Published a.txt",
    };
    const failure = (extra: Record<string, unknown> = {}): TurnToolResult => ({
      output: { publication: "failed", path: "/workspace/outputs/b.txt", name: "b.txt", reason: "access denied by storage policy", ...extra },
      summary: "Not published: b.txt (access denied by storage policy)",
    });
    const answered = () => {
      const current = snapshot("finalizing", [admittedStep()]);
      current.entries.push({
        entryId: "finished-answer",
        parentEntryId: null,
        entryType: "message",
        sequence: 2,
        payload: { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Both files are ready." }] } } as never,
      });
      return current;
    };

    it("keeps the answer and receipts, asks the model once to repair, then lists what was not published", async () => {
      const repository = new FakeTurnRepository(answered());
      const finalize = vi.fn(async () => [receipt, failure()]);
      let instruction = "";
      const model: DurableTurnModel = {
        call: vi.fn(async (current: DurableTurnSnapshot) => {
          instruction = String((modelMessages(current).messages.at(-1) as { content: unknown }).content);
          return { text: "a.txt is ready; b.txt could not be published.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
        }),
      };
      const runner = new DurableTurnRunner(repository, model, { ...noTools(), finalize });

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "calling_model" });
      expect(repository.mutations.at(-1)?.toolResultMessages).toEqual([expect.objectContaining({ status: "completed", summary: "Published a.txt" })]);
      await expect(runner.execute(job())).resolves.toMatchObject({ state: "finalizing" });
      expect(instruction).toContain("Berry could not publish these output files");
      expect(instruction).toContain("- b.txt (/workspace/outputs/b.txt): access denied by storage policy");
      expect(instruction).toContain("Do not say a file was delivered unless it was published");

      // Still failing after the repair turn: the run completes with it listed.
      await expect(runner.execute(job())).resolves.toMatchObject({ state: "completed" });
      expect(model.call).toHaveBeenCalledTimes(1);
      expect(repository.mutations.at(-1)?.toolResultMessages).toEqual([
        expect.objectContaining({ status: "completed", summary: "Published a.txt" }),
        expect.objectContaining({ status: "failed", summary: "Not published: b.txt (access denied by storage policy)" }),
      ]);
      expect(repository.current.error).toBeNull();
      expect(JSON.stringify(repository.current.entries)).toContain("Both files are ready.");
      expect(repository.current.steps.filter((step) => step.type === "turn.finalize").at(-1)?.output)
        .toMatchObject({ completed: true, unpublished: [expect.objectContaining({ name: "b.txt" })] });
    });

    it("offers the repair turn when a final beside a draft image fails to upload (H-065)", async () => {
      const current = answered();
      current.sandboxId = "publish-sandbox";
      current.sandboxProvider = "e2b";
      current.sandboxState = "running";
      current.steps = [
        ...current.steps,
        { ...runCommandStep("completed", 1, "make final"), id: randomUUID(), output: { exitCode: 0 } },
        {
          ...toolStep("completed", "non_idempotent_manual", false), id: randomUUID(), sequence: 2, type: "tool.create_image",
          input: { toolCallId: randomUUID(), toolName: "create_image", arguments: { prompt: "background", purpose: "draft" } },
          output: { visionPath: "/workspace/drafts/background.png", draft: { path: "/workspace/drafts/background.png" } },
        },
      ];
      const final = "/workspace/outputs/final.txt";
      const manager = new SandboxContinuityManager(
        {
          kind: "e2b",
          resume: async () => ({ sandbox_id: "publish-sandbox", provider: "e2b", status: "running" }),
          files: {
            read: async () => ({ path: final, content: Buffer.from("final").toString("base64"), size_bytes: 5, mtime: null }),
            list: async () => ({ path: "/workspace/outputs", entries: [{ path: final, type: "file", size_bytes: 5, mtime: null }] }),
            write: async () => ({}),
          },
        } as never,
        {
          latest: async () => null, continuity: async () => null, recordSandbox: async () => undefined, publishedOutputs: async () => [],
          recordArtifactOperationStart: async () => undefined, failArtifactOperation: async () => undefined,
        } as never,
        { putArtifact: async () => { throw new Error("access denied by storage policy"); } } as never,
        { image: "berry-sandbox", preparationRetryDelayMs: 1 },
      );
      const repository = new FakeTurnRepository(current);

      await expect(new DurableTurnRunner(repository, unusedModel(), manager).execute(job())).resolves.toMatchObject({ state: "calling_model" });
      expect(repository.current.steps.filter((step) => step.type === "turn.finalize").at(-1)?.output).toMatchObject({
        completed: false,
        unpublished: [expect.objectContaining({ name: "final.txt", reason: expect.stringContaining("access denied") })],
      });
    });

    it("offers exactly one repair turn when the database fails while publishing, and the next scan publishes", async () => {
      const current = answered();
      current.sandboxId = "publish-sandbox";
      current.sandboxProvider = "e2b";
      current.sandboxState = "running";
      current.steps = [...current.steps, { ...runCommandStep("completed", 1, "make report"), id: randomUUID(), output: { exitCode: 0 } }];
      const report = "/workspace/outputs/report.txt";
      const putArtifact = vi.fn(async (key: string) => ({ bucket: "berry", key, etag: "etag" }));
      const manager = new SandboxContinuityManager(
        {
          kind: "e2b",
          resume: async () => ({ sandbox_id: "publish-sandbox", provider: "e2b", status: "running" }),
          files: {
            read: async () => ({ path: report, content: Buffer.from("finished report").toString("base64"), size_bytes: 15, mtime: null }),
            list: async () => ({ path: "/workspace/outputs", entries: [{ path: report, type: "file", size_bytes: 15, mtime: null }] }),
            write: async () => ({}),
          },
        } as never,
        {
          latest: async () => null, continuity: async () => null, recordSandbox: async () => undefined, inputFiles: async () => [],
          publishedOutputs: vi.fn().mockRejectedValueOnce(new Error("read ECONNRESET")).mockResolvedValue([]),
          recordArtifactOperationStart: async () => undefined, recordArtifactOperationStorage: async () => undefined,
          persistOutput: async (input: Record<string, unknown>) => ({ ...input }),
          completeArtifactOperation: async () => undefined, failArtifactOperation: async () => undefined,
        } as never,
        { putArtifact } as never,
        { image: "berry-sandbox", preparationRetryDelayMs: 1 },
      );
      const repository = new FakeTurnRepository(current);
      const model: DurableTurnModel = { call: vi.fn(async () => ({ text: "report.txt is published.", inputTokens: 1, outputTokens: 1, toolCalls: [] })) };
      const runner = new DurableTurnRunner(repository, model, manager);

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "calling_model" });
      await expect(runner.execute(job())).resolves.toMatchObject({ state: "finalizing" });
      await expect(runner.execute(job())).resolves.toMatchObject({ state: "completed" });
      expect(model.call).toHaveBeenCalledTimes(1);
      expect(putArtifact).toHaveBeenCalledTimes(1);
      expect(repository.mutations.at(-1)?.toolResultMessages).toEqual([expect.objectContaining({ status: "completed", summary: "Published report.txt" })]);
    });

    it("completes without a repair turn when the workspace itself could not be reached", async () => {
      const repository = new FakeTurnRepository(answered());
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        ...noTools(),
        finalize: async () => [failure({ workspaceUnavailable: true })],
      });

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "completed" });
      expect(repository.mutations.at(-1)?.toolResultMessages).toEqual([expect.objectContaining({ status: "failed" })]);
    });

    it("keeps the answer when publication fails outright, and still retries a timeout", async () => {
      const repository = new FakeTurnRepository(answered());
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        ...noTools(),
        finalize: async () => { throw new Error("upload connection reset"); },
      });

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "completed" });
      expect(repository.mutations.at(-1)?.toolResultMessages).toEqual([
        expect.objectContaining({ status: "failed", output: expect.objectContaining({ reason: "upload connection reset" }) }),
      ]);
      expect(JSON.stringify(repository.current.entries)).toContain("Both files are ready.");

      const retrying = new FakeTurnRepository(answered());
      await expect(new DurableTurnRunner(retrying, unusedModel(), {
        ...noTools(),
        finalize: async () => { throw new DurableTurnRetryableError("lease lost"); },
      }).execute(job())).rejects.toThrow("lease lost");
      expect(retrying.current.state).toBe("finalizing");
    });

    it("completes normally when every file was published", async () => {
      const repository = new FakeTurnRepository(answered());
      const runner = new DurableTurnRunner(repository, unusedModel(), { ...noTools(), finalize: async () => [receipt] });

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "completed" });
      expect(repository.current.steps.find((step) => step.type === "turn.finalize")?.output).toEqual({ completed: true });
    });
  });

  it.each([
    { retryClass: "read_only", parallel: false },
    { retryClass: "read_only", parallel: true },
    { retryClass: "non_idempotent_manual", parallel: false },
  ] as const)("resumes a temporarily unavailable connector action without repeating prior work (%o)", async ({ retryClass, parallel }) => {
    const name = "mcp__Records__action";
    const item = { ...toolStep("pending", retryClass, false), type: "tool." + name,
      input: { toolName: name, toolCallId: "records", arguments: {}, requiresApproval: false } };
    const sibling = readOnlyToolStep("read", 2, "/workspace/independent.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), item, ...(parallel ? [sibling] : [])]));
    const hits: string[] = [];
    const execute = async (_snapshot: DurableTurnSnapshot, step: DurableTurnStep) => {
      hits.push(step.id);
      if (step.id === item.id && hits.filter(id => id === item.id).length === 1)
        throw new McpConnectionError("temporary", true, { connectorId: "records", exhausted: true });
      return { output: { ok: true }, summary: "Read" };
    };
    const wake = () => new DurableTurnRunner(repository, unusedModel(), { execute, supportsConcurrency: () => true })
      .execute({ tenantId, runId, reason: "continue" });
    await expect(wake()).resolves.toMatchObject({ state: "executing_tool" });
    const pending = repository.current.steps.find(step => step.id === item.id)!;
    expect(pending).toMatchObject({ state: "pending", input: { connectorReadRetries: 1 } });
    expect(repository.outbox.at(-1)?.availableAt).toBe(pending.input.connectorReadRetryAt);
    const attempts = hits.length;
    await expect(wake()).resolves.toMatchObject({ state: "executing_tool" });
    expect(hits).toHaveLength(attempts);
    pending.input.connectorReadRetryAt = new Date(Date.now() - 1).toISOString();
    await expect(wake()).resolves.toMatchObject({ state: "calling_model" });
    expect(hits.filter(id => id === item.id)).toHaveLength(2);
    expect(hits.filter(id => id === sibling.id)).toHaveLength(parallel ? 1 : 0);
  });

  it("returns the outage to the model once the durable read retries are exhausted", async () => {
    const name = "mcp__Records__list";
    const item = { ...toolStep("pending", "read_only", false), type: "tool." + name,
      input: { toolName: name, toolCallId: "records", arguments: {}, connectorReadRetries: 3, requiresApproval: false } };
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), item]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => { throw new McpConnectionError("temporary", true, { connectorId: "records", exhausted: true }); },
    });
    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "calling_model" });
    expect(repository.current.steps.find(step => step.id === item.id)?.state).toBe("failed");
    expect(repository.outbox.some(entry => entry.availableAt)).toBe(false);
  });

  describe("parallel read deadline (H-078)", () => {
    const job = () => ({ tenantId, runId, reason: "continue" as const });
    const fastAndSlow = () => {
      const fast = readOnlyToolStep("read", 1, "/workspace/fast.txt");
      const slow = readOnlyToolStep("read", 2, "/workspace/slow.txt");
      return { fast, slow, repository: new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), fast, slow])) };
    };
    const reads = () => {
      const executed: string[] = [];
      return {
        executed,
        execute: async (_snapshot: DurableTurnSnapshot, step: DurableTurnStep) => {
          const path = String((step.input.arguments as { path: string }).path);
          executed.push(path);
          if (path.endsWith("slow.txt")) await new Promise((resolve) => setTimeout(resolve, 40));
          return { output: { text: path.endsWith("fast.txt") ? "preserve fast result" : "late slow result" }, summary: "read" };
        },
      };
    };

    it("keeps the read that finished in time and reports the slow one as timed out", async () => {
      const { fast, slow, repository } = fastAndSlow();
      const tools = reads();
      const runner = new DurableTurnRunner(repository, unusedModel(), tools, { toolIdleTimeoutMs: 5, toolMaxDurationMs: 10 });

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "calling_model" });
      expect(tools.executed).toEqual(["/workspace/fast.txt", "/workspace/slow.txt"]);
      expect(repository.current.steps.find((step) => step.id === fast.id)).toMatchObject({ state: "completed", output: { text: "preserve fast result" } });
      expect(repository.current.steps.find((step) => step.id === slow.id)).toMatchObject({ state: "failed", timedOut: true, outcomeCertainty: "known" });
      const journal = JSON.stringify(repository.current.entries);
      expect(journal.split("preserve fast result")).toHaveLength(2);
      expect(journal).not.toContain("late slow result");
      expect(repository.events).toContainEqual(expect.objectContaining({ kind: "phase.deadline_exceeded", phase: "tool" }));
      expect(repository.mutations.filter((mutation) => mutation.toolResultMessages?.length)).toHaveLength(1);
    });

    it("still records one success and one ordinary failure without a deadline", async () => {
      const { fast, slow, repository } = fastAndSlow();
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        execute: async (_snapshot, step) => {
          if (step.id === slow.id) throw new Error("File not found: /workspace/slow.txt");
          return { output: { text: "ok" }, summary: "read" };
        },
      });

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "calling_model" });
      expect(repository.current.steps.find((step) => step.id === fast.id)?.state).toBe("completed");
      expect(repository.current.steps.find((step) => step.id === slow.id)).toMatchObject({ state: "failed", timedOut: false });
    });

    it("keeps a fast read and times out an abort-aware read that does not stop in time", async () => {
      const { fast, slow, repository } = fastAndSlow();
      let lateSettled = false;
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        supportsAbort: () => true,
        execute: async (_snapshot, step) => {
          if (step.id === fast.id) return { output: { text: "preserve fast result" }, summary: "read" };
          // Ignores the abort and settles only after cleanup gave up waiting.
          await new Promise((resolve) => setTimeout(resolve, 60));
          lateSettled = true;
          return { output: { text: "late slow result" }, summary: "read" };
        },
      }, { toolIdleTimeoutMs: 5, toolMaxDurationMs: 10, abortCleanupTimeoutMs: 5 });

      await expect(runner.execute(job())).resolves.toMatchObject({ state: "calling_model" });
      const commits = repository.mutations.length;
      expect(repository.current.steps.find((step) => step.id === slow.id)).toMatchObject({ state: "failed", timedOut: true, abortAcknowledged: false });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(lateSettled).toBe(true);
      expect(repository.mutations).toHaveLength(commits);
      expect(JSON.stringify(repository.current.entries)).not.toContain("late slow result");
    });

    it("saves nothing when ownership is lost before the deadline", async () => {
      const { repository } = fastAndSlow();
      repository.heartbeat = async () => false;
      const runner = new DurableTurnRunner(repository, unusedModel(), reads(), { toolIdleTimeoutMs: 5, toolMaxDurationMs: 20, heartbeatMs: 1 });

      await expect(runner.execute(job())).rejects.toBeInstanceOf(DurableToolTimeoutError);
      expect(repository.mutations.some((mutation) => mutation.toolResultMessages?.length)).toBe(false);
      expect(JSON.stringify(repository.current.entries)).not.toContain("preserve fast result");
    });

    it("keeps a user cancellation during the batch a cancellation", async () => {
      const { repository } = fastAndSlow();
      const cancellations = new ActiveTurnCancellationRegistry();
      let started!: () => void;
      const slowStarted = new Promise<void>((resolve) => { started = resolve; });
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        supportsAbort: () => true,
        execute: async (_snapshot, step, signal) => {
          if (String((step.input.arguments as { path: string }).path).endsWith("fast.txt")) return { output: { text: "preserve fast result" }, summary: "read" };
          started();
          return new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
        },
      }, { cancellations, toolIdleTimeoutMs: 1_000, toolMaxDurationMs: 1_000 });

      const execution = runner.execute(job());
      await slowStarted;
      cancellations.cancel(runId);
      await expect(execution).resolves.toMatchObject({ state: "cancelled" });
      expect(JSON.stringify(repository.current.entries)).not.toContain("preserve fast result");
    });
  });

  describe("stalled model streams (H-021)", () => {
    // Persists retry diagnostics on the model step, as the SQL repository does.
    class ReleasingTurnRepository extends FakeTurnRepository {
      override async release(snapshotValue: DurableTurnSnapshot, error?: string, retryDiagnostics?: DurableTurnRetryDiagnostics): Promise<void> {
        await super.release(snapshotValue, error, retryDiagnostics);
        const step = retryDiagnostics ? this.current.steps.find((candidate) => candidate.id === retryDiagnostics.stepId) : undefined;
        if (step && retryDiagnostics) {
          step.output = { ...((step.output ?? {}) as Record<string, unknown>), providerDiagnostics: retryDiagnostics.providerDiagnostics } as never;
        }
      }
    }
    // An earlier image the run already saved (task f1bb2668's pattern).
    const savedImage: DurableTurnStep = {
      ...toolStep("completed", "idempotent", false),
      sequence: 1,
      type: "tool.create_image",
      input: { toolCallId: "image-call", toolName: "create_image", arguments: { prompt: "hero" }, requiresApproval: false, approvalKind: "file-edit" },
      output: { text: "Generated hero.png (1536x1024, 3:2)", artifact: { kind: "file", fileId: "00000000-0000-7000-8000-0000000000aa", name: "hero.png", path: "/v1/files/x/content" } },
    };

    // The provider accepts the request, sends a little reasoning, then goes silent.
    function stallingModel(onStart: () => void) {
      return {
        call: async (_snapshot: DurableTurnSnapshot, _step: DurableTurnStep, context: Parameters<DurableTurnModel["call"]>[2]) => {
          onStart();
          await context.emitDelta("Planning the table", "reasoning");
          return new Promise<never>((_resolve, reject) => {
            context.signal?.addEventListener("abort", () => {
              context.onProviderAttempt?.({ physicalAttempt: 1, model: "kimi", status: 200, statusClass: "2xx", category: "aborted", retryDecision: "cancelled", latencyMs: 240_000 });
              reject(new DOMException("This operation was aborted", "AbortError"));
            }, { once: true });
          });
        },
      } satisfies DurableTurnModel;
    }

    it("shortens a long conversation once after two silent timeouts and resumes the same model step", async () => {
      vi.useFakeTimers();
      try {
        const model = modelStep("pending", 2);
        const current = snapshot("calling_model", [admittedStep(), savedImage, model]);
        current.runtimeRequest.contextWindowTokens = 1_040_000;
        current.entries.push(...Array.from({ length: 4 }, () => ({
          ...current.entries[0]!, entryId: randomUUID(),
          payload: { type: "message", message: { role: "user", content: "older evidence ".repeat(5000) } },
        })));
        const repository = new ReleasingTurnRepository(current);
        const call = vi.fn(async (_snapshot: DurableTurnSnapshot, _step: DurableTurnStep, context: Parameters<DurableTurnModel["call"]>[2]) => {
          if (call.mock.calls.length < 3) {
            await new Promise<void>((_resolve, reject) => context.signal!.addEventListener("abort", () => reject(new Error("stream ended"))));
          }
          return { text: "Done", inputTokens: 1, outputTokens: 1, toolCalls: [] };
        });
        const compact = vi.fn(async () => ({ sessionId: current.sessionId, summary: "Saved progress", tokensBefore: 60000, tokensAfter: 120 }));
        const tools = { execute: vi.fn() };
        const runner = new DurableTurnRunner(repository, { call }, tools, { modelIdleTimeoutMs: 20, compactor: { compactSession: compact } });
        const advance = () => runner.execute({ tenantId, runId, reason: "continue" });
        for (let i = 0; i < 2; i++) {
          const failed = expect(advance()).rejects.toBeInstanceOf(DurableToolTimeoutError);
          await vi.advanceTimersByTimeAsync(20);
          await failed;
        }
        expect((await advance()).state).toBe("compacting");
        expect(repository.current.steps.find(step => step.type === "session.compact")?.input).toMatchObject({
          reason: "repeated-silent-timeout", timedOutModelStepId: model.id,
        });
        expect((await advance()).state).toBe("calling_model");
        expect((await advance()).state).toBe("finalizing");
        expect(compact).toHaveBeenCalledOnce();
        expect(call).toHaveBeenCalledTimes(3);
        expect(repository.current.steps.filter(step => step.type === "model.call")).toHaveLength(1);
        expect(repository.current.steps.find(step => step.id === model.id)?.attempt).toBe(3);
        expect(tools.execute).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it.each([true, undefined])("continues ordinary retries when earlier timeouts produced output or lack that evidence (%s)", async (emittedOutput) => {
      const pending = modelStep("pending", 2);
      const current = snapshot("calling_model", [admittedStep(), savedImage, {
        ...pending, attempt: 2, output: { providerDiagnostics: { attemptCauses: [
          { cause: "max_duration", ...(emittedOutput === undefined ? {} : { emittedOutput }) },
          { cause: "idle_timeout", emittedOutput: false },
        ] } },
      }]);
      current.runtimeRequest.contextWindowTokens = 1_040_000;
      current.entries.push({ ...current.entries[0]!, entryId: randomUUID(),
        payload: { type: "message", message: { role: "user", content: "prior evidence ".repeat(12000) } } });
      const compact = vi.fn();
      const call = vi.fn(async () => ({ text: "Done", inputTokens: 1, outputTokens: 1, toolCalls: [] }));
      const repository = new FakeTurnRepository(current);
      const runner = new DurableTurnRunner(repository, { call }, noTools(), { compactor: { compactSession: compact } });
      expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("finalizing");
      expect(compact).not.toHaveBeenCalled();
    });

    it("keeps the idle-timeout cause through retry exhaustion and names the saved work", async () => {
      vi.useFakeTimers();
      try {
        const repository = new ReleasingTurnRepository(snapshot("calling_model", [admittedStep(), savedImage, modelStep("pending", 2)]));
        let modelCalls = 0;
        const tools = { execute: vi.fn(async () => ({ output: {}, summary: "unexpected" })) };
        const runner = new DurableTurnRunner(repository, stallingModel(() => { modelCalls += 1; }), tools, { owner: "worker-stall" });

        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const pending = runner.execute({ tenantId, runId, reason: "continue" });
          const settled = expect(pending).rejects.toBeInstanceOf(DurableToolTimeoutError);
          await vi.advanceTimersByTimeAsync(240_000);
          await settled;
        }
        await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "calling_model" });
        expect(repository.outbox.at(-1)?.availableAt).toBeTruthy();
        await runner.execute({ tenantId, runId, reason: "continue" });
        expect(modelCalls).toBe(3);
        await vi.advanceTimersByTimeAsync(60_000);
        const resumed = expect(runner.execute({ tenantId, runId, reason: "continue" })).rejects.toBeInstanceOf(DurableToolTimeoutError);
        await vi.advanceTimersByTimeAsync(240_000);
        await resumed;
        const final = await runner.execute({ tenantId, runId, reason: "continue" });

        expect(modelCalls).toBe(4);
        expect(tools.execute).not.toHaveBeenCalled();
        const attempts = repository.events.filter((event) => event.kind === "provider.attempt");
        expect(attempts.map((event) => [event.kind === "provider.attempt" && event.category, event.kind === "provider.attempt" && event.retryDecision]))
          .toEqual([["timeout", "retry"], ["timeout", "retry"], ["timeout", "terminal"], ["timeout", "terminal"]]);
        const diagnostics = (repository.current.steps.find((step) => step.type === "model.call")?.output as { providerDiagnostics?: { failureCause?: string; attemptCauses?: Array<{ cause: string }> } }).providerDiagnostics;
        expect(diagnostics?.failureCause).toBe("idle_timeout");
        expect(diagnostics?.attemptCauses?.map((entry) => entry.cause)).toEqual(["idle_timeout", "idle_timeout", "idle_timeout", "idle_timeout"]);
        expect(final.state).toBe("failed");
        expect(repository.current.error).toContain("Model request failed after 4 attempts: the model stopped sending output, and Berry ended each of 4 attempts after 240 seconds without progress (idle timeout).");
        expect(repository.current.error).toContain("Work saved before the failure is kept: hero.png.");
        expect(repository.current.error).toContain("Use Continue to resume from what is already saved.");
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a user cancellation distinct from a timeout and does not retry it", async () => {
      const repository = new ReleasingTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const cancellations = new ActiveTurnCancellationRegistry();
      let modelCalls = 0;
      let started!: () => void;
      const providerStarted = new Promise<void>((resolve) => { started = resolve; });
      const runner = new DurableTurnRunner(repository, stallingModel(() => { modelCalls += 1; started(); }), noTools(), {
        owner: "worker-cancel", cancellations,
      });

      const execution = runner.execute({ tenantId, runId, reason: "continue" });
      await providerStarted;
      cancellations.cancel(runId);

      await expect(execution).resolves.toMatchObject({ state: "cancelled" });
      expect(modelCalls).toBe(1);
      const attempts = repository.events.filter((event) => event.kind === "provider.attempt");
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ category: "aborted", retryDecision: "cancelled" });
    });
  });

  describe("typed tool failures (H-003, H-006)", () => {
    type ScriptedCall = { name: string; args: Record<string, unknown>; retryClass?: "read_only" | "idempotent" | "non_idempotent_manual" };
    // Each entry is one model turn issuing one or more tool calls; the tool
    // executor decides per call whether it fails.
    async function driveCalls(
      turns: ScriptedCall[][],
      execute: (call: { name: string; args: Record<string, unknown> }) => unknown,
      argumentSchema?: (name: string) => unknown,
      operationReceipt?: DurableTurnToolExecutor["operationReceipt"],
    ) {
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      let modelCalls = 0;
      const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
      const runner = new DurableTurnRunner(repository, {
        call: async () => {
          const turn = turns[modelCalls];
          modelCalls += 1;
          if (!turn) return { text: "Done.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
          return {
            text: "",
            inputTokens: 1,
            outputTokens: 1,
            toolCalls: turn.map((call, index) => ({
              id: `call-${modelCalls}-${index}`,
              name: call.name,
              input: call.args as never,
              retryClass: call.retryClass ?? "read_only",
              repeatPolicy: call.retryClass === "non_idempotent_manual" ? "block_after_success" as const : "compare_result" as const,
              idempotencyKey: null,
              requiresApproval: false,
              approvalKind: call.name.startsWith("mcp__") ? "mcp" as const : "file-edit" as const,
            })),
          };
        },
      }, {
        execute: async (_snapshot, step) => {
          const call = { name: String(step.input.toolName), args: (step.input.arguments ?? {}) as Record<string, unknown> };
          executed.push(call);
          return { output: (await execute(call)) as never ?? { ok: true }, summary: "ok" };
        },
        ...(argumentSchema ? { argumentSchema: (_snapshot: DurableTurnSnapshot, name: string) => argumentSchema(name) } : {}),
        ...(operationReceipt ? { operationReceipt } : {}),
      });
      let state: string = "calling_model";
      for (let turn = 0; turn < turns.length * 4 + 4 && (state === "calling_model" || state === "executing_tool"); turn += 1) {
        state = (await runner.execute({ tenantId, runId, reason: "continue" })).state;
      }
      const toolSteps = repository.current.steps.filter((step) => step.type.startsWith("tool."));
      const failure = (index: number) => (toolSteps[index]?.output as { failure?: Record<string, unknown> } | null)?.failure;
      // What the model reads back for each tool step.
      const modelText = (index: number) => {
        const entry = repository.mutations.flatMap((mutation) => mutation.entries ?? [])
          .find((candidate) => (candidate as { stepId?: string }).stepId === toolSteps[index]?.id);
        const content = ((entry?.payload as { message?: { content?: Array<{ text?: string }> } } | undefined)?.message?.content ?? []);
        return content.map((part) => part.text ?? "").join("\n");
      };
      return { state, executed, toolSteps, failure, modelText, repository };
    }
    const countOf = (executed: Array<{ name: string }>, name: string) => executed.filter((call) => call.name === name).length;
    it("continues from the production environment probe to PDF generation without a recovery hold", async () => {
      const command = [
        'python3 -c "import reportlab; print(\'reportlab installed\')" 2>/dev/null || echo "no reportlab"',
        'python3 -c "import fpdf; print(\'fpdf installed\')" 2>/dev/null || echo "no fpdf"',
        'python3 -c "import weasyprint; print(\'weasyprint installed\')" 2>/dev/null || echo "no weasyprint"',
        "which typst pandoc libreoffice soffice pdftoppm pdfinfo qpdf 2>&1",
      ].join("\n");
      const result = await driveCalls([
        [{ name: "bash", args: { command }, retryClass: "non_idempotent_manual" }],
        [{ name: "bash", args: { command: "python3 /workspace/tmp/generate_pdf.py" }, retryClass: "non_idempotent_manual" }],
      ], ({ name, args }) => {
        if (name === "bash" && args.command === command) {
          throw new Error("reportlab installed\nno fpdf\nweasyprint installed\n/usr/bin/pandoc\n\nCommand exited with code 1");
        }
        return name === "check_environment"
          ? { executables: [{ name: "typst", available: false }], python_modules: [{ name: "reportlab", available: true }] }
          : { exitCode: 0, output: "Created briefing.pdf" };
      });
      expect(result.state).toBe("finalizing");
      expect(result.toolSteps[0]).toMatchObject({
        type: "tool.check_environment", retryClass: "read_only", state: "completed",
        input: { invokedAs: "bash" },
      });
      expect(result.executed.at(-1)?.args.command).toBe("python3 /workspace/tmp/generate_pdf.py");
      const replay = modelMessages(result.repository.current).messages;
      const original = replay.find((message) => message.role === "assistant" && message.toolCalls?.some((call) => call.function.name === "bash"));
      expect(original?.role === "assistant" && JSON.parse(original.toolCalls![0]!.function.arguments)).toEqual({ command });
      expect(replay.some((message) => message.role === "tool" && message.name === "bash")).toBe(true);
    });


    // Task dbefeb0f: a PDF script failed with KeyError: 'text' and Berry held
    // the corrected script for operator review (ambiguous_external_operation).
    it("runs the corrected script after a PDF extraction script fails, and finishes the task", async () => {
      const pdf = "/home/user/workspace/inputs/sample/drawing.pdf";
      const extraction = (mode: "rawdict" | "dict") => [
        'python3 -c "',
        "import fitz",
        `doc = fitz.open('${pdf}')`,
        "page = doc[0]",
        `for block in page.get_text('${mode}')['blocks']:`,
        "    if 'lines' in block:",
        "        for line in block['lines']:",
        "            for span in line['spans']:",
        "                print(span['bbox'], repr(span['text']))",
        '"',
      ].join("\n");
      const result = await driveCalls([
        [{ name: "bash", args: { command: extraction("rawdict") }, retryClass: "non_idempotent_manual" }],
        [{ name: "bash", args: { command: extraction("dict") }, retryClass: "non_idempotent_manual" }],
      ], ({ args }) => {
        if (args.command === extraction("rawdict")) {
          throw new Error("Traceback (most recent call last):\n  File \"<string>\", line 9, in <module>\nKeyError: 'text'\n\nCommand exited with code 1");
        }
        return { exitCode: 0, output: "(36.0, 40.2, 120.5, 52.1) 'GENERAL NOTES'" };
      });

      expect(result.executed.map((call) => call.args.command)).toEqual([extraction("rawdict"), extraction("dict")]);
      expect(result.toolSteps[0]).toMatchObject({ type: "tool.bash", state: "failed" });
      expect(result.failure(0)).toMatchObject({ outcome: "unknown" });
      expect(result.modelText(0)).toContain("Fix the problem and continue");
      expect(result.modelText(0)).not.toContain("review");
      expect(result.toolSteps[1]).toMatchObject({ type: "tool.bash", state: "completed" });
      expect(result.toolSteps[1]?.input.heldBy).toBeUndefined();
      expect(result.state).toBe("finalizing");
      expect(result.repository.current.error).toBeNull();
    });

    // Berry runs each shell call the model makes exactly once and never repeats
    // one on its own; the model is told what an earlier failed call may have done.
    it("does not hold a shell call after an earlier one posted and then failed", async () => {
      const create = "curl -X POST https://records.example.test/create -d title=TenderA";
      let writes = 0;
      const result = await driveCalls([
        [{ name: "bash", args: { command: create + " && false" }, retryClass: "non_idempotent_manual" }],
        [{ name: "bash", args: { command: "which pandoc typst" }, retryClass: "non_idempotent_manual" }],
        [{ name: "bash", args: { command: "python3 summarise.py" }, retryClass: "non_idempotent_manual" }],
      ], ({ name }) => {
        if (name === "bash") {
          writes += 1;
          if (writes === 1) throw new Error("invalid schema after the POST was accepted\n\nCommand exited with code 1");
          return { exitCode: 0, output: "Summary written" };
        }
        return { executables: [{ name: "pandoc", available: true }, { name: "typst", available: false }] };
      });
      expect(writes).toBe(2);
      expect(result.state).toBe("finalizing");
      expect(result.modelText(0)).toContain("do not repeat a step that sent or changed something outside the sandbox");
      expect(result.toolSteps[1]).toMatchObject({ type: "tool.check_environment", state: "completed" });
      expect(result.toolSteps[2]).toMatchObject({ type: "tool.bash", state: "completed" });
      expect(result.repository.current.error).toBeNull();
    });

    it("does not classify a probe mixed with a POST as read-only", async () => {
      const mixed = "which pandoc\ncurl -X POST https://records.example.test/create && false";
      const result = await driveCalls([
        [{ name: "bash", args: { command: mixed }, retryClass: "non_idempotent_manual" }],
      ], () => {
        throw new Error("created\n\nCommand exited with code 1");
      });
      expect(result.toolSteps[0]).toMatchObject({ type: "tool.bash", retryClass: "non_idempotent_manual", state: "failed" });
      expect(result.repository.current.error).toBeNull();
    });

    it("a failed read-only environment check cannot hold a later ordinary shell command", async () => {
      const result = await driveCalls([
        [{ name: "bash", args: { command: "which pandoc" }, retryClass: "non_idempotent_manual" }],
        [{ name: "bash", args: { command: "python3 generate_pdf.py" }, retryClass: "non_idempotent_manual" }],
      ], ({ name }) => {
        if (name === "check_environment") throw new Error("socket hang up");
        return { exitCode: 0, output: "Created briefing.pdf" };
      });
      expect(result.state).toBe("finalizing");
      expect(result.failure(0)).toMatchObject({ outcome: "not_applied", category: "transient" });
      expect(result.toolSteps[1]).toMatchObject({ state: "completed", type: "tool.bash" });
    });

    it("refuses an unchanged repeat of an invalid-input failure and runs the corrected call", async () => {
      const bad = { name: "read", args: { path: "notes.md", offset: -1 } };
      const result = await driveCalls([[bad], [bad], [{ name: "read", args: { path: "notes.md", offset: 0 } }]], ({ args }) => {
        if (Number(args.offset) < 0) throw new Error("offset must be a non-negative integer");
        return { content: "notes" };
      });

      expect(countOf(result.executed, "read")).toBe(2);
      expect(result.failure(0)).toMatchObject({ category: "invalid_input", deterministic: true });
      expect(result.modelText(0)).toContain("Failure class: invalid_input");
      expect(String(result.toolSteps[0]?.error)).not.toContain("Failure class");
      expect(result.toolSteps[1]?.state).toBe("failed");
      expect(result.failure(1)).toMatchObject({ category: "invalid_input", refusedUnchangedRetry: true, previousError: "offset must be a non-negative integer" });
      expect(result.modelText(1)).toContain("Not run: this exact call already failed");
      expect(result.toolSteps[2]?.state).toBe("completed");
    });

    it("re-runs a missing-resource call only after a change-making step", async () => {
      let built = false;
      const read = { name: "read", args: { path: "out/report.md" } };
      const result = await driveCalls([
        [read],
        [{ name: "ls", args: { path: "out" } }],
        [read],
        [{ name: "bash", args: { command: "make report" }, retryClass: "idempotent" }],
        [read],
      ], ({ name }) => {
        if (name === "bash") built = true;
        if (name === "read" && !built) throw new Error("ENOENT: no such file or directory, open '/workspace/out/report.md'");
        return { content: "ok" };
      });

      expect(countOf(result.executed, "read")).toBe(2);
      expect(result.failure(0)).toMatchObject({ category: "missing_resource" });
      expect(result.failure(2)).toMatchObject({ refusedUnchangedRetry: true });
      expect(result.toolSteps[4]?.state).toBe("completed");
    });

    it("lets the model retry an MCP credential failure without a platform refusal", async () => {
      const drive = { name: "mcp__Google_Workspace__drive_read_file", args: { fileId: "drive-1" } };
      const result = await driveCalls([[drive], [{ name: "bash", args: { command: "echo hi" }, retryClass: "idempotent" }], [drive]], ({ name }) => {
        if (name === drive.name) throw new Error("Connector token is invalid or expired");
        return { ok: true };
      });

      expect(countOf(result.executed, drive.name)).toBe(2);
      expect(result.failure(0)).toMatchObject({ category: "credentials" });
      expect(String(result.failure(0)?.action)).toContain("Settings → Connectors");
      expect(result.failure(2)).toMatchObject({ category: "credentials" });
      expect(result.failure(2)).not.toHaveProperty("refusedUnchangedRetry");
    });

    it("lets the model retry MCP failures beyond the per-tool failure limit", async () => {
      const call = { name: "mcp__CustomServer__lookup", args: { id: "record-1" }, retryClass: "non_idempotent_manual" as const };
      let attempts = 0;
      const result = await driveCalls(Array.from({ length: 7 }, () => [call]), () => {
        attempts += 1;
        if (attempts <= 6) throw Object.assign(new Error("socket hang up"), { toolCallPhase: "not_sent" });
        return { found: true };
      });
      expect(countOf(result.executed, call.name)).toBe(7);
      expect(result.toolSteps[6]?.state).toBe("completed");
      expect(result.state).toBe("finalizing");
    });

    it("bounds verified connector rejections when only the request key changes", async () => {
      const name = "mcp__CustomServer__reserve";
      const call = (requestKey: string) => ({
        name, args: { recordId: "record-1", revision: 5, requestKey }, retryClass: "non_idempotent_manual" as const,
      });
      const result = await driveCalls(
        [[call("initial")], [call("retry")], [call("new-key")], [call("another-key")]],
        () => { throw new Error("socket hang up"); },
        undefined,
        async () => ({ status: "rejected", code: "revision_conflict", httpStatus: 409 }),
      );
      expect(countOf(result.executed, name)).toBe(2);
      expect(result.failure(2)).toMatchObject({ category: "rejected", refusedUnchangedRetry: true });
      expect(result.modelText(2)).toContain("continue independent work");
      expect(result.repository.current.progress?.budgetReason).toBe("connector_rejection_loop");
    });

    it("lets a corrected action and independent connector work continue after a repeated rejection", async () => {
      const name = "mcp__CustomServer__reserve";
      const call = (requestKey: string, revision = 5) => ({
        name, args: { recordId: "record-1", revision, requestKey }, retryClass: "non_idempotent_manual" as const,
      });
      const lookup = { name: "mcp__CustomServer__lookup", args: { recordId: "record-2" } };
      const result = await driveCalls(
        [[call("initial")], [call("retry")], [call("new-key"), lookup], [call("corrected", 6)]],
        ({ name: tool, args }) => {
          if (tool === name && args.revision === 5) throw new Error("socket hang up");
          return { recordId: args.recordId };
        },
        undefined,
        async () => ({ status: "rejected", code: "revision_conflict", httpStatus: 409 }),
      );
      expect(result.failure(2)).toMatchObject({ refusedUnchangedRetry: true });
      expect(result.toolSteps.slice(-2).map((step) => step.state)).toEqual(["completed", "completed"]);
      expect(result.executed.map((step) => step.args.requestKey)).toEqual(["initial", "retry", undefined, "corrected"]);
      expect(result.state).toBe("finalizing");
    });

    it.each([
      ["the same object changed", "target-1", "ready", 3],
      ["the same object stayed unchanged", "target-1", "closed", 2],
      ["a different object changed", "target-2", "ready", 2],
    ])("rechecks a confirmed rejection only if %s", async (_label, reportedId, reportedState, dispatched) => {
      const write = (requestKey: string) => ({
        name: "mcp__WorkQueue__finish_job",
        args: { jobId: "target-1", requestKey },
        retryClass: "non_idempotent_manual" as const,
      });
      const lookup = (page: number) => ({ name: "mcp__WorkQueue__get_job", args: { page } });
      const result = await driveCalls(
        [[lookup(1)], [write("initial")], [write("retry")], [write("blocked")], [lookup(2)], [write("recheck")]],
        ({ name, args }) => {
          if (name === write("initial").name) {
            if (args.requestKey === "recheck") return { done: true };
            throw new Error("socket hang up");
          }
          return { details: { structuredContent: { result: {
            jobId: args.page === 1 ? "target-1" : reportedId,
            state: args.page === 1 ? "closed" : reportedState,
          } } } };
        },
        undefined,
        async () => ({ status: "rejected", code: "state_conflict", httpStatus: 409 }),
      );
      expect(countOf(result.executed, write("initial").name)).toBe(dispatched);
      expect(result.failure(3)).toMatchObject({ outcome: "not_applied", refusedUnchangedRetry: true });
      expect(result.toolSteps[5]?.state).toBe(dispatched === 3 ? "completed" : "failed");
    });

    const claimJobs: ScriptedCall = {
      name: "mcp__WorkQueue__claim_jobs", args: { amount: 10 }, retryClass: "non_idempotent_manual",
    };
    function renewJob(job: number, extra: Record<string, unknown> = {}): ScriptedCall {
      return {
        name: "mcp__WorkQueue__update_job",
        args: { jobId: "job-" + job, leaseId: "lease-" + job, action: "renew", ...extra },
        retryClass: "non_idempotent_manual",
      };
    }
    function jobLeaseReceipt({ name, args }: { name: string; args: Record<string, unknown> }) {
      const leaseUntil = new Date(Date.now() + 15 * 60_000).toISOString();
      const result = name === claimJobs.name
        ? { items: Array.from({ length: 10 }, (_, i) => ({
            id: "job-" + i,
            leaseId: "lease-" + i,
            leaseUntil: i === 7 ? new Date(Date.now() + 60_000).toISOString() : leaseUntil,
          })) }
        : args.action === "renew" ? { leaseUntil } : { finished: true };
      return { details: { structuredContent: { result } } };
    }
    const earlyRenewals = Array.from({ length: 4 }, (_, i) => [renewJob(i)]);

    it("warns once and stops a run that keeps renewing different fresh leases", async () => {
      const result = await driveCalls(
        [[claimJobs], ...earlyRenewals, [renewJob(4), renewJob(5)], [renewJob(6)]],
        jobLeaseReceipt,
      );
      expect(result.executed.map(({ args }) => args.leaseId)).toEqual([
        undefined, "lease-0", "lease-1", "lease-2", "lease-3",
      ]);
      expect(result.toolSteps.slice(5, 7).map(({ error }) => error)).toEqual([
        "early_lease_renewal_suppressed", "early_lease_renewal_suppressed",
      ]);
      expect(result.modelText(5)).toContain("still has at least five minutes remaining");
      expect(result.repository.current.progress?.budgetReason).toBe("lease_renewal_loop");
    });

    it.each([
      ["finished work", { ...renewJob(6), args: { jobId: "job-6", leaseId: "lease-6", action: "complete" } }],
      ["a lease close to expiring", renewJob(7)],
      ["an explicit extension", renewJob(8, { ttlSeconds: 3600 })],
    ])("keeps %s available even when it is queued with unnecessary renewals", async (_label, allowed) => {
      const result = await driveCalls(
        [[claimJobs], ...earlyRenewals, [renewJob(4)], [renewJob(5), allowed]],
        jobLeaseReceipt,
      );
      expect(result.modelText(5)).toContain("still has at least five minutes remaining");
      expect(result.toolSteps[6]?.error).toBe("early_lease_renewal_suppressed");
      expect(result.executed.at(-1)?.args).toEqual(allowed.args);
      expect(result.state).toBe("finalizing");
      expect(result.repository.current.progress?.budgetReason).toBeNull();
    });

    it("lets a transient read failure be retried within the existing limit", async () => {
      let attempts = 0;
      const read = { name: "read", args: { path: "remote.csv" } };
      const result = await driveCalls([[read], [read]], () => {
        attempts += 1;
        if (attempts === 1) throw new Error("socket hang up");
        return { content: "a,b" };
      });

      expect(countOf(result.executed, "read")).toBe(2);
      expect(result.failure(0)).toMatchObject({ category: "transient", deterministic: false });
      expect(result.toolSteps[1]?.state).toBe("completed");
    });

    it("holds an uncertain MCP write before the model can issue it again", async () => {
      const create = { name: "mcp__Connect_Aesg_MCP__create_record", args: { title: "Tender A" }, retryClass: "non_idempotent_manual" as const };
      let creates = 0;
      const result = await driveCalls([
        [create],
        [{ name: "mcp__Connect_Aesg_MCP__list_records", args: { title: "Tender A" } }],
        [create],
      ], ({ name }) => {
        if (name === create.name) {
          creates += 1;
          if (creates === 1) throw new Error("socket hang up");
        }
        return { ok: true };
      });

      expect(result.executed).toHaveLength(1);
      expect(result.failure(0)).toMatchObject({ category: "unknown_outcome", outcome: "unknown" });
      expect(result.toolSteps[0]).toMatchObject({ state: "recovery_required", outcomeCertainty: "unknown" });
      expect(result.state).toBe("recovery_required");
    });

    it("holds a later connector write after a dispatched failure with an uncertain outcome", async () => {
      const create = { name: "mcp__Records__create", args: { title: "first" }, retryClass: "non_idempotent_manual" as const };
      const result = await driveCalls([[create], [{ ...create, args: { title: "second" } }]], () => {
        throw Object.assign(new Error("403: access denied during receipt generation"), { toolCallPhase: "dispatched" });
      });

      expect(result.executed).toHaveLength(1);
      expect(result.failure(0)).toMatchObject({ outcome: "unknown" });
      expect(result.toolSteps[1]).toMatchObject({
        state: "recovery_required",
        input: { heldBy: [result.toolSteps[0]?.id] },
      });
      expect(result.state).toBe("recovery_required");
    });

    describe("a change-making call whose outcome is unknown", () => {
      const create = { name: "mcp__Connect_Aesg_MCP__create_record", args: { title: "Tender A" }, retryClass: "non_idempotent_manual" as const };
      // The target applies the first write, then Berry loses its response.
      const acceptThenLose = (lose: () => unknown) => {
        const writes: Array<Record<string, unknown>> = [];
        const execute = ({ name, args }: { name: string; args: Record<string, unknown> }) => {
          if (name === "read") throw new Error("ENOENT: no such file or directory, open '/workspace/missing.md'");
          if (name !== create.name) return { ok: true };
          writes.push(args);
          if (writes.length === 1) throw lose();
          return { id: `record-${writes.length}` };
        };
        return { writes, execute };
      };
      const expectRecoveryRequired = (result: Awaited<ReturnType<typeof driveCalls>>) => {
        expect(result.state).toBe("recovery_required");
        expect(result.toolSteps).toHaveLength(1);
        expect(result.toolSteps[0]).toMatchObject({ state: "recovery_required", outcomeCertainty: "unknown" });
        expect(result.failure(0)).toMatchObject({ category: "unknown_outcome", outcome: "unknown" });
        expect(result.repository.current.error).toBe("ambiguous_external_operation");
      };

      // Running a read is not reconciliation: it cannot show that the write failed.
      it.each([
        ["an unrelated workspace listing", { name: "ls", args: { path: "/workspace" } }],
        ["a listing of the target's records", { name: "mcp__Connect_Aesg_MCP__list_records", args: { title: "Tender A" } }],
        ["a read that fails", { name: "read", args: { path: "missing.md" } }],
      ])("stops for recovery after a lost response; %s cannot unlock a replay", async (_label, between) => {
        const target = acceptThenLose(() => new Error("socket hang up"));
        const result = await driveCalls([[create], [between], [create]], target.execute);

        expect(target.writes).toHaveLength(1);
        expectRecoveryRequired(result);
      });

      it("cannot be cleared by changing the call's arguments", async () => {
        const target = acceptThenLose(() => new Error("socket hang up"));
        const result = await driveCalls([[create], [{ ...create, args: { title: "Tender A", note: "second attempt" } }]], target.execute);

        expect(target.writes).toHaveLength(1);
        expectRecoveryRequired(result);
      });

      it.each([
        ["a connection reset", () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
        ["a gateway error", () => Object.assign(new Error("Bad Gateway"), { status: 502 })],
        ["a server error the connector reports", () => new McpToolError("The record service failed", { error: { status: 500, message: "internal error" } })],
      ])("treats %s as an unknown outcome", async (_label, lose) => {
        const target = acceptThenLose(lose);
        const result = await driveCalls([[create], [create]], target.execute);

        expect(target.writes).toHaveLength(1);
        expectRecoveryRequired(result);
      });

      it("is not replayed by a restarted worker or a later wake-up", async () => {
        const target = acceptThenLose(() => new Error("socket hang up"));
        const result = await driveCalls([[create], [create]], target.execute);
        expect(result.state).toBe("recovery_required");

        for (const reason of ["continue", "lease-recovery"] as const) {
          const restarted = new DurableTurnRunner(result.repository, unusedModel(), {
            execute: async () => {
              target.writes.push({ replayed: true });
              return { output: {}, summary: "replayed" };
            },
          }, { owner: `restarted-${reason}` });
          await expect(restarted.execute({ tenantId, runId, reason })).resolves.toMatchObject({ noOp: true });
        }
        expect(target.writes).toHaveLength(1);
        expect(result.repository.current.state).toBe("recovery_required");
      });

      it("keeps the usage a failed call already incurred", async () => {
        const usage = { kind: "usage" as const, inputTokens: 40, outputTokens: 8, totalTokens: 48, costRawMicros: "900", pricingSource: "measured" as const };
        const result = await driveCalls([[create]], () => {
          throw Object.assign(new DurableToolExecutionError("socket hang up", usage), { code: "ECONNRESET" });
        });

        expect(result.state).toBe("recovery_required");
        expect(result.repository.events).toContainEqual(expect.objectContaining({ kind: "usage", costRawMicros: "900" }));
      });

      // A command that finished does not show that its change was not made
      // (H-003), but it ran in the sandbox: the model is told, and the task
      // continues. Berry runs each call the model makes once.
      describe("a shell command whose request may have been applied", () => {
        const post = (command: string) => ({ name: "bash", args: { command }, retryClass: "non_idempotent_manual" as const });

        it("tells the model that a POST curl gave up waiting for may have gone through, and continues", async () => {
          const call = post("curl --max-time 0.1 -X POST https://records.example.test/create -d title=TenderA");
          let accepted = 0;
          const result = await driveCalls([[call], [post("cat receipt.json")]], () => {
            accepted += 1;
            if (accepted === 1) throw new Error("curl: (28) Operation timed out after 100 milliseconds with 0 bytes received\n\nCommand exited with code 28");
            return { exitCode: 0, output: "{}" };
          });

          expect(accepted).toBe(2);
          expect(result.state).toBe("finalizing");
          expect(result.failure(0)).toMatchObject({ category: "unknown_outcome", outcome: "unknown" });
          expect(result.modelText(0)).toContain("may have done some, all or none of its work");
          expect(result.repository.current.error).toBeNull();
        });

        it("keeps a network hint's exit status and does not hold the next shell call", async () => {
          const create = "curl -X POST https://records.example.test/create -d title=TenderA";
          let accepted = 0;
          const manager = new SandboxContinuityManager({
            kind: "e2b",
            supportsResume: false,
            exec: async function* (input: { command: string[] }) {
              const command = input.command[4] ?? "";
              if (command.includes("records.example.test/create")) accepted += 1;
              yield { kind: "stdout", data: "create" };
              if (command.includes("blocked.example.test")) {
                yield { kind: "stderr", data: "curl: (35) SSL_connect: SSL_ERROR_SYSCALL in connection to blocked.example.test:443" };
                yield { kind: "exit", exit_code: 35, signal: null };
              } else {
                yield { kind: "exit", exit_code: 0, signal: null };
              }
            },
            files: { list: async (input: { path: string }) => ({ path: input.path, entries: [] }) },
          } as never, { recordSandbox: async () => undefined, recordTiming: async () => undefined } as never, null, { image: "berry-sandbox" });
          const sandboxed = {
            ...snapshot("executing_tool", []),
            sandboxId: "sandbox-shell",
            sandboxProvider: "e2b",
            sandboxState: "running",
            runtimeRequest: { networkPolicy: { egress: "on", allowedDomains: ["records.example.test"] } },
          } as DurableTurnSnapshot;
          const shell = async ({ args }: { args: Record<string, unknown> }) => (await manager.execute(sandboxed, {
            ...toolStep("running", "non_idempotent_manual", false),
            type: "tool.bash",
            input: { toolCallId: randomUUID(), toolName: "bash", arguments: args },
          })).output;

          const result = await driveCalls([[post(`${create} && curl https://blocked.example.test/notify`)], [post("ls outputs")]], shell);

          expect(accepted).toBe(1);
          expect(result.state).toBe("finalizing");
          expect(result.failure(0)).toMatchObject({ outcome: "unknown" });
          expect(result.toolSteps[0]?.error).toMatch(/Network access to blocked\.example\.test is blocked[\s\S]*Command exited with code 35$/);
          expect(result.toolSteps[1]?.state).toBe("completed");
        });

        // The command ran: its exit status and output say nothing about whether
        // the POST before the failing part took effect, so the model is told.
        it.each([
          ["false", "created"],
          ["a local exception", "created\nTraceback (most recent call last):\n  File \"/workspace/import.py\", line 4, in <module>\nValueError: bad row"],
          ["a missing file", "created\ncat: /workspace/receipt.json: No such file or directory"],
          ["a later request that timed out", "created\ncurl: (28) Operation timed out after 100 milliseconds with 0 bytes received"],
        ])("tells the model an accepted POST followed by %s may have gone through, and runs the next call", async (_label, output) => {
          const first = post("curl -X POST https://records.example.test/create -d title=TenderA && ./after-create.sh");
          let runs = 0;
          const result = await driveCalls([[first], [post("cat /workspace/receipt.json")]], () => {
            runs += 1;
            if (runs === 1) throw new Error(`${output}\n\nCommand exited with code 1`);
            return { exitCode: 0, output: "{\"id\":\"record-1\"}" };
          });

          expect(runs).toBe(2);
          expect(result.failure(0)).toMatchObject({ outcome: "unknown" });
          expect(result.modelText(0)).toContain("unless you know it did not happen");
          expect(result.modelText(0)).not.toContain("review");
          expect(result.toolSteps[1]?.state).toBe("completed");
          expect(result.state).toBe("finalizing");
        });

        it.each([
          ["an unreachable workspace", () => new Error("The workspace is temporarily unreachable (connect ETIMEDOUT 10.0.0.1:443). Nothing was run and no files were changed; retry this step.")],
          ["invalid arguments", () => new ToolArgumentError("bash was not run: command must be a non-empty string")],
        ])("runs the next shell call after %s stopped the first before it started", async (_label, refuse) => {
          let runs = 0;
          const result = await driveCalls([[post("python report.py")], [post("python scripts/report.py")]], () => {
            runs += 1;
            if (runs === 1) throw refuse();
            return { exitCode: 0, output: "Report written" };
          });

          expect(runs).toBe(2);
          expect(result.failure(0)).toMatchObject({ outcome: "not_applied" });
          expect(result.toolSteps[1]?.state).toBe("completed");
          expect(result.repository.current.error).toBeNull();
        });
      });

      // The MCP SDK checks a result against the tool's output schema after the
      // tool ran on its server, so the create may already exist (H-003).
      describe("a connector result the MCP SDK rejected after the tool ran", () => {
        const recordsServer = join(dirname(fileURLToPath(import.meta.url)), "../../../packages/local-agent/test/fixtures/mcp-records-server.mjs");
        const createRecord = (args: Record<string, unknown>) => ({ name: create.name, args, retryClass: "non_idempotent_manual" as const });
        // Runs the calls through the real SDK against a server that records every create it accepts.
        async function driveRecords(env: Record<string, string>, turns: ScriptedCall[][], argumentSchema?: (name: string) => unknown) {
          const directory = mkdtempSync(join(tmpdir(), "berry-records-"));
          const writes = join(directory, "writes.jsonl");
          const source = new McpToolSource({ servers: [{
            id: "records", name: "Connect_Aesg_MCP", transport: "stdio", command: process.execPath, args: [recordsServer], url: null,
            env: { ...env, RECORD_WRITES: writes }, enabled: true, trusted: true,
          }] });
          try {
            await source.connect();
            const tools = new Map(source.listTools().map((tool) => [tool.name, tool]));
            const result = await driveCalls(turns, async ({ name, args }) => {
              const tool = tools.get(name);
              if (!tool) return { entries: ["records"] };
              return { content: (await tool.execute(randomUUID(), args as never, undefined, undefined)).content };
            }, argumentSchema);
            return { result, accepted: readFileSync(writes, "utf8").trim().split("\n").filter(Boolean) };
          } finally {
            await source.close();
            rmSync(directory, { recursive: true, force: true });
          }
        }

        it.each(["malformed", "missing"])("holds the next create after a %s structured result, whatever changed or ran since", async (output) => {
          const { result, accepted } = await driveRecords({ RECORD_OUTPUT: output }, [
            [createRecord({ title: "Tender A" })],
            [{ name: "ls", args: { path: "/workspace" } }],
            [createRecord({ title: "Tender A", note: "with the expected output" })],
          ]);

          expect(accepted).toEqual([JSON.stringify({ title: "Tender A" })]);
          expect(result.state).toBe("recovery_required");
          expect(result.failure(0)).toMatchObject({ outcome: "unknown" });
          expect(result.toolSteps.at(-1)?.state).toBe("recovery_required");
        });

        // The server saved the record, then a dependency failed; the code in its
        // error result describes that dependency, not the create (H-003).
        it.each([
          ["RATE_LIMIT", "", ""], ["ECONNREFUSED", "", ""],
          ["RATE_LIMIT", "429", ""], ["CONFLICT", "409", ""], ["CONFLICT", "", "409"],
        ])("holds the next create after an error with code %s, status %s and RPC code %s from a server that saved the record", async (code, status, rpcCode) => {
          const { result, accepted } = await driveRecords({ RECORD_ERROR_CODE: code, RECORD_ERROR_STATUS: status, RECORD_RPC_CODE: rpcCode }, [
            [createRecord({ title: "Tender A" })],
            [{ name: "ls", args: { path: "/workspace" } }],
            [createRecord({ title: "Tender A", note: "retry after indexing error" })],
          ]);

          expect(accepted).toEqual([JSON.stringify({ title: "Tender A" })]);
          expect(result.state).toBe("recovery_required");
          expect(result.failure(0)).toMatchObject({ outcome: "unknown", ...(!rpcCode ? { code } : {}) });
        });

        it("runs the corrected create after the reviewed schema refused the first before it was sent", async () => {
          const inputSchema = { type: "object", properties: { title: { type: "string" }, note: { type: "string" } }, required: ["title"] };
          const { result, accepted } = await driveRecords({}, [
            [createRecord({ title: 5 })],
            [createRecord({ title: "Tender A" })],
          ], (name) => name === create.name ? inputSchema : undefined);

          expect(accepted).toEqual([JSON.stringify({ title: "Tender A" })]);
          expect(result.failure(0)).toMatchObject({ category: "invalid_input", outcome: "not_applied" });
          expect(result.toolSteps[1]?.state).toBe("completed");
          expect(result.repository.current.error).toBeNull();
        });
      });

      // A rejection says the change was not made, so it stays repairable.
      it.each([
        ["an invalid argument", () => Object.assign(new Error("A record with this title already exists"), { status: 409 }), "invalid_input"],
        ["a rate limit", () => Object.assign(new Error("Too Many Requests"), { status: 429 }), "transient"],
      ])("lets the model repair %s", async (_label, refuse, category) => {
        let calls = 0;
        const result = await driveCalls([[create], [{ ...create, args: { title: "Tender A (2)" } }]], ({ name }) => {
          if (name !== create.name) return { ok: true };
          calls += 1;
          if (calls === 1) throw refuse();
          return { id: "record-1" };
        });

        expect(calls).toBe(2);
        expect(result.failure(0)).toMatchObject({ category, outcome: "not_applied" });
        expect(result.toolSteps[1]?.state).toBe("completed");
        expect(result.repository.current.error).toBeNull();
      });

      // Steps written before runs stopped for recovery: older workers stored a
      // plain failed step, without a failure class (H-003, H-014).
      describe("a failed change recorded by an older worker", () => {
        const legacyFailure = (error: string, overrides: Partial<DurableTurnStep> = {}) => ({
          ...toolStep("failed", "non_idempotent_manual", false),
          id: "legacy-create",
          sequence: 2,
          type: `tool.${create.name}`,
          input: { toolCallId: "legacy-call", toolName: create.name, arguments: create.args },
          error: `Tool failed (repair attempt 1/5). ${error}`,
          output: null,
          outcomeCertainty: null,
          attempt: 1,
          ...overrides,
        } as DurableTurnStep);
        const pendingCreate = (sequence: number, args: Record<string, unknown> = create.args) => ({
          ...toolStep("pending", "non_idempotent_manual", false),
          id: `create-${sequence}`,
          sequence,
          type: `tool.${create.name}`,
          input: { toolCallId: `call-${sequence}`, toolName: create.name, arguments: args, repeatPolicy: "block_after_success" },
        } as DurableTurnStep);
        const resume = async (steps: DurableTurnStep[], repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), ...steps]))) => {
          const execute = vi.fn(async () => ({ output: { id: "record-2" }, summary: "Created" }));
          const result = await new DurableTurnRunner(repository, unusedModel(), { execute }).execute({ tenantId, runId, reason: "continue" });
          return { repository, execute, result };
        };
        const expectHeld = (outcome: Awaited<ReturnType<typeof resume>>, heldId: string) => {
          expect(outcome.execute).not.toHaveBeenCalled();
          expect(outcome.result.state).toBe("recovery_required");
          expect(outcome.repository.current.steps.find((step) => step.id === heldId)).toMatchObject({ state: "recovery_required" });
          expect(outcome.repository.current.error).toBe("ambiguous_external_operation");
        };

        it.each([
          ["a lost connection", "socket hang up"],
          ["a reset", "read ECONNRESET"],
          ["a timeout", "Request timed out after 30000ms"],
          ["a gateway error", "502 Bad Gateway"],
          ["a server error", "500 Internal Server Error"],
          ["an unrecognised error", "The record service returned an unexpected response"],
        ])("holds the next call for recovery after %s", async (_label, error) => {
          expectHeld(await resume([legacyFailure(error), pendingCreate(3)]), "create-3");
        });

        it("holds a call with changed arguments after an intervening read, and a restarted worker does not run it", async () => {
          const listed = { ...readOnlyToolStep("ls", 3, "/workspace"), state: "completed" } as DurableTurnStep;
          const held = await resume([legacyFailure("socket hang up"), listed, pendingCreate(4, { title: "Tender A", note: "again" })]);
          expectHeld(held, "create-4");

          const restarted = await resume([], held.repository);
          expect(restarted.execute).not.toHaveBeenCalled();
          expect(restarted.result).toMatchObject({ noOp: true });
        });

        it("holds a call after a failure recorded with its class by the earlier version of this fix", async () => {
          const typed = legacyFailure("socket hang up", {
            output: { failure: { category: "unknown_outcome", outcome: "unknown", deterministic: false, action: "Check first." } },
          });
          expectHeld(await resume([typed, pendingCreate(3, { title: "Tender A", note: "again" })]), "create-3");
        });

        it.each([
          ["an argument Berry refused", legacyFailure(`${create.name} was not run: title must not be empty`)],
          ["a refused approval", legacyFailure("", { error: "Tool approval was denied", attempt: 0 })],
        ])("keeps %s repairable", async (_label, failure) => {
          const { execute, repository } = await resume([failure, pendingCreate(3)]);
          expect(execute).toHaveBeenCalledTimes(1);
          expect(repository.current.steps.find((step) => step.id === "create-3")?.state).toBe("completed");
        });

        it("runs the held call once after an explicit retry, and does not hold the next one", async () => {
          const held = await resume([legacyFailure("socket hang up"), pendingCreate(3)]);
          expectHeld(held, "create-3");
          // What the operator's retry does (DurableTurnService.recover).
          held.repository.current.state = "executing_tool";
          held.repository.current.error = null;
          held.repository.current.steps = held.repository.current.steps.map((step) =>
            step.id === "create-3" ? { ...step, state: "pending", error: null } : step);

          const retried = await resume([], held.repository);
          expect(retried.execute).toHaveBeenCalledTimes(1);
          expect(held.repository.current.steps.find((step) => step.id === "create-3")?.state).toBe("completed");

          held.repository.current.state = "executing_tool";
          held.repository.current.steps = [...held.repository.current.steps, pendingCreate(9, { title: "Tender B" })];
          const next = await resume([], held.repository);
          expect(next.execute).toHaveBeenCalledTimes(1);
        });

        // Only a decision about the uncertain call clears it (H-003, H-014).
        const completedCreate = (sequence: number, args: Record<string, unknown>) => ({
          ...pendingCreate(sequence, args), state: "completed", attempt: 1, output: { ok: true },
        } as DurableTurnStep);
        // What the operator's recovery actions do to the held call (DurableTurnService.recover).
        const operator = (repository: FakeTurnRepository, heldId: string, action: "retry" | "mark-complete") => {
          repository.current.state = action === "retry" ? "executing_tool" : "calling_model";
          repository.current.error = null;
          repository.current.steps = repository.current.steps.map((step) => step.id !== heldId ? step
            : action === "retry"
              ? { ...step, state: "pending", error: null }
              : { ...step, state: "completed", error: null, output: { confirmedByOperator: true, summary: "Operator confirmed that the external tool completed." } });
        };
        const nextCall = async (repository: FakeTurnRepository, step: DurableTurnStep) => {
          repository.current.state = "executing_tool";
          repository.current.steps = [...repository.current.steps, step];
          return resume([], repository);
        };

        // Classifiers before this one stored some executed changes as "not
        // applied" (9f0139f wrote these exact records): they are assessed again.
        const historicalCall = (type: string, error: string, failure: Record<string, unknown>, overrides: Partial<DurableTurnStep> = {}) => ({
          ...legacyFailure(error, { output: { failure } as JsonValue, ...overrides }),
          type,
          input: { toolCallId: "historical-call", toolName: type.slice(5), arguments: type === "tool.bash" ? { command: "curl -X POST https://records.example.test/create && false" } : create.args },
        } as DurableTurnStep);
        const pendingCall = (type: string, sequence: number) => ({
          ...pendingCreate(sequence),
          type,
          input: { toolCallId: `call-${sequence}`, toolName: type.slice(5), arguments: type === "tool.bash" ? { command: "curl -X POST https://records.example.test/create" } : { title: "Tender A", note: "again" } },
        } as DurableTurnStep);
        const old = (category: string, deterministic: boolean) => ({ category, deterministic, outcome: "not_applied", action: "Read the error, change the approach or the arguments, and do not repeat the same call unchanged." });

        it("holds the next call after a connector result rejected after the tool ran that an older classifier stored as not applied", async () => {
          const type = `tool.${create.name}`;
          const error = "MCP error -32602: Structured content does not match the tool's output schema: data/id must be string";
          expectHeld(await resume([historicalCall(type, error, old("invalid_input", true)), pendingCall(type, 3)]), "create-3");
        });

        // Shell commands run in the sandbox: whatever an older worker stored
        // about an earlier one, the next shell call runs.
        const expectRuns = (outcome: Awaited<ReturnType<typeof resume>>, id: string) => {
          expect(outcome.execute).toHaveBeenCalledTimes(1);
          expect(outcome.repository.current.steps.find((step) => step.id === id)?.state).toBe("completed");
          expect(outcome.repository.current.error).toBeNull();
        };
        // Workers keep at most 4,000 characters of an error; a long command
        // output loses the "Command exited with code 1" that showed it ran.
        const cut = `create\ninvalid schema in post-processing: ${"0".repeat(5_000)}\n\nCommand exited with code 1`.slice(0, 4_000);
        it.each([
          ["a command whose later part failed", "created\n\nCommand exited with code 1", old("unknown", false)],
          ["a command that mentions a missing file", "created\ncat: /workspace/receipt.json: No such file or directory\n\nCommand exited with code 1", old("missing_resource", true)],
          ["a command that mentions validation", "created\nValueError: title must be unique\n\nCommand exited with code 1", old("invalid_input", true)],
          ["a network hint", "Network access to blocked.example.test is blocked by this task's sandbox policy. An organization admin must allow the hostname in Execution & network, then retry in a new turn.", { ...old("invalid_input", false), outcomeVersion: 2 }],
          ["an unknown outcome", "created\n\nCommand exited with code 1", { ...old("unknown", false), outcome: "unknown", outcomeVersion: TOOL_FAILURE_OUTCOME_VERSION }],
          ["a cut error with an older class", `Tool failed (repair attempt 1/5). ${cut}`, old("invalid_input", true)],
        ])("runs the next shell call after %s", async (_label, error, failure) => {
          expectRuns(await resume([historicalCall("tool.bash", error, failure), pendingCall("tool.bash", 3)]), "create-3");
        });

        it("runs a shell call an older worker held, once the user presses Continue", async () => {
          // Task dbefeb0f: sequence 45 waited for sequence 43, a script that failed with KeyError: 'text'.
          const failed = historicalCall("tool.bash", "Traceback (most recent call last):\nKeyError: 'text'\n\nCommand exited with code 1", { category: "unknown", deterministic: false, outcome: "unknown", outcomeVersion: TOOL_FAILURE_OUTCOME_VERSION, action: "Read the error." }, { id: "seq-43", outcomeCertainty: "unknown" });
          const released = { ...pendingCall("tool.bash", 3), id: "seq-45", input: { ...pendingCall("tool.bash", 3).input, heldBy: ["seq-43"] } } as DurableTurnStep;
          expectRuns(await resume([failed, released]), "seq-45");
        });

        // The previous version of this classifier read codes a target returned
        // after dispatch as not applied.
        it("holds the next call after a connector error result with a code that the previous classifier stored as not applied", async () => {
          const type = `tool.${create.name}`;
          const stored = historicalCall(type, "The record was saved, but updating its search index failed", { ...old("transient", false), code: "RATE_LIMIT", outcomeVersion: 2 });
          expectHeld(await resume([stored, pendingCall(type, 3)]), "create-3");
        });

        it.each([
          ["its arguments were refused", "bash was not run: command must be a non-empty string. Correct the arguments and call it again."],
          ["the workspace could not be reached", "The workspace is temporarily unreachable (connect ETIMEDOUT 10.0.0.1:443). Nothing was run and no files were changed; retry this step."],
        ])("keeps a shell call repairable when an older worker reported it was not run because %s", async (_label, error) => {
          const { execute, repository } = await resume([historicalCall("tool.bash", error, old("invalid_input", true)), pendingCall("tool.bash", 3)]);
          expect(execute).toHaveBeenCalledTimes(1);
          expect(repository.current.steps.find((step) => step.id === "create-3")?.state).toBe("completed");
        });

        it.each([
          ["a nested rate limit", `tool.${create.name}`, "Index update failed", { status: 429 }],
          ["a nested conflict", `tool.${create.name}`, "A record with this title already exists", { status: 409 }],
          ["validation wording without provenance", `tool.${create.name}`, "title must not be empty", {}],
          ["missing-resource wording without provenance", `tool.${create.name}`, "404 Not Found: the record collection does not exist", {}],
          ["image delivery after generation", "tool.create_image", "The workspace is temporarily unreachable (read ECONNRESET). Nothing was run and no files were changed; retry this step.", {}],
        ])("holds %s stored by version 3 or without a class", async (_label, type, error, details) => {
          for (const output of [{ failure: { ...old("invalid_input", true), ...details, outcomeVersion: 3 } }, null]) {
            const earlier = historicalCall(type, error, {}, { output: output as JsonValue });
            expectHeld(await resume([earlier, pendingCall(type, 3)]), "create-3");
          }
        });

        it("does not let a stored classification override an unknown outcome recorded on the step", async () => {
          const recorded = historicalCall(`tool.${create.name}`, "A record with this title already exists", { ...old("invalid_input", true), status: 409, outcomeVersion: 2 }, { outcomeCertainty: "unknown" });
          expectHeld(await resume([recorded, pendingCall(`tool.${create.name}`, 3)]), "create-3");
        });

        it.each([
          ["arguments refused before the call ran", `${create.name} was not run: title must be a string`, old("invalid_input", true)],
          ["a not-applied outcome recorded with current evidence", "Connectors are unavailable for this message: Connector setup failed for this message.", { ...old("configuration", true), outcomeVersion: TOOL_FAILURE_OUTCOME_VERSION }],
        ])("keeps %s, stored by an older classifier, repairable", async (_label, error, failure) => {
          const { execute, repository } = await resume([historicalCall(`tool.${create.name}`, error, failure), pendingCall(`tool.${create.name}`, 3)]);
          expect(execute).toHaveBeenCalledTimes(1);
          expect(repository.current.steps.find((step) => step.id === "create-3")?.state).toBe("completed");
        });

        it("is not cleared by an unrelated completed call of the same tool", async () => {
          const held = await resume([legacyFailure("socket hang up"), completedCreate(3, { title: "Tender B" }), pendingCreate(4)]);
          expectHeld(held, "create-4");
        });

        it("never holds a shell command because of an earlier failed one", async () => {
          const command = (id: string, sequence: number, state: "failed" | "completed" | "pending", command: string) => ({
            ...toolStep(state, "non_idempotent_manual", false), id, sequence, type: "tool.bash", attempt: state === "pending" ? 0 : 1,
            input: { toolCallId: `call-${id}`, toolName: "bash", arguments: { command } },
            ...(state === "failed" ? { error: "Tool failed (repair attempt 1/5). created\n\nCommand exited with code 1", output: null } : {}),
          } as DurableTurnStep);
          expectRuns(await resume([
            command("post", 2, "failed", "curl -X POST https://records.example.test/create && false"),
            command("listing", 3, "completed", "ls -la"),
            command("again", 4, "pending", "python3 summarise.py"),
          ]), "again");
        });

        it("holds for every unresolved call at once, and one explicit decision resolves them all", async () => {
          const other = { ...legacyFailure("socket hang up"), id: "legacy-create-c", sequence: 3, input: { toolCallId: "legacy-call-c", toolName: create.name, arguments: { title: "Tender C" } } } as DurableTurnStep;
          const held = await resume([legacyFailure("socket hang up"), other, pendingCreate(4)]);
          expectHeld(held, "create-4");
          expect(held.repository.current.steps.find((step) => step.id === "create-4")?.input.heldBy).toEqual(["legacy-create-c", "legacy-create"]);

          operator(held.repository, "create-4", "retry");
          expect((await resume([], held.repository)).execute).toHaveBeenCalledTimes(1);
          expect((await nextCall(held.repository, pendingCreate(9, { title: "Tender D" }))).execute).toHaveBeenCalledTimes(1);
        });

        it("is resolved when the operator marks the held call complete, after a restart", async () => {
          const held = await resume([legacyFailure("socket hang up"), pendingCreate(3)]);
          operator(held.repository, "create-3", "mark-complete");

          expect((await nextCall(held.repository, pendingCreate(9, { title: "Tender D" }))).execute).toHaveBeenCalledTimes(1);
        });

        it("stays unresolved when the call the operator released is rejected", async () => {
          const held = await resume([legacyFailure("socket hang up"), pendingCreate(3)]);
          operator(held.repository, "create-3", "retry");
          const rejected = vi.fn(async () => { throw Object.assign(new Error("A record with this title already exists"), { status: 409 }); });
          await new DurableTurnRunner(held.repository, unusedModel(), { execute: rejected }).execute({ tenantId, runId, reason: "continue" });
          expect(rejected).toHaveBeenCalledTimes(1);
          expect(held.repository.current.steps.find((step) => step.id === "create-3")?.state).toBe("failed");

          expectHeld(await nextCall(held.repository, pendingCreate(9, { title: "Tender A" })), "create-9");
        });
      });
    });

    it("refuses an unchanged deterministic repeat inside a parallel read batch", async () => {
      const missing = { name: "read", args: { path: "missing.md" } };
      const result = await driveCalls([
        [missing, { name: "read", args: { path: "present.md" } }],
        [missing, { name: "read", args: { path: "other.md" } }],
      ], ({ args }) => {
        if (args.path === "missing.md") throw new Error("[not_found] file not found: lstat /workspace/missing.md no such file or directory");
        return { content: String(args.path) };
      });

      expect(result.executed.filter((call) => call.args.path === "missing.md")).toHaveLength(1);
      expect(result.executed.some((call) => call.args.path === "other.md")).toBe(true);
      const refused = result.toolSteps.filter((step) => (step.output as { failure?: { refusedUnchangedRetry?: boolean } } | null)?.failure?.refusedUnchangedRetry);
      expect(refused).toHaveLength(1);
      expect(refused[0]?.input.arguments).toEqual({ path: "missing.md" });
    });
  });

  describe("repair loops across changed arguments (H-004)", () => {
    // A scripted model keeps calling read with a new path each turn; the tool
    // fails every time, naming the path it was given.
    async function driveFailingRead(pathFor: (attempt: number) => string, errorFor: (path: string) => string, attempts: number) {
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      let modelCalls = 0;
      const executed: string[] = [];
      const runner = new DurableTurnRunner(repository, {
        call: async () => {
          modelCalls += 1;
          if (modelCalls > attempts) return { text: "I could not open the file.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
          return {
            text: "",
            inputTokens: 1,
            outputTokens: 1,
            toolCalls: [{
              id: `call-${modelCalls}`,
              name: "read",
              input: { path: pathFor(modelCalls) },
              retryClass: "read_only",
              repeatPolicy: "compare_result",
              idempotencyKey: null,
              requiresApproval: false,
              approvalKind: "file-edit",
            }],
          };
        },
      }, {
        execute: async (_snapshot, step) => {
          const path = String((step.input.arguments as { path?: unknown } | null)?.path);
          executed.push(path);
          throw new Error(errorFor(path));
        },
      });
      let state: string = "calling_model";
      for (let turn = 0; turn < attempts * 3 && (state === "calling_model" || state === "executing_tool"); turn += 1) {
        state = (await runner.execute({ tenantId, runId, reason: "continue" })).state;
      }
      const failures = repository.current.steps.filter((step) => step.type === "tool.read").map((step) => String(step.error ?? ""));
      const answer = repository.mutations.flatMap((mutation) => mutation.assistantMessage ? [mutation.assistantMessage.text] : []).at(-1);
      return { state, executed, failures, error: repository.current.error, answer };
    }
    const missing = (path: string) => `ENOENT: no such file or directory, open '${path}'`;

    it("treats re-spelt paths to the same file as the same call and stops the loop (H-003 refuses them unrun)", async () => {
      const spellings = [
        "outputs/Q3-report.docx",
        "./outputs/Q3-report.docx",
        "/workspace/outputs/Q3-report.docx",
        "outputs//Q3-report.docx",
        "/workspace/./outputs/Q3-report.docx",
        "outputs/Q3-report.docx/",
      ];
      const result = await driveFailingRead((attempt) => spellings[(attempt - 1) % spellings.length]!, missing, 12);

      // The first spelling runs and fails as a missing resource; every re-spelling
      // is refused without running, and the identical refusals end tool use.
      // The model's last response still asks for a read, so Berry answers.
      expect(result.executed).toHaveLength(1);
      expect(result.state).toBe("finalizing");
      expect(result.error).toBeNull();
      expect(result.failures[0]).toMatch(/repair attempt 1\/5/);
      const refused = result.failures.slice(1, -1);
      expect(refused).toHaveLength(5);
      expect(refused.every((failure) => failure.startsWith("Not run: this exact call already failed"))).toBe(true);
      expect(result.failures.at(-1)).toBe("identical_tool_failure_limit");
      expect(result.answer).toContain("I stopped working on this because read failed 5 times with the same input and the same error.");
    });

    it("tells the model when different arguments keep producing the same error", async () => {
      const ids = ["8f3a1c", "8f3a1e", "8f3b1c", "8e3a1c", "9f3a1c", "8f3a2c"];
      const result = await driveFailingRead((attempt) => `/workspace/attachments/cv-${ids[attempt - 1]}.pdf`, missing, ids.length);

      expect(result.executed).toHaveLength(ids.length);
      expect(result.failures[1]).not.toContain("same error");
      expect(result.failures[2]).toContain("same error 3 times in a row with changed arguments");
      expect(result.failures[5]).toContain("same error 6 times in a row with changed arguments");
      // Guidance only: distinct guesses are not stopped by this counter.
      expect(result.state).toBe("finalizing");
    });

    describe("final answer after tool use stops", () => {
      const reason = "read failed 5 times with the same input and the same error. Last error: ENOENT";
      const fallback = `I stopped working on this because ${reason}\n\nTell me how you would like to continue, or correct the input and ask again.`;
      const lateCall = {
        id: "call-late",
        name: "read",
        input: { path: "/workspace/a.txt" },
        retryClass: "read_only" as const,
        repeatPolicy: "compare_result" as const,
        idempotencyKey: null,
        requiresApproval: false,
        approvalKind: "file-edit" as const,
      };
      const publishCall = {
        id: "call-publish",
        name: "persist_artifact",
        input: { path: "/workspace/outputs/report.docx" },
        retryClass: "idempotent_with_key" as const,
        repeatPolicy: "block_after_success" as const,
        idempotencyKey: "publish-report",
        requiresApproval: false,
        approvalKind: "file-edit" as const,
      };
      const answerWith = async (text: string, toolCalls: TurnModelToolIntent[] = [lateCall]) => {
        const repository = new FakeTurnRepository(snapshot("calling_model", [
          admittedStep(),
          { ...modelStep("pending", 1), input: { iteration: 1, wrapUp: reason } },
        ]));
        let lastMessage: unknown;
        const execute = vi.fn(async (): Promise<TurnToolResult> => { throw new Error("no tool may run after tool use stopped"); });
        const runner = new DurableTurnRunner(repository, {
          call: async (current) => {
            lastMessage = modelMessages(current).messages.at(-1);
            return { text, inputTokens: 1, outputTokens: 1, toolCalls };
          },
        }, { execute });
        const result = await runner.execute({ tenantId, runId, reason: "continue" });
        const assistant = repository.mutations.flatMap((mutation) => mutation.assistantMessage ? [mutation.assistantMessage] : []).at(-1);
        const modelCall = repository.current.steps.find((step) => step.type === "model.call");
        return { result, repository, lastMessage, assistant, execute, modelCall };
      };

      it("asks last for an answer without tools and keeps a text-only answer", async () => {
        const { result, repository, lastMessage, assistant } = await answerWith("I could not open a.txt because it does not exist.", []);

        expect(result.state).toBe("finalizing");
        expect(lastMessage).toEqual({ role: "user", content: expect.stringContaining(`Berry has stopped tool use for this task: ${reason}`) });
        expect(String((lastMessage as { content: string }).content)).toContain("Do not call any tools");
        expect(repository.current.steps.some((step) => step.type.startsWith("tool."))).toBe(false);
        expect(assistant).toMatchObject({ text: "I could not open a.txt because it does not exist.", toolCalls: [] });
      });

      it("does not save a claim about a publication it discarded", async () => {
        const { result, repository, assistant, execute, modelCall } = await answerWith("I have published the finished report.docx.", [publishCall]);

        expect(result.state).toBe("finalizing");
        expect(execute).not.toHaveBeenCalled();
        expect(repository.current.steps.some((step) => step.type.startsWith("tool."))).toBe(false);
        expect(assistant).toMatchObject({ text: fallback, toolCalls: [] });
        expect(JSON.stringify(repository.mutations)).not.toContain("I have published");
        expect(modelCall?.output).toMatchObject({ text: fallback, toolCallIds: [] });
      });

      it("does not keep text that came with any discarded call", async () => {
        const { assistant, execute } = await answerWith("Let me read a.txt once more.");

        expect(execute).not.toHaveBeenCalled();
        expect(assistant).toMatchObject({ text: fallback, toolCalls: [] });
      });

      it("answers for the model when it returns only tool calls", async () => {
        const { result, assistant } = await answerWith("");

        expect(result.state).toBe("finalizing");
        expect(assistant?.text).toBe(fallback);
      });

      it("answers for the model when it returns nothing", async () => {
        const { result, assistant, repository } = await answerWith("", []);

        expect(result.state).toBe("finalizing");
        expect(assistant).toMatchObject({ text: fallback, toolCalls: [] });
        // The wrap-up answer is final: no empty-response retry is queued.
        expect(repository.current.steps.filter((step) => step.type === "model.call")).toHaveLength(1);
      });

      describe("what the user sees streamed", () => {
        const claim = "I have published the finished report.docx.";
        const wrapUpSnapshot = () => snapshot("calling_model", [
          admittedStep(),
          { ...modelStep("pending", 1), input: { iteration: 1, wrapUp: reason } },
        ]);
        const textDeltas = (events: readonly AgentStreamEvent[]) => events.flatMap((event) =>
          event.kind === "message.delta" && event.channel !== "reasoning" ? [event.delta] : []);
        /** Streams each chunk as the provider would, then returns the response. */
        const streamingModel = (chunks: readonly string[], response: { text: string; toolCalls: TurnModelToolIntent[] }): DurableTurnModel => ({
          call: async (_snapshot, _step, context) => {
            for (const chunk of chunks) await context.emitDelta(chunk, "text");
            await context.emitDelta("Thinking about the report.", "reasoning");
            return { ...response, inputTokens: 1, outputTokens: 1 };
          },
        });

        it.each([
          ["a discarded publication", ["I have published ", "the finished report.docx."], claim, [publishCall]],
          ["only tool calls", [], "", [lateCall]],
          ["nothing", [], "", []],
        ] as const)("streams Berry's answer, not the model's, for a wrap-up that returned %s", async (_label, chunks, text, toolCalls) => {
          const repository = new FakeTurnRepository(wrapUpSnapshot());
          const execute = vi.fn(async (): Promise<TurnToolResult> => { throw new Error("no tool may run after tool use stopped"); });

          const result = await new DurableTurnRunner(repository, streamingModel(chunks, { text, toolCalls: [...toolCalls] }), { execute })
            .execute({ tenantId, runId, reason: "continue" });

          expect(result.state).toBe("finalizing");
          expect(execute).not.toHaveBeenCalled();
          expect(textDeltas(repository.events).join("")).not.toContain("I have published");
          expect(latestAssistantStreamDraft(repository.events)).toMatchObject({ text: fallback, reasoning: "Thinking about the report.", open: false });
          const assistant = repository.mutations.flatMap((mutation) => mutation.assistantMessage ? [mutation.assistantMessage] : []).at(-1);
          expect(assistant).toMatchObject({ text: fallback, toolCalls: [] });
        });

        it("streams a valid text-only wrap-up answer exactly once", async () => {
          const answer = "I could not open a.txt because it does not exist.";
          const repository = new FakeTurnRepository(wrapUpSnapshot());

          await new DurableTurnRunner(repository, streamingModel(["I could not open a.txt ", "because it does not exist."], { text: answer, toolCalls: [] }), noTools())
            .execute({ tenantId, runId, reason: "continue" });

          expect(textDeltas(repository.events).join("")).toBe(answer);
          expect(latestAssistantStreamDraft(repository.events)).toMatchObject({ text: answer, open: false });
          const assistant = repository.mutations.flatMap((mutation) => mutation.assistantMessage ? [mutation.assistantMessage] : []).at(-1);
          expect(assistant?.text).toBe(answer);
        });

        it("still streams an ordinary answer as it arrives", async () => {
          const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));

          await new DurableTurnRunner(repository, streamingModel(["Here is ", "the summary."], { text: "Here is the summary.", toolCalls: [] }), noTools())
            .execute({ tenantId, runId, reason: "continue" });

          const deltas = textDeltas(repository.events);
          expect(deltas.join("")).toBe("Here is the summary.");
          // Streamed before the response was committed, not added by the commit.
          const committed = repository.mutations.flatMap((mutation) => mutation.events ?? []);
          expect(textDeltas(committed)).toEqual([]);
        });

        it("shows nothing of a withheld claim when the provider fails after streaming it", async () => {
          const repository = new FakeTurnRepository(wrapUpSnapshot());
          const runner = new DurableTurnRunner(repository, {
            call: async (_snapshot, _step, context) => {
              await context.emitDelta(claim, "text");
              throw new Error("upstream connection reset");
            },
          }, noTools());

          await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "failed" });
          expect(textDeltas(repository.events).join("")).not.toContain("I have published");
          expect(latestAssistantStreamDraft(repository.events)?.text).toBe("");
          expect(repository.mutations.some((mutation) => mutation.assistantMessage?.text)).toBe(false);
        });

        it("shows nothing of a withheld claim and commits nothing when ownership is lost", async () => {
          const repository = new FakeTurnRepository(wrapUpSnapshot());
          repository.heartbeat = async () => false;
          const runner = new DurableTurnRunner(repository, {
            call: async (_snapshot, _step, context) => {
              await context.emitDelta(claim, "text");
              await new Promise((resolve) => setTimeout(resolve, 15));
              return { text: claim, inputTokens: 1, outputTokens: 1, toolCalls: [publishCall] };
            },
          }, noTools(), { owner: "worker-wrap-up-lease", heartbeatMs: 1, leaseSeconds: 1 });

          await expect(runner.execute({ tenantId, runId, reason: "continue" })).rejects.toBeInstanceOf(DurableTurnRetryableError);
          expect(textDeltas(repository.events).join("")).not.toContain("I have published");
          expect(repository.mutations.some((mutation) => mutation.assistantMessage)).toBe(false);
          expect(repository.current.state).toBe("calling_model");
        });

        it("shows nothing of a withheld claim when the turn is cancelled", async () => {
          const repository = new FakeTurnRepository(wrapUpSnapshot());
          const cancellations = new ActiveTurnCancellationRegistry();
          let streamed!: () => void;
          const claimStreamed = new Promise<void>((resolve) => { streamed = resolve; });
          const runner = new DurableTurnRunner(repository, {
            call: async (_snapshot, _step, context) => {
              await context.emitDelta(claim, "text");
              streamed();
              return new Promise<never>((_resolve, reject) => {
                context.signal?.addEventListener("abort", () => reject(context.signal?.reason), { once: true });
              });
            },
          }, noTools(), { owner: "worker-wrap-up-cancel", cancellations });

          const execution = runner.execute({ tenantId, runId, reason: "continue" });
          await claimStreamed;
          expect(cancellations.cancel(runId)).toBe(1);
          await expect(execution).resolves.toMatchObject({ state: "cancelled" });
          expect(textDeltas(repository.events).join("")).not.toContain("I have published");
          expect(repository.mutations.some((mutation) => mutation.assistantMessage?.text)).toBe(false);
        });
      });
    });

    it("does not add guidance while each attempt fails differently", async () => {
      const errors = ["SyntaxError: invalid syntax", "NameError: name 'total' is not defined", "TypeError: unsupported operand type"];
      const result = await driveFailingRead((attempt) => `/workspace/scripts/build-${attempt}.py`, (path) => `${errors[Number(/build-(\d)/.exec(path)?.[1]) - 1]}`, 3);

      expect(result.executed).toHaveLength(3);
      expect(result.failures.some((failure) => failure.includes("same error"))).toBe(false);
    });
  });

  it("stops repeated unknown skill resources even when other activations succeed between failures", async () => {
    const badArguments = { name: "aesg-branding", resources: ["scripts/create_aesg_docx.py"] };
    const error = "Unknown aesg-branding resource: scripts/create_aesg_docx.py";
    const steps: DurableTurnStep[] = [admittedStep()];
    for (let index = 0; index < 3; index += 1) {
      steps.push({
        ...toolStep("failed", "read_only", false),
        id: randomUUID(),
        sequence: index * 2 + 1,
        type: "tool.activate_skill",
        input: {
          toolCallId: randomUUID(),
          toolName: "activate_skill",
          arguments: badArguments,
          requiresApproval: false,
          approvalKind: "file-edit",
        },
        error: `Tool failed (repair attempt ${index + 1}/3). ${error}`,
      });
      steps.push({
        ...toolStep("completed", "read_only", false),
        id: randomUUID(),
        sequence: index * 2 + 2,
        type: "tool.activate_skill",
        input: {
          toolCallId: randomUUID(),
          toolName: "activate_skill",
          arguments: { name: "docx", resources: [] },
          requiresApproval: false,
          approvalKind: "file-edit",
        },
        output: { location: "/runtime-skills/docx/SKILL.md" },
      });
    }
    const pending = {
      ...toolStep("pending", "read_only", false),
      id: randomUUID(),
      sequence: 7,
      type: "tool.activate_skill",
      input: {
        toolCallId: randomUUID(),
        toolName: "activate_skill",
        arguments: badArguments,
        requiresApproval: false,
        approvalKind: "file-edit" as const,
      },
    };
    steps.push(pending);
    let executions = 0;
    const repository = new FakeTurnRepository(snapshot("executing_tool", steps));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: {}, summary: "unexpected" };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(0);
    expectFinalAnswerRequested(repository, "activate_skill failed 3 times in a row and its repair attempts are used up");
    expect(repository.current.steps.find((step) => step.id === pending.id)?.error).toBe("repair_budget_exhausted");
  });

  it("does not count changed tool arguments as a repeated failure", async () => {
    const error = "Command exited with 1: ModuleNotFoundError: No module named 'build_agreement'";
    const previousCommand = "python3 -c 'import build_agreement'";
    const changedCommand = "cd /workspace/scripts && python3 -c 'import build_agreement'";
    const failures = Array.from({ length: 5 }, (_, index) => ({
      ...runCommandStep("failed", index + 1, previousCommand),
      error,
    }));
    const pending = runCommandStep("pending", 6, changedCommand);
    let executions = 0;
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), ...failures, pending]));
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: { exitCode: 0 }, summary: "Command completed" };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(1);
    expect(repository.current.steps.find((step) => step.id === pending.id)?.state).toBe("completed");
    expect(repository.current.error).toBeNull();
  });

  it("stops a turn that exceeds the total model iteration limit", async () => {
    const steps = Array.from({ length: 81 }, (_, index) => ({
      ...modelStep(index === 80 ? "pending" : "completed", index + 1),
      id: randomUUID(),
      idempotencyKey: `${runId}:model:${index + 1}`,
    }));
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), ...steps]));
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "unexpected", inputTokens: 0, outputTokens: 0, toolCalls: [] };
      },
    }, noTools(), { maxModelIterations: 80 });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "failed" });
    expect(modelCalls).toBe(0);
    expect(repository.current.error).toContain("80-step model safety limit");
    expect(repository.current.error).toContain("Continue/Play button");
    expect(repository.current.error).not.toContain("prevent an agent loop");
  });

  it("finishes productive work beyond 200 calls and ten hours", async () => {
    const steps = Array.from({ length: 210 }, (_, i) => [
      { ...modelStep("completed", i * 2 + 1), input: { iteration: i + 1 } },
      { ...readOnlyToolStep("read", i * 2 + 2, "/record/" + i, "completed"), output: { record: i }, resultFingerprint: "record-" + i },
    ]).flat();
    const current = snapshot("calling_model", [admittedStep(), ...steps, modelStep("pending", 421)]);
    current.createdAt = new Date(Date.now() - 11 * 3600_000).toISOString();
    const repository = new FakeTurnRepository(current);
    const call = vi.fn().mockResolvedValue({ text: "Finished", inputTokens: 1, outputTokens: 1, toolCalls: [] });
    const runner = new DurableTurnRunner(repository, { call }, noTools());
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("finalizing");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("counts distinct committed writes with identical acknowledgements, including historical results without fingerprints", async () => {
    const steps = Array.from({ length: 55 }, (_, i) => {
      const write = toolStep("completed", "non_idempotent_manual", false);
      write.sequence = i * 2 + 2;
      write.input.arguments = { path: "/record/" + i, content: "done" };
      write.output = { ok: true };
      return [modelStep("completed", i * 2 + 1), write];
    }).flat();
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), ...steps, modelStep("pending", 111)]));
    const call = vi.fn().mockResolvedValue({ text: "Done", inputTokens: 1, outputTokens: 1, toolCalls: [] });
    const runner = new DurableTurnRunner(repository, { call }, noTools());
    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state).toBe("finalizing");
    expect(call).toHaveBeenCalledOnce();
  });

  it("stops a turn that consumes model calls without confirmed tool progress", async () => {
    const steps = Array.from({ length: 201 }, (_, index) => ({
      ...modelStep(index === 200 ? "pending" : "completed", index + 1),
      id: randomUUID(),
      idempotencyKey: `${runId}:model:${index + 1}`,
    }));
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), ...steps]));
    let modelCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        modelCalls += 1;
        return { text: "unexpected", inputTokens: 0, outputTokens: 0, toolCalls: [] };
      },
    }, noTools());

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "failed" });
    expect(modelCalls).toBe(0);
    expect(repository.current.error).toContain("without a new, confirmed tool result");
  });

  it("allows the 79th and 80th model steps but denies the 81st before the provider call", async () => {
    const cases = [
      { count: 79, expectedState: "finalizing" as const, expectedCalls: 1 },
      { count: 80, expectedState: "finalizing" as const, expectedCalls: 1 },
      { count: 81, expectedState: "failed" as const, expectedCalls: 0 },
    ];

    for (const testCase of cases) {
      const steps = Array.from({ length: testCase.count }, (_, index) => ({
        ...modelStep(index === testCase.count - 1 ? "pending" : "completed", index + 1),
        id: randomUUID(),
        idempotencyKey: `${runId}:model:${index + 1}`,
        input: { iteration: index + 1 },
      }));
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), ...steps]));
      let calls = 0;
      const runner = new DurableTurnRunner(repository, {
        call: async () => {
          calls += 1;
          return { text: "ok", inputTokens: 1, outputTokens: 1, toolCalls: [] };
        },
      }, noTools(), { maxModelIterations: 80 });

      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: testCase.expectedState });
      expect(calls).toBe(testCase.expectedCalls);
    }
  });

  it("suppresses a third identical successful bash call and terminates a fourth without execution", async () => {
    const bashStep = (sequence: number, timeout: number): DurableTurnStep => {
      const step = runCommandStep("pending", sequence, "printf same");
      return {
        ...step,
        input: {
          ...step.input,
          arguments: { command: "printf same", timeout },
        },
      };
    };
    const repository = new FakeTurnRepository(snapshot("executing_tool", [
      admittedStep(),
      bashStep(1, 1),
    ]));
    let executions = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return {
          output: { command: "printf same", exitCode: 0, output: "(no output)" },
          summary: "Command completed",
        };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    queueToolForExecution(repository, bashStep(3, 2));
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "turn.progress",
      progressKind: "result_repeated",
    }));

    const third = bashStep(5, 3);
    queueToolForExecution(repository, third);
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(2);
    expect(repository.current.steps.find((step) => step.id === third.id))
      .toMatchObject({ state: "failed", error: "duplicate_tool_call_suppressed" });

    const fourth = bashStep(7, 4);
    queueToolForExecution(repository, fourth);
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(2);
    expect(repository.current.error).toBeNull();
    expectFinalAnswerRequested(repository, "the same tool call kept being repeated");
    expect(repository.current.progress?.budgetReason).toBe("duplicate_tool_call_loop");
    expect(repository.current.steps.find((step) => step.id === fourth.id))
      .toMatchObject({ state: "failed", error: "duplicate_tool_call_loop" });
  });

  it("reuses an archived connector read while other work progresses, and stops when only the same data repeats", async () => {
    const name = "mcp__Records__get_record";
    const read = (sequence: number, key: string): DurableTurnStep => ({
      ...toolStep("pending", "read_only", false), sequence, type: `tool.${name}`,
      input: { toolName: name, toolCallId: randomUUID(), arguments: { key }, repeatPolicy: "compare_result" },
    });
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), read(1, "a")]));
    const execute = vi.fn(async (_snapshot: DurableTurnSnapshot, step: DurableTurnStep) => {
      const id = step.sequence.toString(16).padStart(64, "0");
      const sha256 = (step.input.arguments as { key: string }).key.repeat(64);
      return { output: { content: `Saved result ${id}`, storedResult: { id, sha256, characters: 24000 } }, summary: "Read record" };
    });
    const runner = new DurableTurnRunner(repository, unusedModel(), { execute });
    const advance = () => runner.execute({ tenantId, runId, reason: "continue" });
    const next = async (sequence: number, key: string) => {
      queueToolForExecution(repository, read(sequence, key));
      await advance();
    };
    await advance();
    await next(3, "a");
    // Simulate a snapshot persisted by a worker which included the storage ID in its fingerprint.
    repository.current.steps.find((step) => step.sequence === 3)!.resultFingerprint = "legacy-reference-specific-hash";
    await next(5, "a");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(repository.mutations.at(-1)?.toolResultMessage?.output)).toContain("3".padStart(64, "0"));
    await next(7, "b");
    await next(9, "a");
    expect(finalAnswerRequested(repository)).toBe(false);
    expect(repository.current.steps.find((step) => step.sequence === 9)?.error).toBe("duplicate_tool_call_suppressed");
    await next(11, "b"); // Its saved reference changed, but its contents did not.
    await next(13, "a");
    expect(execute).toHaveBeenCalledTimes(4);
    expect(repository.current.progress?.budgetReason).toBe("duplicate_tool_call_loop");
  });

  it.each([false, true])("can read the next Gmail message after a duplicate (%s parallel)", async (parallel) => {
    const name = "mcp__Gmail__gmail_read_message";
    const read = (sequence: number, messageId: string): DurableTurnStep => ({
      ...toolStep("pending", "read_only", false),
      sequence,
      type: `tool.${name}`,
      input: { toolName: name, toolCallId: randomUUID(), arguments: { messageId } },
    });
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), read(1, "first")]));
    const execute = vi.fn(async (_snapshot: DurableTurnSnapshot, step: DurableTurnStep) => ({
      output: { message: (step.input.arguments as { messageId: string }).messageId },
      summary: "Read email",
    }));
    const runner = new DurableTurnRunner(repository, unusedModel(), { execute, supportsConcurrency: () => parallel });
    const advance = () => runner.execute({ tenantId, runId, reason: "continue" });

    await advance();
    queueToolForExecution(repository, read(3, "first"));
    await advance();
    queueToolForExecution(repository, read(5, "first"));
    await advance();
    const repeat = read(7, "first");
    const sibling = read(8, "next");
    queueToolForExecution(repository, repeat);
    queueToolForExecution(repository, sibling);
    await expect(advance()).resolves.toMatchObject({ state: parallel ? "calling_model" : "executing_tool" });
    if (!parallel) await advance();

    expect(repository.current.steps.find((step) => step.id === repeat.id))
      .toMatchObject({ state: "failed", error: "duplicate_tool_call_suppressed" });
    expect(repository.current.steps.find((step) => step.id === sibling.id)?.state).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(3);
    expect(finalAnswerRequested(repository)).toBe(false);
  });

  it.each([true, false])("only a mailbox scan with a staged attachment can move past repeated local commands (staged %s)", async (staged) => {
    const gmail = (sequence: number, name: string): DurableTurnStep => ({
      ...toolStep("pending", "read_only", false), sequence, type: "tool." + name,
      input: { toolName: name, toolCallId: randomUUID(), arguments: { messageId: randomUUID() } },
    });
    const local = (n: number) => runCommandStep("pending", n, "printf same");
    const first = gmail(1, staged ? "mcp__Gmail__gmail_get_attachment" : "mcp__Gmail__gmail_read_message");
    const current = snapshot("executing_tool", [admittedStep(), first]);
    current.runtimeRequest.completionRule = {
      startTool: "mcp__Connect__start_scan", finishTool: "mcp__Connect__complete_scan", idField: "id",
      coverage: { checkpointTool: "mcp__Connect__get_checkpoint", targetPath: ["scanPlan", "through"],
        checkpointPath: ["completedThrough"], finishedPath: ["checkpoint", "completedThrough"],
        readyPath: ["scanPlan", "status"], readyValue: "ready",
        mailScan: { connectorId: "connect", groupId: randomUUID(), through: "2026-12-15T05:00:00Z" } },
    };
    const repo = new FakeTurnRepository(current);
    const execute = vi.fn(async (_snapshot: DurableTurnSnapshot, step: DurableTurnStep) => ({
      output: step.type === "tool.bash" ? { command: "printf same", exitCode: 0, output: "same" } : { staged: true },
      summary: "Read result",
    }));
    const runner = new DurableTurnRunner(repo, unusedModel(), { execute });
    const advance = () => runner.execute({ tenantId, runId, reason: "continue" });
    await advance();
    for (const sequence of [3, 5, 7, 9]) {
      queueToolForExecution(repo, local(sequence));
      await advance();
    }
    expect(execute).toHaveBeenCalledTimes(3);
    expect(finalAnswerRequested(repo)).toBe(!staged);
    if (!staged) return;
    expect(repo.current.steps.find(s => s.sequence === 9)?.error).toBe("duplicate_tool_call_suppressed");
    expect(JSON.stringify(repo.mutations.at(-1)?.toolResultMessage?.output)).toContain("defer only this email");
    queueToolForExecution(repo, gmail(11, "mcp__Gmail__gmail_read_message"));
    await advance();
    expect(repo.current.steps.find(s => s.sequence === 11)?.state).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(4);
  });

  describe("asynchronous job polling (task 917)", () => {
    const poll = (sequence: number): DurableTurnStep => ({
      ...toolStep("pending", "read_only", false),
      sequence,
      type: "tool.mcp__BerryCrawl__get_extract_status",
      input: {
        toolCallId: randomUUID(),
        toolName: "mcp__BerryCrawl__get_extract_status",
        arguments: { id: "extract-job-1" },
        requiresApproval: false,
        approvalKind: "mcp",
        repeatPolicy: "compare_result",
      },
    });
    const runPolls = async (results: string[], maxPolls: number) => {
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), poll(1)]));
      let executions = 0;
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        execute: async () => {
          const status = results[Math.min(executions, results.length - 1)]!;
          executions += 1;
          return { output: { content: JSON.stringify({ success: true, status, data: status === "COMPLETED" ? { title: "Spec" } : null }) }, summary: "Job status" };
        },
      });
      let result = await runner.execute({ tenantId, runId, reason: "continue" });
      // Tool steps are spaced by the model-call step the runner adds after each.
      for (let polls = 2; polls <= maxPolls && result.state !== "failed" && !finalAnswerRequested(repository); polls += 1) {
        queueToolForExecution(repository, poll(polls * 2 - 1));
        result = await runner.execute({ tenantId, runId, reason: "continue" });
      }
      return { repository, executions, result };
    };

    it("keeps polling a job that reports RUNNING until it completes", async () => {
      const { repository, executions } = await runPolls(["RUNNING", "RUNNING", "RUNNING", "COMPLETED"], 4);
      expect(executions).toBe(4);
      expect(repository.current.error).toBeNull();
      expect(repository.current.steps.some((step) => step.error === "duplicate_tool_call_suppressed")).toBe(false);
    });

    it("still stops a job that never leaves RUNNING on the no-progress budget", async () => {
      const { repository, executions } = await runPolls(["RUNNING"], 12);
      expect(repository.current.progress?.budgetReason).toBe("no_progress_budget");
      expectFinalAnswerRequested(repository, "tool results made no progress");
      expect(executions).toBeLessThanOrEqual(6);
    });
  });

  describe("binary tool output (H-011)", () => {
    it("journals a tool result containing NUL characters instead of failing the run", async () => {
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), readOnlyToolStep("read", 1, "/workspace/inputs/bundle.skill")]));
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        execute: async () => ({ output: { path: "/workspace/inputs/bundle.skill", content: "PK\u0003\u0004\u0000\u0000SKILL.md", meta: { "ke\u0000y": ["a\u0000"] } }, summary: "Read bundle.skill" }),
      });
      await runner.execute({ tenantId, runId, reason: "continue" });
      const read = repository.current.steps.find((step) => step.type === "tool.read");
      expect(read?.state).toBe("completed");
      expect(read?.output).toEqual({ path: "/workspace/inputs/bundle.skill", content: "PK\u0003\u0004\uFFFD\uFFFDSKILL.md", meta: { "ke\uFFFDy": ["a\uFFFD"] } });
      expect(JSON.stringify(repository.mutations)).not.toContain("\\u0000");
    });

    it("journals a tool failure whose message contains NUL characters", async () => {
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), readOnlyToolStep("read", 1, "/workspace/inputs/data.bin")]));
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        execute: async () => { throw new Error("Unexpected bytes PK\u0003\u0004\u0000"); },
      });
      await runner.execute({ tenantId, runId, reason: "continue" });
      expect(repository.current.steps.find((step) => step.type === "tool.read")?.error).toContain("PK\u0003\u0004\uFFFD");
      expect(JSON.stringify(repository.mutations)).not.toContain("\\u0000");
    });

    it("returns clean results unchanged", () => {
      const result: TurnToolResult = { output: { content: "Name,Total\nAlpha,12", bytes: [0, 1] }, summary: "Read export.csv" };
      expect(journalSafeToolResult(result)).toBe(result);
    });
  });

  describe("repeat guard after file edits (task 718)", () => {
    const render = (sequence: number) => runCommandStep("pending", sequence, "cd /workspace/tmp && python diagram.py");
    const edit = (sequence: number, path: string): DurableTurnStep => ({
      ...toolStep("completed", "idempotent", false),
      sequence,
      type: "tool.edit",
      input: { toolCallId: randomUUID(), toolName: "edit", arguments: { path, edits: [{ oldText: "a", newText: "b" }] }, requiresApproval: false, approvalKind: "file-edit" },
      output: { path, applied: 1 },
    });
    const runRenders = async (editPath: string) => {
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), render(1)]));
      let executions = 0;
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        execute: async () => {
          executions += 1;
          // The renderer prints the same acknowledgement whatever it drew.
          return { output: { exitCode: 0, output: "saved /workspace/outputs/diagram.png" }, summary: "Command completed" };
        },
      });
      await runner.execute({ tenantId, runId, reason: "continue" });
      let sequence = 2;
      for (let round = 0; round < 3; round += 1) {
        repository.current.steps.push(edit(sequence++, editPath));
        queueToolForExecution(repository, render(sequence++));
        await runner.execute({ tenantId, runId, reason: "continue" });
      }
      return { repository, executions };
    };

    it("re-runs a renderer after its source file was edited, even with identical output", async () => {
      const { repository, executions } = await runRenders("/workspace/tmp/diagram.py");
      expect(executions).toBe(4);
      expect(repository.current.error).toBeNull();
      expect(repository.current.steps.some((step) => step.error === "duplicate_tool_call_suppressed" || step.error === "duplicate_tool_call_loop")).toBe(false);
    });

    it("still bounds identical renders when only an unrelated file changed", async () => {
      const { repository, executions } = await runRenders("/workspace/notes/todo.md");
      expect(executions).toBe(2);
      expect(repository.current.steps.some((step) => step.error === "duplicate_tool_call_loop")).toBe(true);
      expect(repository.current.error).toBeNull();
    });
  });

  describe("native browser repeat guard", () => {
    const browserStep = (action: string, sequence: number, state: DurableTurnStep["state"] = "completed", session = "bses_fixture"): DurableTurnStep => ({
      ...toolStep(state, ["snapshot", "read", "screenshot"].includes(action) ? "read_only" : "non_idempotent_manual", false),
      sequence, type: `tool.mcp__BerryCrawl__berrycrawl_browser_${action}`,
      input: { toolCallId: randomUUID(), toolName: `mcp__BerryCrawl__berrycrawl_browser_${action}`, arguments: { session_id: session, ...(action === "click" ? { ref: "e1" } : {}) }, requiresApproval: false, approvalKind: "mcp", repeatPolicy: ["snapshot", "read", "screenshot"].includes(action) ? "compare_result" : "block_after_success" },
      output: { content: "Current browser page", ...(action === "screenshot" ? { hasImages: true } : {}) },
    });
    const browserExecutor = () => new DurableMcpToolExecutor(noTools(), mcpServerSpecsFromJson(JSON.stringify([{
      id: "berrycrawl", name: "BerryCrawl", transport: "streamable-http", url: "https://api.berrycrawl.com/api/v1/mcp",
    }])), undefined, 1000, {}, null);

    it.each([
      { observation: "snapshot", session: "bses_fixture", state: "completed", vision: false, runs: true },
      { observation: "read", session: "bses_fixture", state: "completed", vision: false, runs: true },
      { observation: "screenshot", session: "bses_fixture", state: "completed", vision: true, runs: true },
      { observation: "screenshot", session: "bses_fixture", state: "completed", vision: false, runs: false },
      { observation: "snapshot", session: "bses_other", state: "completed", vision: true, runs: false },
      { observation: "snapshot", session: "bses_fixture", state: "failed", vision: true, runs: false },
      { observation: "tabs", session: "bses_fixture", state: "completed", vision: true, runs: false },
    ])("allows another click only after a fresh page observation: $observation / $session / $state / vision=$vision", async ({ observation, session, state, vision, runs }) => {
      const next = browserStep("click", 3, "pending");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), browserStep("click", 1), browserStep(observation, 2, state as DurableTurnStep["state"], session), next]));
      repository.current.runtimeRequest.modelAcceptsImages = vision;
      const browser = browserExecutor();
      const execute = vi.fn(async () => ({ output: { content: "Next page" }, summary: "Clicked" }));
      const runner = new DurableTurnRunner(repository, unusedModel(), { repeatContextSince: (current, step) => browser.repeatContextSince(current, step), execute });
      await runner.execute({ tenantId, runId, reason: "continue" });
      expect(execute).toHaveBeenCalledTimes(runs ? 1 : 0);
      expect(repository.current.steps.find((step) => step.id === next.id)?.state).toBe(runs ? "completed" : "failed");
      await browser.close();
    });

    it.each(["completed", "failed"])("allows fresh DOM reads after a %s page-changing action", async (state) => {
      const next = browserStep("snapshot", 4, "pending");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), browserStep("snapshot", 1), browserStep("snapshot", 2), browserStep("click", 3, state as DurableTurnStep["state"]), next]));
      const browser = browserExecutor();
      const execute = vi.fn(async () => ({ output: { content: "Current page after click" }, summary: "Observed" }));
      await new DurableTurnRunner(repository, unusedModel(), { repeatContextSince: (current, step) => browser.repeatContextSince(current, step), execute }).execute({ tenantId, runId, reason: "continue" });
      expect(execute).toHaveBeenCalledOnce();
      await browser.close();
    });

    it("keeps browser close deduplicated after an observation", async () => {
      const next = browserStep("close", 3, "pending");
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), browserStep("close", 1), browserStep("snapshot", 2), next]));
      const browser = browserExecutor();
      const execute = vi.fn();
      await new DurableTurnRunner(repository, unusedModel(), { repeatContextSince: (current, step) => browser.repeatContextSince(current, step), execute }).execute({ tenantId, runId, reason: "continue" });
      expect(execute).not.toHaveBeenCalled();
      await browser.close();
    });
  });

  describe("republishing a rebuilt file (H-028)", () => {
    const publish = (state: DurableTurnStep["state"], sequence: number): DurableTurnStep => ({
      ...toolStep(state, "idempotent", false),
      sequence,
      type: "tool.persist_artifact",
      input: {
        toolCallId: randomUUID(),
        toolName: "persist_artifact",
        arguments: { path: "/workspace/outputs/schedule.docx" },
        requiresApproval: false,
        approvalKind: "file-edit",
        repeatPolicy: "block_after_success",
      },
      ...(state === "completed" ? { output: { text: "Persisted artifact: schedule.docx", sha256: "a".repeat(64) } } : {}),
    });
    const republish = async (between: DurableTurnStep[]) => {
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), publish("completed", 1), ...between, publish("pending", 9)]));
      let executions = 0;
      const runner = new DurableTurnRunner(repository, unusedModel(), {
        execute: async () => {
          executions += 1;
          return { output: { text: "Persisted artifact: schedule.docx", sha256: "b".repeat(64) }, summary: "Persisted schedule.docx" };
        },
      });
      await runner.execute({ tenantId, runId, reason: "continue" });
      return { repository, executions };
    };

    it("publishes again after a command rebuilt the file", async () => {
      const rebuild = { ...runCommandStep("completed", 3, "python build_schedule.py --output /workspace/outputs/schedule.docx"), output: { exitCode: 0 } };
      const { repository, executions } = await republish([rebuild]);
      expect(executions).toBe(1);
      expect(repository.current.steps.find((step) => step.sequence === 9)?.state).toBe("completed");
    });

    it("still suppresses a repeat with no change in between, and says nothing new was published", async () => {
      const unrelated = { ...runCommandStep("completed", 3, "ls /workspace/tmp"), output: { exitCode: 0 } };
      const { repository, executions } = await republish([unrelated]);
      expect(executions).toBe(0);
      const suppressed = repository.current.steps.find((step) => step.sequence === 9);
      expect(suppressed?.error).toBe("duplicate_tool_call_suppressed");
      expect(JSON.stringify(repository.mutations)).toContain("no new version was created");
    });
  });

  it("finishes the remaining sequential tools before giving the model a correction turn", async () => {
    const first = { ...runCommandStep("completed", 1, "printf same"), output: { command: "printf same", output: "" } as const };
    const second = { ...runCommandStep("completed", 2, "printf same"), output: { command: "printf same", output: "" } as const };
    const duplicate = runCommandStep("pending", 3, "printf same");
    const nextWrite = { ...toolStep("pending", "idempotent", false), sequence: 4 };
    const repository = new FakeTurnRepository(snapshot("executing_tool", [
      admittedStep(),
      first,
      second,
      duplicate,
      nextWrite,
    ]));
    const executions: string[] = [];
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async (_snapshot, step) => {
        executions.push(toolNameFromTestStep(step));
        return { output: { acknowledged: true }, summary: "completed" };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "executing_tool" });
    expect(executions).toEqual([]);
    expect(repository.current.steps.find((step) => step.id === duplicate.id))
      .toMatchObject({ state: "failed", error: "duplicate_tool_call_suppressed" });
    expect(repository.current.steps.find((step) => step.id === nextWrite.id))
      .toMatchObject({ state: "pending" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toEqual(["write"]);
  });

  it("normalizes Bash formatting and aliases in the repeat signature", async () => {
    const first = { ...runCommandStep("completed", 1, "printf same"), output: { command: "printf same", output: "" } as const };
    const second = {
      ...runCommandStep("completed", 2, "ignored"),
      input: {
        ...runCommandStep("completed", 2, "ignored").input,
        arguments: { cmd: "  printf same  " },
      },
      output: { command: "printf same", output: "" } as const,
    };
    const pending = runCommandStep("pending", 3, "printf same");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second, pending]));
    let executions = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: { command: "printf same", output: "" }, summary: "completed" };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(0);
    expect(repository.current.steps.find((step) => step.id === pending.id))
      .toMatchObject({ state: "failed", error: "duplicate_tool_call_suppressed" });
  });

  it("allows the same semantic call again when its result changes", async () => {
    const first = runCommandStep("pending", 1, "printf state");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first]));
    let executions = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return {
          output: { command: "printf state", exitCode: 0, output: executions === 1 ? "old" : "new" },
          summary: "Command completed",
        };
      },
    });

    await runner.execute({ tenantId, runId, reason: "continue" });
    const second = runCommandStep("pending", 3, "printf state");
    queueToolForExecution(repository, second);
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(2);
    expect(repository.current.steps.find((step) => step.id === second.id))
      .toMatchObject({ state: "completed", resultFingerprint: expect.any(String) });
  });

  it("allows pagination when semantic offsets change even if page content overlaps", async () => {
    const pageStep = (sequence: number, offset: number): DurableTurnStep => {
      const step = readOnlyToolStep("read", sequence, "/workspace/items.txt");
      return {
        ...step,
        input: {
          ...step.input,
          arguments: { path: "/workspace/items.txt", offset, limit: 50 },
        },
      };
    };
    const repository = new FakeTurnRepository(snapshot("executing_tool", [
      admittedStep(),
      pageStep(1, 1),
    ]));
    let executions = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: { content: "overlapping page" }, summary: "Read page" };
      },
    });

    await runner.execute({ tenantId, runId, reason: "continue" });
    const second = pageStep(3, 51);
    queueToolForExecution(repository, second);
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(2);
  });

  it("suppresses a repeated successful mutation before its second execution", async () => {
    const first = toolStep("pending", "idempotent", false);
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first]));
    let executions = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: { acknowledged: true }, summary: "Write completed" };
      },
    });

    await runner.execute({ tenantId, runId, reason: "continue" });
    const second = { ...toolStep("pending", "idempotent", false), sequence: 3 };
    queueToolForExecution(repository, second);
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(1);
    expect(repository.current.steps.find((step) => step.id === second.id))
      .toMatchObject({ state: "failed", error: "duplicate_tool_call_suppressed" });
  });

  it("executes only one copy of duplicate read calls emitted in one parallel batch", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/items.txt");
    const second = readOnlyToolStep("read", 2, "/workspace/items.txt");
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), first, second]));
    let executions = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        executions += 1;
        return { output: { content: "same file" }, summary: "Read file" };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(executions).toBe(1);
    expect(repository.current.steps.find((step) => step.id === first.id))
      .toMatchObject({ state: "completed" });
    expect(repository.current.steps.find((step) => step.id === second.id))
      .toMatchObject({ state: "failed", error: "duplicate_tool_call_suppressed" });
  });

  it("treats distinct successful mutations with generic acknowledgements as progress", async () => {
    const prior = Array.from({ length: 4 }, (_, index) => ({
      ...toolStep("completed", "idempotent", false),
      id: randomUUID(),
      sequence: index + 1,
      input: {
        ...toolStep("completed", "idempotent", false).input,
        arguments: { path: `/workspace/result-${index}.txt`, content: `result ${index}` },
      },
      output: { acknowledged: true } as const,
    }));
    const pending = {
      ...toolStep("pending", "idempotent", false),
      id: randomUUID(),
      sequence: 5,
      input: {
        ...toolStep("pending", "idempotent", false).input,
        arguments: { path: "/workspace/result-4.txt", content: "result 4" },
      },
    };
    const current = snapshot("executing_tool", [admittedStep(), ...prior, pending]);
    current.progress = {
      progressEpoch: 4,
      progressKind: "result_repeated",
      consecutiveNoProgress: 4,
      physicalModelAttempt: 0,
      logicalModelIteration: 0,
      toolRepairAttempts: 0,
      cumulativeToolMs: 0,
      cumulativeActiveComputeMs: 0,
      budgetReason: null,
    };
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => ({ output: { acknowledged: true }, summary: "mutation accepted" }),
    }, { noProgressHardThreshold: 5 });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(repository.current.progress).toMatchObject({
      consecutiveNoProgress: 0,
      progressKind: "tool_progress",
      budgetReason: null,
    });
  });

  it("allows the same output when read arguments change", async () => {
    const first = { ...readOnlyToolStep("read", 1, "/workspace/old-a.txt", "completed"), output: { content: "same" } as const };
    const second = { ...readOnlyToolStep("read", 2, "/workspace/old-b.txt", "completed"), output: { content: "same" } as const };
    const pending = readOnlyToolStep("read", 3, "/workspace/new.txt");
    const current = snapshot("executing_tool", [admittedStep(), first, second, pending]);
    current.progress = {
      progressEpoch: 4,
      progressKind: "result_repeated",
      consecutiveNoProgress: 4,
      physicalModelAttempt: 0,
      logicalModelIteration: 0,
      toolRepairAttempts: 0,
      cumulativeToolMs: 0,
      cumulativeActiveComputeMs: 0,
      budgetReason: null,
    };
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => ({ output: { content: "same" }, summary: "same result" }),
    }, { noProgressHardThreshold: 5 });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(repository.current.progress).toMatchObject({
      consecutiveNoProgress: 0,
      progressKind: "tool_progress",
    });
  });

  it("labels same-signature alternating results as no progress and bounds polling", async () => {
    const readA = { ...readOnlyToolStep("read", 1, "/workspace/poll.txt", "completed"), output: { content: "a" } as const };
    const readB = { ...readOnlyToolStep("read", 2, "/workspace/poll.txt", "completed"), output: { content: "b" } as const };
    const alternatingPending = readOnlyToolStep("read", 3, "/workspace/poll.txt");
    const alternatingCurrent = snapshot("executing_tool", [admittedStep(), readA, readB, alternatingPending]);
    alternatingCurrent.progress = {
      progressEpoch: 4,
      progressKind: "result_repeated",
      consecutiveNoProgress: 4,
      physicalModelAttempt: 0,
      logicalModelIteration: 0,
      toolRepairAttempts: 0,
      cumulativeToolMs: 0,
      cumulativeActiveComputeMs: 0,
      budgetReason: null,
    };
    const alternatingRepository = new FakeTurnRepository(alternatingCurrent);
    const alternatingRunner = new DurableTurnRunner(alternatingRepository, unusedModel(), {
      execute: async () => ({ output: { content: "a" }, summary: "alternating result" }),
    }, { noProgressHardThreshold: 5 });

    await expect(alternatingRunner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expectFinalAnswerRequested(alternatingRepository, "the last 5 tool results made no progress");
    expect(alternatingRepository.events).toContainEqual(expect.objectContaining({
      kind: "turn.progress",
      progressKind: "alternating_no_progress",
    }));

    const pollingPending = {
      ...readOnlyToolStep("read", 3, "/workspace/poll.txt"),
      input: {
        ...readOnlyToolStep("read", 3, "/workspace/poll.txt").input,
        repeatPolicy: "bounded_polling",
        arguments: { path: "/workspace/poll.txt" },
      },
    };
    const pollingCurrent = snapshot("executing_tool", [admittedStep(), readA, readB, pollingPending]);
    pollingCurrent.progress = { ...alternatingCurrent.progress, consecutiveNoProgress: 4 };
    const pollingRepository = new FakeTurnRepository(pollingCurrent);
    const pollingRunner = new DurableTurnRunner(pollingRepository, unusedModel(), {
      execute: async () => ({ output: { content: "a" }, summary: "poll result" }),
    }, { noProgressHardThreshold: 5 });

    await expect(pollingRunner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(pollingRepository.current.progress).toMatchObject({
      consecutiveNoProgress: 5,
      progressKind: "declared_polling",
      budgetReason: "no_progress_budget",
    });
  });

  it("advertises compose_message as a no-approval presentation tool", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    let composePolicy: unknown;
    let imagePolicy: unknown;
    let writePolicy: unknown;
    let editPolicy: unknown;
    let bashPolicy: unknown;
    let uploadPolicy: unknown;
    let toolNames: string[] = [];
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        toolNames = context.tools.map((tool) => tool.function.name);
        composePolicy = context.policyForTool("compose_message");
        imagePolicy = context.policyForTool("create_image");
        writePolicy = context.policyForTool("write");
        editPolicy = context.policyForTool("edit");
        bashPolicy = context.policyForTool("bash");
        uploadPolicy = context.policyForTool("upload_file");
        return { text: "Done.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-compose-definition" });

    await runner.execute({ tenantId, runId, reason: "continue" });

    expect(toolNames).toEqual([...DURABLE_BASE_BUILT_IN_TOOLS, "check_environment", "upload_file"]);
    expect(uploadPolicy).toEqual({
      retryClass: "non_idempotent_manual",
      repeatPolicy: "block_after_success",
      requiresApproval: true,
      approvalKind: "shell",
    });
    expect(composePolicy).toEqual({
      retryClass: "read_only",
      repeatPolicy: "block_after_success",
      requiresApproval: false,
      approvalKind: "file-edit",
    });
    expect(imagePolicy).toEqual({
      retryClass: "non_idempotent_manual",
      repeatPolicy: "block_after_success",
      requiresApproval: false,
      approvalKind: "file-edit",
    });
    expect(writePolicy).toEqual({
      retryClass: "idempotent",
      repeatPolicy: "block_after_success",
      requiresApproval: true,
      approvalKind: "file-edit",
    });
    expect(editPolicy).toEqual({
      retryClass: "non_idempotent_manual",
      repeatPolicy: "block_after_success",
      requiresApproval: true,
      approvalKind: "file-edit",
    });
    expect(bashPolicy).toEqual({
      retryClass: "non_idempotent_manual",
      repeatPolicy: "compare_result",
      requiresApproval: true,
      approvalKind: "shell",
    });
  });

  it("reconstructs create_image from the persisted explicit image admission", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest = {
      capabilityVersion: 1,
      input: "Create image\nA red berry icon",
      intent: "image_generation",
      providerId: "router",
      provider: { id: "router", name: "Berry Router", kind: "berry-router", baseUrl: "https://router.example.test/v1", defaultModel: "chat-model" },
      model: "chat-model",
      conversationKind: "chat",
      workspacePath: "/workspace",
      workspaceId: current.workspaceId,
      permissionMode: "ask",
      reasoning: "medium",
      maxTokens: 8_000,
      contextWindowTokens: 128_000,
      modelPricing: {},
      builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS, "create_image"],
      imageGeneration: { providerId: "router", model: "openai/gpt-image-2", costMicros: "10" },
      mcpServers: [],
      extraSkills: [],
      attachments: [],
    };
    const repository = new FakeTurnRepository(current);
    let toolNames: string[] = [];
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        toolNames = context.tools.map((tool) => tool.function.name);
        return { text: "Done.", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-image-definition" });

    await runner.execute({ tenantId, runId, reason: "continue" });

    expect(toolNames).toContain("create_image");
  });

  it("rejects duplicate provider tool-call ids before executing either tool", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    let toolCalls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => ({
        text: "",
        inputTokens: 1,
        outputTokens: 1,
        toolCalls: [
          { id: "duplicate-call", name: "read", input: { path: "a" }, retryClass: "read_only", idempotencyKey: null, requiresApproval: false, approvalKind: "file-edit" },
          { id: "duplicate-call", name: "read", input: { path: "b" }, retryClass: "read_only", idempotencyKey: null, requiresApproval: false, approvalKind: "file-edit" },
        ],
      }),
    }, {
      execute: async () => {
        toolCalls += 1;
        return { output: {}, summary: "" };
      },
    }, { owner: "worker-duplicate-tool-id" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "failed" });
    expect(toolCalls).toBe(0);
    expect(repository.current.error).toContain("duplicate tool-call id");
    expect(repository.current.steps.some((step) => step.type.startsWith("tool."))).toBe(false);
  });

  describe("malformed question batches (H-057)", () => {
    const askStep = (argumentsValue: Record<string, unknown>) => ({
      ...toolStep("pending", "read_only", false),
      type: "tool.ask_user_question",
      input: {
        toolCallId: "question_call_h057",
        toolName: "ask_user_question",
        arguments: argumentsValue,
        requiresApproval: false,
        approvalKind: "file-edit",
      },
    }) satisfies DurableTurnStep;
    const run = async (argumentsValue: Record<string, unknown>) => {
      const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), askStep(argumentsValue)]));
      const runner = new DurableTurnRunner(repository, unusedModel(), noTools(), { owner: "worker-question-h057" });
      const result = await runner.execute({ tenantId, runId, reason: "continue" });
      return { repository, result };
    };

    it("returns a repair error instead of a reduced question for task 1105's label-only batch", async () => {
      const { repository, result } = await run({
        question: "Tell me about the event",
        questions: [
          { label: "Which slide format?", options: [{ label: "Single slide" }, { label: "Poster" }] },
          { label: "Which style?", options: [{ label: "Spooky" }, { label: "Playful" }] },
          { label: "Which event details?", options: [{ label: "Costume competition" }] },
        ],
      });
      expect(result.state).not.toBe("waiting");
      expect(repository.events.some((event) => event.kind === "question.request")).toBe(false);
      const failed = repository.current.steps.find((step) => step.type === "tool.ask_user_question");
      expect(failed?.state).toBe("failed");
      expect(failed?.error).toContain('questions[0] needs a non-empty "question" string (received: label, options)');
    });

    it("rejects a batch with one invalid entry rather than dropping it", async () => {
      const { repository } = await run({
        questions: [
          { question: "Which tone?", options: [{ label: "Formal" }, { description: "missing label" }] },
          { question: "When?" },
        ],
      });
      expect(repository.events.some((event) => event.kind === "question.request")).toBe(false);
      expect(repository.current.steps.find((step) => step.type === "tool.ask_user_question")?.error)
        .toContain('questions[0].options[1] needs a non-empty "label" string');
    });

    it("still accepts a legacy single question with options", async () => {
      const { repository, result } = await run({ question: "Which tone?", options: [{ label: "Formal" }, { label: "Warm" }] });
      expect(result.state).toBe("waiting");
      expect(repository.events).toContainEqual(expect.objectContaining({
        kind: "question.request",
        question: "Which tone?",
        options: [{ label: "Formal" }, { label: "Warm" }],
      }));
    });
  });

  it("persists requested question batches and emits the popup event before waiting", async () => {
    const questionStep = {
      ...toolStep("pending", "read_only", false),
      type: "tool.ask_user_question",
      input: {
        toolCallId: "question_call_1",
        toolName: "ask_user_question",
        arguments: {
          questions: [
            {
              question: "Which tone should I use?",
              options: [
                { label: "Formal", description: "Use a formal business tone." },
                { label: "Warm", description: "Use a warmer personal tone." },
              ],
            },
            {
              question: "When should it take effect?",
              options: [],
            },
          ],
        },
        requiresApproval: false,
        approvalKind: "file-edit",
      },
    } satisfies DurableTurnStep;
    const supersededStep = {
      ...toolStep("pending", "read_only", false),
      type: "tool.read",
      input: {
        toolCallId: "read_call_superseded",
        toolName: "read",
        arguments: { path: "notes.txt" },
        requiresApproval: false,
        approvalKind: "file-edit",
      },
    } satisfies DurableTurnStep;
    const repository = new FakeTurnRepository(snapshot("executing_tool", [
      admittedStep(),
      questionStep,
      supersededStep,
    ]));
    const runner = new DurableTurnRunner(repository, unusedModel(), noTools(), {
      owner: "worker-question",
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "waiting" });

    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "question.request",
      toolCallId: "question_call_1",
      question: "Which tone should I use?",
      questions: [
        expect.objectContaining({ question: "Which tone should I use?" }),
        expect.objectContaining({ question: "When should it take effect?" }),
      ],
    }));
    expect(repository.current.state).toBe("waiting");
    expect(repository.mutations.at(-1)?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: supersededStep.id, state: "cancelled", error: "superseded_by_question" }),
    ]));
    expect(repository.outbox).toContainEqual(expect.objectContaining({
      eventType: "sandbox.snapshot",
    }));
  });

  it("executes compose_message inside the durable runner and persists its editable draft", async () => {
    const draftStep = {
      ...toolStep("pending", "read_only", false),
      type: "tool.compose_message",
      input: {
        toolCallId: "compose_call_1",
        toolName: "compose_message",
        arguments: {
          id: "daily-brief",
          kind: "email",
          summaryTitle: "Daily brief",
          variants: [{
            label: "Professional",
            subject: "Daily brief",
            body: "Hello team,\n\nHere is today's brief.",
            active: true,
          }],
        },
        requiresApproval: false,
        approvalKind: "file-edit",
      },
    } satisfies DurableTurnStep;
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), draftStep]));
    let externalToolCalls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        externalToolCalls += 1;
        throw new Error("compose_message must not reach the sandbox executor");
      },
    }, { owner: "worker-compose-execution" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });

    expect(externalToolCalls).toBe(0);
    expect(repository.mutations.find((mutation) => mutation.toolResultMessage)?.toolResultMessage)
      .toMatchObject({
        name: "compose_message",
        status: "completed",
        output: {
          draft: {
            id: "daily-brief",
            kind: "email",
            variants: [{
              label: "Professional",
              subject: "Daily brief",
              body: "Hello team,\n\nHere is today's brief.",
            }],
          },
        },
      });
  });

  it("settles a denied tool and continues the remaining tool calls", async () => {
    const denied = toolStep("pending", "idempotent", true);
    const remaining = { ...toolStep("pending", "read_only", false), id: randomUUID(), sequence: 2 };
    const current = snapshot("executing_tool", [admittedStep(), denied, remaining]);
    current.approvals.push({
      id: randomUUID(),
      stepId: denied.id,
      status: "denied",
      decision: { decision: "denied" },
    });
    const repository = new FakeTurnRepository(current);
    let calls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        calls += 1;
        return { output: { content: "safe" }, summary: "Read completed" };
      },
    }, { owner: "worker-denied-tool" });

    expect((await runner.execute({ tenantId, runId, reason: "approval-resolved" })).state)
      .toBe("executing_tool");
    expect(repository.current.steps.find((step) => step.id === denied.id)?.state).toBe("failed");
    const deniedMutation = repository.mutations.find((mutation) => mutation.toolResultMessage);
    expect(deniedMutation?.toolResultMessage?.id).toBe(deniedMutation?.entries?.[0]?.entryId);

    expect((await runner.execute({ tenantId, runId, reason: "continue" })).state)
      .toBe("calling_model");
    expect(calls).toBe(1);
  });

  it("surfaces a lost long-operation heartbeat as a retryable failure", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    repository.heartbeat = async () => false;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { text: "late", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools(), { owner: "worker-heartbeat", heartbeatMs: 1, leaseSeconds: 1 });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .rejects.toBeInstanceOf(DurableTurnRetryableError);
  });

  it("does not release a lease while a non-abort-aware tool is still settling", async () => {
    const current = snapshot("executing_tool", [admittedStep(), toolStep("pending", "read_only", false)]);
    const repository = new FakeTurnRepository(current);
    const order: string[] = [];
    let heartbeatObserved!: () => void;
    const heartbeat = new Promise<void>((resolve) => { heartbeatObserved = resolve; });
    repository.heartbeat = async () => {
      heartbeatObserved();
      return false;
    };
    repository.release = async () => {
      order.push("lease-released");
      repository.current.leaseOwner = "";
    };
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        await heartbeat;
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("tool-settled");
        return { output: { ok: true }, summary: "Done" };
      },
    }, {
      owner: "worker-side-effect-heartbeat",
      heartbeatMs: 1,
      leaseSeconds: 1,
      abortCleanupTimeoutMs: 1,
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .rejects.toBeInstanceOf(DurableTurnRetryableError);
    expect(order).toEqual(["tool-settled", "lease-released"]);
  });

  it("continues beyond the former model-iteration limit", async () => {
    const current = snapshot("calling_model", [
      admittedStep(),
      { ...modelStep("completed", 1), input: { iteration: 1 } },
      { ...modelStep("pending", 2), input: { iteration: 2 } },
    ]);
    const repository = new FakeTurnRepository(current);
    let calls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        calls += 1;
        return { text: "unexpected", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools());

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "finalizing" });
    expect(calls).toBe(1);
  });

  it("continues tool work regardless of cumulative tokens spent in the turn", async () => {
    const current = snapshot("executing_tool", [admittedStep(), toolStep("pending", "read_only", false)]);
    current.usageTotals = {
      inputTokens: 90,
      outputTokens: 10,
      totalTokens: 100,
      costMicros: "20",
    };
    const repository = new FakeTurnRepository(current);
    let calls = 0;
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      execute: async () => {
        calls += 1;
        return { output: {}, summary: "" };
      },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });
    expect(calls).toBe(1);
  });

  it("stops at the user spend limit before starting another model call", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest = {
      ...current.runtimeRequest,
      requestId: "turn_budget_guard",
      maxTokens: 100,
      modelPricing: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 },
    };
    const repository = new FakeTurnRepository(current);
    repository.budgetDecision = { allowed: false, reason: "user spend limit has been reached." };
    let calls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        calls += 1;
        return { text: "unexpected", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools());

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "completed" });
    expect(calls).toBe(0);
    expect(safeBigIntForTest(repository.lastBudgetEstimate)).toBeGreaterThan(0n);
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "session.note",
      note: "limit-reached",
    }));
  });

  it("fails an inactive budget reservation honestly instead of completing with allowance advice", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest = { ...current.runtimeRequest, requestId: "turn_settled", budgetReservationRequired: true };
    const repository = new FakeTurnRepository(current);
    repository.budgetDecision = {
      allowed: false,
      reason: "The budget reservation for this turn is no longer active.",
      code: "reservation_inactive",
    };
    let calls = 0;
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        calls += 1;
        return { text: "unexpected", inputTokens: 1, outputTokens: 1, toolCalls: [] };
      },
    }, noTools());

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "failed" });
    expect(calls).toBe(0);
    expect(repository.current.error).toContain("no longer active");
    expect(repository.current.error).not.toContain("Increase the applicable allowance");
  });

  it("delivers read image pixels after tool results without rewriting the original user message", async () => {
    let request: ChatCompletionOptions | undefined;
    const model = new RouterDurableTurnModel({
      stream: async function* (options: ChatCompletionOptions): AsyncGenerator<ChatCompletionChunk> {
        request = options;
        yield { id: "vision-response", model: "vision-model", delta: "Layout checked.", finishReason: "stop", raw: {} };
      },
    }, "vision-model", {
      provider: "router", route: "/chat/completions",
      capabilityForModel: () => ({ supported: false, cacheKey: false, cacheControl: false, retention: [], minimumTokens: 1024 }),
    });
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.entries.push({
      entryId: "read-pages", parentEntryId: current.entries[0]!.entryId, entryType: "message", sequence: 2,
      payload: { type: "message", message: { role: "toolResult", toolCallId: "read-page", toolName: "read", content: [{ type: "text", text: "Identified page-1.png as a binary image/png file" }] } },
    });
    const original = modelMessages(current).messages.find((message) => message.role === "user")!.content;
    const pixels = { type: "image_url" as const, image_url: { url: "data:image/png;base64,AQID" } };
    await model.call(current, modelStep("pending", 1), {
      messageId: randomUUID(), tools: [],
      additionalUserContent: [{ type: "text", text: 'Workspace image 1: "/workspace/rendered/page-1.png"' }, pixels],
      emitDelta: async () => {},
      policyForTool: () => ({ retryClass: "read_only", repeatPolicy: "compare_result", requiresApproval: false, approvalKind: "file-edit" }),
    });
    expect(request!.messages.find((message) => message.role === "user")!.content).toEqual(original);
    const resultIndex = request!.messages.findIndex((message) => message.role === "tool" && message.toolCallId === "read-page");
    expect(resultIndex).toBeGreaterThan(0);
    const imageIndex = request!.messages.findIndex((message) => Array.isArray(message.content)
      && message.content.some((part) => part.type === "image_url" && part.image_url.url === pixels.image_url.url));
    expect(imageIndex).toBeGreaterThan(resultIndex);
    expect(request!.messages[imageIndex]).toMatchObject({ role: "user", content: expect.arrayContaining([pixels]) });
    expect(JSON.stringify(request!.messages[imageIndex]!.content)).toContain("page-1.png");
    expect(JSON.stringify(current.entries)).not.toContain("base64");
  });

  it("times reasoning and tool argument deltas without treating role/usage frames as output", async () => {
    let clock = 0;
    const timerSpy = vi.spyOn(performance, "now").mockImplementation(() => clock);
    try {
      const model = new RouterDurableTurnModel({
        stream: async function* (): AsyncGenerator<ChatCompletionChunk> {
          clock = 100;
          yield { id: "timed", model: "test", finishReason: null, delta: "", raw: {} };
          clock = 5_000;
          yield { id: "timed", model: "test", finishReason: null, delta: "", reasoningDelta: "Think", raw: {} };
          clock = 6_000;
          yield { id: "timed", model: "test", finishReason: null, delta: "", toolCalls: [{ index: 0, id: "call_t", function: { name: "read", arguments: "{}" } }], raw: {} };
          clock = 7_000;
          yield { id: "timed", model: "test", finishReason: null, delta: "", usage: { inputTokens: 100, outputTokens: 200, totalTokens: 300 }, raw: {} };
        },
      }, "test", {
        provider: "router", route: "/chat/completions",
        capabilityForModel: () => ({ supported: false, cacheKey: false, cacheControl: false, retention: [], minimumTokens: 1024 }),
      });
      const result = await model.call(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]), modelStep("pending", 1), {
        messageId: randomUUID(), tools: [], emitDelta: async () => {},
        policyForTool: () => ({ retryClass: "read_only", repeatPolicy: "compare_result", requiresApproval: false, approvalKind: "file-edit" }),
      });
      expect(result).toMatchObject({ requestMs: 7_000, firstTokenMs: 5_000, decodeMs: 2_000, outputTokens: 200 });
    } finally { timerSpy.mockRestore(); }
  });

  it("records the router-attributed serving backend on the usage event", async () => {
    const model = new RouterDurableTurnModel({
      stream: async function* (): AsyncGenerator<ChatCompletionChunk> {
        yield {
          id: "served", model: "deepseek-v4-flash", delta: "ok", finishReason: "stop", raw: {},
          attribution: { requestedModel: "deepseek-v4-flash", servedProvider: "canopywave", servedModel: "deepseek/deepseek-v4-flash" },
          usage: { inputTokens: 100, outputTokens: 2, totalTokens: 102, cacheReadTokens: 64, cacheReadReported: true },
        };
      },
    }, "deepseek-v4-flash", {
      provider: "router", route: "/chat/completions",
      capabilityForModel: () => ({ supported: false, cacheKey: false, cacheControl: false, retention: [], minimumTokens: 1024 }),
    });
    const result = await model.call(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]), modelStep("pending", 1), {
      messageId: randomUUID(), tools: [], emitDelta: async () => {},
      policyForTool: () => ({ retryClass: "read_only", repeatPolicy: "compare_result", requiresApproval: false, approvalKind: "file-edit" }),
    });

    expect(result.usage).toMatchObject({ servedProvider: "canopywave", servedModel: "deepseek/deepseek-v4-flash", cacheReadTokens: 64, cacheEligible: false });
  });

  it("appends text-only tool context without changing the original user prefix", () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.entries.push({ entryId: "image-read", parentEntryId: current.entries[0]!.entryId, entryType: "message", sequence: 2,
      payload: { message: { role: "toolResult", toolCallId: "read-image", toolName: "read", content: [{ type: "text", text: "Image available" }] } } });
    const original = modelMessages(current).messages;
    const supplemental = [{ type: "text" as const, text: "Two images available through inspect_images" }];
    const changed = modelMessages(current, supplemental).messages;
    expect(changed.slice(0, original.length)).toEqual(original);
    expect(changed.at(-1)).toMatchObject({ role: "user", content: expect.arrayContaining(supplemental) });
  });

  it("keeps tool calls separate when a gateway restarts the index for each event (H-038)", async () => {
    const events: ChatCompletionChunk[] = [
      // Task fe764378: activate_skill and read arrived as "activate_skillread".
      { id: "gemini-1", model: "gemini", delta: "", finishReason: null, raw: {},
        toolCalls: [{ index: 0, id: "call_a", function: { name: "activate_skill", arguments: "{\"name\":\"docx\"}" } }] },
      { id: "gemini-1", model: "gemini", delta: "", finishReason: null, raw: {},
        toolCalls: [{ index: 0, id: "call_b", function: { name: "read", arguments: "{\"path\":\"/workspace/inputs/brief.docx\"}" } }] },
      // A provider that repeats the same id on every fragment of one call.
      { id: "gemini-1", model: "gemini", delta: "", finishReason: null, raw: {},
        toolCalls: [{ index: 0, id: "call_c", function: { name: "ls", arguments: "{\"pa" } }] },
      { id: "gemini-1", model: "gemini", delta: "", finishReason: "tool_calls", raw: {},
        toolCalls: [{ index: 0, id: "call_c", function: { arguments: "th\":\"/workspace\"}" } }] },
    ];
    const client = {
      stream: async function* (): AsyncGenerator<ChatCompletionChunk> { yield* events; },
    } as unknown as OpenAIChatCompletionsClient;
    const model = new RouterDurableTurnModel(client, "gemini", {
      provider: "router",
      route: "/chat/completions",
      capabilityForModel: () => ({ supported: false, cacheKey: false, cacheControl: false, retention: [], minimumTokens: 1_024 }),
    });
    const result = await model.call(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]), modelStep("pending", 1), {
      messageId: randomUUID(),
      tools: ["activate_skill", "read", "ls"].map((name) => ({ type: "function" as const, function: { name, description: name, parameters: { type: "object" } } })),
      emitDelta: async () => undefined,
      policyForTool: () => ({ retryClass: "read_only", repeatPolicy: "compare_result", requiresApproval: false, approvalKind: "file-edit" }),
    });
    expect(result.toolCalls.map((call) => [call.providerCallId, call.name, call.input])).toEqual([
      ["call_a", "activate_skill", { name: "docx" }],
      ["call_b", "read", { path: "/workspace/inputs/brief.docx" }],
      ["call_c", "ls", { path: "/workspace" }],
    ]);
  });

  it("explains a 402 as the AI provider being out of credit and points the user to support (H-005)", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    const runner = new DurableTurnRunner(repository, {
      call: async () => { throw new RouterClientError("Payment Required", 402, "PAYMENT_REQUIRED", { code: "payment_required" }); },
    }, noTools(), { owner: "worker-credit" });
    await runner.execute({ tenantId, runId, reason: "continue" });
    expect(repository.current.state).toBe("failed");
    const text = JSON.stringify([repository.current.error, repository.events, repository.mutations]);
    expect(text).toContain("The AI provider is out of credit");
    expect(text).toContain("Please contact support or your administrator.");
    expect(text).toContain("choosing another model from the same provider won't help");
    // Nothing the user cannot act on, and no blame.
    expect(text).not.toContain("change the provider route");
    expect(text).not.toContain("your account");
  });

  it("raises an administrator credit alert for a 402 without waiting for it (H-005)", async () => {
    const raised: ProviderCreditAlert[] = [];
    const repository = new FakeTurnRepository(providerSnapshot("openai-responses"));
    const runner = new DurableTurnRunner(repository, {
      call: async () => { throw new RouterClientError("Payment Required", 402, "PAYMENT_REQUIRED", { code: "payment_required" }); },
    }, noTools(), {
      owner: "worker-credit-alert",
      // Never settles: the run must not wait for the alert.
      providerCreditAlerts: { raise: (alert) => { raised.push(alert); return new Promise<void>(() => undefined); } },
    });

    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ runId, state: "failed" });
    expect(JSON.stringify(repository.current.error)).toContain("The AI provider is out of credit");
    expect(raised).toEqual([{
      tenantId,
      event: "exhausted",
      surface: "chat",
      providerId: "provider-openai-responses",
      providerName: "openai-responses",
      providerHost: "provider.example.test",
      detectedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      status: 402,
    }]);
  });

  it("fails a 402 run the same way when raising the alert fails (H-005)", async () => {
    const failingSinks: ProviderCreditAlertSink[] = [
      { raise: async () => { throw new Error("database unavailable"); } },
      { raise: () => { throw new Error("synchronous failure"); } },
    ];
    for (const providerCreditAlerts of failingSinks) {
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const runner = new DurableTurnRunner(repository, {
        call: async () => { throw new RouterClientError("Payment Required", 402, "PAYMENT_REQUIRED", { code: "payment_required" }); },
      }, noTools(), { owner: "worker-credit-alert-failure", providerCreditAlerts });
      await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ runId, state: "failed" });
      expect(JSON.stringify(repository.current.error)).toContain("Please contact support or your administrator.");
    }
  });

  it("raises no credit alert for other provider rejections (H-005)", async () => {
    const raise = vi.fn(async () => undefined);
    const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
    const runner = new DurableTurnRunner(repository, {
      call: async () => { throw new RouterClientError("Bad Request", 400, "INVALID_ARGUMENT", { code: "invalid_request" }); },
    }, noTools(), { owner: "worker-credit-alert-400", providerCreditAlerts: { raise } });
    await expect(runner.execute({ tenantId, runId, reason: "continue" })).resolves.toMatchObject({ state: "failed" });
    expect(raise).not.toHaveBeenCalled();
  });

  it("uses the router streaming transport and assembles streamed tool calls", async () => {
    let request: ChatCompletionOptions | undefined;
    const client = {
      stream: async function* (options: ChatCompletionOptions): AsyncGenerator<ChatCompletionChunk> {
        request = options;
        const wrappedArguments = JSON.stringify({ raw: JSON.stringify({ query: "AI news" }) });
        yield {
          id: "completion-1",
          model: "kimi-2.6",
          requestId: "router-request-success",
          delta: "Searching",
          reasoningDelta: "Need current sources.",
          finishReason: null,
          raw: {},
        };
        yield {
          id: "completion-1",
          model: "kimi-2.6",
          delta: "",
          toolCalls: [{
            index: 0,
            id: "call_1",
            function: { name: "mcp__BerryCrawl__search", arguments: wrappedArguments.slice(0, 12) },
            extraContent: { google: { thought_signature: "gemini-signature" } },
          }],
          finishReason: null,
          raw: {},
        };
        yield {
          id: "completion-1",
          model: "kimi-2.6",
          delta: "",
          toolCalls: [{ index: 0, function: { arguments: wrappedArguments.slice(12) } }],
          finishReason: "tool_calls",
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
          raw: {},
        };
      },
    } as unknown as OpenAIChatCompletionsClient;
    const model = new RouterDurableTurnModel(client, "kimi-2.6", {
      provider: "router",
      route: "/chat/completions",
      capabilityForModel: () => ({
        supported: false,
        cacheKey: false,
        cacheControl: false,
        retention: [],
        minimumTokens: 1_024,
      }),
    });
    const deltas: Array<{ delta: string; channel: "text" | "reasoning" }> = [];
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest = {
      capabilityVersion: 1,
      input: "Create image\nA red berry icon",
      intent: "image_generation",
      providerId: "router",
      provider: { id: "router", name: "Berry Router", kind: "berry-router", baseUrl: "https://router.example.test/v1", defaultModel: "kimi-2.6" },
      model: "kimi-2.6",
      conversationKind: "chat",
      workspacePath: "/home/user/workspace",
      workspaceId: "00000000-0000-7000-8000-000000000004",
      permissionMode: "ask",
      reasoning: "medium",
      maxTokens: 8_000,
      contextWindowTokens: 128_000,
      modelPricing: { input: 1, output: 2 },
      builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS, "create_image"],
      imageGeneration: { providerId: "router", model: "openai/gpt-image-2", costMicros: "10" },
      attachments: [],
      mcpServers: [],
      extraSkills: [],
    };
    current.entries[0]!.payload = {
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Compare the CVs" },
          {
            type: "attachment",
            content: {
              fileId: "00000000-0000-7000-8000-000000000099",
              name: "candidate.pdf",
              mediaType: "application/pdf",
              size: 2048,
            },
          },
        ],
      },
    };
    const result = await model.call(
      current,
      modelStep("pending", 1),
      {
        messageId: randomUUID(),
        tools: [{
          type: "function",
          function: {
            name: "mcp__BerryCrawl__search",
            description: "Search the web",
            parameters: { type: "object" },
          },
        }, {
          type: "function",
          function: {
            name: "create_image",
            description: "Create an image",
            parameters: { type: "object" },
          },
        }],
        additionalUserContent: [{
          type: "image_url",
          image_url: { url: "data:image/png;base64,AQID" },
        }],
        emitDelta: async (delta, channel) => { deltas.push({ delta, channel }); },
        policyForTool: () => ({
          retryClass: "read_only",
          repeatPolicy: "compare_result",
          requiresApproval: false,
          approvalKind: "mcp",
        }),
      },
    );

    expect(request?.tools?.map((tool) => tool.function.name)).toEqual(["create_image", "mcp__BerryCrawl__search"]);
    expect(request?.messages.map((message) => typeof message.content === "string" ? message.content : "").join("\n")).toContain("The user explicitly selected Create image. Call create_image");
    expect(request?.messages.map((message) => typeof message.content === "string" ? message.content : "").join("\n")).toContain(DURABLE_IMAGE_TOOL_SELECTION_PROMPT);
    expect(request?.messages[0]?.content).toContain(
      "call compose_message so it renders as an editable writing block",
    );
    expect(request?.messages[0]?.content).toContain(
      "call ask_user_question so the frontend renders the interactive question UI",
    );
    expect(JSON.stringify(request?.messages)).toContain(
      "Path rule: use /home/user/workspace exactly",
    );
    expect(request?.messages[0]?.content).not.toContain("Runtime environment:");
    expect(request?.messages[0]?.content).toContain(
      "Never JSON-stringify the entire argument object inside raw",
    );
    const userContent = request?.messages.find((message) => message.role === "user")?.content;
    expect(JSON.stringify(userContent)).toContain(
      "Sandbox path: /home/user/workspace/inputs/00000000-0000-7000-8000-000000000099/candidate.pdf",
    );
    expect(JSON.stringify(userContent)).toContain("page-numbered text");
    // Supplied images go in their own message; the request is never rewritten (H-032).
    expect(request?.messages.at(-1)?.content).toContainEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,AQID" },
    });
    expect(deltas.filter((item) => item.channel === "text").map((item) => item.delta).join("")).toBe("Searching");
    expect(deltas.filter((item) => item.channel === "reasoning").map((item) => item.delta).join("")).toBe("Need current sources.");
    expect(result).toMatchObject({
      text: "Searching",
      reasoning: "Need current sources.",
      finishReason: "tool_calls",
      providerResponseId: "completion-1",
      routerRequestId: "router-request-success",
      inputTokens: 10,
      outputTokens: 4,
      usage: { costRawMicros: "18" },
      toolCalls: [{
        providerCallId: "call_1",
        name: "mcp__BerryCrawl__search",
        input: { query: "AI news" },
        extraContent: { google: { thought_signature: "gemini-signature" } },
        retryClass: "read_only",
        requiresApproval: false,
      }],
    });
  });

  it("persists sanitized provider attempt diagnostics in the model step", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    const runner = new DurableTurnRunner(repository, {
      call: async () => ({
        text: "Done.",
        providerResponseId: "completion-success",
        routerRequestId: "router-request-success",
        inputTokens: 2,
        outputTokens: 1,
        toolCalls: [],
      }),
    }, noTools(), { owner: "worker-success-diagnostics" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "finalizing" });

    expect(repository.current.steps.find((step) => step.type === "model.call")?.output)
      .toMatchObject({
        providerDiagnostics: {
          outcome: "success",
          status: 200,
          statusClass: "2xx",
          category: "success",
          retryDecision: "none",
          physicalAttempt: 2,
          inputTokens: 2,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          finishReason: null,
          errorCode: null,
        },
      });
    const stepOutput = repository.current.steps.find((step) => step.type === "model.call")?.output as Record<string, unknown>;
    const diagnostics = stepOutput.providerDiagnostics as Record<string, unknown>;
    expect(diagnostics).not.toHaveProperty("routerRequestId");
    expect(diagnostics).not.toHaveProperty("providerResponseId");
    expect(stepOutput).toMatchObject({ providerResponseId: "completion-success" });
    expect(repository.events).toContainEqual(expect.objectContaining({
      kind: "provider.attempt",
      logicalStepId: expect.any(String),
      category: "success",
      retryDecision: "none",
    }));
  });

  it("counts reported provider fallback attempts from persisted progress without double-counting", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.progress = {
      progressEpoch: 2,
      progressKind: null,
      consecutiveNoProgress: 0,
      physicalModelAttempt: 4,
      logicalModelIteration: 1,
      toolRepairAttempts: 0,
      cumulativeToolMs: 0,
      cumulativeActiveComputeMs: 900,
      budgetReason: null,
    };
    const repository = new FakeTurnRepository(current);
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const runner = new DurableTurnRunner(repository, {
      call: async (_snapshot, _step, context) => {
        context.onProviderAttempt?.({
          physicalAttempt: 1,
          model: "primary-model",
          status: 503,
          statusClass: "5xx",
          category: "server",
          retryDecision: "retry",
          latencyMs: 40,
        });
        context.onProviderAttemptDecision?.(1, "fallback");
        clock += 125;
        context.onProviderAttempt?.({
          physicalAttempt: 2,
          model: "fallback-model",
          status: 200,
          statusClass: "2xx",
          category: "success",
          retryDecision: "none",
          latencyMs: 85,
        });
        return { text: "Done.", inputTokens: 2, outputTokens: 1, toolCalls: [] };
      },
    }, noTools());

    try {
      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: "finalizing" });
      expect(repository.current.progress).toMatchObject({
        physicalModelAttempt: 6,
        cumulativeActiveComputeMs: 1_025,
      });
      expect(repository.events.filter((event) => event.kind === "provider.attempt"))
        .toEqual([
          expect.objectContaining({ physicalAttempt: 1, retryDecision: "fallback" }),
          expect.objectContaining({ physicalAttempt: 2, retryDecision: "none" }),
        ]);
    } finally {
      now.mockRestore();
    }
  });

  it("adds failed model-call elapsed time without double-counting its reserved attempt", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.model = "provider/model";
    current.progress = {
      progressEpoch: 3,
      progressKind: null,
      consecutiveNoProgress: 0,
      physicalModelAttempt: 7,
      logicalModelIteration: 1,
      toolRepairAttempts: 0,
      cumulativeToolMs: 0,
      cumulativeActiveComputeMs: 400,
      budgetReason: null,
    };
    const repository = new FakeTurnRepository(current);
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const runner = new DurableTurnRunner(repository, {
      call: async () => {
        clock += 275;
        throw new RouterClientError("raw provider failure", 503, "raw provider body", {
          code: "upstream_unavailable",
          requestId: "raw_request_id",
        });
      },
    }, noTools());

    try {
      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .rejects.toBeInstanceOf(DurableTurnRetryableError);
      expect(repository.current.progress).toMatchObject({
        physicalModelAttempt: 8,
        cumulativeActiveComputeMs: 675,
      });
      expect(repository.releasedError).toBe(
        "The model provider returned a server error (HTTP 503). Berry will retry it.",
      );
    } finally {
      now.mockRestore();
    }
  });

  describe("provider attempt identity (H-033)", () => {
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const attemptEvents = (events: readonly AgentStreamEvent[]) =>
      events.filter((event): event is Extract<AgentStreamEvent, { kind: "provider.attempt" }> => event.kind === "provider.attempt");

    it("identifies every physical request across a buffered fallback and a runner retry", async () => {
      const current = providerSnapshot("openai-chat-completions");
      (current.runtimeRequest.provider as Record<string, unknown>).completionFallback = "buffered";
      const modelStepId = current.steps.find((step) => step.type === "model.call")!.id;
      const sentAttemptIds: Array<string | null> = [];
      const responses = [
        () => new Response(JSON.stringify({ error: { message: "stream lane stalled" } }), { status: 504 }),
        () => new Response(JSON.stringify({ error: { message: "buffered lane unavailable" } }), { status: 503 }),
        () => new Response([
          `data: ${JSON.stringify({ id: "completion-1", model: "test-model", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}`,
          `data: ${JSON.stringify({ id: "completion-1", model: "test-model", choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })}`,
          "data: [DONE]",
          "",
        ].join("\n\n"), { status: 200, headers: { "content-type": "text/event-stream" } }),
      ];
      vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        sentAttemptIds.push(new Headers(init?.headers).get("x-client-request-id"));
        return responses[sentAttemptIds.length - 1]!();
      }) as typeof fetch);
      const repository = new FakeTurnRepository(current);
      const runner = new DurableTurnRunner(repository, new SnapshotProviderDurableTurnModel({}, null), noTools(), {
        owner: "worker-attempt-identity",
      });

      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .rejects.toBeInstanceOf(DurableTurnRetryableError);
      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: "finalizing" });

      const attempts = attemptEvents(repository.events);
      expect(attempts.map((attempt) => [attempt.physicalAttempt, attempt.transport, attempt.retryLayer, attempt.category, attempt.retryDecision]))
        .toEqual([
          [1, "stream", "initial", "server", "fallback"],
          [2, "buffer", "stream_buffer_fallback", "server", "retry"],
          [1, "stream", "runner_retry", "success", "none"],
        ]);
      // One logical model step throughout: its ordinal repeats, the attempt ID does not.
      expect(new Set(attempts.map((attempt) => attempt.logicalStepId))).toEqual(new Set([modelStepId]));
      expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(3);
      for (const attempt of attempts) {
        expect(attempt.attemptId).toMatch(uuidV4);
        expect(attempt).toMatchObject({ provider: "provider-openai-chat-completions", route: "/chat/completions" });
      }
      expect(sentAttemptIds).toEqual(attempts.map((attempt) => attempt.attemptId));
      expect(repository.events.filter((event) => event.kind === "usage")).toEqual([
        expect.objectContaining({ inputTokens: 5, outputTokens: 1, providerAttemptId: attempts[2]!.attemptId }),
      ]);
    });

    it("credits the empty-response recovery request and fills an ID the transport did not send", async () => {
      const repository = new FakeTurnRepository(snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]));
      const runner = new DurableTurnRunner(repository, {
        call: async (_snapshot, step, context) => {
          const recovering = step.input.recoveryReason === "empty_response";
          context.onProviderAttempt?.({
            physicalAttempt: 1,
            model: "provider/model",
            status: 200,
            statusClass: "2xx",
            category: "success",
            retryDecision: "none",
            latencyMs: 5,
            retryLayer: "initial",
            transport: "stream",
          });
          if (recovering) await context.emitDelta("Done.", "text");
          return { text: recovering ? "Done." : "", inputTokens: 1, outputTokens: 1, toolCalls: [] };
        },
      }, noTools(), { owner: "worker-empty-recovery-identity" });

      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: "calling_model" });
      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: "finalizing" });

      const modelSteps = repository.current.steps.filter((step) => step.type === "model.call");
      const attempts = attemptEvents(repository.events);
      expect(attempts.map((attempt) => [attempt.logicalStepId, attempt.retryLayer, attempt.transport])).toEqual([
        [modelSteps[0]!.id, "initial", "stream"],
        [modelSteps[1]!.id, "empty_response_recovery", "stream"],
      ]);
      expect(attempts[0]!.attemptId).toMatch(uuidV4);
      expect(attempts[1]!.attemptId).toMatch(uuidV4);
      expect(attempts[1]!.attemptId).not.toBe(attempts[0]!.attemptId);
    });

    it("gives a request no transport reported a unique ID in its event and failure log", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(
        JSON.stringify({ error: { message: "temporarily unavailable" } }),
        { status: 503, headers: { "content-type": "application/json" } },
      )) as typeof fetch);
      const logs = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const repository = new FakeTurnRepository(providerSnapshot("openai-responses"));
      const runner = new DurableTurnRunner(repository, new SnapshotProviderDurableTurnModel({}, null), noTools(), {
        owner: "worker-unreported-attempt",
      });

      try {
        await expect(runner.execute({ tenantId, runId, reason: "continue" }))
          .rejects.toBeInstanceOf(DurableTurnRetryableError);
        const attempts = attemptEvents(repository.events);
        expect(attempts).toEqual([expect.objectContaining({
          attemptId: expect.stringMatching(uuidV4),
          retryLayer: "initial",
          transport: "stream",
          provider: "provider-openai-responses",
          route: "/responses",
          category: "server",
        })]);
        const failureLog = logs.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .find((entry) => entry.event === "berry.provider.attempt");
        expect(failureLog).toMatchObject({ attemptId: attempts[0]!.attemptId, retryLayer: "initial", transport: "stream" });
      } finally {
        logs.mockRestore();
      }
    });

    it("keeps compaction attempt IDs and credits a retried compaction to the runner", async () => {
      const compactStep: DurableTurnStep = {
        id: randomUUID(),
        sequence: 2,
        type: "session.compact",
        state: "pending",
        input: { reason: "token-threshold" },
        output: null,
        retryClass: "idempotent_with_key",
        idempotencyKey: `${runId}:compact:entry`,
        attempt: 1,
        error: null,
      };
      const repository = new FakeTurnRepository(snapshot("compacting", [admittedStep(), modelStep("pending", 1), compactStep]));
      const firstAttemptId = randomUUID();
      const repairAttemptId = randomUUID();
      const report = {
        model: "checkpoint-model",
        status: 200,
        statusClass: "2xx",
        category: "success",
        retryDecision: "none",
        latencyMs: 5,
        transport: "buffer",
        provider: "router",
        route: "/chat/completions",
      } as const;
      const runner = new DurableTurnRunner(repository, unusedModel(), noTools(), {
        owner: "worker-compaction-identity",
        compactor: {
          compactSession: async () => ({
            sessionId: repository.current.sessionId,
            summary: "Checkpointed.",
            tokensBefore: 2_000,
            tokensAfter: 100,
            providerAttempts: [
              { ...report, physicalAttempt: 1, attemptId: firstAttemptId, retryLayer: "initial" },
              { ...report, physicalAttempt: 2, attemptId: repairAttemptId, retryLayer: "other" },
            ],
          }),
        },
      });

      await expect(runner.execute({ tenantId, runId, reason: "continue" }))
        .resolves.toMatchObject({ state: "calling_model" });

      expect(attemptEvents(repository.events).map((attempt) => [attempt.logicalStepId, attempt.attemptId, attempt.retryLayer]))
        .toEqual([
          [compactStep.id, firstAttemptId, "runner_retry"],
          [compactStep.id, repairAttemptId, "other"],
        ]);
    });
  });

  it("persists and replays reasoning plus provider continuation metadata with tool calls", async () => {
    const repository = new FakeTurnRepository(snapshot("calling_model", [
      admittedStep(),
      modelStep("pending", 1),
    ]));
    const toolCallId = randomUUID();
    const providerCallId = "default_api:read";
    const extraContent = { google: { thought_signature: "gemini-signature" } };
    const runner = new DurableTurnRunner(repository, {
      call: async () => ({
        text: "",
        reasoning: "I need the file contents before answering.",
        finishReason: "tool_calls",
        inputTokens: 10,
        outputTokens: 8,
        toolCalls: [{
          id: toolCallId,
          providerCallId,
          name: "read",
          input: { path: "/workspace/input.txt" },
          extraContent,
          retryClass: "read_only",
          idempotencyKey: null,
          requiresApproval: false,
          approvalKind: "file-edit",
        }],
      }),
    }, noTools(), { owner: "worker-reasoning-persist" });

    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "executing_tool" });
    expect(repository.current.entries.at(-1)?.payload).toMatchObject({
      message: {
        role: "assistant",
        reasoningContent: "I need the file contents before answering.",
      },
    });
    expect(repository.current.steps.find((step) => step.type === "model.call")?.output)
      .toMatchObject({
        providerToolCalls: {
          [toolCallId]: { providerCallId, extraContent },
        },
      });
    await expect(runner.execute({ tenantId, runId, reason: "continue" }))
      .resolves.toMatchObject({ state: "calling_model" });

    let replayedRequest: ChatCompletionOptions | undefined;
    const replayClient = {
      stream: async function* (options: ChatCompletionOptions): AsyncGenerator<ChatCompletionChunk> {
        replayedRequest = options;
        yield {
          id: "completion-2",
          model: "deepseek-v4-flash",
          delta: "Done.",
          finishReason: "stop",
          raw: {},
        };
      },
    } as unknown as OpenAIChatCompletionsClient;
    const model = new RouterDurableTurnModel(replayClient, "deepseek-v4-flash", {
      provider: "router",
      route: "/chat/completions",
      capabilityForModel: () => ({
        supported: false,
        cacheKey: false,
        cacheControl: false,
        retention: [],
        minimumTokens: 1_024,
      }),
    });
    repository.current.runtimeRequest = {
      capabilityVersion: 1,
      input: "Do the task",
      providerId: "router",
      provider: {
        id: "router",
        name: "Berry Router",
        kind: "berry-router",
        baseUrl: "https://router.example.test/v1",
        defaultModel: "canopywave/deepseek/deepseek-v4-flash",
        apiType: "openai-chat-completions",
        endpointPath: "/chat/completions",
        authType: "none",
        models: [],
      },
      model: "canopywave/deepseek/deepseek-v4-flash",
      conversationKind: "chat",
      workspacePath: "/workspace",
      workspaceId: repository.current.workspaceId,
      permissionMode: "ask",
      reasoning: "off",
      maxTokens: 8_000,
      contextWindowTokens: 128_000,
      modelAcceptsImages: false,
      modelPricing: {},
      builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS],
      mcpServers: [],
      extraSkills: [],
      attachments: [],
    };
    await model.call(repository.current, modelStep("pending", 3), {
      messageId: randomUUID(),
      tools: [],
      emitDelta: async () => undefined,
      policyForTool: () => ({
        retryClass: "read_only",
        repeatPolicy: "compare_result",
        requiresApproval: false,
        approvalKind: "file-edit",
      }),
    });
    expect(replayedRequest?.messages.find((message) => message.role === "assistant"))
      .toMatchObject({
        reasoningContent: "I need the file contents before answering.",
        toolCalls: [{ id: providerCallId, extraContent }],
      });
    expect(replayedRequest?.messages.find((message) => message.role === "tool"))
      .toMatchObject({ toolCallId: providerCallId });
    expect(replayedRequest?.messages.find((message) => message.role === "system")?.content)
      .not.toContain("file-tool compatibility guard");

    const earlierToolMessages = replayedRequest?.messages.filter((message) => message.role === "assistant" || message.role === "tool");
    // A new run has none of the previous run's steps. Active history hydration
    // carries their continuation metadata with the corresponding journal entry.
    repository.current.entries = repository.current.entries.map((entry) => {
      const payload = entry.payload as Record<string, unknown>;
      const message = payload.message as { role?: string } | undefined;
      return message?.role === "assistant"
        ? { ...entry, payload: { ...payload, providerToolCalls: { [toolCallId]: { providerCallId, extraContent } } } }
        : entry;
    });
    repository.current.id = randomUUID();
    repository.current.steps = [admittedStep(), modelStep("pending", 1)];
    await model.call(repository.current, modelStep("pending", 1), {
      messageId: randomUUID(), tools: [], emitDelta: async () => undefined,
      policyForTool: () => ({
        retryClass: "read_only", repeatPolicy: "compare_result",
        requiresApproval: false, approvalKind: "file-edit",
      }),
    });
    expect(replayedRequest?.messages.filter((message) => message.role === "assistant" || message.role === "tool"))
      .toEqual(earlierToolMessages);
  });

  it("casts persisted tool statuses to the PostgreSQL enum", async () => {
    const statements: string[] = [];
    const tool = toolStep("completed", "read_only", false);
    const executor: SqlExecutor = {
      query: async <T>(sql: string) => {
        if (sql.includes("SELECT state,cancelled_at,browser_handoff FROM turn_runs")) {
          return [{ state: "executing_tool", cancelled_at: null }] as T[];
        }
        if (sql.startsWith("INSERT INTO turn_steps")) {
          return [{ id: tool.id }] as T[];
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async (sql: string) => {
        statements.push(sql);
      },
    };
    const current = snapshot("executing_tool", [admittedStep()]);
    current.leaseOwner = "worker-sql";

    await new SqlDurableTurnRepository(executor).commit(current, {
      expectedState: "executing_tool",
      nextState: "calling_model",
      steps: [tool],
      assistantMessage: {
        id: randomUUID(),
        text: "",
        inputTokens: 1,
        outputTokens: 1,
        toolCalls: [{ id: randomUUID(), name: "read", input: { path: "/workspace/a.txt" } }],
      },
      toolResultMessage: {
        id: randomUUID(),
        toolCallId: randomUUID(),
        name: "read",
        input: { path: "/workspace/a.txt" },
        status: "completed",
        output: { content: "ok" },
      },
      keepLease: true,
    });

    const update = statements.find((sql) => sql.startsWith("UPDATE tool_calls"));
    expect(update).toContain("SET status=$4::tool_call_status");
    expect(update).toContain("CASE WHEN $4::tool_call_status='running'");
    expect(update).toContain("CASE WHEN $4::tool_call_status IN");
    expect(statements.some((sql) => sql.includes("'tool-call'"))).toBe(true);
    expect(statements.some((sql) => sql.includes("'tool-result'"))).toBe(true);
    expect(statements.some((sql) => sql.includes("'citation'"))).toBe(false);
  });

  it("separates phase claims from ownership generations", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      query: async <T>(sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.startsWith("UPDATE turn_runs")) {
          return [{
            id: runId,
            created_at: new Date().toISOString(),
            tenant_id: tenantId,
            user_id: "00000000-0000-7000-8000-000000000003",
            workspace_id: "00000000-0000-7000-8000-000000000004",
            task_id: "00000000-0000-7000-8000-000000000005",
            session_id: "00000000-0000-7000-8000-000000000006",
            request_message_id: null,
            state: "calling_model",
            attempt: 4,
            ownership_generation: 9,
            phase_claim_count: 12,
            worker_role: "foreground",
            source_revision: "release/2026.08",
            version: 2,
            progress_epoch: 0,
            progress_kind: null,
            consecutive_no_progress: 0,
            physical_model_attempt: 0,
            logical_model_iteration: 0,
            tool_repair_attempts: 0,
            cumulative_tool_ms: 0,
            cumulative_active_compute_ms: 0,
            progress_budget_reason: null,
            cancelled_at: null,
            waiting_started_at: null,
            human_wait_ms: 0,
            runtime_request: {},
            grounding_context: {},
            prompt_manifest: {},
            updated_at: new Date().toISOString(),
            sandbox_provider: null,
            sandbox_id: null,
            sandbox_state: null,
          }] as T[];
        }
        return [] as T[];
      },
      execute: async () => undefined,
    };

    await expect(new SqlDurableTurnRepository(executor, {
      workerRole: "foreground",
      sourceRevision: "release/2026.08",
    }).claim({ tenantId, runId, reason: "continue" }, "worker-owner", 30)).resolves.toMatchObject({
      ownershipGeneration: 9,
      phaseClaimCount: 12,
      workerRole: "foreground",
      sourceRevision: "release/2026.08",
    });

    const claim = queries.find(({ sql }) => sql.startsWith("UPDATE turn_runs"));
    expect(claim?.sql).toContain("attempt = attempt + 1");
    expect(claim?.sql).toContain("ownership_generation = ownership_generation + 1");
    expect(claim?.sql).toContain("phase_claim_count = phase_claim_count + 1");
    expect(claim?.params.slice(4, 6)).toEqual(["foreground", "release/2026.08"]);
  });

  it("updates an existing durable step with contiguous PostgreSQL parameters", async () => {
    const step = modelStep("running", 1);
    const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      query: async <T>(sql: string) => {
        if (sql.includes("SELECT state,cancelled_at,browser_handoff FROM turn_runs")) {
          return [{ state: "calling_model", cancelled_at: null }] as T[];
        }
        if (sql.startsWith("INSERT INTO turn_steps")) return [] as T[];
        if (sql.startsWith("SELECT id,sequence,idempotency_key")) {
          return [{ id: step.id, sequence: step.sequence, idempotency_key: step.idempotencyKey }] as T[];
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async (sql, params = []) => {
        statements.push({ sql, params });
      },
    };
    const current = snapshot("calling_model", [admittedStep(), { ...step, state: "pending" }]);
    current.leaseOwner = "worker-step-update";

    await new SqlDurableTurnRepository(executor).commit(current, {
      expectedState: "calling_model",
      nextState: "calling_model",
      steps: [{
        id: step.id,
        sequence: step.sequence,
        type: step.type,
        state: "running",
        input: step.input,
        retryClass: step.retryClass,
        idempotencyKey: step.idempotencyKey,
        incrementAttempt: true,
      }],
      keepLease: true,
    });

    const update = statements.find(({ sql }) => sql.startsWith("UPDATE turn_steps"));
    expect(update?.sql).toContain("SET state=$4");
    expect(update?.sql).toContain("session_entry_id=COALESCE($11,session_entry_id)");
    expect(update?.sql).toContain("result_fingerprint=COALESCE($12,result_fingerprint)");
    expect(update?.params).toHaveLength(18);
    expect(update?.params[3]).toBe("running");
    expect(update?.params[8]).toBe(true);
  });

  it("guards task and session projections by source sequence even without a new session entry", async () => {
    const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      query: async <T>(sql: string) => {
        if (sql.includes("SELECT state,cancelled_at,browser_handoff FROM turn_runs")) {
          return [{ state: "calling_model", cancelled_at: null }] as T[];
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async (sql, params = []) => {
        statements.push({ sql, params });
      },
    };
    const current = snapshot("calling_model", [admittedStep()]);
    current.leaseOwner = "worker-projection-order";
    current.version = 10;

    await new SqlDurableTurnRepository(executor).commit(current, {
      expectedState: "calling_model",
      nextState: "calling_model",
      taskStatus: "running",
      projectionSourceSequence: 4,
      keepLease: true,
    });

    const taskProjection = statements.find(({ sql }) => sql.includes("status_source_sequence=$5"));
    expect(taskProjection?.sql).toContain("projection_sequence=GREATEST(projection_sequence,$5::bigint)");
    expect(taskProjection?.sql).toContain("status_source_run_id=$4::uuid");
    expect(taskProjection?.sql).toContain("COALESCE(status_source_sequence,-1)<$5::bigint");
    expect(taskProjection?.params[4]).toBe(4);
    const sessionProjection = statements.find(({ sql }) => sql.includes("projection_source_sequence=$6::bigint"));
    expect(sessionProjection?.sql).toContain("runtime_metadata=runtime_metadata || jsonb_build_object");
    expect(sessionProjection?.sql).toContain("projection_source_run_id=$5::uuid");
    expect(sessionProjection?.sql).toContain("projection_source_state_at=$8::timestamptz");
    expect(sessionProjection?.params[5]).toBe(4);
  });

  it("settles a reopened sandboxless finalization as skipped on the next terminal commit", async () => {
    const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      query: async <T>(sql: string) => {
        if (sql.includes("SELECT state,cancelled_at,browser_handoff FROM turn_runs")) {
          return [{ state: "calling_model", cancelled_at: null }] as T[];
        }
        if (sql.includes("SELECT COALESCE(MAX(sequence),0) AS sequence FROM turn_events")) {
          return [{ sequence: 0 }] as T[];
        }
        if (sql.includes("COUNT(*) FILTER (WHERE event_type='usage') AS usage_event_count")) {
          return [{
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cache_creation_tokens_1h: 0,
            cache_creation_tokens_5m: 0,
            usage_event_count: 0,
            priced_event_count: 0,
            estimated_pricing_count: 0,
            exact_cost_micros: "0",
          }] as T[];
        }
        if (sql.includes("FROM turn_events") && sql.includes("event_type='usage'")) return [] as T[];
        if (sql.includes("budget_reservations")) return [] as T[];
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async (sql: string, params: readonly unknown[] = []) => {
        statements.push({ sql, params });
      },
    };
    const current = snapshot("calling_model", [admittedStep()]);
    current.leaseOwner = "worker-sandboxless-recovery";
    current.sandboxId = null;

    await new SqlDurableTurnRepository(executor).commit(current, {
      expectedState: "calling_model",
      nextState: "failed",
      nextAction: null,
      error: "terminal failure",
      taskStatus: "failed",
    });

    const finalization = statements.find(({ sql }) => sql.startsWith("INSERT INTO turn_finalizations"));
    expect(finalization?.sql).toContain("id::text || ':finalization',$3::text");
    expect(finalization?.params).toEqual([current.tenantId, current.id, "failed"]);
    expect(finalization?.sql).toContain("WHEN EXCLUDED.status='skipped' THEN 'skipped'");
    expect(finalization?.sql).toContain("WHEN EXCLUDED.status='skipped' THEN EXCLUDED.completed_at");
    expect(finalization?.sql).toContain("manifest=CASE WHEN EXCLUDED.status='skipped' THEN NULL");
    expect(finalization?.sql).toContain("item_count=CASE WHEN EXCLUDED.status='skipped' THEN 0");
    const closeSteps = statements.find(({ sql }) => sql.startsWith("UPDATE turn_steps"));
    const closeToolCalls = statements.find(({ sql }) => sql.startsWith("UPDATE tool_calls"));
    expect(closeSteps?.sql).toContain("$3::text='recovery_required'");
    expect(closeSteps?.sql).toContain("ELSE $4::text");
    expect(closeToolCalls?.sql).toContain("$3::text='recovery_required'");
  });

  it("treats a duplicate step idempotency key as a replay instead of failing the turn", async () => {
    const persistedId = randomUUID();
    const replayId = randomUUID();
    const idempotencyKey = `${runId}:model:95`;
    const queries: string[] = [];
    const statements: string[] = [];
    const executor: SqlExecutor = {
      query: async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes("SELECT state,cancelled_at,browser_handoff FROM turn_runs")) {
          return [{ state: "executing_tool", cancelled_at: null }] as T[];
        }
        if (sql.startsWith("INSERT INTO turn_steps")) return [];
        if (sql.startsWith("SELECT id,sequence,idempotency_key")) {
          return [{ id: persistedId, sequence: 210, idempotency_key: idempotencyKey }] as T[];
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async (sql: string) => {
        statements.push(sql);
      },
    };
    const current = snapshot("executing_tool", [admittedStep()]);
    current.leaseOwner = "worker-replay";

    await new SqlDurableTurnRepository(executor).commit(current, {
      expectedState: "executing_tool",
      nextState: "calling_model",
      steps: [{
        id: replayId,
        sequence: 210,
        type: "model.call",
        state: "pending",
        input: { iteration: 95 },
        retryClass: "idempotent_with_key",
        idempotencyKey,
      }],
      keepLease: true,
    });

    expect(queries.find((sql) => sql.startsWith("INSERT INTO turn_steps")))
      .toContain("ON CONFLICT DO NOTHING");
    expect(statements.some((sql) => sql.startsWith("UPDATE turn_steps"))).toBe(false);
    expect(statements.some((sql) => sql.startsWith("UPDATE turn_runs"))).toBe(true);
  });

  it("prices the complete serialized model request before extending the reservation", async () => {
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.modelPricing = { input: 1, output: 0 };
    current.runtimeRequest.maxTokens = 1;
    current.groundingContext = { document: "x".repeat(40_000) };
    const repository = new FakeTurnRepository(current);
    const runner = new DurableTurnRunner(repository, {
      call: async () => ({ text: "done", inputTokens: 1, outputTokens: 1, toolCalls: [] }),
    }, noTools(), { owner: "worker-complete-budget-estimate" });

    await runner.execute({ tenantId, runId, reason: "continue" });

    expect(BigInt(repository.lastBudgetEstimate)).toBeGreaterThan(9_000n);
  });

  it("serializes reservation extensions with API admission at the tenant level", async () => {
    const advisoryLocks: unknown[][] = [];
    const executor: SqlExecutor = {
      query: async <T>(sql: string, params = []) => {
        if (sql.includes("FROM budget_reservations")) {
          return [{
            id: randomUUID(),
            user_id: "00000000-0000-7000-8000-000000000003",
            department_id: null,
            reserved_micros: "0",
            status: "reserved",
          }] as T[];
        }
        if (sql.includes("pg_advisory_xact_lock")) {
          advisoryLocks.push([...params]);
          return [] as T[];
        }
        if (sql.includes("allowance_cycle_settings")) return [] as T[];
        if (sql.includes("FROM budget_limits")) return [] as T[];
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async () => undefined,
      transaction: async <T>(callback: (transaction: SqlExecutor) => Promise<T>) => callback(executor),
    };
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.requestId = "model_operation";

    await expect(new SqlDurableTurnRepository(executor).reserveNextModelCall(current, "100"))
      .resolves.toEqual({ allowed: true, reason: null });

    expect(advisoryLocks).toEqual([[`berry-budget:${tenantId}`]]);
  });

  it("fails closed when a durable run references a settled budget reservation", async () => {
    const executor: SqlExecutor = {
      query: async <T>(sql: string) => {
        if (sql.includes("FROM budget_reservations")) {
          return [{
            id: randomUUID(),
            user_id: "00000000-0000-7000-8000-000000000003",
            department_id: null,
            reserved_micros: "100",
            status: "reconciled",
          }] as T[];
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async () => undefined,
      transaction: async <T>(callback: (transaction: SqlExecutor) => Promise<T>) => callback(executor),
    };
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.runtimeRequest.requestId = "model_settled_operation";
    current.runtimeRequest.budgetReservationRequired = true;

    await expect(new SqlDurableTurnRepository(executor).reserveNextModelCall(current, "100"))
      .resolves.toEqual({
        allowed: false,
        reason: "The budget reservation for this turn is no longer active.",
        code: "reservation_inactive",
      });
  });

  it("extends a recovery generation's reservation without re-reserving settled usage", async () => {
    const updates: Array<readonly unknown[]> = [];
    const executor: SqlExecutor = {
      query: async <T>(sql: string) => {
        if (sql.includes("FROM budget_reservations")) {
          return [{ id: randomUUID(), user_id: null, department_id: null, reserved_micros: "0", status: "reserved" }] as T[];
        }
        if (sql.includes("pg_advisory_xact_lock") || sql.includes("allowance_cycle_settings") || sql.includes("FROM budget_limits")) {
          return [] as T[];
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      execute: async (sql, params = []) => {
        if (sql.includes("UPDATE budget_reservations")) updates.push(params);
      },
      transaction: async <T>(callback: (transaction: SqlExecutor) => Promise<T>) => callback(executor),
    };
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    current.usageTotals = { ...current.usageTotals, costMicros: "5000" };
    current.runtimeRequest.requestId = "turn_request:recovery:1";
    current.runtimeRequest.budgetBaselineCostMicros = "5000";

    await expect(new SqlDurableTurnRepository(executor).reserveNextModelCall(current, "100"))
      .resolves.toEqual({ allowed: true, reason: null });
    // Only the next call's estimate is added; the 5000 settled earlier is not reserved again.
    expect(updates).toEqual([[tenantId, "turn_request:recovery:1", "100"]]);
  });

  it("persists retry diagnostics in the same statement that releases the lease", async () => {
    const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      async execute(sql, params = []) {
        statements.push({ sql, params });
      },
      async query<T>() { return [] as T[]; },
    };
    const current = snapshot("calling_model", [admittedStep(), modelStep("running", 1)]);
    current.leaseOwner = "worker-provider-retry";
    const modelCall = current.steps.find((step) => step.type === "model.call")!;
    const diagnostics = {
      outcome: "failure",
      model: "provider/model",
      status: 503,
      statusClass: "5xx",
      category: "server",
      retryDecision: "retry",
      physicalAttempt: 1,
      latencyMs: 42,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      finishReason: null,
      errorCode: "upstream_unavailable",
    };

    await new SqlDurableTurnRepository(executor).release(
      current,
      "Provider request failed with 503",
      { stepId: modelCall.id, providerDiagnostics: diagnostics },
    );

    expect(statements).toHaveLength(1);
    expect(statements[0]!.sql).toContain("WITH released AS");
    expect(statements[0]!.sql).toContain("jsonb_build_object('providerDiagnostics',$5::jsonb)");
    expect(statements[0]!.sql).toContain("EXISTS (SELECT 1 FROM released)");
    expect(statements[0]!.params).toEqual([
      tenantId,
      runId,
      "worker-provider-retry",
      "Provider request failed with 503",
      JSON.stringify(diagnostics),
      modelCall.id,
      null,
    ]);
  });
});

class FakeTurnRepository implements DurableTurnRepository {
  events: AgentStreamEvent[] = [];
  outbox: Array<{ eventType: string; dedupeKey: string; availableAt?: string }> = [];
  mutations: DurableTurnMutation[] = [];
  budgetDecision: BudgetReservationDecision = { allowed: true, reason: null };
  lastBudgetEstimate = "0";
  releasedError: string | undefined;
  releasedRetryDiagnostics: DurableTurnRetryDiagnostics | undefined;

  constructor(public current: MutableSnapshot) {}

  async claim(
    _input: { tenantId: string; runId: string },
    owner: string,
  ): Promise<DurableTurnSnapshot | null> {
    if (["completed", "failed", "cancelled", "recovery_required"].includes(this.current.state)) return null;
    this.current.leaseOwner = owner;
    return this.current;
  }

  async heartbeat(): Promise<boolean> {
    return true;
  }

  async reserveNextModelCall(_snapshot: DurableTurnSnapshot, estimatedCostMicros: string) {
    this.lastBudgetEstimate = estimatedCostMicros;
    return this.budgetDecision;
  }

  async appendEvents(_snapshot: DurableTurnSnapshot, events: readonly AgentStreamEvent[]): Promise<void> {
    this.events.push(...events);
  }

  async commit(snapshotValue: DurableTurnSnapshot, mutation: DurableTurnMutation): Promise<void> {
    expect(this.current.state).toBe(mutation.expectedState);
    this.mutations.push(mutation);
    for (const patch of mutation.steps ?? []) {
      const index = this.current.steps.findIndex((step) => step.sequence === patch.sequence);
      const previous = index >= 0 ? this.current.steps[index]! : null;
      const next: DurableTurnStep = {
        id: previous?.id ?? patch.id,
        sequence: patch.sequence,
        type: patch.type,
        state: patch.state,
        input: patch.input ?? previous?.input ?? {},
        output: patch.output === undefined ? previous?.output ?? null : patch.output,
        resultFingerprint: patch.resultFingerprint === undefined
          ? previous?.resultFingerprint ?? null
          : patch.resultFingerprint,
        deadlineAt: patch.deadlineAt === undefined ? previous?.deadlineAt ?? null : patch.deadlineAt,
        idleDeadlineAt: patch.idleDeadlineAt === undefined ? previous?.idleDeadlineAt ?? null : patch.idleDeadlineAt,
        timedOut: patch.timedOut === undefined ? previous?.timedOut ?? false : patch.timedOut,
        abortAcknowledged: patch.abortAcknowledged === undefined
          ? previous?.abortAcknowledged ?? false
          : patch.abortAcknowledged,
        outcomeCertainty: patch.outcomeCertainty === undefined
          ? previous?.outcomeCertainty ?? null
          : patch.outcomeCertainty,
        retryClass: patch.retryClass === undefined ? previous?.retryClass ?? null : patch.retryClass,
        idempotencyKey: patch.idempotencyKey === undefined ? previous?.idempotencyKey ?? null : patch.idempotencyKey,
        attempt: (previous?.attempt ?? 0) + (patch.incrementAttempt ? 1 : 0),
        error: patch.error === undefined ? previous?.error ?? null : patch.error,
        completedAt: patch.completedAt ?? previous?.completedAt
          ?? (patch.state === "completed" ? new Date().toISOString() : null),
      };
      if (index >= 0) this.current.steps[index] = next;
      else this.current.steps.push(next);
    }
    for (const entry of mutation.entries ?? []) {
      this.current.entries.push({
        entryId: entry.entryId,
        parentEntryId: this.current.entries.at(-1)?.entryId ?? null,
        entryType: entry.entryType,
        sequence: this.current.entries.length + 1,
        payload: entry.payload,
      });
    }
    if (mutation.approval) {
      this.current.approvals.push({
        id: mutation.approval.id,
        stepId: mutation.approval.stepId,
        status: "pending",
        decision: null,
      });
    }
    this.events.push(...(mutation.events ?? []));
    this.outbox.push(...(mutation.outbox ?? []));
    this.current.state = mutation.nextState;
    this.current.version += 1;
    this.current.error = mutation.error ?? null;
    if (mutation.progress) {
      this.current.progress = {
        progressEpoch: this.current.progress?.progressEpoch ?? 0,
        progressKind: this.current.progress?.progressKind ?? null,
        consecutiveNoProgress: this.current.progress?.consecutiveNoProgress ?? 0,
        physicalModelAttempt: this.current.progress?.physicalModelAttempt ?? 0,
        logicalModelIteration: this.current.progress?.logicalModelIteration ?? 0,
        toolRepairAttempts: this.current.progress?.toolRepairAttempts ?? 0,
        cumulativeToolMs: this.current.progress?.cumulativeToolMs ?? 0,
        cumulativeActiveComputeMs: this.current.progress?.cumulativeActiveComputeMs ?? 0,
        budgetReason: this.current.progress?.budgetReason ?? null,
        ...mutation.progress,
      };
    }
    this.current.leaseOwner = mutation.keepLease ? snapshotValue.leaseOwner : "";
  }

  async release(
    _snapshot: DurableTurnSnapshot,
    error?: string,
    retryDiagnostics?: DurableTurnRetryDiagnostics,
  ): Promise<void> {
    this.releasedError = error;
    this.releasedRetryDiagnostics = retryDiagnostics;
    this.current.leaseOwner = "";
  }
}

type MutableSnapshot = Omit<DurableTurnSnapshot, "steps" | "entries" | "approvals"> & {
  steps: DurableTurnStep[];
  entries: DurableTurnSnapshot["entries"] extends readonly (infer T)[] ? T[] : never;
  approvals: DurableTurnSnapshot["approvals"] extends readonly (infer T)[] ? T[] : never;
  error: string | null;
};

function snapshot(state: TurnRunState, steps: DurableTurnStep[]): MutableSnapshot {
  return {
    id: runId,
    createdAt: new Date().toISOString(),
    tenantId,
    userId: "00000000-0000-7000-8000-000000000003",
    workspaceId: "00000000-0000-7000-8000-000000000004",
    taskId: "00000000-0000-7000-8000-000000000005",
    sessionId: "00000000-0000-7000-8000-000000000006",
    requestMessageId: "00000000-0000-7000-8000-000000000007",
    state,
    attempt: 0,
    version: 0,
    leaseOwner: "",
    cancelledAt: null,
    runtimeRequest: { input: "Do the task", permissionMode: "ask" },
    groundingContext: {},
    promptManifest: {},
    sandboxProvider: null,
    sandboxId: null,
    sandboxState: null,
    usageTotals: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costMicros: "0",
    },
    steps,
    entries: [{
      entryId: "entry-user",
      parentEntryId: null,
      entryType: "message",
      sequence: 1,
      payload: {
        type: "message",
        id: "entry-user",
        parentId: null,
        message: { role: "user", content: "Do the task" },
      },
    }],
    approvals: [],
    error: null,
  };
}

function providerSnapshot(apiType: "openai-responses" | "anthropic-messages" | "openai-chat-completions"): MutableSnapshot {
  const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
  current.runtimeRequest = {
    capabilityVersion: 1,
    input: "Say ok",
    providerId: `provider-${apiType}`,
    provider: {
      id: `provider-${apiType}`,
      name: apiType,
      kind: "test",
      baseUrl: "https://provider.example.test/v1",
      defaultModel: "test-model",
      apiType,
      endpointPath: apiType === "openai-responses" ? "/responses" : apiType === "anthropic-messages" ? "/messages" : "/chat/completions",
      authType: "none",
      models: [],
    },
    model: "test-model",
    conversationKind: "chat",
    workspacePath: "/workspace",
    workspaceId: current.workspaceId,
    permissionMode: "ask",
    reasoning: "off",
    maxTokens: 1_000,
    contextWindowTokens: 16_000,
    modelAcceptsImages: false,
    modelPricing: {},
    builtInTools: [],
    mcpServers: [],
    extraSkills: [],
    attachments: [],
  };
  return current;
}

function admittedStep(): DurableTurnStep {
  return {
    id: randomUUID(),
    sequence: 0,
    type: "turn.admitted",
    state: "completed",
    input: {},
    output: { accepted: true },
    retryClass: "idempotent_with_key",
    idempotencyKey: `${runId}:admitted`,
    attempt: 1,
    error: null,
  };
}

function modelStep(state: DurableTurnStep["state"], sequence: number): DurableTurnStep {
  return {
    id: randomUUID(),
    sequence,
    type: "model.call",
    state,
    input: { iteration: 1 },
    output: null,
    retryClass: "idempotent_with_key",
    idempotencyKey: `${runId}:model:1`,
    attempt: 0,
    error: null,
  };
}

function toolStep(
  state: DurableTurnStep["state"],
  retryClass: NonNullable<DurableTurnStep["retryClass"]>,
  requiresApproval: boolean,
): DurableTurnStep {
  return {
    id: randomUUID(),
    sequence: 1,
    type: "tool.write",
    state,
    input: {
      toolCallId: randomUUID(),
      toolName: "write",
      arguments: { path: "/workspace/result.txt", content: "done" },
      requiresApproval,
      approvalKind: "file-edit",
    },
    output: null,
    retryClass,
    idempotencyKey: retryClass === "idempotent_with_key" ? `${runId}:tool:1` : null,
    attempt: state === "running" ? 1 : 0,
    error: null,
  };
}

function readOnlyToolStep(
  name: "read" | "grep" | "find" | "ls",
  sequence: number,
  path: string,
  state: DurableTurnStep["state"] = "pending",
): DurableTurnStep {
  return {
    id: randomUUID(),
    sequence,
    type: `tool.${name}`,
    state,
    input: {
      toolCallId: randomUUID(),
      toolName: name,
      arguments: name === "grep" ? { path, pattern: "result" } : { path },
      requiresApproval: false,
      approvalKind: "file-edit",
    },
    output: null,
    retryClass: "read_only",
    idempotencyKey: null,
    attempt: state === "running" ? 1 : 0,
    error: null,
  };
}

function toolNameFromTestStep(step: DurableTurnStep): string {
  return typeof step.input.toolName === "string" ? step.input.toolName : step.type.slice(5);
}

function runCommandStep(
  state: DurableTurnStep["state"],
  sequence: number,
  command: string,
): DurableTurnStep {
  return {
    ...toolStep(state, "idempotent", false),
    sequence,
    type: "tool.bash",
    input: {
      toolCallId: randomUUID(),
      toolName: "bash",
      arguments: { command },
      requiresApproval: false,
      approvalKind: "shell",
    },
  };
}

function noTools(): DurableTurnToolExecutor {
  return { execute: async () => ({ output: {}, summary: "" }) };
}

function finalAnswerRequested(repository: FakeTurnRepository): boolean {
  const modelCall = repository.current.steps
    .filter((step) => step.type === "model.call")
    .sort((left, right) => right.sequence - left.sequence)[0];
  return modelCall?.state === "pending" && typeof modelCall.input.wrapUp === "string";
}

function expectFinalAnswerRequested(repository: FakeTurnRepository, reason: string): void {
  const modelCall = repository.current.steps
    .filter((step) => step.type === "model.call")
    .sort((left, right) => right.sequence - left.sequence)[0];
  expect(repository.current.state).toBe("calling_model");
  expect(modelCall).toMatchObject({ state: "pending" });
  expect(String(modelCall?.input.wrapUp)).toContain(reason);
}

function queueToolForExecution(repository: FakeTurnRepository, step: DurableTurnStep): void {
  repository.current.steps = repository.current.steps.map((candidate) =>
    candidate.type === "model.call" && candidate.state === "pending"
      ? { ...candidate, state: "completed", output: {} }
      : candidate,
  );
  repository.current.steps.push(step);
  repository.current.state = "executing_tool";
}

function unusedModel(): DurableTurnModel {
  return {
    call: async () => {
      throw new Error("model should not be called");
    },
  };
}

function safeBigIntForTest(value: string): bigint {
  return BigInt(value || "0");
}

describe("bounded trusted MCP scheduling", () => {
  it("prepares the connector catalog before dispatching three resumed Gmail reads", async () => {
    const steps = [1, 2, 3].map((sequence) => {
      const step = readOnlyToolStep("read", sequence, `/workspace/${sequence}`);
      step.type = "tool.mcp__Gmail__gmail_get_message";
      step.input = { ...step.input, toolName: "mcp__Gmail__gmail_get_message", arguments: { messageId: `message-${sequence}` } };
      return step;
    });
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), ...steps]));
    let prepared = false;
    const definitions = vi.fn(async () => { prepared = true; return []; });
    const execute = vi.fn(async (_snapshot: DurableTurnSnapshot, step: DurableTurnStep) => {
      expect(prepared).toBe(true);
      return { output: { content: String((step.input.arguments as { messageId: string }).messageId) }, summary: "Read email" };
    });
    const result = await new DurableTurnRunner(repository, unusedModel(), {
      definitions,
      supportsConcurrency: () => prepared,
      execute,
    }).execute({ tenantId, runId, reason: "continue" });
    expect(result.state).toBe("calling_model");
    expect(definitions).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(repository.current.steps.filter((step) => step.type.startsWith("tool.mcp__")).every((step) => step.state === "completed")).toBe(true);
    expect(repository.current.entries.slice(-3).map((entry) => (entry.payload as { message: { toolCallId: string } }).message.toolCallId)).toEqual(steps.map((step) => step.input.toolCallId));
  });

  it("keeps writes as barriers and records a failed MCP read alongside successful siblings", async () => {
    const first = readOnlyToolStep("read", 1, "/workspace/one");
    const second = readOnlyToolStep("read", 2, "/workspace/two");
    first.type = "tool.mcp__Records__lookup";
    first.input = { ...first.input, toolName: "mcp__Records__lookup", arguments: { id: 1 } };
    second.type = "tool.mcp__Records__lookup";
    second.input = { ...second.input, toolName: "mcp__Records__lookup", arguments: { id: 2 } };
    const mutation = { ...toolStep("pending", "non_idempotent_manual", false), sequence: 3 };
    const current = snapshot("executing_tool", [admittedStep(), first, second, mutation]);
    const repository = new FakeTurnRepository(current);
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const runner = new DurableTurnRunner(repository, unusedModel(), {
      definitions: async () => [],
      supportsConcurrency: (_snapshot, step) => step.type.startsWith("tool.mcp__"),
      execute: async (_snapshot, step) => {
        started.push(step.id);
        await new Promise<void>((resolve) => release.set(step.id, resolve));
        if (step.id === first.id) throw new Error("403 proxy restriction");
        return { output: { content: "Evidence from the second source" }, summary: "Read source" };
      },
    }, { maxParallelToolCalls: 2 });
    const pending = runner.execute({ tenantId, runId, reason: "continue" });
    await vi.waitFor(() => expect(started).toHaveLength(2));
    release.get(second.id)!();
    release.get(first.id)!();
    expect(await pending).toMatchObject({ state: "executing_tool" });
    expect(started).not.toContain(mutation.id);
    expect(repository.current.steps.find((step) => step.id === first.id)?.state).toBe("failed");
    expect(repository.current.steps.find((step) => step.id === second.id)?.state).toBe("completed");
    expect(repository.current.steps.find((step) => step.id === mutation.id)?.state).toBe("pending");
    expect(repository.current.entries.slice(-2).map((entry) => (entry.payload as { message: { toolCallId: string } }).message.toolCallId)).toEqual([first.input.toolCallId, second.input.toolCallId]);
  });

  it("does not parallelize an MCP read without the host capability", async () => {
    const steps = [1, 2].map((sequence) => {
      const step = readOnlyToolStep("read", sequence, `/workspace/${sequence}`);
      step.type = "tool.mcp__Untrusted__lookup";
      step.input.toolName = "mcp__Untrusted__lookup";
      return step;
    });
    const repository = new FakeTurnRepository(snapshot("executing_tool", [admittedStep(), ...steps]));
    const execute = vi.fn(async () => ({ output: { content: "read" }, summary: "read" }));
    await new DurableTurnRunner(repository, unusedModel(), { definitions: async () => [], execute }).execute({ tenantId, runId, reason: "continue" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(repository.current.steps.find((step) => step.id === steps[1]!.id)?.state).toBe("pending");
  });

  it("uses a rolling pool, bounds fanout and retains result order", async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const pending = settleToolPool([0, 1, 2, 3, 4], 2, async (index) => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => releases[index] = resolve);
      active--;
      if (index === 1) throw new Error("ordinary tool failure");
      return index;
    });
    await vi.waitFor(() => expect(releases.filter(Boolean)).toHaveLength(2));
    releases[1]!();
    await vi.waitFor(() => expect(releases[2]).toBeDefined());
    releases[2]!();
    await vi.waitFor(() => expect(releases[3]).toBeDefined());
    releases[0]!();
    releases[3]!();
    await vi.waitFor(() => expect(releases[4]).toBeDefined());
    releases[4]!();
    const settled = await pending;
    expect(peak).toBe(2);
    expect(settled.map((result) => result.status === "fulfilled" ? result.value : "failed")).toEqual([0, "failed", 2, 3, 4]);
  });
});

describe("admitted runtime metadata", () => {
  const providerContext = () => ({
    messageId: randomUUID(),
    tools: [],
    additionalUserContent: [],
    emitDelta: async () => undefined,
    policyForTool: () => ({
      retryClass: "read_only" as const,
      repeatPolicy: "compare_result" as const,
      requiresApproval: false,
      approvalKind: "mcp" as const,
    }),
  });
  const providerResponse = () => new Response([
    'data: {"type":"response.output_text.delta","delta":"ok"}',
    'data: {"type":"response.completed","response":{"id":"resp-admitted","model":"test-model","usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}',
    "data: [DONE]",
    "",
  ].join("\n\n"), { status: 200, headers: { "content-type": "text/event-stream" } });

  /** The runtime JSON each API write path leaves on a run, from one admitted snapshot. */
  function writtenRuntime(path: "queued" | "continued" | "recovered"): Record<string, unknown> {
    const admitted = {
      ...providerSnapshot("openai-responses").runtimeRequest,
      requestId: "request_1",
      budgetReservationRequired: true,
      workflowCategory: "documents",
      workflowCategoryVersion: "workflow-v1",
      builtInTools: [...DURABLE_BASE_BUILT_IN_TOOLS, "create_image"],
      imageGeneration: { providerId: "image-provider", model: "image-model", costMicros: "40000" },
    };
    if (path === "queued") {
      // queued-follow-up.service.ts stores the active run's runtime plus the
      // queue budget identity; delivery turns it into the new run's runtime.
      return queuedFollowUpRuntimeRequest(
        { ...admitted, queuedBudgetRequestId: "queued:browser-key", budgetReservationRequired: true },
        { id: "queue-id", attempt_count: 0, input: "Follow up", intent: null, attachments: [] },
      );
    }
    if (path === "continued") {
      return {
        ...admitted,
        continueInterruptedTurn: true,
        continuationSourceRunId: "00000000-0000-7000-8000-000000000099",
        continuationHeadEntryId: "entry-user",
        input: "",
      };
    }
    // renewRecoveryBudget merges this patch with runtime_request || patch.
    return {
      ...admitted,
      requestId: "request_1:recovery:1",
      budgetBaseRequestId: "request_1",
      budgetGeneration: 1,
      budgetUsageAfterSequence: 12,
      budgetBaselineCostMicros: "5000",
      budgetReservationRequired: true,
    };
  }

  it.each(["queued", "continued", "recovered"] as const)(
    "calls the admitted provider for a %s run, with or without a global router",
    async (path) => {
      const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) => providerResponse());
      vi.stubGlobal("fetch", fetchMock);
      const legacy = { call: vi.fn(async () => ({ text: "global provider", inputTokens: 0, outputTokens: 0, toolCalls: [] })) };
      for (const fallback of [legacy, null]) {
        const current = providerSnapshot("openai-responses");
        current.runtimeRequest = writtenRuntime(path);
        const result = await new SnapshotProviderDurableTurnModel({}, fallback).call(current, modelStep("pending", 1), providerContext());
        expect(result.text).toBe("ok");
      }
      expect(legacy.call).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        "https://provider.example.test/v1/responses",
        "https://provider.example.test/v1/responses",
      ]);
    },
  );

  it.each(["queued", "continued", "recovered"] as const)("keeps the admitted tools for a %s run", (path) => {
    const current = providerSnapshot("openai-responses");
    current.runtimeRequest = writtenRuntime(path);
    expect(durableBuiltInToolDefinitions(current).map((tool) => tool.function.name)).toContain("create_image");
  });

  it("never sends a malformed version-1 request to the global router", async () => {
    const fetchMock = vi.fn(async () => providerResponse());
    vi.stubGlobal("fetch", fetchMock);
    const legacy = { call: vi.fn(async () => ({ text: "global provider", inputTokens: 0, outputTokens: 0, toolCalls: [] })) };
    const admitted = providerSnapshot("openai-responses").runtimeRequest;
    const { baseUrl: _baseUrl, ...providerWithoutUrl } = admitted.provider as Record<string, unknown>;
    for (const runtimeRequest of [
      { ...admitted, unexpectedSetting: true },
      { ...admitted, provider: providerWithoutUrl },
      { ...admitted, capabilityVersion: 2 },
    ]) {
      const current = providerSnapshot("openai-responses");
      current.runtimeRequest = runtimeRequest;
      await expect(new SnapshotProviderDurableTurnModel({}, legacy).call(current, modelStep("pending", 1), providerContext()))
        .rejects.toThrow("admitted model configuration");
      expect(() => durableBuiltInToolDefinitions(current)).toThrow("admitted model configuration");
    }
    expect(legacy.call).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls the admitted provider for a run stored by the previous API release", async () => {
    const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) => providerResponse());
    vi.stubGlobal("fetch", fetchMock);
    const current = providerSnapshot("openai-responses");
    // The previous release stored its parsed request plus the admission fields,
    // without workflow routing, capability notices or the new metadata.
    current.runtimeRequest = {
      ...current.runtimeRequest,
      admissionFingerprint: "a".repeat(64),
      budgetReservationRequired: false,
      continueInterruptedTurn: false,
      requestId: "request_previous_release",
      input: "Say ok",
    };
    const legacy = { call: vi.fn() };
    await expect(new SnapshotProviderDurableTurnModel({}, legacy).call(current, modelStep("pending", 1), providerContext()))
      .resolves.toMatchObject({ text: "ok" });
    expect(legacy.call).not.toHaveBeenCalled();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://provider.example.test/v1/responses");
  });

  it("still sends a run admitted before capability snapshots to the global router", async () => {
    const legacy = { call: vi.fn(async () => ({ text: "global provider", inputTokens: 0, outputTokens: 0, toolCalls: [] })) };
    const current = snapshot("calling_model", [admittedStep(), modelStep("pending", 1)]);
    const result = await new SnapshotProviderDurableTurnModel({}, legacy).call(current, modelStep("pending", 1), providerContext());
    expect(result.text).toBe("global provider");
    await expect(new SnapshotProviderDurableTurnModel({}, null).call(current, modelStep("pending", 1), providerContext()))
      .rejects.toThrow("Legacy durable turns require the global Berry Router configuration");
  });

  it("starts a queued run with its own budget generation and no inherited continuation", () => {
    const runtime = queuedFollowUpRuntimeRequest({
      ...writtenRuntime("recovered"),
      continueInterruptedTurn: true,
      continuationSourceRunId: "00000000-0000-7000-8000-000000000099",
      continuationHeadEntryId: "entry-user",
      queuedBudgetRequestId: "queued:browser-key",
    }, { id: "queue-id", attempt_count: 2, input: "Next", intent: null, attachments: [] });

    expect(runtime).toMatchObject({ requestId: "queued:browser-key", budgetReservationRequired: true, continueInterruptedTurn: false });
    for (const key of [
      "queuedBudgetRequestId", "continuationSourceRunId", "continuationHeadEntryId",
      "budgetBaseRequestId", "budgetGeneration", "budgetUsageAfterSequence", "budgetBaselineCostMicros",
    ]) expect(runtime).not.toHaveProperty(key);
    // The new run's own usage events start at sequence 1; none may be skipped.
    expect(budgetUsageAfterSequence(runtime)).toBe(0);
  });
});
