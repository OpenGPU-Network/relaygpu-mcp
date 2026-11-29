// The `endpoint` argument of get_model and run_model (a chat model's API format). Relay describes and refuses the
// endpoint itself (`GET /v2/models/{model}?endpoint=`).
import { z } from "zod";
import type { ModelDetail } from "@relaygpu/client";

export const RESPONSES = "responses";

/** `endpoint` on get_model and run_model: one of the API formats a chat model's `endpoints` lists. */
export const endpointArg = (description: string) => z.enum(["chat_completions", RESPONSES]).optional().describe(description);

/** True when the detail lists the Responses route. */
export const servesResponses = (d: Pick<ModelDetail, "endpoints">) => Boolean(d.endpoints?.includes(RESPONSES));

export const INCOMPLETE_NOTE = "The answer was cut short (status incomplete): see output.incomplete_details; a larger max_output_tokens may help.";
