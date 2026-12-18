// Resource checks for renders on a shared machine. Host-wide numbers (os.freemem, /proc/stat)
// are misleading when the process runs in a cgroup with its own memory/CPU limits (a systemd unit,
// a container): a cgroup stalled on memory makes every core look idle. So we read the cgroup instead.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CG_ROOT = '/sys/fs/cgroup';

function readNum(file) {
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (s === 'max') return Infinity;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/** This process's cgroup v2 directory and all its ancestors, innermost first. */
export function cgroupChain() {
  let rel;
  try {
    const line = fs.readFileSync('/proc/self/cgroup', 'utf8').split('\n').find((l) => l.startsWith('0::'));
    rel = line?.slice(3).trim();
  } catch {}
  if (!rel) return [];
  const dirs = [];
  for (let d = path.join(CG_ROOT, rel); d.startsWith(CG_ROOT); d = path.dirname(d)) {
    dirs.push(d);
    if (d === CG_ROOT) break;
  }
  return dirs;
}

/** Bytes this process can still allocate before hitting the tightest MemoryHigh/MemoryMax above it. */
export function memoryHeadroom() {
  let headroom = Infinity;
  for (const d of cgroupChain()) {
    const current = readNum(path.join(d, 'memory.current'));
    if (current === undefined) continue;
    for (const f of ['memory.high', 'memory.max']) {
      const limit = readNum(path.join(d, f));
      if (limit !== undefined && limit !== Infinity) headroom = Math.min(headroom, limit - current);
    }
  }
  // Host bound too (MemAvailable, not MemFree): matters when no cgroup limit is set.
  let avail = os.freemem();
  try {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) avail = Number(m[1]) * 1024;
  } catch {}
  return Math.max(0, Math.min(headroom, avail));
}

function psiSomeAvg10(file) {
  try {
    const m = /^some avg10=([\d.]+)/m.exec(fs.readFileSync(file, 'utf8'));
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** Highest memory PSI `some avg10` (%) over our cgroup and its ancestors; falls back to system-wide. */
export function memoryPressure() {
  let worst;
  for (const d of cgroupChain()) {
    if (d === CG_ROOT) continue; // root has no memory.pressure; system-wide is below
    const v = psiSomeAvg10(path.join(d, 'memory.pressure'));
    if (v !== undefined) worst = Math.max(worst ?? 0, v);
  }
  return worst ?? psiSomeAvg10('/proc/pressure/memory') ?? 0;
}

/**
 * Wait until memory pressure is low and there is room for at least `needBytes`, or throw.
 * Returns the headroom in bytes at the time it succeeded.
 */
export async function waitForMemory({ needBytes, maxPressure, timeoutMs, onWait }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pressure = memoryPressure();
    const headroom = memoryHeadroom();
    if (pressure <= maxPressure && headroom >= needBytes) return headroom;
    if (Date.now() >= deadline) {
      const mb = (b) => `${Math.round(b / 1048576)}M`;
      throw new Error(
        `not rendering: machine is under memory pressure (PSI some avg10=${pressure.toFixed(1)}%, limit ${maxPressure}%; ` +
          `cgroup headroom ${mb(headroom)}, need ${mb(needBytes)}). Free memory (stop idle dev servers) and retry.`,
      );
    }
    onWait?.({ pressure, headroom });
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/** Disk-backed scratch root (not /tmp: on tmpfs, scratch files are shmem charged to our cgroup). */
export function scratchRoot() {
  if (process.env.TAKEONE_SCRATCH) return process.env.TAKEONE_SCRATCH;
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cache, 'takeone');
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Remove render dirs left behind by renders whose process is gone (killed, crashed, OOM). */
export function sweepStaleScratch(root) {
  let names = [];
  try {
    names = fs.readdirSync(root).filter((n) => n.startsWith('render-'));
  } catch {
    return;
  }
  for (const n of names) {
    const d = path.join(root, n);
    const pid = Number(readNum(path.join(d, 'owner.pid')));
    if (pid === process.pid || (pid && alive(pid))) continue;
    if (!pid) {
      // No pid file yet: only remove if clearly old (a render that died during setup).
      try {
        if (Date.now() - fs.statSync(d).mtimeMs < 3600_000) continue;
      } catch {}
    }
    fs.rmSync(d, { recursive: true, force: true });
  }
}

// ---- cleanup on SIGTERM/SIGINT: kill encoders and remove scratch even if the service is stopped ----

const active = new Set();
let hooked = false;

function onSignal(sig) {
  for (const c of active) {
    try {
      c();
    } catch {}
  }
  active.clear();
  process.removeListener('SIGTERM', onSignal);
  process.removeListener('SIGINT', onSignal);
  hooked = false;
  // Re-raise with default handling so the process still exits with the signal.
  process.kill(process.pid, sig);
}

/** Register a synchronous cleanup to run if the process is signalled. Returns an unregister fn. */
export function onTerminate(fn) {
  active.add(fn);
  if (!hooked) {
    hooked = true;
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }
  return () => {
    active.delete(fn);
    if (!active.size && hooked) {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
      hooked = false;
    }
  };
}
