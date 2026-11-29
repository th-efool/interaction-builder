import { useCallback, useRef, useSyncExternalStore } from 'react';
import { useInteractionStore } from './provider';
import type { HistoryEntry, StoreState } from '../client/store';
import type { EntityRef } from '../core/contracts';

export function useInteractionState<View = unknown>(): StoreState<View> {
  const store = useInteractionStore<View>();
  return useSyncExternalStore(
    store.subscribe,
    store.getState,
    store.getState
  );
}

/**
 * Selective subscription hook to prevent unnecessary re-renders.
 * Re-renders only when the selected slice of domain state changes.
 */
export function useInteractionSelector<View = unknown, Selected = unknown>(
  selector: (view: View) => Selected,
  isEqual: (a: Selected, b: Selected) => boolean = Object.is
): Selected {
  const store = useInteractionStore<View>();
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{ initialized: boolean; value: Selected | undefined }>({
    initialized: false,
    value: undefined,
  });

  const getSnapshot = useCallback(() => {
    const nextValue = selectorRef.current(store.getState().view);
    if (
      cacheRef.current.initialized &&
      isEqualRef.current(cacheRef.current.value as Selected, nextValue)
    ) {
      return cacheRef.current.value as Selected;
    }
    cacheRef.current = { initialized: true, value: nextValue };
    return nextValue;
  }, [store]);

  return useSyncExternalStore(
    store.subscribe,
    getSnapshot,
    getSnapshot
  );
}

export function useWorkspaceView<View = unknown>(): View {
  const state = useInteractionState<View>();
  return state.view;
}

export function useWorkspaceMessages() {
  const state = useInteractionState();
  return state.messages;
}

export function useWorkspaceConnection() {
  const state = useInteractionState();
  return state.connection;
}

export function useWorkspacePending() {
  const state = useInteractionState();
  return state.pending;
}

export function useDispatchAction<Action = unknown>() {
  const store = useInteractionStore();
  return useCallback(
    (action: Action, entityVersions?: EntityRef[]) => {
      return store.dispatchAction(action, entityVersions);
    },
    [store]
  );
}

export function useSendMessage() {
  const store = useInteractionStore();
  return useCallback(
    async (text: string, entityRefs: Array<{ entity: EntityRef; label: string }> = []) => {
      const trimmed = text.trim();
      if (!trimmed && entityRefs.length === 0) {
        return { ok: false as const, error: { code: 'EMPTY_MESSAGE', message: 'EMPTY_MESSAGE' } };
      }
      const parts: unknown[] = [];
      if (trimmed) {
        parts.push({ type: 'text', text: trimmed });
      }
      for (const ref of entityRefs) {
        parts.push({ type: 'entity_ref', entity: ref.entity, label: ref.label });
      }
      return store.sendMessage(parts);
    },
    [store]
  );
}

export function useRunAssistant() {
  const store = useInteractionStore();
  return useCallback(() => {
    return store.runAssistant();
  }, [store]);
}

export interface InteractionHistoryState<View = unknown> {
  undo: () => boolean;
  redo: () => boolean;
  timeTravel: (revision: number) => boolean;
  resetTimeTravel: () => void;
  past: HistoryEntry<View>[];
  future: HistoryEntry<View>[];
  canUndo: boolean;
  canRedo: boolean;
  isTimeTraveling: boolean;
  activeRevision: number;
}

/**
 * Access time-travel history, undo/redo triggers, and revision navigation.
 */
export function useInteractionHistory<View = unknown>(): InteractionHistoryState<View> {
  const store = useInteractionStore<View>();
  const history = useSyncExternalStore(
    store.subscribe,
    store.getHistory,
    store.getHistory
  );
  return {
    ...history,
    undo: useCallback(() => store.undo(), [store]),
    redo: useCallback(() => store.redo(), [store]),
    timeTravel: useCallback((revision: number) => store.timeTravel(revision), [store]),
    resetTimeTravel: useCallback(() => store.resetTimeTravel(), [store]),
  };
}

/**
 * Check if the current browser tab is the active SSE Leader tab in cross-tab sync mode.
 */
export function useIsCrossTabLeader() {
  const store = useInteractionStore();
  const getLeader = useCallback(() => (store.isCrossTabLeader ? store.isCrossTabLeader() : true), [store]);
  return useSyncExternalStore(
    store.subscribe,
    getLeader,
    () => true
  );
}
