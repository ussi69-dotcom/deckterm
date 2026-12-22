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
import { join, resolve, sep } from "node:path";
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
   * Any of these at the start of a command line is the engine; its arguments
   * are the ones that follow. program: the base name of the first word.
   * module: python -m. command: two words, also behind python.
   */
  startedAs: Array<{ program: string } | { module: string } | { command: [string, string] }>;
  /** Flags that name the model, all spellings. */
  model: string[];
  /** The model may also be the first argument, without a flag. */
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

/**
 * The driver's own name for a process, which may carry arguments: cut at the
 * first comma too. "[Not Found]" and names cut at the front say nothing.
 */
function driverProgramName(name: string | null): string | null {
  return name === null || /^(\[|\.\.\.)/.test(name) ? null : programName(name.split(",", 1)[0]);
}

const lastSegment = (path: string) => path.split("/").filter(Boolean).at(-1);

/** One name, or names joined by "/", and perhaps a ":tag". */
const MODEL_ID =
  /^[A-Za-z0-9][A-Za-z0-9._+-]*(\/[A-Za-z0-9][A-Za-z0-9._+-]*)*(:[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;

/**
 * The model as it may be shown: a plain model id, or null. Of a path or an
 * address only the last part counts, and never a query or a fragment, which
 * can carry a key.
 */
function modelName(value: string | undefined): string | null {
  const name = value?.split(/[?#]/, 1)[0];
  // Before an address is parsed: parsing removes some control characters.
  if (!name || shown(name) === null) return null;
  let model: string | undefined = name;
  if (/^([a-z0-9+.-]+:.*\/|\/\/)/i.test(name)) {
    try {
      model = lastSegment(new URL(name.startsWith("//") ? `http:${name}` : name).pathname);
    } catch {
      return null;
    }
  } else if (/^(\/|\.\.?\/|~)/.test(name)) {
    model = lastSegment(name);
  }
  return model && model.length <= MAX_VALUE_CHARS && MODEL_ID.test(model) ? model : null;
}

/** "-1" is a value, not a flag. */
const isFlag = (arg: string) => arg.startsWith("-") && !/^-\d/.test(arg);

/**
 * What a word of a command line starts, whole: a program is recognised by its
 * full name, spaces included. A flag starts nothing.
 */
function startedName(word: string | undefined): string | undefined {
  return word?.startsWith("-") ? undefined : word?.split("/").at(-1);
}

/** Flags of the interpreter that take no further word. */
const PYTHON_FLAG = /^-([bBdEiIOPqsSuvx]+|[XW].+)$/;

/**
 * The arguments of the engine, or null when the command line does not start
 * it. Only its start counts: further on, the same words are another program's
 * arguments, and what follows them may be anything.
 */
function argumentsOf(engine: Engine, argv: string[]): string[] | null {
  const python = /^python(3(\.\d+)?)?$/.test(startedName(argv[0]) ?? "");
  for (const start of engine.startedAs) {
    if ("program" in start) {
      if (startedName(argv[0]) === start.program) return argv.slice(1);
    } else if ("module" in start) {
      if (!python) continue;
      let at = 1;
      while (PYTHON_FLAG.test(argv[at] ?? "")) at++;
      if (argv[at] === "-m" && argv[at + 1] === start.module) return argv.slice(at + 2);
    } else {
      const [program, command] = start.command;
      const at = python ? 1 : 0;
      if (startedName(argv[at]) === program && argv[at + 1] === command) return argv.slice(at + 2);
    }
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
    // Only the very first argument: further on, a bare word may be the value of
    // a flag that is not listed (a key, even several).
    const argument =
      engine.modelArgument && args[0] !== undefined && !isFlag(args[0]) ? args[0] : undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") break;
      if (!isFlag(arg)) continue;
      const equals = arg.indexOf("=");
      const spelling = equals < 0 ? arg : arg.slice(0, equals);
      const flag = known.find((spellings) => spellings.includes(spelling))?.[0];
      if (flag === undefined) continue;
      if (equals >= 0) values.set(flag, arg.slice(equals + 1));
      else if (i + 1 < args.length && !isFlag(args[i + 1]!)) values.set(flag, args[++i]!);
    }
    return {
      engine: engine.name,
      model: modelName(values.get(engine.model[0] ?? "") ?? argument),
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

type Container = {
  id: string;
  /** The container's own folder, below the control groups' root: up to the id. */
  folder: string;
  /** The process's control group: that folder, or one nested in it. */
  group: string;
};

/**
 * The container in /proc/<pid>/cgroup. Null outside a container, and
 * for a path that leads out of that root: the kernel prints ".." for a group
 * outside the reader's own view.
 */
export function containerIn(text: string): Container | null {
  const groups = text.split("\n").flatMap((line) => {
    const [, controllers, path] = /^\d+:([^:]*):(.*)$/.exec(line) ?? [];
    return path === undefined ? [] : [{ controllers: controllers!, path }];
  });
  // Version 2 has one line without a controller; version 1 has a folder for each.
  groups.sort((a, b) => Number(a.controllers !== "") - Number(b.controllers !== ""));
  for (const { controllers, path } of groups) {
    const root = controllers ? `/${controllers.replace(/^name=/, "")}` : "";
    const [first, ...others] = `${root}${path}`.split("/");
    if (first !== "" || others.some((segment) => ["", ".", ".."].includes(segment))) continue;
    const segments = path.split("/");
    const at = segments.findLastIndex((segment) => CONTAINER_SEGMENT.test(segment));
    const id = CONTAINER_SEGMENT.exec(segments[at] ?? "")?.[1];
    if (!id) continue;
    return { id, folder: root + segments.slice(0, at + 1).join("/"), group: root + path };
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

/**
 * The number behind a field's name at the start of a line, or null. Lines end
 * at "\n" only: a process chooses its own name, and a pattern would also take
 * other characters in it for the end of a line.
 */
function numberOf(field: string, text: string | null): number | null {
  const line = text?.split("\n").find((each) => each.startsWith(field));
  const found = line === undefined ? undefined : /^\s+(\d+)/.exec(line.slice(field.length))?.[1];
  return found === undefined ? null : Number(found);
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
      const path = join(cgroupRoot, folder, "cgroup.procs");
      // containerIn has refused such a folder already; nothing outside is ever opened.
      if (!resolve(path).startsWith(resolve(cgroupRoot) + sep)) return [];
      const text = (await read(path)) ?? "";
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
      return numberOf("Uid:", await ofProcess(pid, "status"));
    },
    async parent(pid: number) {
      return numberOf("PPid:", await ofProcess(pid, "status"));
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
      return numberOf("btime", await read(join(procRoot, "stat")));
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
    const card = cards.get(gpuIndex) ?? { index: gpuIndex, memoryUsedBytes: 0, processes: 0 };
    // One figure that is missing makes the sum unknown, not smaller.
    card.memoryUsedBytes =
      card.memoryUsedBytes === null || memoryUsedBytes === null
        ? null
        : card.memoryUsedBytes + memoryUsedBytes;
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

  type Group = { container: Container | null; rows: CardProcess[]; folders: Set<string> };
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const container = await processes.container(row.pid);
    // By the container's own folder: its processes may sit in groups nested
    // below it, and two folders may carry the same id.
    const key = container ? container.folder : String(row.pid);
    const group = groups.get(key) ?? { container, rows: [], folders: new Set() };
    group.rows.push(row);
    if (container) group.folders.add(container.folder).add(container.group);
    groups.set(key, group);
  }

  /** The container's id; when several folders carry it, "#2" and so on, by their folders. */
  function containerKey({ id, folder }: Container): string {
    const same = [...groups.values()].flatMap(({ container }) =>
      container?.id === id ? [container.folder] : [],
    );
    const place = same.sort().indexOf(folder);
    return place > 0 ? `c:${id}#${place + 1}` : `c:${id}`;
  }

  /** Oldest first; those whose start is not known come last. */
  async function byAge(pids: number[]) {
    const aged: Array<{ pid: number; ticks: number | null }> = [];
    for (const pid of pids) aged.push({ pid, ticks: await processes.startTicks(pid) });
    return aged.sort((a, b) => (a.ticks ?? Infinity) - (b.ticks ?? Infinity) || a.pid - b.pid);
  }

  async function holderOf({ container, rows, folders }: Group): Promise<HostHolder> {
    const listed = [...new Set(rows.map((row) => row.pid))];
    const others: number[] = [];
    for (const folder of folders) others.push(...(await processes.groupPids(folder)));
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
      id: container ? containerKey(container) : `p:${listed[0]}:${ticks ?? "?"}`,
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
