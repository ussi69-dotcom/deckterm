// Who holds the cards: the driver's process rows turned into holders
// (design: docs/plans/2026-12-22-host-monitor-holders-design.md).
//
// Everything else about a process comes from what the operating system lets any
// account read: /proc and the control groups. A process may end between two
// reads, or be hidden: then that field is null, and nothing here throws.
//
// A command line can carry a key. So only the values of the flags listed below
// leave this file, with the model and the program's own name.

import { open } from "node:fs/promises";
import { join } from "node:path";
import type { HostHolder } from "./host-monitor-types";

/** One row of the driver's list: a process that holds memory on a card. */
export type CardProcess = {
  gpuIndex: number;
  pid: number;
  memoryUsedBytes: number | null;
  /** The process name as the driver gives it, or null. */
  name: string | null;
};

/** Where the operating system is read; tests give folders of their own. */
export type HolderSystem = {
  procRoot?: string;
  cgroupRoot?: string;
  passwdPath?: string;
  /** The account this server runs as. */
  ownUid?: number | null;
};

export type EngineStart = {
  engine: string;
  model: string | null;
  settings: HostHolder["settings"];
};

type Engine = {
  name: string;
  /**
   * Any of these is the engine; its arguments are the ones that follow.
   * program: the base name of the first word. module: an argument (python -m).
   * command: two words, also behind an interpreter.
   */
  startedAs: Array<{ program: string } | { module: string } | { command: [string, string] }>;
  /** Flags that name the model, all spellings. */
  model: string[];
  /** The model may also be the command's argument without a flag. */
  modelArgument?: true;
  /** The settings shown, in this order: every spelling, the first one gives the name. */
  flags: string[][];
};

const ENGINES: Engine[] = [
  {
    name: "vLLM",
    startedAs: [{ command: ["vllm", "serve"] }, { module: "vllm.entrypoints.openai.api_server" }],
    model: ["--model"],
    modelArgument: true,
    flags: [
      ["--served-model-name"],
      ["--tensor-parallel-size"],
      ["--pipeline-parallel-size"],
      ["--max-model-len"],
      ["--gpu-memory-utilization"],
      ["--dtype"],
      ["--quantization"],
      ["--max-num-seqs"],
      ["--kv-cache-dtype"],
      ["--port"],
    ],
  },
  {
    name: "SGLang",
    startedAs: [{ module: "sglang.launch_server" }],
    model: ["--model-path", "--model"],
    flags: [
      ["--tp", "--tp-size", "--tensor-parallel-size"],
      ["--context-length"],
      ["--mem-fraction-static"],
      ["--max-running-requests"],
      ["--quantization"],
      ["--dtype"],
      ["--port"],
    ],
  },
  {
    name: "llama.cpp",
    startedAs: [{ program: "llama-server" }],
    model: ["--model", "-m"],
    flags: [
      ["--ctx-size", "-c"],
      ["--n-gpu-layers", "-ngl", "--gpu-layers"],
      ["--parallel", "-np"],
      ["--batch-size", "-b"],
      ["--port"],
    ],
  },
  {
    name: "TGI",
    startedAs: [{ program: "text-generation-launcher" }],
    model: ["--model-id"],
    flags: [
      ["--num-shard"],
      ["--max-input-tokens"],
      ["--max-total-tokens"],
      ["--quantize"],
      ["--dtype"],
      ["--port"],
    ],
  },
  { name: "Ollama", startedAs: [{ program: "ollama" }], model: [], flags: [] },
  { name: "Triton", startedAs: [{ program: "tritonserver" }], model: [], flags: [] },
];

const MAX_VALUE_CHARS = 96;
const MAX_CONTAINER_PROCESSES = 64;
const MAX_ANCESTORS = 3;
const MAX_COMMAND_LINE_BYTES = 16 * 1024;
const READ_PART_BYTES = 16 * 1024;
/** For files whose length grows with the server: /proc/stat, the accounts, a group's processes. */
const MAX_FILE_BYTES = 1024 * 1024;
/** Clock ticks per second in /proc, the same on every Linux this runs on. */
const TICKS_PER_S = 100;

/** A value as it may be shown, or null: nothing empty, no control characters, not too long. */
function shown(value: string | null | undefined): string | null {
  if (!value || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) return null;
  return [...value].slice(0, MAX_VALUE_CHARS).join("");
}

/**
 * The program's name in the first word of a command line. A process can write
 * its whole title there as one word, so what follows a space is cut off first.
 */
function programName(word: string | null | undefined): string | null {
  return shown(word?.split(/\s/, 1)[0]?.split("/").at(-1));
}

/** The driver's own name for a process; "[Not Found]" and names cut at the front say nothing. */
function driverProgramName(name: string | null): string | null {
  return name === null || /^(\[|\.\.\.)/.test(name) ? null : programName(name);
}

/** A model that is a path or an address is shown by its last part only. */
function modelName(value: string | undefined): string | null {
  if (value === undefined) return null;
  const address = /^[a-z][a-z0-9+.-]*:\/\/[^/]*([^?#]*)/i.exec(value);
  const path = address ? address[1]! : value;
  if (!address && !/^(\/|\.\.?\/|~)/.test(path)) return shown(path);
  return shown(path.split("/").filter(Boolean).at(-1));
}

/** "-1" is a value, not a flag. */
const isFlag = (arg: string) => arg.startsWith("-") && !/^-\d/.test(arg);

/** The arguments of the engine, or null when the command line does not start it. */
function argumentsOf(engine: Engine, argv: string[]): string[] | null {
  for (const start of engine.startedAs) {
    let last = -1;
    if ("program" in start) {
      if (programName(argv[0]) === start.program) last = 0;
    } else if ("module" in start) {
      last = argv.indexOf(start.module);
    } else {
      const [program, command] = start.command;
      const at = argv.findIndex((arg, i) => programName(arg) === program && argv[i + 1] === command);
      if (at >= 0) last = at + 1;
    }
    if (last >= 0) return argv.slice(last + 1);
  }
  return null;
}

/** The engine a command line starts, with its model and the listed settings; null for any other program. */
export function engineOf(argv: string[]): EngineStart | null {
  for (const engine of ENGINES) {
    const args = argumentsOf(engine, argv);
    if (!args) continue;
    const known = [engine.model, ...engine.flags];
    // By the first spelling of each flag; given twice, the last one counts.
    const values = new Map<string, string>();
    let argument: string | undefined;
    // After a flag that is not listed, a bare word may be its value (a key,
    // even several): it is never taken for the model.
    let mayBeModel = engine.modelArgument === true;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!isFlag(arg)) {
        if (mayBeModel) argument ??= arg;
        continue;
      }
      const equals = arg.indexOf("=");
      const spelling = equals < 0 ? arg : arg.slice(0, equals);
      const flag = known.find((spellings) => spellings.includes(spelling))?.[0];
      mayBeModel = engine.modelArgument === true && (flag !== undefined || equals >= 0);
      if (flag === undefined) continue;
      if (equals >= 0) values.set(flag, arg.slice(equals + 1));
      else if (i + 1 < args.length && !isFlag(args[i + 1]!)) values.set(flag, args[++i]!);
    }
    return {
      engine: engine.name,
      model: modelName(argument ?? values.get(engine.model[0] ?? "")),
      settings: engine.flags.flatMap(([flag]) => {
        const value = shown(values.get(flag!));
        return value === null ? [] : [{ name: flag!.replace(/^-+/, ""), value }];
      }),
    };
  }
  return null;
}

const CONTAINER_SEGMENT =
  /^(?:(?:docker|libpod|cri-containerd|crio)-)?([0-9a-f]{64})(?:\.scope)?$/;

/**
 * The container in /proc/<pid>/cgroup: its id, and the folder of the process's
 * control group below the control groups' root. Null outside a container.
 */
export function containerIn(text: string): { id: string; folder: string } | null {
  const groups = text.split("\n").flatMap((line) => {
    const [, controllers, path] = /^\d+:([^:]*):(.*)$/.exec(line) ?? [];
    return path === undefined ? [] : [{ controllers: controllers!, path }];
  });
  // Version 2 has one line without a controller; version 1 has a folder for each.
  groups.sort((a, b) => Number(a.controllers !== "") - Number(b.controllers !== ""));
  for (const { controllers, path } of groups) {
    const id = path
      .split("/")
      .map((segment) => CONTAINER_SEGMENT.exec(segment)?.[1])
      .findLast((found) => found !== undefined);
    if (!id) continue;
    return { id, folder: controllers ? `/${controllers.replace(/^name=/, "")}${path}` : path };
  }
  return null;
}

/**
 * The start of a file, or null when it cannot be read. Never read in one go by
 * its size: the files of /proc say 0. Not the synchronous kind either: the
 * kernel can hold a read of a stuck process, and the server must go on.
 */
async function readStart(path: string, maxBytes: number): Promise<string | null> {
  try {
    const file = await open(path, "r");
    try {
      const parts: Buffer[] = [];
      for (let left = maxBytes; left > 0; ) {
        const part = Buffer.alloc(Math.min(left, READ_PART_BYTES));
        const { bytesRead } = await file.read(part, 0, part.length, null);
        if (bytesRead === 0) break;
        parts.push(part.subarray(0, bytesRead));
        left -= bytesRead;
      }
      return Buffer.concat(parts).toString("utf8");
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** A number that a pattern finds in a text, or null. */
function numberIn(text: string | null, pattern: RegExp): number | null {
  const found = text === null ? null : pattern.exec(text)?.[1];
  return found === undefined || found === null ? null : Number(found);
}

/** Reads one moment of the process table; every file at most once. */
function createProcessReader({ procRoot, cgroupRoot }: { procRoot: string; cgroupRoot: string }) {
  const once = new Map<string, Promise<string | null>>();
  const read = (path: string, maxBytes = MAX_FILE_BYTES) => {
    let text = once.get(path);
    if (!text) once.set(path, (text = readStart(path, maxBytes)));
    return text;
  };
  const ofProcess = (pid: number, name: string, maxBytes?: number) =>
    read(join(procRoot, String(pid), name), maxBytes);

  return {
    async container(pid: number) {
      return containerIn((await ofProcess(pid, "cgroup")) ?? "");
    },
    async groupPids(folder: string): Promise<number[]> {
      const text = (await read(join(cgroupRoot, folder, "cgroup.procs"))) ?? "";
      return text.split("\n").filter((line) => /^[1-9]\d*$/.test(line)).map(Number);
    },
    /** The command line's words; none when it cannot be read. */
    async argv(pid: number): Promise<string[]> {
      const text = await ofProcess(pid, "cmdline", MAX_COMMAND_LINE_BYTES);
      if (!text) return [];
      const words = text.split("\0");
      // Behind the last NUL is nothing, or an argument that the limit may have cut.
      const cut = Buffer.byteLength(text) >= MAX_COMMAND_LINE_BYTES;
      if (words.length > 1 && (words.at(-1) === "" || cut)) words.pop();
      return words;
    },
    async uid(pid: number) {
      return numberIn(await ofProcess(pid, "status"), /^Uid:\s+(\d+)/m);
    },
    async parent(pid: number) {
      return numberIn(await ofProcess(pid, "status"), /^PPid:\s+(\d+)/m);
    },
    /** Clock ticks from the boot to the start of the process. */
    async startTicks(pid: number): Promise<number | null> {
      const text = await ofProcess(pid, "stat");
      if (text === null) return null;
      // Field 22. The name in field 2 may hold spaces and parentheses, so the
      // counting begins behind the last one, at field 3.
      const field = text.slice(text.lastIndexOf(")") + 1).trim().split(/\s+/)[22 - 3];
      return field !== undefined && /^\d+$/.test(field) ? Number(field) : null;
    },
    async bootS() {
      return numberIn(await read(join(procRoot, "stat")), /^btime (\d+)$/m);
    },
  };
}

type ProcessReader = ReturnType<typeof createProcessReader>;

/** The engine of a process outside a container: its own command line, then its parents'. */
async function engineAbove(processes: ProcessReader, pid: number): Promise<EngineStart | null> {
  const uid = await processes.uid(pid);
  let at = pid;
  for (let up = 0; ; up++) {
    const engine = engineOf(await processes.argv(at));
    if (engine || up === MAX_ANCESTORS) return engine;
    const parent = await processes.parent(at);
    if (!parent || uid === null || (await processes.uid(parent)) !== uid) return null;
    at = parent;
  }
}

async function firstOf<T, R>(items: T[], read: (item: T) => Promise<R | null>): Promise<R | null> {
  for (const item of items) {
    const found = await read(item);
    if (found !== null) return found;
  }
  return null;
}

function cardsOf(rows: CardProcess[]): HostHolder["cards"] {
  const cards = new Map<number, HostHolder["cards"][number]>();
  for (const { gpuIndex, memoryUsedBytes } of rows) {
    const card = cards.get(gpuIndex) ?? { index: gpuIndex, memoryUsedBytes: null, processes: 0 };
    if (memoryUsedBytes !== null) card.memoryUsedBytes = (card.memoryUsedBytes ?? 0) + memoryUsedBytes;
    card.processes++;
    cards.set(gpuIndex, card);
  }
  return [...cards.values()].sort((a, b) => a.index - b.index);
}

/** The driver's rows as holders, sorted by their lowest card. Never throws. */
export async function holdersOf(
  rows: CardProcess[],
  {
    procRoot = "/proc",
    cgroupRoot = "/sys/fs/cgroup",
    passwdPath = "/etc/passwd",
    ownUid = process.getuid?.() ?? null,
  }: HolderSystem = {},
): Promise<HostHolder[]> {
  if (rows.length === 0) return [];
  const processes = createProcessReader({ procRoot, cgroupRoot });
  const bootS = await processes.bootS();
  const accounts = new Map<string, string>();
  for (const line of ((await readStart(passwdPath, MAX_FILE_BYTES)) ?? "").split("\n")) {
    const [name, , uid] = line.split(":");
    if (name && uid && !accounts.has(uid)) accounts.set(uid, name);
  }

  type Group = { container: { id: string; folder: string } | null; rows: CardProcess[] };
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const container = await processes.container(row.pid);
    const key = container ? container.id : String(row.pid);
    const group = groups.get(key) ?? { container, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }

  /** Oldest first; those whose start is not known come last. */
  async function byAge(pids: number[]) {
    const aged: Array<{ pid: number; ticks: number | null }> = [];
    for (const pid of pids) aged.push({ pid, ticks: await processes.startTicks(pid) });
    return aged.sort((a, b) => (a.ticks ?? Infinity) - (b.ticks ?? Infinity) || a.pid - b.pid);
  }

  async function holderOf({ container, rows }: Group): Promise<HostHolder> {
    const listed = [...new Set(rows.map((row) => row.pid))];
    const others = container ? await processes.groupPids(container.folder) : [];
    // The lowest numbers first: a container's first process is usually among them.
    others.sort((a, b) => a - b);
    const all = await byAge([...new Set([...listed, ...others])].slice(0, MAX_CONTAINER_PROCESSES));
    const holding = all.filter(({ pid }) => listed.includes(pid));
    const ticks = all[0]!.ticks;
    const uid = await firstOf(holding, ({ pid }) => processes.uid(pid));
    const started = container
      ? await firstOf(all, async ({ pid }) => engineOf(await processes.argv(pid)))
      : await engineAbove(processes, listed[0]!);
    const program =
      (await firstOf([...holding, ...all], async ({ pid }) =>
        programName((await processes.argv(pid))[0]),
      )) ?? rows.map((row) => driverProgramName(row.name)).find((name) => name !== null);
    return {
      id: container ? `c:${container.id}` : `p:${listed[0]}:${ticks ?? "?"}`,
      kind: container ? "container" : "process",
      container: container ? container.id.slice(0, 12) : null,
      account: uid === null ? null : (shown(accounts.get(String(uid))) ?? String(uid)),
      own: uid !== null && uid === ownUid,
      startedAtS: ticks === null || bootS === null ? null : bootS + Math.floor(ticks / TICKS_PER_S),
      engine: started?.engine ?? null,
      model: started?.model ?? null,
      program: program ?? null,
      settings: started?.settings ?? [],
      cards: cardsOf(rows),
    };
  }

  const holders: HostHolder[] = [];
  for (const group of groups.values()) holders.push(await holderOf(group));
  return holders.sort(
    (a, b) => a.cards[0]!.index - b.cards[0]!.index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
