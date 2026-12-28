/**
 * Requests while a connection is being set up, with a time limit and another try.
 *
 * After a network change the HTTP session still holds connections of the old network. A request
 * that takes one of them gets no answer and no error for almost two minutes, which used up the
 * whole time a connection may take. Ending the request drops that connection, and the next try
 * opens a new one.
 */

/** How long one try may take, and how many there are. */
export const SETUP_TRY_MS = 10_000;
export const SETUP_TRIES = 3;
/** The first try of a resumed `/sync`; the second one waits as long as the SDK lets it. */
export const RESUME_TRY_MS = 30_000;

const REPEATABLE_POST = /\/(?:filter|keys\/query)$/;

/** The time limit of each try, the last one last; null for a request that must go out only once. */
export function setupTries(method: string, url: string): Array<number | null> | null {
  const { pathname, searchParams } = new URL(url);
  if (pathname.endsWith('/sync')) return searchParams.has('since') ? [RESUME_TRY_MS, null] : null;
  const verb = method.toUpperCase();
  if (verb !== 'GET' && !(verb === 'POST' && REPEATABLE_POST.test(pathname))) return null;
  return Array.from({ length: SETUP_TRIES }, () => SETUP_TRY_MS);
}

/** `fetch`, with the limits of {@link setupTries} for as long as `settingUp` holds. */
export function setupFetch(
  fetch: typeof globalThis.fetch,
  settingUp: () => boolean,
  triesOf: typeof setupTries = setupTries,
): typeof globalThis.fetch {
  return async (input, init) => {
    const request = typeof input === 'object' && 'url' in input ? input : null;
    const url = request ? request.url : String(input);
    const tries = settingUp() ? triesOf(init?.method ?? request?.method ?? 'GET', url) : null;
    if (tries === null) return fetch(input, init);
    const outer = init?.signal ?? request?.signal ?? null;
    let failure: unknown;
    for (const limit of tries) {
      const attempt = new AbortController();
      const stop = () => attempt.abort(outer?.reason);
      if (outer?.aborted) stop();
      else outer?.addEventListener('abort', stop, { once: true });
      let late = false;
      const timer =
        limit === null
          ? null
          : setTimeout(() => {
              late = true;
              attempt.abort();
            }, limit);
      try {
        return await fetch(input, { ...init, signal: attempt.signal });
      } catch (err) {
        failure = err;
        // Only silence is worth another try; an error is an answer the caller knows how to take.
        if (!late || outer?.aborted) throw err;
      } finally {
        if (timer !== null) clearTimeout(timer);
        // The body is still being read under `attempt`, so a `/sync` keeps following its caller.
        if (late) outer?.removeEventListener('abort', stop);
      }
    }
    throw failure;
  };
}
