// The `endpoint` argument of get_model and run_model (a chat model's API format), and the Responses answer's one copy of
// its text. Relay describes and refuses the endpoint itself (`GET /v2/models/{model}?endpoint=`).
import { z } from "zod";
import type { ModelDetail } from "@relaygpu/client";

export const RESPONSES = "responses";

/** `endpoint` on get_model and run_model: one of the API formats a chat model's `endpoints` lists. */
export const endpointArg = (description: string) => z.enum(["chat_completions", RESPONSES]).optional().describe(description);

/** True when the detail lists the Responses route. */
export const servesResponses = (d: Pick<ModelDetail, "endpoints">) => Boolean(d.endpoints?.includes(RESPONSES));

type Part = { type?: string; text?: unknown };
type Item = { type?: string; content?: unknown };

/**
 * The Responses object with the text of its `output_text` parts removed (the answer carries it once, as `output_text`).
 * Every other item and field is the same value, untouched: reasoning, function_call, usage, status, incomplete_details.
 */
export function withoutOutputText(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.output)) return body;
  const output = (body.output as Item[]).map((item) => {
    if (item?.type !== "message" || !Array.isArray(item.content)) return item;
    const content = (item.content as Part[]).map((p) => {
      if (p?.type !== "output_text" || typeof p.text !== "string") return p;
      const { text: _text, ...rest } = p;
      return rest;
    });
    return { ...item, content };
  });
  return { ...body, output };
}

export const TEXT_NOTE =
  "The message text is in output_text, removed from output's message items. To pass a message item back in input, put " +
  "output_text back as the text of its output_text part; pass the other items (reasoning, function_call) back as they are.";
export const INCOMPLETE_NOTE = "The answer was cut short (status incomplete): see output.incomplete_details; a larger max_output_tokens may help.";
