// Derived from DS Bot ds-bot/src/client/sources.js, commit
// 5e9b7da8882da3b68d8a0624342708c2150a9156. Apache-2.0.
// Mentory uses the same observable-source contract for its independent UI.
export function createSource(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) {
      const resolved = typeof next === 'function' ? next(value) : next;
      if (resolved === value) return;
      value = resolved;
      for (const listener of [...listeners]) listener();
    },
  };
}
