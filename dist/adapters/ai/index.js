// src/adapters/ai/index.ts
import { generateText, streamText, stepCountIs } from "ai";

// src/runtime/runner.ts
var JOURNAL_ERROR_SYMBOL = /* @__PURE__ */ Symbol.for("interaction-builder.journal-error");
function isJournalInfrastructureError(err) {
  return Boolean(err && typeof err === "object" && err[JOURNAL_ERROR_SYMBOL] === true);
}
var FATAL_RUN_ERROR_CODES = /* @__PURE__ */ new Set([
  "RUN_CANCELED",
  "RUN_ABORTED",
  "LEASE_LOST",
  "FENCE_EXPIRED",
  "DIVERGENT_REPLAY"
]);
function isFatalRunError(err, signal, depth = 0) {
  if (signal?.aborted) return true;
  if (isJournalInfrastructureError(err)) return true;
  if (!err || depth > 3) return false;
  const name = err instanceof Error ? err.name : typeof err?.name === "string" ? err.name : "";
  if (name === "AbortError") return true;
  const code = typeof err?.code === "string" ? err.code : "";
  if (code && FATAL_RUN_ERROR_CODES.has(code)) return true;
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (message && (FATAL_RUN_ERROR_CODES.has(message) || message.startsWith("DIVERGENT_REPLAY"))) {
    return true;
  }
  if (typeof err === "object" && "cause" in err) {
    const cause = err.cause;
    if (cause && cause !== err) {
      return isFatalRunError(cause, signal, depth + 1);
    }
  }
  return false;
}
function isStructuredToolFailure(value) {
  if (!value || typeof value !== "object") return false;
  const record = value;
  return record.ok === false || record.success === false || record.isError === true;
}
function describeToolFailure(err) {
  const rawCode = typeof err?.code === "string" ? err.code : "";
  const rawMessage = err instanceof Error ? err.message : typeof err === "string" ? err : "Tool execution failed";
  const isZod = err instanceof Error && (err.name === "ZodError" || Array.isArray(err.issues));
  const code = rawCode || (isZod ? "VALIDATION_ERROR" : /^[A-Z][A-Z0-9_]+$/.test(rawMessage) ? rawMessage : "TOOL_EXECUTION_ERROR");
  const message = rawMessage || code;
  const reason = /^[A-Z][A-Z0-9_]+$/.test(message) ? `Action could not be completed (${code}).` : message;
  return { code, reason, message };
}
function toStructuredToolError(toolName, err) {
  const { code, reason, message } = describeToolFailure(err);
  return {
    ok: false,
    success: false,
    isError: true,
    toolName,
    code,
    error: message,
    message,
    reason
  };
}

// src/adapters/ai/index.ts
function createAiSdkModelAdapter(model, options) {
  return {
    async executeTurn(input) {
      const messages = input.messages.map((m) => ({
        role: m.role,
        content: m.content
      }));
      let fatalToolError = null;
      let hadToolError = false;
      const ac = new AbortController();
      const abortSignal = AbortSignal.any([
        ac.signal,
        ...options?.signal ? [options.signal] : [],
        ...options?.timeoutMs ? [AbortSignal.timeout(options.timeoutMs)] : []
      ]);
      const policy = { maxRetries: options?.maxRetries, maxOutputTokens: options?.maxOutputTokens };
      const wrappedTools = {};
      for (const [name, t] of Object.entries(input.tools)) {
        if (t && typeof t.execute === "function") {
          const origExecute = t.execute;
          wrappedTools[name] = {
            ...t,
            execute: async (args, context) => {
              options?.onToolCallStart?.(name, context?.toolCallId);
              try {
                const out = await origExecute(args, context);
                if (isStructuredToolFailure(out)) {
                  hadToolError = true;
                }
                options?.onToolCallEnd?.(name, context?.toolCallId);
                return out;
              } catch (err) {
                if (isFatalRunError(err, abortSignal)) {
                  fatalToolError = err;
                  ac.abort(err);
                  throw err;
                }
                hadToolError = true;
                options?.onToolCallEnd?.(name, context?.toolCallId);
                return toStructuredToolError(name, err);
              }
            }
          };
        } else {
          wrappedTools[name] = t;
        }
      }
      if (options?.streaming && options?.onChunk) {
        try {
          const streamResult = streamText({
            ...policy,
            model,
            system: input.systemPrompt,
            messages,
            tools: wrappedTools,
            abortSignal,
            stopWhen: stepCountIs(input.maxSteps ?? 5)
          });
          for await (const chunk of streamResult.textStream) {
            options.onChunk(chunk);
          }
          const fullText = await streamResult.text;
          const steps = await streamResult.steps;
          const streamUsage = await streamResult.usage;
          if (fatalToolError) throw fatalToolError;
          return {
            text: fullText,
            stepsCount: steps?.length ?? 1,
            ...hadToolError ? { hadToolError: true } : {},
            usage: streamUsage ? {
              promptTokens: streamUsage.promptTokens ?? streamUsage.inputTokens?.total,
              completionTokens: streamUsage.completionTokens ?? streamUsage.outputTokens?.total,
              totalTokens: streamUsage.totalTokens ?? ((streamUsage.inputTokens?.total ?? 0) + (streamUsage.outputTokens?.total ?? 0) || void 0)
            } : void 0
          };
        } catch (err) {
          if (fatalToolError) throw fatalToolError;
          throw err;
        }
      }
      let result;
      try {
        result = await generateText({
          ...policy,
          model,
          system: input.systemPrompt,
          messages,
          tools: wrappedTools,
          abortSignal,
          stopWhen: stepCountIs(input.maxSteps ?? 5)
        });
      } catch (err) {
        if (fatalToolError) throw fatalToolError;
        throw err;
      }
      if (fatalToolError) {
        throw fatalToolError;
      }
      const resUsage = result.usage;
      return {
        text: result.text,
        stepsCount: result.steps?.length ?? 1,
        ...hadToolError ? { hadToolError: true } : {},
        usage: resUsage ? {
          promptTokens: resUsage.promptTokens ?? resUsage.inputTokens?.total,
          completionTokens: resUsage.completionTokens ?? resUsage.outputTokens?.total,
          totalTokens: resUsage.totalTokens ?? ((resUsage.inputTokens?.total ?? 0) + (resUsage.outputTokens?.total ?? 0) || void 0)
        } : void 0
      };
    }
  };
}
export {
  createAiSdkModelAdapter
};
//# sourceMappingURL=index.js.map
