// 0.1.9: run_model / get_model on the OpenAI Responses API (endpoint: "responses"), recorded Relay answers.
import { describe, expect, it } from "vitest";
import { runTools } from "../../src/tools/run.js";
import { catalogTools } from "../../src/tools/catalog.js";
import { RESPONSES_PATH, RESPONSES_REQUEST_SCHEMA, outputText } from "../../src/tools/responses.js";
import { apiError, connect, mockFetch, posts, textOf, type Route } from "../helpers/harness.js";
import { QWEN, jsonOf, modelDetail, modelPath, notesOf } from "../fixtures/relay.js";

const SOL = "openai/gpt-6.1-sol";
const CHAT_ONLY = "Qwen/Qwen3.5-397B-A17B-FP8";
const CHAT_ROUTE = "/v2/openai/v1/chat/completions";
const TASK = "direct:0c1d2e3f-0000-4000-8000-000000000009";

const chatDetail = (name: string, endpoints: string[]) =>
  modelDetail(name, {
    tag: "text-to-text",
    sources: ["openai"],
    endpoints,
    store_output_supported: false,
    request_schema: { type: "object", required: ["model", "messages"], properties: { model: { type: "string" }, messages: { type: "array" } } },
    request_example: { model: name, messages: [{ role: "user", content: "Hello" }] },
    pricing: [{ mode: "direct", model: `openai.${name}`, billing_type: "per_token", per_1m_input_tokens: 1.25, per_1m_output_tokens: 10 }],
    endpoint: { path: CHAT_ROUTE, operation_id: "openai_chat_completions", streams: true },
  });

const solDetail: Route = { method: "GET", path: modelPath(SOL), reply: { json: chatDetail(SOL, ["chat_completions", "responses"]) } };
const chatOnlyDetail: Route = { method: "GET", path: modelPath(CHAT_ONLY), reply: { json: chatDetail(CHAT_ONLY, ["chat_completions"]) } };
const imageDetail: Route = { method: "GET", path: modelPath(QWEN), reply: { json: modelDetail(QWEN) } };

/** A Responses answer as Relay returns it (provider body + task_id + mode). */
const RECORDED = {
  id: "resp_0a1b2c",
  object: "response",
  created_at: 1764400000,
  model: SOL,
  status: "completed",
  output: [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAAABpZ0x1" + "A".repeat(400) },
    { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "TCP is reliable and ordered. ", annotations: [] }, { type: "output_text", text: "UDP is fast and connectionless.", annotations: [] }] },
  ],
  usage: { input_tokens: 14, output_tokens: 120, total_tokens: 134, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 96 } },
  task_id: TASK,
  mode: "direct",
};
const responsesRoute = (reply: Route["reply"] = { json: RECORDED }): Route => ({ method: "POST", path: RESPONSES_PATH, reply });

describe("get_model endpoint (0.1.9)", () => {
  it("lists endpoints and points at the Responses route when the model has it", async () => {
    const m = mockFetch([solDetail]);
    const s = await connect({ fetch: m.fetch, tools: catalogTools, credential: null });
    const r = await s.call("get_model", { model: SOL });
    expect(r.isError).toBeFalsy();
    const body = jsonOf(r);
    expect(body.endpoints).toEqual(["chat_completions", "responses"]);
    expect(body.endpoint.path).toBe(CHAT_ROUTE);
    expect(body.request_example).toEqual({ model: SOL, messages: [{ role: "user", content: "Hello" }] });
    expect(notesOf(r)).toContain("get_model(model, endpoint: responses)");
    await s.close();
  });

  it("endpoint: responses answers that route, its request schema and a runnable example", async () => {
    const m = mockFetch([solDetail]);
    const s = await connect({ fetch: m.fetch, tools: catalogTools, credential: null });
    const r = await s.call("get_model", { model: SOL, endpoint: "responses" });
    expect(r.isError).toBeFalsy();
    const body = jsonOf(r);
    expect(body.endpoint).toMatchObject({ method: "POST", path: RESPONSES_PATH, async_default: false });
    expect(body.request_schema).toEqual(RESPONSES_REQUEST_SCHEMA);
    for (const refused of ["previous_response_id", "conversation", "store", "background", "stream_options", "stream"]) {
      expect(body.request_schema.properties[refused]).toBeUndefined();
    }
    expect(body.request_example).toEqual({ model: SOL, input: "Explain TCP vs UDP in two sentences.", max_output_tokens: 1024 });
    expect(body.response_schema_url).toContain("OpenAIResponsesResponse");
    expect(body.pricing[0].billing_type).toBe("per_token");
    expect(notesOf(r)).toContain("run_model(model, input, endpoint: responses)");
    expect(notesOf(r)).toContain("Stateless");
    await s.close();
  });

  it("endpoint: responses on a chat-only model or an image model is refused, naming what it has", async () => {
    const m = mockFetch([chatOnlyDetail, imageDetail]);
    const s = await connect({ fetch: m.fetch, tools: catalogTools, credential: null });
    let r = await s.call("get_model", { model: CHAT_ONLY, endpoint: "responses" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(`${CHAT_ONLY} is not served on responses: its endpoints are chat_completions. Omit endpoint to use its route, ${CHAT_ROUTE}.`);
    r = await s.call("get_model", { model: QWEN, endpoint: "responses" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("is not a chat model");
    r = await s.call("get_model", { model: QWEN });
    expect(jsonOf(r).endpoints).toBeNull();
    await s.close();
  });
});

describe("run_model endpoint: responses (0.1.9)", () => {
  it("one POST to the Responses route with model in the body; output_text, usage and the full response come back", async () => {
    const m = mockFetch([solDetail, responsesRoute()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "Explain TCP vs UDP in two sentences.", max_output_tokens: 1024 } });
    expect(r.isError).toBeFalsy();
    expect(posts(m.calls)).toHaveLength(1);
    expect(posts(m.calls, CHAT_ROUTE)).toHaveLength(0);
    const post = posts(m.calls, RESPONSES_PATH)[0];
    expect(post.body).toEqual({ input: "Explain TCP vs UDP in two sentences.", max_output_tokens: 1024, model: SOL });
    expect(post.headers.get("x-api-key")).toBe("relay_sk_unit_test_key");
    const body = jsonOf(r);
    expect(body.status).toBe("completed");
    expect(body.endpoint).toBe("responses");
    expect(body.output_text).toBe("TCP is reliable and ordered. UDP is fast and connectionless.");
    expect(body.output.usage).toEqual(RECORDED.usage);
    // The reasoning item comes back byte for byte (an agent passes it back in input), never re-hosted as media.
    expect(body.output.output[0].encrypted_content).toBe(RECORDED.output[0].encrypted_content);
    expect(body.output.task_id).toBe(TASK);
    await s.close();
  });

  it("without endpoint a two-endpoint model still runs on chat completions", async () => {
    const m = mockFetch([solDetail, { method: "POST", path: CHAT_ROUTE, reply: { json: { id: "c1", choices: [{ message: { role: "assistant", content: "hi" } }] } } }]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, input: { messages: [{ role: "user", content: "hi" }] } });
    expect(r.isError).toBeFalsy();
    expect(posts(m.calls, CHAT_ROUTE)).toHaveLength(1);
    expect(posts(m.calls, RESPONSES_PATH)).toHaveLength(0);
    await s.close();
  });

  it("a model without the Responses route is refused before any POST", async () => {
    const m = mockFetch([chatOnlyDetail, imageDetail, responsesRoute()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    let r = await s.call("run_model", { model: CHAT_ONLY, endpoint: "responses", input: { input: "hi" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("is not served on responses: its endpoints are chat_completions");
    expect(textOf(r)).toContain("Nothing was sent.");
    r = await s.call("run_model", { model: QWEN, endpoint: "chat_completions", input: { prompt: "x" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("is not a chat model");
    expect(posts(m.calls)).toHaveLength(0);
    await s.close();
  });

  it("stateful fields and background are refused before any POST", async () => {
    const m = mockFetch([solDetail, responsesRoute()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    for (const extra of [{ previous_response_id: "resp_x" }, { conversation: "conv_1" }, { store: true }, { background: true }]) {
      const r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "hi", ...extra } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("Nothing was sent.");
    }
    expect(posts(m.calls)).toHaveLength(0);
    await s.close();
  });

  it("stream, async and store_output are dropped with notes; store: false is sent as is", async () => {
    const m = mockFetch([solDetail, responsesRoute()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, endpoint: "responses", store_output: "relay7d", input: { input: "hi", stream: true, async: true, store: false } });
    expect(r.isError).toBeFalsy();
    expect(posts(m.calls, RESPONSES_PATH)[0].body).toEqual({ input: "hi", store: false, model: SOL });
    const notes = notesOf(r);
    expect(notes).toContain("input.stream was dropped");
    expect(notes).toContain("input.async was dropped");
    expect(notes).toContain("store_output does not apply");
    await s.close();
  });

  it("a Relay 422 (an include value it does not offer) is a tool error with its code", async () => {
    const m = mockFetch([solDetail, responsesRoute(apiError(422, "VALIDATION_ERROR", "include: only reasoning.encrypted_content is offered"))]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "hi", include: ["file_search_call.results"] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("code: VALIDATION_ERROR");
    expect(posts(m.calls)).toHaveLength(1);
    await s.close();
  });

  it("an incomplete answer carries a note; a retired model is MODEL_RETIRED with zero POSTs", async () => {
    const m = mockFetch([
      solDetail,
      { method: "GET", path: modelPath("openai/gpt-old"), reply: { json: { ...chatDetail("openai/gpt-old", []), endpoints: null, status: "retired", available: false } } },
      responsesRoute({ json: { ...RECORDED, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }),
    ]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    let r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "hi", max_output_tokens: 16 } });
    expect(r.isError).toBeFalsy();
    expect(notesOf(r)).toContain("cut short");
    r = await s.call("run_model", { model: "openai/gpt-old", endpoint: "responses", input: { input: "hi" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("code: MODEL_RETIRED");
    expect(posts(m.calls)).toHaveLength(1);
    await s.close();
  });

  it("outputText joins output_text parts of message items only", () => {
    expect(outputText(RECORDED)).toBe("TCP is reliable and ordered. UDP is fast and connectionless.");
    expect(outputText({ output: [{ type: "function_call", name: "get_weather", arguments: "{}" }] })).toBeNull();
    expect(outputText(null)).toBeNull();
  });
});
