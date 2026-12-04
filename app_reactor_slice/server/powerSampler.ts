import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** How often the background sampler reads the counters. */
export const POWER_INTERVAL_MS = 2000;
/**
 * Flat DC allowance for this machine, before the power supply.
 * Two 8 GB DDR3 modules are about 4 W, the spinning 1 TB disk about 6 W,
 * the X79-UD3 rev 1.0 and its extra controllers about 10 W, the processor
 * regulator about 11 W, and the single Noctua processor fan about 1 W.
 */
export const OTHER_WATTS = 32;
/** The allowance stored in the daily file before this hardware check. */
const PREVIOUS_OTHER_WATTS = 50;
/** Increment when OTHER_WATTS changes so the daily file is rescaled once. */
const OTHER_REVISION = 3;
/**
 * The supply delivers about 20% less than it draws, the middle of a 15–25% loss.
 * Applied to the processor, the graphics card, and the flat allowance.
 */
export const SUPPLY_FACTOR = 1.2;
/** Earlier builds stored the whole gap, supply included, as 85 W of "Other". */
const OLD_OTHER_WATTS = 85;
const OTHER_ID = "rest";
/** One hour of samples at the interval above. */
const HISTORY_CAP = Math.ceil((60 * 60 * 1000) / POWER_INTERVAL_MS);

export type PowerComponent = {
  id: string;
  label: string;
  watts: number | null;
  available: boolean;
  /** Why a component has no reading, or a short description when it does. */
  detail: string | null;
};

export type PowerSample = {
  t: number;
  watts: Record<string, number | null>;
  /** Mean busy share of the logical processors since the previous sample. */
  cpuPercent: number | null;
};

export type DailyComponent = {
  label: string;
  /** Energy accumulated for this local day, in watt-hours. */
  wh: number;
};

export type DailyRecord = {
  /** Local calendar day, YYYY-MM-DD. */
  date: string;
  components: Record<string, DailyComponent>;
};

export type ProcessorUsage = {
  id: string;
  label: string;
  /** Busy share since the previous sample. Null until a second reading exists. */
  percent: number | null;
};

export type MemoryUsage = {
  usedBytes: number;
  totalBytes: number;
  percent: number;
};

export type PowerSnapshot = {
  intervalMs: number;
  components: PowerComponent[];
  samples: PowerSample[];
  days: DailyRecord[];
  processors: ProcessorUsage[];
  memory: MemoryUsage | null;
};

type RaplPackage = {
  dir: string;
  maxUj: number;
  lastUj: number | null;
  lastMs: number | null;
};

type GpuReading = {
  name: string;
  watts: number | null;
};

type CpuTicks = {
  idle: number;
  total: number;
};

type SamplerState = {
  timer: ReturnType<typeof setInterval> | null;
  packages: RaplPackage[];
  cpuWatts: number | null;
  cpuDetail: string | null;
  gpus: GpuReading[];
  gpuDetail: string | null;
  cpuTicks: CpuTicks[] | null;
  processors: ProcessorUsage[];
  /** Mean busy share across logical processors for the latest interval. */
  cpuPercent: number | null;
  memory: MemoryUsage | null;
  history: PowerSample[];
  sampling: boolean;
  days: DailyRecord[];
  /** End time of the previous integrated sample. */
  lastIntegratedMs: number | null;
  lastDailyFlush: number;
  /** The daily file stores sensor watts. The supply factor is applied when reading. */
  supplySplit: boolean;
  /** Watts per hour the stored "Other" energy was integrated at. */
  otherBase: number | null;
  /** Bumps when that allowance changes, so stored energy is rescaled once. */
  otherRevision: number;
};

/** Ignore a gap longer than this so a restart is not counted as continuous draw. */
const MAX_GAP_MS = 15_000;
/** Rewrite the daily file at least this often while the current day is growing. */
const FLUSH_MS = 30_000;
const DAILY_FILE = path.resolve("save/power-daily.json");

const globalState = globalThis as typeof globalThis & {
  __rimagPowerSampler?: SamplerState;
};

function state(): SamplerState {
  if (!globalState.__rimagPowerSampler) {
    globalState.__rimagPowerSampler = {
      timer: null,
      packages: [],
      cpuWatts: null,
      cpuDetail: null,
      gpus: [],
      gpuDetail: null,
      cpuTicks: null,
      processors: [],
      cpuPercent: null,
      memory: null,
      history: [],
      sampling: false,
      days: [],
      lastIntegratedMs: null,
      lastDailyFlush: 0,
      supplySplit: false,
      otherBase: null,
      otherRevision: 0,
    };
    const loaded = loadDaily();
    globalState.__rimagPowerSampler.days = loaded.days;
    globalState.__rimagPowerSampler.supplySplit = loaded.supplySplit;
    globalState.__rimagPowerSampler.otherBase = loaded.otherWatts;
    globalState.__rimagPowerSampler.otherRevision = loaded.otherRevision;
  }
  const current = globalState.__rimagPowerSampler;
  if (!current.days) {
    const loaded = loadDaily();
    current.days = loaded.days;
    current.supplySplit = loaded.supplySplit;
    current.otherBase = loaded.otherWatts;
    current.otherRevision = loaded.otherRevision;
    current.lastIntegratedMs = null;
    current.lastDailyFlush = 0;
  }
  reconcileOther(current);
  return current;
}

function scaleRest(current: SamplerState, factor: number): void {
  if (factor === 1) return;
  for (const day of current.days) {
    const rest = day.components[OTHER_ID];
    if (rest) rest.wh *= factor;
  }
}

/** Bring stored "Other" energy onto the current flat allowance. Runs once per change. */
function reconcileOther(current: SamplerState): void {
  let changed = false;
  if (!current.supplySplit) {
    scaleRest(current, OTHER_WATTS / OLD_OTHER_WATTS);
    current.supplySplit = true;
    current.otherBase = OTHER_WATTS;
    current.otherRevision = OTHER_REVISION;
    changed = true;
  } else if ((current.otherRevision ?? 0) < OTHER_REVISION || current.otherBase !== OTHER_WATTS) {
    const from = current.otherBase ?? PREVIOUS_OTHER_WATTS;
    if (from > 0 && from !== OTHER_WATTS) scaleRest(current, OTHER_WATTS / from);
    current.otherBase = OTHER_WATTS;
    current.otherRevision = OTHER_REVISION;
    changed = true;
  }
  if (!changed) return;
  try {
    saveDaily(current.days);
    current.lastDailyFlush = Date.now();
  } catch {
    // The next sample writes the file. The flag stays set so this does not run twice.
  }
}

function atWall(watts: number | null): number | null {
  if (watts == null || !Number.isFinite(watts)) return watts;
  return watts * SUPPLY_FACTOR;
}

function localDate(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function roundWh(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function loadDaily(): { days: DailyRecord[]; supplySplit: boolean; otherWatts: number | null; otherRevision: number } {
  try {
    const parsed = JSON.parse(fs.readFileSync(DAILY_FILE, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { days?: unknown }).days)) {
      return { days: [], supplySplit: true, otherWatts: OTHER_WATTS, otherRevision: OTHER_REVISION };
    }
    const days: DailyRecord[] = [];
    for (const entry of (parsed as { days: unknown[] }).days) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { date?: unknown; components?: unknown };
      if (typeof record.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(record.date)) continue;
      const components: Record<string, DailyComponent> = {};
      if (record.components && typeof record.components === "object") {
        for (const [id, value] of Object.entries(record.components)) {
          if (!value || typeof value !== "object") continue;
          const item = value as { label?: unknown; wh?: unknown };
          const wh = Number(item.wh);
          if (!Number.isFinite(wh) || wh < 0) continue;
          components[id] = { label: typeof item.label === "string" ? item.label : id, wh };
        }
      }
      days.push({ date: record.date, components });
    }
    days.sort((a, b) => a.date.localeCompare(b.date));
    const storedOther = Number((parsed as { otherWatts?: unknown }).otherWatts);
    const storedRevision = Number((parsed as { otherRevision?: unknown }).otherRevision);
    return {
      days,
      supplySplit: (parsed as { supply?: unknown }).supply === "split",
      otherWatts: Number.isFinite(storedOther) && storedOther > 0 ? storedOther : null,
      otherRevision: Number.isFinite(storedRevision) && storedRevision > 0 ? storedRevision : 0,
    };
  } catch {
    return { days: [], supplySplit: true, otherWatts: OTHER_WATTS, otherRevision: OTHER_REVISION };
  }
}

function saveDaily(days: DailyRecord[]): void {
  const body = {
    supply: "split",
    otherWatts: OTHER_WATTS,
    otherRevision: OTHER_REVISION,
    days: days.map((day) => ({
      date: day.date,
      components: Object.fromEntries(
        Object.entries(day.components).map(([id, component]) => [
          id,
          { label: component.label, wh: roundWh(component.wh) },
        ]),
      ),
    })),
  };
  fs.mkdirSync(path.dirname(DAILY_FILE), { recursive: true });
  const tmp = `${DAILY_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
  fs.renameSync(tmp, DAILY_FILE);
}

function integrate(now: number, watts: Record<string, number | null>, labels: Record<string, string>): void {
  const current = state();
  const previous = current.lastIntegratedMs;
  current.lastIntegratedMs = now;
  if (previous == null) return;
  const dt = now - previous;
  if (dt <= 0 || dt > MAX_GAP_MS) return;
  const date = localDate(now);
  let day = current.days.find((item) => item.date === date);
  if (!day) {
    day = { date, components: {} };
    current.days.push(day);
    current.days.sort((a, b) => a.date.localeCompare(b.date));
  }
  const hours = dt / 3_600_000;
  let changed = false;
  for (const [id, value] of Object.entries(watts)) {
    if (value == null || !Number.isFinite(value) || value < 0) continue;
    const slot = day.components[id] ?? { label: labels[id] ?? id, wh: 0 };
    slot.label = labels[id] ?? slot.label;
    slot.wh += value * hours;
    day.components[id] = slot;
    changed = true;
  }
  if (!changed) return;
  const rolled = localDate(previous) !== date;
  if (rolled || current.lastDailyFlush === 0 || now - current.lastDailyFlush >= FLUSH_MS) {
    try {
      saveDaily(current.days);
      current.lastDailyFlush = now;
    } catch {
      // Keep the in-memory day. The next sample tries the file again.
    }
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

function discoverPackages(): RaplPackage[] {
  const root = "/sys/class/powercap";
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const found: RaplPackage[] = [];
  for (const entry of names) {
    // intel-rapl:0 is the package. intel-rapl:0:0 is the cores inside it.
    if (!/^intel-rapl:\d+$/.test(entry)) continue;
    const dir = path.join(root, entry);
    const domain = readText(path.join(dir, "name"));
    const maxUj = Number(readText(path.join(dir, "max_energy_range_uj")));
    if (!domain?.startsWith("package") || !Number.isFinite(maxUj) || maxUj <= 0) continue;
    found.push({ dir, maxUj, lastUj: null, lastMs: null });
  }
  return found;
}

function packageWatts(pkg: RaplPackage, now: number): number | null {
  const energy = Number(readText(path.join(pkg.dir, "energy_uj")));
  if (!Number.isFinite(energy)) return null;
  const previous = pkg.lastUj;
  const previousMs = pkg.lastMs;
  pkg.lastUj = energy;
  pkg.lastMs = now;
  if (previous == null || previousMs == null) return null;
  let delta = energy - previous;
  if (delta < 0) delta += pkg.maxUj;
  const seconds = (now - previousMs) / 1000;
  if (seconds < 0.2 || delta < 0) return null;
  const watts = delta / 1e6 / seconds;
  if (!Number.isFinite(watts) || watts < 0 || watts > 2000) return null;
  return watts;
}

function readCpuTicks(): CpuTicks[] | null {
  let text: string;
  try {
    text = fs.readFileSync("/proc/stat", "utf8");
  } catch {
    return null;
  }
  const ticks: CpuTicks[] = [];
  for (const line of text.split("\n")) {
    if (!/^cpu\d+\s/.test(line)) continue;
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    if (parts.length < 4 || parts.some((value) => !Number.isFinite(value))) continue;
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
    const total = parts.slice(0, 8).reduce((sum, value) => sum + (value || 0), 0);
    ticks.push({ idle, total });
  }
  return ticks.length ? ticks : null;
}

function readMemory(): MemoryUsage | null {
  let text: string;
  try {
    text = fs.readFileSync("/proc/meminfo", "utf8");
  } catch {
    return null;
  }
  const kib = (key: string) => {
    const match = text.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"));
    return match ? Number(match[1]) * 1024 : null;
  };
  const total = kib("MemTotal");
  const available = kib("MemAvailable");
  if (total == null || available == null || !(total > 0)) return null;
  const used = Math.max(0, total - available);
  return { usedBytes: used, totalBytes: total, percent: (100 * used) / total };
}

function roundPercent(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Busy share of each logical processor, plus memory in use, since the last sample. */
function readHostUsage(): void {
  const current = state();
  const ticks = readCpuTicks();
  const previous = current.cpuTicks ?? null;
  current.cpuTicks = ticks;
  current.memory = readMemory();
  if (!ticks) {
    current.processors = [];
    current.cpuPercent = null;
    return;
  }
  let busySpan = 0;
  let busyIdle = 0;
  current.processors = ticks.map((tick, index) => {
    const prior = previous?.[index];
    let percent: number | null = null;
    if (prior) {
      const span = tick.total - prior.total;
      const idle = tick.idle - prior.idle;
      if (span > 0) {
        percent = roundPercent(Math.min(100, Math.max(0, (100 * (span - idle)) / span)));
        busySpan += span;
        busyIdle += idle;
      }
    }
    return { id: `cpu-${index}`, label: `CPU ${index}`, percent };
  });
  current.cpuPercent =
    busySpan > 0 ? roundPercent(Math.min(100, Math.max(0, (100 * (busySpan - busyIdle)) / busySpan))) : null;
}

function readProcessor(now: number): void {
  const current = state();
  if (current.packages.length === 0) current.packages = discoverPackages();
  if (current.packages.length === 0) {
    current.cpuWatts = null;
    current.cpuDetail = "This machine has no processor energy counter.";
    return;
  }
  const parts: number[] = [];
  let denied = false;
  for (const pkg of current.packages) {
    const probe = readText(path.join(pkg.dir, "energy_uj"));
    if (probe == null) {
      denied = true;
      continue;
    }
    const watts = packageWatts(pkg, now);
    if (watts != null) parts.push(watts);
  }
  if (denied && parts.length === 0) {
    current.cpuWatts = null;
    current.cpuDetail =
      "The processor counter is reserved for the administrator, so this account cannot read it.";
    return;
  }
  if (parts.length === 0) {
    current.cpuWatts = null;
    current.cpuDetail = "Waiting for a second processor sample.";
    return;
  }
  current.cpuWatts = parts.reduce((sum, value) => sum + value, 0);
  current.cpuDetail = null;
}

function readGpus(): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=name,power.draw", "--format=csv,noheader,nounits"],
      { timeout: 4000 },
      (error, stdout) => {
        const current = state();
        if (error) {
          current.gpus = [];
          current.gpuDetail = "No graphics-card power reading.";
          resolve();
          return;
        }
        const rows: GpuReading[] = [];
        for (const line of stdout.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const comma = trimmed.lastIndexOf(",");
          if (comma < 0) continue;
          const name = trimmed.slice(0, comma).trim().replace(/^NVIDIA\s+/i, "");
          const raw = trimmed.slice(comma + 1).trim();
          const watts = Number(raw);
          rows.push({ name: name || "Graphics card", watts: Number.isFinite(watts) ? watts : null });
        }
        current.gpus = rows;
        current.gpuDetail = rows.length ? null : "No graphics card reported.";
        resolve();
      },
    );
  });
}

function backfillOther(current: SamplerState): void {
  const today = localDate(Date.now());
  const day = current.days.find((item) => item.date === today);
  if (!day || day.components[OTHER_ID]) return;
  const gpu = day.components["gpu-0"];
  const gpuWatts = current.gpus[0]?.watts;
  if (!gpu || gpuWatts == null || gpuWatts < 1) return;
  const hours = gpu.wh / gpuWatts;
  if (!(hours > 0) || hours > 18) return;
  day.components[OTHER_ID] = { label: "Other", wh: OTHER_WATTS * hours };
  try {
    saveDaily(current.days);
    current.lastDailyFlush = Date.now();
  } catch {
    // The next sample writes the file.
  }
}

function remember(now: number): void {
  const current = state();
  const watts: Record<string, number | null> = { cpu: current.cpuWatts, [OTHER_ID]: OTHER_WATTS };
  const labels: Record<string, string> = { cpu: "Processor", [OTHER_ID]: "Other" };
  current.gpus.forEach((gpu, index) => {
    watts[`gpu-${index}`] = gpu.watts;
    labels[`gpu-${index}`] = gpu.name || "Graphics card";
  });
  for (const sample of current.history) sample.watts[OTHER_ID] = OTHER_WATTS;
  backfillOther(current);
  current.history.push({ t: now, watts, cpuPercent: current.cpuPercent ?? null });
  if (current.history.length > HISTORY_CAP) {
    current.history.splice(0, current.history.length - HISTORY_CAP);
  }
  integrate(now, watts, labels);
}

async function sample(): Promise<void> {
  const current = state();
  if (current.sampling) return;
  current.sampling = true;
  const now = Date.now();
  try {
    readProcessor(now);
    readHostUsage();
    await readGpus();
    remember(now);
  } finally {
    current.sampling = false;
  }
}

export function startPowerSampler(): void {
  const current = state();
  if (current.timer) clearInterval(current.timer);
  void sample();
  current.timer = setInterval(() => {
    void sample();
  }, POWER_INTERVAL_MS);
  current.timer.unref?.();
}

export function powerSnapshot(): PowerSnapshot {
  const current = state();
  const components: PowerComponent[] = [
    {
      id: "cpu",
      label: "Processor",
      watts: atWall(current.cpuWatts),
      available: current.cpuWatts != null,
      detail: current.cpuDetail,
    },
  ];
  if (current.gpus.length === 0) {
    components.push({
      id: "gpu-0",
      label: "Graphics card",
      watts: null,
      available: false,
      detail: current.gpuDetail,
    });
  } else {
    current.gpus.forEach((gpu, index) => {
      components.push({
        id: `gpu-${index}`,
        label: gpu.name,
        watts: atWall(gpu.watts),
        available: gpu.watts != null,
        detail: gpu.watts == null ? "This card did not report a power draw." : null,
      });
    });
  }
  components.push({
    id: OTHER_ID,
    label: "Other",
    watts: atWall(OTHER_WATTS),
    available: true,
    detail: `Flat ${OTHER_WATTS} W for memory, disk, board, and fans, then ×${SUPPLY_FACTOR.toFixed(2)} for power-supply loss.`,
  });
  return {
    intervalMs: POWER_INTERVAL_MS,
    components,
    samples: current.history.map((sample) => ({
      t: sample.t,
      watts: Object.fromEntries(Object.entries(sample.watts).map(([id, watts]) => [id, atWall(watts)])),
      cpuPercent: sample.cpuPercent ?? null,
    })),
    days: current.days.map((day) => ({
      date: day.date,
      components: Object.fromEntries(
        Object.entries(day.components).map(([id, component]) => [
          id,
          { label: component.label, wh: roundWh(component.wh * SUPPLY_FACTOR) },
        ]),
      ),
    })),
    processors: current.processors ?? [],
    memory: current.memory
      ? {
          usedBytes: current.memory.usedBytes,
          totalBytes: current.memory.totalBytes,
          percent: roundPercent(current.memory.percent),
        }
      : null,
  };
}
