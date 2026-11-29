// run_model (one submit, bounded wait, task_id past the window) and check_task (keyless poll).
import { z } from "zod";
import { isAccepted, type ModelDetail, type TaskStatus } from "@relaygpu/client";
import { defineTool, errorResult, jsonResult, type ToolContext, type ToolDef } from "../context.js";
import type { Store } from "../media.js";
import { MODE_SENTENCE, schemaProps } from "./catalog.js";
import {
  CHAT,
  INCOMPLETE_NOTE,
  RESPONSES,
  RESPONSES_ASYNC_NOTE,
  RESPONSES_PATH,
  STORE_NOTE,
  STREAM_NOTE,
  endpointRefusal,
  outputText,
  retiredError,
  statelessRefusal,
} from "./responses.js";
import { CHECK_WAIT_MAX_S, RUN_WAIT_MAX_S, asyncAnswer, doNotResubmit, failedError, stillRunning, waitOrCurrent, waitSecondsArg } from "./pending.js";

export const DO_NOT_RESUBMIT = doNotResubmit("check_task");
export const STILL_RUNNING = stillRunning("check_task");

/** True when the model's request schema has an `async` property: its route can answer a 202 + task_id. */
const takesAsync = (schema: unknown) => schemaProps(schema).includes("async");

/** Fields run_model owns: a copy inside `input` is dropped (store_output, model) or set (async), with a note. */
export const DROPPED_NOTE = (field: string) => `input.${field} was dropped: pass ${field} as run_model's own argument.`;
export const ASYNC_NOTE = "input.async was replaced by async: true: run_model submits every model that takes async as a task.";

/** The body run_model submits: `async: true` where the route takes it (D1), never a store_output/model copy. */
export function submitBody(input: Record<string, unknown>, asyncRoute: boolean): { body: Record<string, unknown>; notes: string[] } {
  const { store_output, model, ...body } = input;
  const notes: string[] = [];
  if (store_output !== undefined) notes.push(DROPPED_NOTE("store_output"));
  if (model !== undefined) notes.push(DROPPED_NOTE("model"));
  if (asyncRoute) {
    if (body.async !== undefined && body.async !== true) notes.push(ASYNC_NOTE);
    body.async = true;
  }
  return { body, notes };
}

/** run_model on the Responses route (the model serves it): one sync POST, refused locally first where Relay would refuse it. */
async function runResponses(ctx: ToolContext, model: string, detail: ModelDetail, input: Record<string, unknown>, storeOutput?: string) {
  if (detail.status === "retired") throw retiredError(model);
  const refusal = statelessRefusal(input);
  if (refusal) return errorResult(`${refusal} Nothing was sent.`);
  const { body, notes } = submitBody(input, false);
  if (body.stream !== undefined) {
    if (body.stream) notes.push(STREAM_NOTE);
    delete body.stream;
  }
  if (body.async !== undefined) {
    notes.push(RESPONSES_ASYNC_NOTE);
    delete body.async;
  }
  if (storeOutput && storeOutput !== "provider") notes.push(STORE_NOTE);
  const res = await ctx.client().request<Record<string, unknown>>("POST", RESPONSES_PATH, { ...body, model }, { signal: ctx.signal });
  if (res?.status === "incomplete") notes.push(INCOMPLETE_NOTE);
  return jsonResult({ status: "completed", endpoint: RESPONSES, output_text: outputText(res), output: res }, notes);
}

const inlineImagesArg = z
  .boolean()
  .optional()
  .describe("Also return images ≤ 1 MB as image content blocks (default false: links only).");

const run_model = defineTool({
  name: "run_model",
  title: "Run a Relay model",
  description:
    "Runs any Relay model by name (billed to your key). input follows get_model's request_schema (request_example " +
    "runs as is). Every model whose schema takes async (image, video, audio) is submitted as a task: it waits up to " +
    `${RUN_WAIT_MAX_S} s, past that it returns a task_id — do not resubmit, call check_task. Chat models answer inline. ` +
    "Result links expire 1 h after completion (by default) unless store_output names a media_storage SKU from get_pricing. " +
    "Pass an idempotency_key if you may retry the same submit. endpoint: responses runs a model whose get_model endpoints " +
    "lists responses on the OpenAI Responses API (input per get_model(model, endpoint: responses)); it is stateless " +
    "(send the whole conversation in input each turn; store: true, previous_response_id, conversation and background are " +
    "refused), direct mode only, function tools only, include takes only reasoning.encrypted_content, and it answers " +
    "inline with output_text beside the full response.",
  inputSchema: {
    model: z.string().describe("Exact model name from search_models / get_model, e.g. google/gemini-nano-banana-2.1."),
    input: z
      .record(z.unknown())
      .describe(
        "Request body per get_model's request_schema, without model, store_output or async (run_model sets them). " +
          `Pass media as *_url links (upload_file makes one). ${MODE_SENTENCE}`,
      ),
    store_output: z
      .string()
      .optional()
      .describe("Keep result media longer: a media_storage SKU from get_pricing (e.g. relay7d, adds its per-file fee), or provider (default, 1 h)."),
    wait_seconds: waitSecondsArg(RUN_WAIT_MAX_S, "returns the task_id at once"),
    idempotency_key: z
      .string()
      .optional()
      .describe(
        "Your key for this submit (task models; a chat answer is not replayed): a retry with the same key and the same input " +
          "replays the first task instead of starting (and billing) a new one; the same key with a changed input is refused " +
          "with 422 IDEMPOTENCY_KEY_REUSED.",
      ),
    inline_images: inlineImagesArg,
    endpoint: z
      .enum([CHAT, RESPONSES])
      .optional()
      .describe(
        "responses: run on the OpenAI Responses API (a model whose get_model endpoints lists it; refused otherwise, before any " +
          "call). Omit for the model's own route (chat_completions for chat models).",
      ),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  billed: true,
  async handler({ model, input, store_output, wait_seconds, idempotency_key, inline_images, endpoint }, ctx) {
    const deadline = Date.now() + wait_seconds * 1000;
    // Unknown → ModelNotFoundError here; retired → the SDK's ModelRetiredError from client.run. Both before any POST.
    const detail = await ctx.reader.models.get(model);
    const refusal = endpoint ? endpointRefusal(model, detail, endpoint) : null;
    if (refusal) return errorResult(`${refusal} Nothing was sent.`);
    if (endpoint === RESPONSES) return runResponses(ctx, model, detail, input, store_output);
    const forward = Boolean(store_output) && detail.store_output_supported === true;
    const sku = store_output && store_output !== "provider" ? store_output : undefined;
    const store: Store = !sku ? "none" : forward ? "applied" : "unsupported";
    const media = { store, sku, inlineImages: inline_images };
    const { body, notes } = submitBody(input, takesAsync(detail.request_schema));

    const client = ctx.client();
    const res = await client.run(model, body, {
      wait: false,
      storeOutput: forward ? store_output : undefined,
      idempotencyKey: idempotency_key,
      signal: ctx.signal,
    });
    if (!isAccepted(res)) return asyncAnswer(ctx, { status: "completed", id: {}, notes, output: { body: res, ...media } });

    const id = { task_id: res.task_id };
    const pending = (task?: TaskStatus) =>
      asyncAnswer(ctx, {
        status: task?.status ?? res.status ?? "queued",
        id,
        info: { poll_url: res.poll_url, elapsed_seconds: task?.elapsed_seconds, replayed: res.replayed },
        notes: [`${DO_NOT_RESUBMIT}.`, ...notes],
        next: "check_task",
      });
    const remaining = deadline - Date.now();
    if (remaining <= 0) return pending();
    const task = await waitOrCurrent(
      remaining,
      (ms) => client.tasks.wait(res.task_id, { timeoutMs: ms, signal: ctx.signal }),
      () => client.tasks.get(res.task_id, { signal: ctx.signal }),
    );
    if (task.status === "failed") throw failedError(res.task_id, task, "Task");
    if (task.status !== "completed") return pending(task);
    return asyncAnswer(ctx, { status: "completed", id, info: { replayed: res.replayed || undefined }, notes, output: { body: task.result ?? {}, ...media } });
  },
});

const check_task = defineTool({
  name: "check_task",
  title: "Check a Relay task",
  description:
    `Checks a task run_model returned (no key needed: the task_id is the capability). Waits up to ${CHECK_WAIT_MAX_S} s for it to ` +
    "finish; returns the result when completed, else its status: then call check_task again, never resubmit. " +
    "Task results are kept 1 h after they finish.",
  inputSchema: {
    task_id: z.string().describe("The task_id from run_model, e.g. direct:2f9c…"),
    wait_seconds: waitSecondsArg(CHECK_WAIT_MAX_S, "just reads the status"),
    inline_images: inlineImagesArg,
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  async handler({ task_id, wait_seconds, inline_images }, ctx) {
    const task = await waitOrCurrent(
      wait_seconds * 1000,
      (ms) => ctx.catalog.tasks.wait(task_id, { timeoutMs: ms, signal: ctx.signal }),
      () => ctx.catalog.tasks.get(task_id, { signal: ctx.signal }),
    );
    // tasks.wait throws this itself; a read without waiting gets the same error here.
    if (task.status === "failed") throw failedError(task_id, task, "Task");
    const id = { task_id };
    if (task.status === "completed") return asyncAnswer(ctx, { status: "completed", id, output: { body: task.result ?? {}, inlineImages: inline_images } });
    return asyncAnswer(ctx, { status: task.status, id, info: { elapsed_seconds: task.elapsed_seconds }, notes: [STILL_RUNNING], next: "check_task" });
  },
});

export const runTools: ToolDef[] = [run_model, check_task];
