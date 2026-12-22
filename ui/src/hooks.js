import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Load data once per `deps` change. Keeps the last good data while reloading so
 * the page does not flash empty after an action.
 */
export function useResource(load, deps) {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [tick, setTick] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    loader.current().then(
      (data) => { if (live) setState({ loading: false, data, error: null }); },
      (error) => { if (live) setState((s) => ({ loading: false, data: s.data, error })); },
    );
    return () => { live = false; };
  }, [...deps, tick]); // `load` is read through a ref; `deps` decide when it reruns
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const update = useCallback((fn) => setState((s) => ({ ...s, data: fn(s.data) })), []);
  return { ...state, reload, update };
}

const ACTIVE = new Set(['queued', 'running']);
export const jobActive = (job) => Boolean(job && ACTIVE.has(job.state));

/** Errors worth another poll: the gateway restarting, busy or slow. */
export const transientError = (error) => Boolean(error && (['network', 'busy', 'timeout'].includes(error.code) || /^http_5\d\d$/.test(error.code || '')));
const POLL_RETRIES = 5;

/**
 * Poll GET /jobs/<id> every `interval` ms while the job is queued or running.
 * Transient failures are retried with backoff; after that (or on any other
 * error) polling stops and `error` is set, so callers must not treat the last
 * seen job as still running.
 */
export function useJob(client, jobId, { interval = 1000, onDone } = {}) {
  const [state, setState] = useState({ job: null, error: null });
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    setState({ job: null, error: null });
    if (!jobId) return undefined;
    let live = true;
    let timer = null;
    let failures = 0;
    const tick = async () => {
      try {
        const res = await client.job(jobId);
        if (!live) return;
        failures = 0;
        setState({ job: res.job, error: null });
        if (jobActive(res.job)) timer = setTimeout(tick, interval);
        else if (done.current) done.current(res.job);
      } catch (error) {
        if (!live) return;
        if (transientError(error) && failures < POLL_RETRIES) {
          failures += 1;
          timer = setTimeout(tick, Math.min(interval * 2 ** failures, 8000));
          return;
        }
        setState((s) => ({ job: s.job, error }));
      }
    };
    tick();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [client, jobId, interval]);
  return state;
}

/** Re-render on hash changes. */
export function useLocation() {
  const read = () => ({ hash: window.location.hash, pathname: window.location.pathname });
  const [loc, setLoc] = useState(read);
  useEffect(() => {
    const onChange = () => setLoc(read());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return loc;
}
