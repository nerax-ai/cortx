import { useEffect, useRef, useState } from 'react';

/** Local UI ownership only; command identity and durable state belong to Client. */
export function usePanelAction(controller?: object, scope?: string) {
  const generation = useRef(0);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    generation.current++;
    pending.current = false;
    setBusy(false);
    setError(null);
    return () => { generation.current++; };
  }, [controller, scope]);

  async function run(action: (current: () => boolean) => Promise<unknown>) {
    if (pending.current) return;
    const owner = generation.current;
    const current = () => owner === generation.current;
    pending.current = true;
    setBusy(true);
    setError(null);
    try { await action(current); }
    catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current()) { pending.current = false; setBusy(false); }
    }
  }
  return { busy, error, run };
}
