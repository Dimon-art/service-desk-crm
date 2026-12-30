import { useEffect, useRef } from 'react';

export function usePolling(enabled: boolean, load: (signal: AbortSignal) => Promise<void>) {
  const latest = useRef(load);
  latest.current = load;
  const refresh = useRef(() => {});

  useEffect(() => {
    if (!enabled) return;
    let pending: AbortController | undefined;
    const run = () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = new AbortController();
      void latest.current(pending.signal).finally(() => { pending = undefined; });
    };
    refresh.current = run;
    const timer = window.setInterval(run, 10_000);
    document.addEventListener('visibilitychange', run);
    window.addEventListener('pageshow', run);
    run();
    return () => {
      refresh.current = () => {};
      pending?.abort();
      window.clearInterval(timer);
      window.removeEventListener('pageshow', run);
      document.removeEventListener('visibilitychange', run);
    };
  }, [enabled]);

  return () => refresh.current();
}
