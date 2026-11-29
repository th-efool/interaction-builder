import { describe, expect, it } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { MemoryInteractionRepository } from '../src/runtime/memory.repository';
import { computePayloadHash } from '../src/runtime/repository';
import { runAssistantTurn } from '../src/runtime/runner';
import { agendaDomain, sampleAgenda, type AgendaWorkspace } from '../src/testkit/agenda-domain';
import { createAgendaAiTools } from '../examples/agenda/agenda.tools';
import { createScriptedModelAdapter, createScriptedLanguageModel } from '../src/testkit/mock-model';
import { createAiSdkModelAdapter } from '../src/adapters/ai';

const WS = '7b91950e-561b-4fbc-bdf5-d4e51147a4f9';

describe('Generic Assistant Runner & Durable Replay', () => {
  it('binds a run to its triggering message even if a newer user message arrives', async () => {
    const repo = new MemoryInteractionRepository();
    await repo.createWorkspace({ id: WS, ownerId: 'user-1', domainId: 'agenda', domainVersion: 1, initialSnapshot: sampleAgenda });
    const first = await repo.appendMessage({ workspaceId: WS, ownerId: 'user-1', id: crypto.randomUUID(), role: 'user',
      parts: [{ type: 'text', text: 'First request' }] });
    await repo.appendMessage({ workspaceId: WS, ownerId: 'user-1', id: crypto.randomUUID(), role: 'user',
      parts: [{ type: 'text', text: 'Later request' }] });
    const leaseToken = crypto.randomUUID();
    await repo.claimRun({ workspaceId: WS, leaseOwner: 'worker', leaseToken, leaseDurationMs: 60_000 });
    let seen: string[] = [];
    await runAssistantTurn({ workspaceId: WS, ownerId: 'user-1', repo, domain: agendaDomain,
      model: { executeTurn: async ({ messages }) => { seen = messages.map(message => message.content); return { text: 'Done', stepsCount: 0 }; } },
      createTools: () => ({}), runId: first.run!.id, leaseToken,
    });
    expect(seen).toEqual(['First request']);
  });

  it('executes model tool calls against commitAction and appends assistant response', async () => {
    const repo = new MemoryInteractionRepository();
    await repo.createWorkspace({
      id: WS,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    await repo.appendMessage({
      workspaceId: WS,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Please rename meeting to Engineering Architecture Review' }],
    });

    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            toolName: 'set_meeting_title',
            input: { title: 'Engineering Architecture Review' },
          },
        ],
      },
      {
        text: 'I updated the meeting title.',
      },
    ]);

    const res = await runAssistantTurn({
      workspaceId: WS,
      ownerId: 'user-1',
      repo,
      domain: agendaDomain,
      model,
      createTools: (deps: any) => createAgendaAiTools(deps),
    });

    expect(res.assistantMessageId).toBeDefined();
    const ws = await repo.loadWorkspace<AgendaWorkspace>({ workspaceId: WS, ownerId: 'user-1' });
    expect(ws?.revision).toBe(1);
    expect(ws?.snapshot.meetingTitle).toBe('Engineering Architecture Review');
  });

  it('works with createAiSdkModelAdapter wrapping LanguageModel', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Rename to AI Sync' }],
    });

    const aiModel = createScriptedLanguageModel([
      {
        toolCalls: [
          {
            toolName: 'set_meeting_title',
            input: { title: 'AI Sync' },
          },
        ],
      },
      {
        text: 'Updated title to AI Sync.',
      },
    ]);

    const model = createAiSdkModelAdapter(aiModel);

    const res = await runAssistantTurn({
      workspaceId: wsId,
      ownerId: 'user-1',
      repo,
      domain: agendaDomain,
      model,
      createTools: (deps: any) => createAgendaAiTools(deps),
    });

    expect(res.text).toContain('AI Sync');
    const ws = await repo.loadWorkspace<AgendaWorkspace>({ workspaceId: wsId, ownerId: 'user-1' });
    expect(ws?.revision).toBe(1);
    expect(ws?.snapshot.meetingTitle).toBe('AI Sync');
  });

  it('recovers from interrupted run: replays completed step without re-committing mutation', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Update title and duration' }],
    });

    const run = await repo.scheduleRun({ workspaceId: wsId, ownerId: 'user-1' });
    const leaseToken = crypto.randomUUID();
    await repo.claimRun({
      workspaceId: wsId,
      leaseOwner: 'worker-1',
      leaseToken,
      leaseDurationMs: 60_000,
    });

    // Run 1: Worker/model crashes after step 1 tool commit completes
    let commitsCount = 0;
    const toolsWithTracking = (deps: any) => {
      const standardTools = createAgendaAiTools(deps);
      return {
        ...standardTools,
        set_meeting_title: {
          ...standardTools.set_meeting_title,
          execute: async (input: any) => {
            commitsCount += 1;
            return (standardTools.set_meeting_title as any).execute(input);
          },
        },
      };
    };

    const modelTurn1 = {
      executeTurn: async (input: any) => {
        await input.tools.set_meeting_title.execute({ title: 'First Interrupted Title' });
        throw new Error('CRASH_AFTER_STEP_1');
      },
    };

    await expect(
      runAssistantTurn({
        workspaceId: wsId,
        ownerId: 'user-1',
        repo,
        domain: agendaDomain,
        model: modelTurn1,
        createTools: toolsWithTracking,
        runId: run.id,
        leaseToken,
      })
    ).rejects.toThrow('CRASH_AFTER_STEP_1');

    // State at crash: revision was committed to 1
    const wsAfterCrash = await repo.loadWorkspace<AgendaWorkspace>({ workspaceId: wsId, ownerId: 'user-1' });
    expect(wsAfterCrash?.revision).toBe(1);
    expect(commitsCount).toBe(1);

    // Run 2: Worker restarts run with same runId and leaseToken
    // Model repeats the turn: step 1 (set_meeting_title) and then step 2 (edit_item)
    const modelRecovery = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            toolName: 'set_meeting_title',
            input: { title: 'First Interrupted Title' },
          },
        ],
      },
      {
        toolCalls: [
          {
            toolName: 'edit_item',
            input: { itemId: 'item-1', durationMinutes: 45 },
          },
        ],
      },
      {
        text: 'Recovery complete.',
      },
    ]);

    // Tracking commits on recovery
    let recoveryCommits = 0;
    const toolsOnRecovery = (deps: any) => {
      const standardTools = createAgendaAiTools(deps);
      return {
        ...standardTools,
        set_meeting_title: {
          ...standardTools.set_meeting_title,
          execute: async (input: any) => {
            recoveryCommits += 1;
            return (standardTools.set_meeting_title as any).execute(input);
          },
        },
        edit_item: {
          ...standardTools.edit_item,
          execute: async (input: any) => {
            recoveryCommits += 1;
            return (standardTools.edit_item as any).execute(input);
          },
        },
      };
    };

    const recoveryRes = await runAssistantTurn({
      workspaceId: wsId,
      ownerId: 'user-1',
      repo,
      domain: agendaDomain,
      model: modelRecovery,
      createTools: toolsOnRecovery,
      runId: run.id,
      leaseToken,
    });

    expect(recoveryRes.success).toBe(true);
    const finalWs = await repo.loadWorkspace<AgendaWorkspace>({ workspaceId: wsId, ownerId: 'user-1' });
    // Final revision should be 2 (step 1 was not re-committed, step 2 was committed)
    expect(finalWs?.revision).toBe(2);
    expect(finalWs?.snapshot.meetingTitle).toBe('First Interrupted Title');
    expect(finalWs?.snapshot.items.find(i => i.id === 'item-1')?.durationMinutes).toBe(45);
  });

  it('rejects divergent tool call on replay recovery', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Update agenda please' }],
    });

    const run = await repo.scheduleRun({ workspaceId: wsId, ownerId: 'user-1' });
    const leaseToken = crypto.randomUUID();
    await repo.claimRun({
      workspaceId: wsId,
      leaseOwner: 'worker-1',
      leaseToken,
      leaseDurationMs: 60_000,
    });

    // Manually seed step 1 as completed with a specific tool and input
    await repo.recordStep({
      runId: run.id,
      leaseToken,
      ordinal: 1,
      kind: 'tool_call',
      toolName: 'set_meeting_title',
      inputPayload: { title: 'Original Input' },
      inputHash: 'hash-original',
      state: 'completed',
      result: { success: true },
    });

    // Model tries to call a DIFFERENT tool at ordinal 1 during replay
    const divergentModel = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            toolName: 'edit_item', // Divergence!
            input: { itemId: 'item-1' },
          },
        ],
      },
    ]);

    await expect(
      runAssistantTurn({
        workspaceId: wsId,
        ownerId: 'user-1',
        repo,
        domain: agendaDomain,
        model: divergentModel,
        createTools: (deps: any) => createAgendaAiTools(deps),
        runId: run.id,
        leaseToken,
      })
    ).rejects.toThrow('DIVERGENT_REPLAY');
  });

  it('correctly replays steps where result was null without re-executing action', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Please update' }],
    });

    const run = await repo.scheduleRun({ workspaceId: wsId, ownerId: 'user-1' });
    const leaseToken = 'lease-null-test';
    await repo.claimRun({
      leaseOwner: 'worker-1',
      leaseToken,
      leaseDurationMs: 60_000,
    });

    // Seed step 1 as completed with null result
    const inputPayload = { title: 'Null Test Title' };
    await repo.recordStep({
      runId: run.id,
      leaseToken,
      ordinal: 1,
      kind: 'tool_call',
      toolName: 'set_meeting_title',
      inputPayload,
      inputHash: computePayloadHash(inputPayload),
      state: 'completed',
      result: null,
    });

    let toolExecuted = false;
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            toolName: 'set_meeting_title',
            input: { title: 'Null Test Title' },
          },
        ],
      },
      { text: 'Done' },
    ]);

    const res = await runAssistantTurn({
      workspaceId: wsId,
      ownerId: 'user-1',
      repo,
      domain: agendaDomain,
      model,
      createTools: (deps: any) => ({
        set_meeting_title: {
          description: 'Set title',
          parameters: {} as any,
          execute: async (input: any) => {
            return deps.onToolStep('set_meeting_title', input, async () => {
              toolExecuted = true;
              return { ok: true };
            });
          },
        },
      }),
      runId: run.id,
      leaseToken,
    });

    expect(res.success).toBe(true);
    // Tool must NOT have been re-executed because step 1 was completed (even with null result)
    expect(toolExecuted).toBe(false);
  });

  it('aborts turn when AbortSignal is triggered before or during tool execution', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Please abort me' }],
    });

    const controller = new AbortController();
    controller.abort(); // Pre-aborted

    const model = createScriptedModelAdapter([{ text: 'Never reached' }]);

    await expect(
      runAssistantTurn({
        workspaceId: wsId,
        ownerId: 'user-1',
        repo,
        domain: agendaDomain,
        model,
        createTools: () => ({}),
        signal: controller.signal,
      })
    ).rejects.toThrow('RUN_ABORTED');
  });

  it('sends the newest 20 messages ending at triggeringMessageId to the model (P0 history slice)', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    let triggerMessageId = '';
    for (let i = 1; i <= 25; i++) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      const id = crypto.randomUUID();
      await repo.appendMessage({
        workspaceId: wsId,
        ownerId: 'user-1',
        id,
        role,
        parts: [{ type: 'text', text: `Msg #${i}` }],
        scheduleRun: false,
      });
      if (i === 25) triggerMessageId = id;
    }

    // Message #26 arrives after triggeringMessageId and must be excluded
    await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Msg #26 after trigger' }],
      scheduleRun: false,
    });

    let seenMessages: string[] = [];
    const res = await runAssistantTurn({
      workspaceId: wsId,
      ownerId: 'user-1',
      repo,
      domain: agendaDomain,
      triggeringMessageId: triggerMessageId,
      model: {
        executeTurn: async ({ messages }) => {
          seenMessages = messages.map(m => m.content);
          return { text: 'Handled #25', stepsCount: 1 };
        },
      },
      createTools: () => ({}),
    });

    expect(res.success).toBe(true);
    expect(seenMessages).toHaveLength(20);
    expect(seenMessages[0]).toBe('Msg #6');
    expect(seenMessages[19]).toBe('Msg #25');
    expect(seenMessages).not.toContain('Msg #1');
    expect(seenMessages).not.toContain('Msg #26 after trigger');
  });

  it('returns non-fatal tool errors to the model as structured results without crashing the run', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });

    const appended = await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Edit missing item and update title' }],
    });
    const leaseToken = 'lease-resilient';
    await repo.claimRun({ workspaceId: wsId, leaseOwner: 'worker', leaseToken, leaseDurationMs: 60_000 });

    const { MockLanguageModelV4 } = await import('../src/testkit/mock-model');
    let step = 0;
    let capturedPromptOnStep2: unknown[] = [];
    const defaultUsage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    };

    const aiModel = new MockLanguageModelV4({
      doGenerate: async (opts: any) => {
        step += 1;
        if (step === 1) {
          return {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'tc-fail',
                toolName: 'failing_tool',
                input: JSON.stringify({ itemId: 'missing' }),
              },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: defaultUsage,
            warnings: [],
          };
        }
        capturedPromptOnStep2 = opts.prompt;
        return {
          content: [{ type: 'text', text: 'That item was not found; let me know which item to edit.' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: defaultUsage,
          warnings: [],
        };
      },
    });

    const res = await runAssistantTurn({
      workspaceId: wsId,
      ownerId: 'user-1',
      repo,
      domain: agendaDomain,
      model: createAiSdkModelAdapter(aiModel),
      runId: appended.run!.id,
      leaseToken,
      createTools: deps => ({
        failing_tool: tool({
          description: 'Fails with domain error',
          inputSchema: z.object({ itemId: z.string() }),
          execute: async (input: any) =>
            deps.onToolStep!('failing_tool', input, async () => {
              throw new Error('ITEM_NOT_FOUND');
            }),
        }),
      }),
    });

    expect(res.success).toBe(true);
    expect(res.text).toBe('That item was not found; let me know which item to edit.');
    expect(JSON.stringify(capturedPromptOnStep2)).toContain('ITEM_NOT_FOUND');

    const steps = await repo.listSteps({ runId: appended.run!.id });
    const toolStep = steps.find(s => s.kind === 'tool_call' && s.toolName === 'failing_tool');
    expect(toolStep?.state).toBe('failed');
    expect(toolStep?.result).toMatchObject({
      ok: false,
      success: false,
      isError: true,
      code: 'ITEM_NOT_FOUND',
    });
  });

  it('persists a plain-language fallback reply when a turn finishes with empty text after a tool failure', async () => {
    const repo = new MemoryInteractionRepository();
    const wsId = crypto.randomUUID();
    await repo.createWorkspace({
      id: wsId,
      ownerId: 'user-1',
      domainId: 'agenda',
      domainVersion: 1,
      initialSnapshot: sampleAgenda,
    });
    await repo.appendMessage({
      workspaceId: wsId,
      ownerId: 'user-1',
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Try updating pinned item' }],
    });

    const aiModel = createScriptedLanguageModel([
      {
        toolCalls: [{ toolName: 'broken_tool', input: {} }],
      },
    ]);

    const res = await runAssistantTurn({
      workspaceId: wsId,
      ownerId: 'user-1',
      repo,
      domain: agendaDomain,
      model: createAiSdkModelAdapter(aiModel),
      maxSteps: 1,
      createTools: deps => ({
        broken_tool: tool({
          description: 'Throws raw error code',
          inputSchema: z.object({}),
          execute: async () =>
            deps.onToolStep!('broken_tool', {}, async () => {
              throw new Error('STALE_ENTITY');
            }),
        }),
      }),
    });

    expect(res.success).toBe(true);
    expect(res.assistantMessageId).toBeTruthy();
    expect(res.text.length).toBeGreaterThan(10);
    expect(res.text).not.toContain('STALE_ENTITY');

    const messages = await repo.listMessages({ workspaceId: wsId, ownerId: 'user-1' });
    expect(messages).toHaveLength(2);
    expect(messages[1]?.role).toBe('assistant');
    expect((messages[1]?.parts[0] as { text: string }).text).toBe(res.text);
  });

  it('aborts immediately on fatal RUN_CANCELED and LEASE_LOST tool errors without persisting a fallback reply', async () => {
    for (const fatalCode of ['RUN_CANCELED', 'LEASE_LOST', 'FENCE_EXPIRED']) {
      const repo = new MemoryInteractionRepository();
      const wsId = crypto.randomUUID();
      await repo.createWorkspace({
        id: wsId,
        ownerId: 'user-1',
        domainId: 'agenda',
        domainVersion: 1,
        initialSnapshot: sampleAgenda,
      });
      await repo.appendMessage({
        workspaceId: wsId,
        ownerId: 'user-1',
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: 'Run fatal tool' }],
      });

      const aiModel = createScriptedLanguageModel([
        { toolCalls: [{ toolName: 'fatal_tool', input: {} }] },
        { text: 'Should never reach step 2' },
      ]);

      await expect(
        runAssistantTurn({
          workspaceId: wsId,
          ownerId: 'user-1',
          repo,
          domain: agendaDomain,
          model: createAiSdkModelAdapter(aiModel),
          createTools: () => ({
            fatal_tool: tool({
              description: 'Throws fatal error',
              inputSchema: z.object({}),
              execute: async () => {
                throw new Error(fatalCode);
              },
            }),
          }),
        })
      ).rejects.toThrow(fatalCode);

      const messages = await repo.listMessages({ workspaceId: wsId, ownerId: 'user-1' });
      expect(messages).toHaveLength(1);
    }
  });
});
