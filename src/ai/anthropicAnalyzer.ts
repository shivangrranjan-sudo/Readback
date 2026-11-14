/**
 * IncidentAnalyzer backed by the Anthropic Messages API, using structured
 * outputs (the response is validated against analysisSchema by the SDK).
 *
 * Server-side refusal fallback is enabled ("default" routing), so if the
 * primary model declines, the API re-runs the request on a fallback model
 * within the same call. A final refusal, or output that fails schema
 * parsing, surfaces as AnalysisUnavailableError — never as a made-up answer.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { AnalysisUnavailableError, analysisSchema, SYSTEM_PROMPT, type AnalyzerResult, type IncidentAnalyzer } from "./analysis.ts";
import type { IncidentEvidence } from "./evidence.ts";

export const DEFAULT_AI_MODEL = "claude-opus-5-5";

export function createAnthropicAnalyzer(opts: { model?: string; client?: Anthropic } = {}): IncidentAnalyzer {
  // With no explicit client, the SDK resolves credentials from the environment
  // (ANTHROPIC_API_KEY, or an `ant auth login` profile).
  const client = opts.client ?? new Anthropic();
  const model = opts.model ?? DEFAULT_AI_MODEL;

  return {
    async analyze(evidence: IncidentEvidence): Promise<AnalyzerResult> {
      let response;
      try {
        response = await client.beta.messages.parse({
          model,
          max_tokens: 16000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config: { effort: "medium", format: betaZodOutputFormat(analysisSchema) },
          system: SYSTEM_PROMPT,
          messages: [
            {
              role: "user",
              content: `Analyse this incident. Evidence (JSON):\n\n${JSON.stringify(evidence, null, 2)}`,
            },
          ],
        });
      } catch (err) {
        // Most specific first: connection errors are a subclass of APIError.
        if (err instanceof Anthropic.AuthenticationError) throw new AnalysisUnavailableError("AI analysis is not authorised (check ANTHROPIC_API_KEY)");
        if (err instanceof Anthropic.RateLimitError) throw new AnalysisUnavailableError("AI provider rate limit reached; try again later");
        if (err instanceof Anthropic.APIConnectionError) throw new AnalysisUnavailableError("Could not reach the AI provider");
        if (err instanceof Anthropic.APIError) throw new AnalysisUnavailableError(`AI provider error (HTTP ${err.status})`);
        // Base SDK error: e.g. the structured output could not be parsed (truncated JSON).
        if (err instanceof Anthropic.AnthropicError) throw new AnalysisUnavailableError("The model did not return a complete, valid analysis");
        throw err;
      }

      if (response.stop_reason === "refusal") {
        throw new AnalysisUnavailableError("The model declined to analyse this incident");
      }
      if (response.stop_reason === "max_tokens" || !response.parsed_output) {
        throw new AnalysisUnavailableError("The model did not return a complete, valid analysis");
      }
      return {
        analysis: response.parsed_output,
        model: response.model,
        usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
      };
    },
  };
}
