import { useSyncExternalStore } from 'react';
import type { AgentState, AgentStore } from '@cortx/client';

export function useStore(store: AgentStore): AgentState {
  return useSyncExternalStore(
    (callback) => store.onChange(callback),
    () => store.getState(),
  );
}
