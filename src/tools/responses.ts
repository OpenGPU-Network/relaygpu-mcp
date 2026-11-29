// The OpenAI Responses API lane (`POST /v2/openai/v1/responses`): what get_model shows for `endpoint: "responses"` and
// what run_model sends there. Relay's model detail carries only the primary route's schema, so the Responses request
// schema lives here: the fields Relay offers on the route (public spec `OpenAIResponsesRequest`, 2026-11-29), the
// refused ones left out. Relay's lane is stateless and direct-mode only.
import { ModelRetiredError, type ModelDetail } from "@relaygpu/client";

export const RESPONSES = "responses";
export const CHAT = "chat_completions";
export const RESPONSES_PATH = "/v2/openai/v1/responses";
const SPEC = "https://relaygpu.com/v2/openapi-public.json#/components/schemas";

/** The route object get_model answers for the Responses lane (the shape of the detail's `endpoint`). */
export const RESPONSES_ENDPOINT = {
  method: "POST",
  path: RESPONSES_PATH,
  operation_id: "openai_responses",
  model_in_body: true,
  model_default: null,
  async_default: false,
  streams: true,
} as const;

const nullable = (schema: Record<string, unknown>, description: string) => ({ anyOf: [schema, { type: "null" }], description });
const obj = { type: "object", additionalProperties: true };

/** What to send on the Responses route (offered fields only; `model` is set by run_model). */
export const RESPONSES_REQUEST_SCHEMA = {
  type: "object",
  required: ["model", "input"],
  additionalProperties: false,
  properties: {
    model: { type: "string", description: "A model whose get_model endpoints lists responses." },
    input: {
      anyOf: [{ type: "string" }, { type: "array", items: obj }],
      description:
        "A string, or the whole conversation as a list of input items (messages, function_call and function_call_output " +
        "items, and reasoning items passed back from an earlier answer). Send the whole conversation each turn.",
    },
    instructions: nullable({ type: "string" }, "System instructions for this request."),
    tools: nullable(
      { type: "array", items: obj },
      'Function tools: [{"type": "function", "name": "...", "parameters": {...}}]. Only function tools are offered.',
    ),
    tool_choice: nullable({ anyOf: [{ type: "string" }, obj] }, 'auto, none, required, or {"type": "function", "name": "..."}.'),
    parallel_tool_calls: nullable({ type: "boolean" }, "Allow several tool calls in one answer."),
    reasoning: nullable(
      {
        type: "object",
        additionalProperties: false,
        properties: {
          effort: { type: "string", description: "Reasoning effort (e.g. none, low, medium, high, xhigh); each model takes its own subset." },
          summary: { type: "string", description: "Reasoning summary: auto, concise or detailed." },
        },
      },
      "Reasoning controls.",
    ),
    include: nullable(
      { type: "array", items: { type: "string", enum: ["reasoning.encrypted_content"] } },
      "Only reasoning.encrypted_content: pass the returned reasoning items back in input to keep the model's reasoning across turns.",
    ),
    max_output_tokens: nullable({ type: "integer", minimum: 1 }, "Maximum tokens to generate, reasoning included; at most the model's output limit."),
    temperature: nullable({ type: "number", minimum: 0, maximum: 2 }, "Sampling temperature, where the model takes it."),
    top_p: nullable({ type: "number", minimum: 0, maximum: 1 }, "Nucleus sampling, where the model takes it."),
    metadata: nullable({ type: "object", additionalProperties: { type: "string" } }, "Up to 16 key-value pairs, echoed on the response."),
    text: nullable(obj, 'Text output options, e.g. {"format": {"type": "json_schema", ...}}.'),
    truncation: nullable({ type: "string", enum: ["auto", "disabled"] }, "Context truncation strategy."),
    prompt_cache_key: nullable({ type: "string" }, "A stable key for requests that share a long prefix, so the provider can reuse its prompt cache."),
    safety_identifier: nullable({ type: "string" }, "A stable, non-identifying id for your end user (a hash, never an email)."),
    mode: nullable({ type: "string", enum: ["auto", "direct"] }, "auto (default) or direct: the Responses API runs in direct mode only."),
  },
} as const;

export const RESPONSES_RESPONSE_SCHEMA_URL = `${SPEC}/OpenAIResponsesResponse`;

export const responsesExample = (model: string) => ({ model, input: "Explain TCP vs UDP in two sentences.", max_output_tokens: 1024 });

/** True when the model's detail lists the Responses route. */
export const servesResponses = (d: Pick<ModelDetail, "endpoints">) => Boolean(d.endpoints?.includes(RESPONSES));

/** The refusal of an `endpoint` the model does not serve, or null. */
export function endpointRefusal(model: string, d: ModelDetail, endpoint: string): string | null {
  if (d.status === "retired") return null; // the retired error says more
  const listed = d.endpoints ?? [];
  if (listed.includes(endpoint as (typeof listed)[number])) return null;
  const route = d.endpoint?.path ? ` Omit endpoint to use its route, ${d.endpoint.path}.` : "";
  return listed.length
    ? `${model} is not served on ${endpoint}: its endpoints are ${listed.join(", ")}.${route}`
    : `${model} is not a chat model and has no ${endpoint} endpoint.${route}`;
}

/** Thrown for a retired model before any request, as the client's run does. */
export const retiredError = (model: string) =>
  new ModelRetiredError({ message: `Model '${model}' is retired and no longer served`, status: 403, code: "MODEL_RETIRED" });

/** Fields Relay's stateless lane refuses with 422, refused here first with the reason. */
export function statelessRefusal(input: Record<string, unknown>): string | null {
  const stored = ["previous_response_id", "conversation"].filter((k) => input[k] !== undefined && input[k] !== null);
  if (input.store === true) stored.unshift("store: true");
  if (stored.length) {
    return `${stored.join(", ")}: Relay's Responses API is stateless (it stores no response), so it cannot continue one. Send the whole conversation in input each turn.`;
  }
  if (input.background === true) return "background: true is not offered on Relay's Responses API (it answers inline).";
  return null;
}

export const STREAM_NOTE = "input.stream was dropped: run_model answers the whole response at once.";
export const RESPONSES_ASYNC_NOTE = "input.async was dropped: the Responses API answers inline and takes no async.";
export const STORE_NOTE = "store_output does not apply on the Responses API (text output); it was ignored.";
export const INCOMPLETE_NOTE = "The answer was cut short (status incomplete): see output.incomplete_details; a larger max_output_tokens may help.";

/** The text of a Responses answer: every `output_text` part of its `message` items, joined (the openai SDK's `output_text`). */
export function outputText(body: unknown): string | null {
  const items = (body as { output?: unknown } | null)?.output;
  if (!Array.isArray(items)) return null;
  const parts: string[] = [];
  for (const item of items as { type?: string; content?: unknown }[]) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    for (const c of item.content as { type?: string; text?: unknown }[]) if (c?.type === "output_text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.length ? parts.join("") : null;
}
