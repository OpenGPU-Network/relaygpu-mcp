// 0.1.9: get_model / run_model `endpoint` (the OpenAI Responses API), per Relay's `GET /v2/models/{model}?endpoint=`
// contract: the detail describes the asked endpoint, an unlisted one is refused by Relay. Recorded/mocked answers.
import { describe, expect, it } from "vitest";
import { runTools } from "../../src/tools/run.js";
import { catalogTools } from "../../src/tools/catalog.js";
import { apiError, connect, mockFetch, posts, textOf, type RecordedCall, type Route } from "../helpers/harness.js";
import { CHAT_ROUTE, QWEN, b64, chatModelDetail, jsonOf, modelDetail, modelPath, notesOf, pngBytes } from "../fixtures/relay.js";

const SOL = "openai/gpt-6.1-sol";
const CHAT_ONLY = "Qwen/Qwen3.5-397B-A17B-FP8";
const RESPONSES_ROUTE = "/v2/openai/v1/responses";
const TASK = "direct:0c1d2e3f-0000-4000-8000-000000000009";
const BOTH = ["chat_completions", "responses"];

/** The detail Relay answers for `?endpoint=responses`: every route-derived field is the Responses route's. */
const responsesDetail = (name: string) =>
  chatModelDetail(name, {
    endpoints: BOTH,
    endpoint: { path: RESPONSES_ROUTE, operation_id: "openai_responses" },
    request_schema: { type: "object", required: ["model", "input"], properties: { model: { type: "string" }, input: {}, max_output_tokens: { type: "integer" } } },
    request_example: { model: name, input: "Explain TCP vs UDP in two sentences.", max_output_tokens: 1024 },
    response_schema_url: "https://relay.test/v2/openapi-public.json#/components/schemas/OpenAIResponsesResponse",
    result_field: "output",
  });

const unlisted = (name: string) => apiError(422, "VALIDATION_ERROR", `${name} does not serve the responses endpoint; its endpoints: chat_completions`);

/** GET /v2/models/{name}[?endpoint=]: the asked endpoint's detail, or Relay's refusal when the model does not list it. */
const detailRoute = (name: string, endpoints: string[] | null): Route => ({
  method: "GET",
  path: modelPath(name),
  reply: (c: RecordedCall) => {
    const asked = c.query.get("endpoint");
    if (!asked) return { json: endpoints ? chatModelDetail(name, { endpoints }) : modelDetail(name) };
    if (!endpoints?.includes(asked)) return unlisted(name);
    return { json: asked === "responses" ? responsesDetail(name) : chatModelDetail(name, { endpoints }) };
  },
});
const solDetail = detailRoute(SOL, BOTH);
const queriesOf = (calls: RecordedCall[]) => calls.filter((c) => c.method === "GET").map((c) => c.query.get("endpoint"));

/** An encrypted reasoning item whose bytes sniff as a PNG: the media pass must still leave it alone. */
const ENCRYPTED = b64(pngBytes(600));
const ANSWER_TEXT = ["TCP is reliable and ordered. ", "UDP is fast and connectionless."];
/** A Responses answer as Relay returns it (provider body + task_id + mode). */
const RECORDED = {
  id: "resp_0a1b2c",
  object: "response",
  created_at: 1764400000,
  model: SOL,
  status: "completed",
  output: [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: ENCRYPTED },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
    { type: "message", id: "msg_1", role: "assistant", content: ANSWER_TEXT.map((text) => ({ type: "output_text", text, annotations: [] })) },
  ],
  usage: { input_tokens: 14, output_tokens: 120, total_tokens: 134, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 96 } },
  task_id: TASK,
  mode: "direct",
};
const responsesPost = (reply: Route["reply"] = { json: RECORDED }): Route => ({ method: "POST", path: RESPONSES_ROUTE, reply });

describe("get_model endpoint (0.1.9)", () => {
  it("without endpoint: the primary route, endpoints listed, a note pointing at the Responses route", async () => {
    const m = mockFetch([solDetail]);
    const s = await connect({ fetch: m.fetch, tools: catalogTools, credential: null });
    const r = await s.call("get_model", { model: SOL });
    expect(r.isError).toBeFalsy();
    const body = jsonOf(r);
    expect(body.endpoints).toEqual(BOTH);
    expect(body.endpoint.path).toBe(CHAT_ROUTE);
    expect(notesOf(r)).toContain("get_model(model, endpoint: responses)");
    expect(queriesOf(m.calls)).toEqual([null]);
    await s.close();
  });

  it("endpoint: responses is passed to Relay and the answer is the detail Relay returns for it", async () => {
    const m = mockFetch([solDetail]);
    const s = await connect({ fetch: m.fetch, tools: catalogTools, credential: null });
    const r = await s.call("get_model", { model: SOL, endpoint: "responses" });
    expect(r.isError).toBeFalsy();
    expect(queriesOf(m.calls)).toEqual(["responses"]);
    const body = jsonOf(r);
    const want = responsesDetail(SOL);
    expect(body.endpoint).toEqual(want.endpoint);
    expect(body.request_schema).toEqual(want.request_schema);
    expect(body.request_example).toEqual(want.request_example);
    expect(body.response_schema_url).toBe(want.response_schema_url);
    expect(notesOf(r)).toContain("run_model(model, input, endpoint: responses)");
    expect(notesOf(r)).not.toContain("Also served on");
    await s.close();
  });

  it("an endpoint the model does not list: Relay's refusal comes back as the tool error", async () => {
    const m = mockFetch([detailRoute(CHAT_ONLY, ["chat_completions"]), detailRoute(QWEN, null)]);
    const s = await connect({ fetch: m.fetch, tools: catalogTools, credential: null });
    let r = await s.call("get_model", { model: CHAT_ONLY, endpoint: "responses" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("code: VALIDATION_ERROR");
    expect(textOf(r)).toContain("does not serve the responses endpoint");
    r = await s.call("get_model", { model: QWEN });
    expect(jsonOf(r).endpoints).toBeNull();
    await s.close();
  });
});

describe("run_model endpoint: responses (0.1.9)", () => {
  it("one POST to the route the responses detail names; output is the response exactly as Relay returned it", async () => {
    const m = mockFetch([solDetail, responsesPost()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "Explain TCP vs UDP in two sentences.", max_output_tokens: 1024 } });
    expect(r.isError).toBeFalsy();
    expect(queriesOf(m.calls).every((q) => q === "responses")).toBe(true);
    expect(posts(m.calls)).toHaveLength(1);
    const post = posts(m.calls, RESPONSES_ROUTE)[0];
    expect(post.body).toEqual({ input: "Explain TCP vs UDP in two sentences.", max_output_tokens: 1024, model: SOL });
    expect(post.headers.get("x-api-key")).toBe("relay_sk_unit_test_key");
    const body = jsonOf(r);
    expect(body).toEqual({ status: "completed", endpoint: "responses", output: RECORDED });
    // The text appears once in the whole answer (no top-level copy), inside its message item.
    const all = textOf(r);
    for (const t of ANSWER_TEXT) expect(all.split(t).length - 1).toBe(1);
    expect(body.output_text).toBeUndefined();
    await s.close();
  });

  it("the output items re-send as is: the next turn's input carries them unchanged", async () => {
    const m = mockFetch([solDetail, responsesPost()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const first = jsonOf(await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "Weather in Paris?" } }));
    const history = [{ role: "user", content: "Weather in Paris?" }, ...first.output.output, { type: "function_call_output", call_id: "call_1", output: '{"temp_c":18}' }];
    await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: history } });
    const sent = posts(m.calls, RESPONSES_ROUTE)[1].body as { input: unknown[] };
    expect(sent.input.slice(1, 4)).toEqual(RECORDED.output);
    await s.close();
  });

  it("the encrypted reasoning item is byte-exact even when its bytes sniff as media: nothing re-hosted, no link", async () => {
    const m = mockFetch([solDetail, responsesPost()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "hi", include: ["reasoning.encrypted_content"] } });
    expect(jsonOf(r).output.output[0].encrypted_content).toBe(ENCRYPTED);
    expect(jsonOf(r).rehosted).toBeUndefined();
    expect(posts(m.calls, "/v2/files")).toHaveLength(0);
    expect(posts(m.calls)).toHaveLength(1);
    await s.close();
  });

  it("without endpoint a two-endpoint model still runs on chat completions, text not removed", async () => {
    const chat = { id: "c1", choices: [{ message: { role: "assistant", content: "hi there" } }] };
    const m = mockFetch([solDetail, { method: "POST", path: CHAT_ROUTE, reply: { json: chat } }]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, input: { messages: [{ role: "user", content: "hi" }] } });
    expect(r.isError).toBeFalsy();
    expect(queriesOf(m.calls).every((q) => q === null)).toBe(true);
    expect(posts(m.calls, CHAT_ROUTE)).toHaveLength(1);
    expect(posts(m.calls, RESPONSES_ROUTE)).toHaveLength(0);
    expect(jsonOf(r)).toEqual({ status: "completed", output: chat });
    await s.close();
  });

  it("an endpoint the model does not list: Relay refuses the lookup, zero POSTs", async () => {
    const m = mockFetch([detailRoute(CHAT_ONLY, ["chat_completions"]), responsesPost()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: CHAT_ONLY, endpoint: "responses", input: { input: "hi" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("code: VALIDATION_ERROR");
    expect(posts(m.calls)).toHaveLength(0);
    await s.close();
  });

  it("Relay's 422 for a stateful field is the tool error with its code (one POST, nothing billed)", async () => {
    const m = mockFetch([solDetail, responsesPost(apiError(422, "VALIDATION_ERROR", "previous_response_id is not offered: Relay stores no responses"))]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "hi", previous_response_id: "resp_x" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("code: VALIDATION_ERROR");
    expect(textOf(r)).toContain("previous_response_id");
    expect(posts(m.calls)).toHaveLength(1);
    await s.close();
  });

  it("input.stream is dropped with a note; an incomplete answer carries a note", async () => {
    const m = mockFetch([solDetail, responsesPost({ json: { ...RECORDED, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } })]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: SOL, endpoint: "responses", input: { input: "hi", stream: true, max_output_tokens: 16 } });
    expect(r.isError).toBeFalsy();
    expect(posts(m.calls, RESPONSES_ROUTE)[0].body).toEqual({ input: "hi", max_output_tokens: 16, model: SOL });
    expect(notesOf(r)).toContain("input.stream was dropped");
    expect(notesOf(r)).toContain("cut short");
    expect(jsonOf(r).output.incomplete_details).toEqual({ reason: "max_output_tokens" });
    await s.close();
  });

  it("a retired model is MODEL_RETIRED from the shared run path, zero POSTs", async () => {
    const OLD = "openai/gpt-old";
    const m = mockFetch([{ method: "GET", path: modelPath(OLD), reply: { json: chatModelDetail(OLD, { endpoints: null, status: "retired", available: false }) } }, responsesPost()]);
    const s = await connect({ fetch: m.fetch, tools: runTools });
    const r = await s.call("run_model", { model: OLD, endpoint: "responses", input: { input: "hi" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("code: MODEL_RETIRED");
    expect(posts(m.calls)).toHaveLength(0);
    await s.close();
  });
});
