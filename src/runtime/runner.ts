import type { InteractionRepository, InteractionWorkspaceRecord } from './repository';
import type { DomainDefinition } from './handlers';
import { computePayloadHash } from './repository';
import type { InteractionTelemetryPort } from './telemetry';

export interface InteractionModelMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface InteractionModelTurnInput {
  systemPrompt: string;
  messages: InteractionModelMessage[];
  tools: Record<string, any>;
  maxSteps?: number;
}

export interface InteractionModelTurnOutput {
  text: string;
  stepsCount: number;
  hadToolError?: boolean;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface StructuredToolErrorResult {
  ok: false;
  success: false;
  isError: true;
  toolName: string;
  code: string;
  error: string;
  message: string;
}

const JOURNAL_ERROR_SYMBOL = Symbol.for('interaction-builder.journal-error');

function markJournalInfrastructureError(err: unknown): unknown {
  if (err && typeof err === 'object') {
    try {
      Object.defineProperty(err, JOURNAL_ERROR_SYMBOL, { value: true, enumerable: false });
    } catch {
      // Ignore frozen error objects
    }
  }
  return err;
}

export function isJournalInfrastructureError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as Record<symbol, unknown>)[JOURNAL_ERROR_SYMBOL] === true);
}

const FATAL_RUN_ERROR_CODES = new Set([
  'RUN_CANCELED',
  'RUN_ABORTED',
  'LEASE_LOST',
  'FENCE_EXPIRED',
  'DIVERGENT_REPLAY',
]);

export function isFatalRunError(err: unknown, signal?: AbortSignal, depth = 0): boolean {
  if (signal?.aborted) return true;
  if (isJournalInfrastructureError(err)) return true;
  if (!err || depth > 3) return false;

  const name = err instanceof Error ? err.name : typeof (err as { name?: unknown })?.name === 'string' ? (err as { name: string }).name : '';
  if (name === 'AbortError') return true;

  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  if (code && FATAL_RUN_ERROR_CODES.has(code)) return true;

  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (message && (FATAL_RUN_ERROR_CODES.has(message) || message.startsWith('DIVERGENT_REPLAY'))) {
    return true;
  }

  if (typeof err === 'object' && 'cause' in err) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause && cause !== err) {
      return isFatalRunError(cause, signal, depth + 1);
    }
  }
  return false;
}

export function isStructuredToolFailure(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as { ok?: unknown; success?: unknown; isError?: unknown };
  return record.ok === false || record.success === false || record.isError === true;
}

export interface ToolFailureDescription {
  code: string;
  reason: string;
  message: string;
}

export function describeToolFailure(err: unknown): ToolFailureDescription {
  const rawCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
      ? err
      : 'Tool execution failed';
  const isZod =
    err instanceof Error &&
    (err.name === 'ZodError' || Array.isArray((err as { issues?: unknown }).issues));
  const code =
    rawCode ||
    (isZod ? 'VALIDATION_ERROR' : /^[A-Z][A-Z0-9_]+$/.test(rawMessage) ? rawMessage : 'TOOL_EXECUTION_ERROR');
  const message = rawMessage || code;
  const reason = /^[A-Z][A-Z0-9_]+$/.test(message) ? `Action could not be completed (${code}).` : message;
  return { code, reason, message };
}

export function toStructuredToolError(toolName: string, err: unknown): StructuredToolErrorResult {
  const { code, reason, message } = describeToolFailure(err);

  return {
    ok: false,
    success: false,
    isError: true,
    toolName,
    code,
    error: message,
    message,
    reason,
  } as StructuredToolErrorResult & { reason: string };
}

export interface InteractionModelAdapter {
  executeTurn(input: InteractionModelTurnInput): Promise<InteractionModelTurnOutput>;
}

export interface ToolStepMeta {
  ordinal: number;
  requestId: string;
}

export interface AssistantRunOptions<State = unknown> {
  workspaceId: string;
  ownerId: string;
  repo: InteractionRepository;
  domain: DomainDefinition<State>;
  model: InteractionModelAdapter;
  createTools: (deps: {
    workspaceId: string;
    ownerId: string;
    repo: InteractionRepository;
    domain: DomainDefinition<State>;
    observedRevision: number;
    runFence?: { runId: string; leaseToken: string };
    onToolStep?: (
      toolName: string,
      inputPayload: unknown,
      actionFn: (meta?: ToolStepMeta) => Promise<unknown>
    ) => Promise<unknown>;
  }) => Record<string, any>;
  runId?: string;
  leaseToken?: string;
  observedRevision?: number;
  triggeringMessageId?: string | null;
  initialWorkspace?: InteractionWorkspaceRecord<State> | null;
  maxSteps?: number;
  systemPrompt?: string;
  signal?: AbortSignal;
  telemetry?: InteractionTelemetryPort;
}

export interface AssistantRunResult {
  success: boolean;
  assistantMessageId: string | null;
  text: string;
  stepsCount: number;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  runId?: string;
}

export async function runAssistantTurn<State>(
  opts: AssistantRunOptions<State>
): Promise<AssistantRunResult> {
  if (opts.signal?.aborted) throw new Error('RUN_ABORTED');
  const { workspaceId, ownerId, repo, domain, model, runId, leaseToken } = opts;
  const turnStartTime = Date.now();
  if (runId && opts.telemetry) {
    opts.telemetry.onTurnStart?.({
      workspaceId,
      runId,
      timestamp: turnStartTime,
    });
  }

  const ws = (opts.initialWorkspace && opts.initialWorkspace.id === workspaceId && opts.initialWorkspace.ownerId === ownerId)
    ? opts.initialWorkspace
    : await repo.loadWorkspace<State>({ workspaceId, ownerId });
  if (!ws) throw new Error('WORKSPACE_NOT_FOUND');
  if (ws.lifecycle !== 'active') throw new Error('WORKSPACE_NOT_ACTIVE');
  if (ws.domainId !== domain.id) throw new Error(`DOMAIN_MISMATCH: Workspace domain is "${ws.domainId}" but runner domain is "${domain.id}"`);
  const isDomainVersionSupported = domain.supportsVersion ? domain.supportsVersion(ws.domainVersion) : domain.version === ws.domainVersion;
  if (!isDomainVersionSupported) {
    throw new Error(`UNSUPPORTED_DOMAIN_VERSION: Workspace domain version ${ws.domainVersion} is not supported by runner for domain "${domain.id}" (supported: ${domain.version})`);
  }

  let observedRevision = opts.observedRevision ?? ws.revision;
  let triggeringMessageId: string | null = opts.triggeringMessageId ?? null;
  if (runId && (opts.triggeringMessageId === undefined || opts.observedRevision === undefined)) {
    const run = await repo.getRun({ runId, workspaceId });
    if (run) {
      if (run.status === 'canceled') throw new Error('RUN_CANCELED');
      observedRevision = run.observedRevision;
      triggeringMessageId = run.triggeringMessageId;
    }
  }

  let history: Awaited<ReturnType<InteractionRepository['listMessages']>>;
  if (triggeringMessageId) {
    let page = await repo.listMessages({ workspaceId, ownerId, limit: 100 });
    let trigger = page.find(message => message.id === triggeringMessageId);
    while (!trigger && page.length === 100) {
      page = await repo.listMessages({ workspaceId, ownerId, beforeSequence: page[0].sequence, limit: 100 });
      trigger = page.find(message => message.id === triggeringMessageId);
    }
    if (!trigger) throw new Error('TRIGGERING_MESSAGE_NOT_FOUND');
    const eligible = page.filter(m => m.sequence <= trigger.sequence);
    if (eligible.length >= Math.min(20, page.length)) {
      history = eligible.slice(-20);
    } else {
      history = await repo.listMessages({ workspaceId, ownerId, beforeSequence: trigger.sequence + 1, limit: 20 });
    }
  } else {
    history = await repo.listMessages({ workspaceId, ownerId, limit: 20 });
  }
  if (history.length === 0) {
    return { success: true, assistantMessageId: null, text: '', stepsCount: 0, runId };
  }

  // Format messages for the model adapter
  const modelMessages: InteractionModelMessage[] = [];
  for (const m of history) {
    let content = '';
    for (const part of m.parts as Array<{ type: string; text?: string; label?: string; entity?: { kind: string; id: string } }>) {
      if (part.type === 'text' && part.text) {
        content += (content ? '\n' : '') + part.text;
      } else if (part.type === 'entity_ref' && part.entity) {
        content += (content ? '\n' : '') + `[Selected entity: ${part.label ?? part.entity.id} (${part.entity.kind} id=${part.entity.id})]`;
      }
    }
    if (content.trim()) {
      if (m.role === 'user') {
        modelMessages.push({ role: 'user', content });
      } else if (m.role === 'assistant') {
        modelMessages.push({ role: 'assistant', content });
      }
    }
  }

  if (modelMessages.length === 0 || modelMessages[modelMessages.length - 1]?.role !== 'user') {
    return { success: true, assistantMessageId: null, text: '', stepsCount: 0, runId };
  }

  const defaultSystem = `You are an AI assistant collaborating with the user on this workspace.
Current workspace state:
${JSON.stringify(ws.snapshot, null, 2)}
Revision: ${observedRevision}

Instructions:
1. When the user asks for changes, call the provided tools to update the workspace.
2. Every tool call directly modifies the live workspace for the user.
3. Be concise and clear in your responses.`;

  const system = opts.systemPrompt ?? defaultSystem;

  // Load existing journal steps for replay recovery
  const journaledSteps = runId ? await repo.listSteps({ runId }) : [];
  let toolInvocationIndex = 0;
  let hadToolFailure = false;
  let completedToolCount = 0;
  const completedToolSummaries: string[] = [];

  const recordCompletedToolOutput = (out: unknown) => {
    completedToolCount += 1;
    if (out && typeof out === 'object' && typeof (out as { summary?: unknown }).summary === 'string') {
      const summary = (out as { summary: string }).summary.trim();
      if (summary) completedToolSummaries.push(summary);
    }
  };

  const onToolStep = async (
    toolName: string,
    inputPayload: unknown,
    actionFn: (meta?: ToolStepMeta) => Promise<unknown>
  ) => {
    if (opts.signal?.aborted) throw new Error('RUN_ABORTED');
    toolInvocationIndex += 1;
    const currentOrdinal = toolInvocationIndex;
    const inputHash = computePayloadHash(inputPayload);
    const requestId = runId ? `step:${runId}:${currentOrdinal}` : undefined;

    // Check if step was previously recorded in this run
    const existing = journaledSteps.find(s => s.ordinal === currentOrdinal && s.kind === 'tool_call');
    if (existing) {
      if (existing.toolName !== toolName) {
        throw new Error(
          `DIVERGENT_REPLAY: Expected tool ${existing.toolName} at ordinal ${currentOrdinal}, received ${toolName}`
        );
      }
      if (existing.inputHash && existing.inputHash !== inputHash) {
        throw new Error(
          `DIVERGENT_REPLAY: Input hash mismatch for tool ${toolName} at ordinal ${currentOrdinal}`
        );
      }
      if (existing.state === 'completed') {
        if (isStructuredToolFailure(existing.result)) {
          hadToolFailure = true;
        } else {
          recordCompletedToolOutput(existing.result);
        }
        return existing.result;
      }
    }

    if (runId && leaseToken && !existing) {
      try {
        await repo.recordStep({
          runId,
          leaseToken,
          ordinal: currentOrdinal,
          kind: 'tool_call',
          toolName,
          inputHash,
          inputPayload,
          state: 'started',
          effectKey: requestId,
        });
      } catch (journalErr) {
        throw markJournalInfrastructureError(journalErr);
      }
    }

    let res: unknown;
    try {
      res = await actionFn({ ordinal: currentOrdinal, requestId: requestId ?? '' });
    } catch (err: any) {
      if (isFatalRunError(err, opts.signal)) {
        if (runId && leaseToken) {
          try {
            await repo.recordStep({
              runId,
              leaseToken,
              ordinal: currentOrdinal,
              kind: 'tool_call',
              toolName,
              inputHash,
              inputPayload,
              state: 'failed',
              error: err.message ?? String(err),
              effectKey: requestId,
            });
          } catch {
            // Preserve original fatal error if lease/fence also expired
          }
        }
        throw err;
      }

      hadToolFailure = true;
      const structuredError = toStructuredToolError(toolName, err);
      if (runId && leaseToken) {
        try {
          await repo.recordStep({
            runId,
            leaseToken,
            ordinal: currentOrdinal,
            kind: 'tool_call',
            toolName,
            inputHash,
            inputPayload,
            state: 'failed',
            result: structuredError,
            error: structuredError.error,
            effectKey: requestId,
          });
        } catch (journalErr) {
          throw markJournalInfrastructureError(journalErr);
        }
      }
      throw err;
    }

    if (isStructuredToolFailure(res)) {
      hadToolFailure = true;
    } else {
      recordCompletedToolOutput(res);
    }

    if (runId && leaseToken) {
      try {
        await repo.recordStep({
          runId,
          leaseToken,
          ordinal: currentOrdinal,
          kind: 'tool_call',
          toolName,
          inputHash,
          inputPayload,
          state: 'completed',
          result: res,
          effectKey: requestId,
        });
      } catch (journalErr) {
        throw markJournalInfrastructureError(journalErr);
      }
    }
    return res;
  };

  const runFence = runId && leaseToken ? { runId, leaseToken } : undefined;

  const rawTools = opts.createTools({
    workspaceId,
    ownerId,
    repo,
    domain,
    observedRevision,
    runFence,
    onToolStep,
  });

  const tools: Record<string, any> = {};
  for (const [toolName, toolDef] of Object.entries(rawTools)) {
    if (toolDef && typeof toolDef.execute === 'function') {
      const origExecute = toolDef.execute;
      tools[toolName] = {
        ...toolDef,
        execute: async (...args: any[]) => {
          if (opts.signal?.aborted) throw new Error('RUN_ABORTED');
          const invocationsBefore = toolInvocationIndex;
          try {
            const out = await origExecute(...args);
            if (isStructuredToolFailure(out)) {
              hadToolFailure = true;
            } else if (toolInvocationIndex === invocationsBefore) {
              recordCompletedToolOutput(out);
            }
            return out;
          } catch (err) {
            if (isFatalRunError(err, opts.signal)) {
              throw err;
            }
            hadToolFailure = true;
            return toStructuredToolError(toolName, err);
          }
        },
      };
    } else {
      tools[toolName] = toolDef;
    }
  }

  if (runId && leaseToken) {
    await repo.recordStep({
      runId,
      leaseToken,
      ordinal: 0,
      kind: 'model_call',
      state: 'started',
    });
  }

  if (!model || typeof model.executeTurn !== 'function') {
    throw new Error(
      'MODEL_ADAPTER_REQUIRED: model must implement InteractionModelAdapter. Wrap LanguageModel using createAiSdkModelAdapter.'
    );
  }

  let result: InteractionModelTurnOutput;
  try {
    result = await model.executeTurn({
      systemPrompt: system,
      messages: modelMessages,
      tools,
      maxSteps: opts.maxSteps,
    });

    if (opts.signal?.aborted) throw new Error('RUN_ABORTED');

    if (runId && leaseToken) {
      await repo.recordStep({
        runId,
        leaseToken,
        ordinal: 0,
        kind: 'model_call',
        state: 'completed',
        result: { text: result.text, stepsCount: result.stepsCount, usage: result.usage },
      });
    }
  } catch (err: any) {
    if (runId && opts.telemetry) {
      opts.telemetry.onTurnEnd?.({
        workspaceId,
        runId,
        durationMs: Date.now() - turnStartTime,
        success: false,
        error: err,
      });
    }
    if (runId && leaseToken) {
      try {
        await repo.recordStep({
          runId,
          leaseToken,
          ordinal: 0,
          kind: 'model_call',
          state: 'failed',
          error: err.message ?? String(err),
        });
      } catch {
        // Preserve original fatal/provider error if lease was lost simultaneously
      }
    }
    throw err;
  }

  if (opts.signal?.aborted) throw new Error('RUN_ABORTED');
  if (runId && leaseToken) {
    const currentRun = await repo.getRun({ runId, workspaceId });
    if (currentRun?.status === 'canceled') throw new Error('RUN_CANCELED');
  }

  const anyToolFailed = hadToolFailure || Boolean(result.hadToolError);
  let responseText = result.text.trim();
  if (!responseText) {
    if (anyToolFailed) {
      responseText =
        completedToolCount > 0
          ? "I applied part of your request, but ran into an issue finishing the rest. Please try again or tell me what to adjust."
          : "I ran into an issue applying that change and couldn't finish. Please try again or tell me what you'd like to adjust.";
    } else if (completedToolCount > 0) {
      const summary = completedToolSummaries.join(' ').trim();
      responseText = summary ? `Done. ${summary}` : 'Done. Updated your workspace.';
    } else {
      responseText = "I couldn't put together a reply just now. Please try again or tell me how you'd like to proceed.";
    }
  }

  const assistantMessageId = crypto.randomUUID();
  await repo.appendMessage({
    workspaceId,
    ownerId,
    id: assistantMessageId,
    role: 'assistant',
    parts: [{ type: 'text', text: responseText }],
    runId: runId ?? null,
  });

  if (runId && opts.telemetry) {
    opts.telemetry.onTurnEnd?.({
      workspaceId,
      runId,
      durationMs: Date.now() - turnStartTime,
      success: true,
      stepsCount: result.stepsCount,
    });
  }

  return {
    success: true,
    assistantMessageId,
    text: responseText,
    stepsCount: result.stepsCount,
    usage: result.usage,
    runId,
  };
}
