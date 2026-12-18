// Dev-only bridge: lets a coding agent call the app's own debug tools through chrome-devtools-mcp
// (start it with --categoryExperimentalThirdParty, then list_3p_developer_tools / execute_3p_developer_tool).
//
// Copy into the app, import it once from the entry point in development builds only, e.g.
//   if (import.meta.env.DEV) import('./devtools-bridge.js').then((m) => m.registerDevtoolsBridge({ store, flags, api }));
// and adapt the tools below. Never ship it to production: these tools read and change app state without the UI.
//
// The page answers the `devtoolstooldiscovery` event with its tool list. Tools live only in this page: after a
// navigation the app registers them again on load. Keep names and descriptions specific, the agent picks by them.

export function registerDevtoolsBridge({ store, flags, api } = {}) {
  const tools = [
    {
      name: 'get_app_state',
      description: 'Current signed-in user, route and a summary of the client store (what the UI is rendering from).',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Dot path into the store, e.g. "cart.items"' } } },
      execute: ({ path } = {}) => {
        const state = store?.getState?.() ?? {};
        const pick = path ? path.split('.').reduce((o, k) => o?.[k], state) : state;
        return { route: location.pathname + location.search, value: JSON.parse(JSON.stringify(pick ?? null)) };
      },
    },
    {
      name: 'set_feature_flag',
      description: 'Turn a client feature flag on or off for this tab, without a deploy or the flag service.',
      inputSchema: { type: 'object', properties: { flag: { type: 'string' }, enabled: { type: 'boolean' } }, required: ['flag', 'enabled'] },
      execute: ({ flag, enabled }) => {
        flags?.override?.(flag, enabled);
        return { flag, enabled };
      },
    },
    {
      name: 'seed_data',
      description: 'Create test records through the app API (e.g. a project with N items) so a screen has something to show.',
      inputSchema: { type: 'object', properties: { kind: { type: 'string' }, count: { type: 'number' } }, required: ['kind'] },
      execute: async ({ kind, count = 1 }) => api?.seed?.(kind, count) ?? { error: 'wire api.seed in registerDevtoolsBridge' },
    },
    {
      name: 'reset_onboarding',
      description: 'Clear "seen" markers (tours, tooltips, dismissed banners) so first-run UI shows again.',
      inputSchema: { type: 'object', properties: {} },
      execute: () => {
        const keys = Object.keys(localStorage).filter((k) => /onboard|tour|dismiss|seen/i.test(k));
        keys.forEach((k) => localStorage.removeItem(k));
        return { removed: keys };
      },
    },
  ];

  const onDiscovery = (event) => event.respondWith?.({ name: 'app-debug', description: 'Debug tools of this app (dev builds only)', tools });
  window.addEventListener('devtoolstooldiscovery', onDiscovery);
  return () => window.removeEventListener('devtoolstooldiscovery', onDiscovery);
}
