import { useSyncExternalStore } from 'react';
import type { AgentState, AgentStore } from '@cortx-ai/client';

export function useStore(store: AgentStore): AgentState {
  return useSyncExternalStore(
    (callback) => store.onChange(callback),
    () => store.getState(),
  );
}
