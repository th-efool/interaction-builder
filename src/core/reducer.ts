import { interactionEventSchema, type InteractionEvent, type InteractionMessage } from './contracts';
import { applyJsonPatch, type JsonPatch } from './patch';

export interface InteractionClientState<View = unknown> {
  workspaceId: string;
  revision: number;
  sequence: number;
  view: View;
  messages: InteractionMessage[];
  connection: 'connecting' | 'live' | 'reconnecting' | 'reset_required';
  pending: Record<string, 'pending' | 'failed'>;
}

export type InteractionClientEvent<View = unknown> =
  | { kind: 'snapshot'; workspaceId: string; revision: number; sequence: number; view: View; messages: InteractionMessage[] }
  | { kind: 'server'; event: unknown }
  | { kind: 'request_pending'; actionId: string }
  | { kind: 'request_failed'; actionId: string }
  | { kind: 'connection'; value: InteractionClientState['connection'] };

export function mergeMessages(
  existing: InteractionMessage[],
  incoming: InteractionMessage[]
): InteractionMessage[] {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;
  const incomingById = new Map(incoming.map(m => [m.id, m]));
  const merged: InteractionMessage[] = [];
  const seen = new Set<string>();
  for (const msg of existing) {
    merged.push(incomingById.get(msg.id) ?? msg);
    seen.add(msg.id);
  }
  for (const msg of incoming) {
    if (!seen.has(msg.id)) {
      merged.push(msg);
      seen.add(msg.id);
    }
  }
  merged.sort((a, b) => a.sequence - b.sequence);
  return merged;
}

export function reduceInteraction<View>(
  state: InteractionClientState<View>,
  input: InteractionClientEvent<View>
): InteractionClientState<View> {
  if (input.kind === 'snapshot') {
    if (input.workspaceId !== state.workspaceId) return state;
    return {
      ...state,
      revision: input.revision,
      sequence: input.sequence,
      view: input.view,
      messages: mergeMessages(state.messages, input.messages),
      connection: 'live',
    };
  }
  if (input.kind === 'request_pending') {
    return { ...state, pending: { ...state.pending, [input.actionId]: 'pending' } };
  }
  if (input.kind === 'request_failed') {
    const pending = { ...state.pending, [input.actionId]: 'failed' as const };
    return { ...state, pending };
  }
  if (input.kind === 'connection') {
    return { ...state, connection: input.value };
  }

  const parsed = interactionEventSchema.safeParse(input.event);
  if (!parsed.success || parsed.data.workspaceId !== state.workspaceId) return state;
  const event: InteractionEvent = parsed.data;
  if (event.sequence <= state.sequence) return state;
  if (event.sequence !== state.sequence + 1) {
    return { ...state, connection: 'reset_required' };
  }
  if (event.type === 'message.accepted' && (event.payload as { message?: InteractionMessage })?.message) {
    const msg = (event.payload as { message: InteractionMessage }).message;
    const messages = state.messages.some(m => m.id === msg.id)
      ? state.messages.map(m => (m.id === msg.id ? msg : m))
      : [...state.messages, msg];
    return { ...state, sequence: event.sequence, messages, connection: 'live' };
  }
  if (event.type === 'workspace.committed' && event.revision !== undefined) {
    // Replayed history (e.g. after a reload seeded with the current snapshot) must never roll the view back.
    if (event.revision <= state.revision) return { ...state, sequence: event.sequence, connection: 'live' };
    const payload = event.payload as { snapshot?: View; patch?: import('./patch').JsonPatch } | undefined;
    if (payload?.patch && state.view) {
      try {
        const nextView = applyJsonPatch(state.view, payload.patch);
        return { ...state, sequence: event.sequence, revision: event.revision, view: nextView, connection: 'live' };
      } catch {
        // Fall back to snapshot if patch application fails
      }
    }
    if (payload?.snapshot !== undefined) {
      return { ...state, sequence: event.sequence, revision: event.revision, view: payload.snapshot, connection: 'live' };
    }
    return { ...state, sequence: event.sequence, revision: event.revision, connection: 'live' };
  }
  return { ...state, sequence: event.sequence, connection: 'live' };
}
