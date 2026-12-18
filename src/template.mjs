// {{...}} templates shared by QA specs and demo plans: {{runId}}, {{qaPrefix}}, {{baseUrl}}, {{apiBaseUrl}}, {{port}},
// {{port+N}}, {{fixtures}}, {{vars.name.path}}. Only strings containing {{ are touched.

export function getPath(obj, p) {
  if (p == null || p === '' || p === '$') return obj;
  let cur = obj;
  for (const k of String(p).replace(/^\$\.?/, '').split('.')) {
    if (cur == null) return undefined;
    if (Array.isArray(cur) && /^-?\d+$/.test(k)) cur = cur.at(Number(k));
    else cur = cur[k];
  }
  return cur;
}

function lookup(expr, ctx) {
  const m = /^port\s*([+-])\s*(\d+)$/.exec(expr);
  if (m) return ctx.port == null ? undefined : ctx.port + (m[1] === '+' ? 1 : -1) * Number(m[2]);
  if (expr.startsWith('env.')) return ctx.allowEnv ? process.env[expr.slice(4)] : undefined;
  return getPath(ctx, expr);
}

/** Resolves {{runId}}, {{qaPrefix}}, {{baseUrl}}, {{apiBaseUrl}}, {{port}}, {{port+N}}, {{fixtures}}, {{vars.x.y}}. */
export function template(value, ctx) {
  if (typeof value === 'string') {
    const whole = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(value);
    const get = (k) => {
      const v = lookup(k, ctx);
      if (v === undefined) throw new Error(`unknown template {{${k}}}`);
      return v;
    };
    if (whole) return get(whole[1]);
    return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, k) => {
      const v = get(k);
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => template(v, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, template(v, ctx)]));
  return value;
}
