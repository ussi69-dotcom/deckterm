// Who holds the cards: the driver's process rows turned into holders
// (design: docs/plans/2026-12-22-host-monitor-holders-design.md).
//
// Everything else about a process comes from what the operating system lets any
// account read: /proc and the control groups. A process may end between two
// reads, or be hidden: then that field is null, and nothing here throws.
//
// A process is read once, when the driver first lists it. The lists after that
// open no file for it: what was read is handed from one list to the next.
//
// A command line can carry a key. So only the values of the flags listed below
// leave this file, with the model and the program's own name.
//
// Where engines are read, a holder also says its engine's port on this server
// (design: docs/plans/2026-12-22-host-monitor-engines-design.md, "Where an
// engine's page is"). Only that number leaves: no address, no forwarder.

import { open, readdir } from "node:fs/promises";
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
  /** Tell each engine's port on this server? Otherwise nothing is read for it. */
  enginePorts?: boolean;
  /** Every file here is opened through this one: the start of a file, or null when it cannot be read, and failed says why. */
  readFile?: typeof readStart;
};

export type EngineStart = {
  engine: string;
  model: string | null;
  settings: HostHolder["settings"];
  /** The port it listens on, in the network of its own process. Null when that is not known. */
  port: number | null;
  /** Its command line does not rule out that it has a page of figures there. */
  page: boolean;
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
  /** Where it listens without a --port. Left out where nobody confirmed one. */
  defaultPort?: number;
  /** Flags that name a file which may set the port: without a --port it is then not known. */
  portMayBeIn?: string[];
  /** Flags with which it listens on something other than its port. */
  noPortWith?: string[];
  /** Its page of figures is there only with one of these switches. */
  pageOnlyWith?: string[];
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
    defaultPort: 8000,
    portMayBeIn: ["--config"],
    noPortWith: ["--uds"],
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
    defaultPort: 30_000,
    portMayBeIn: ["--config"],
    pageOnlyWith: ["--enable-metrics"],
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
/** How many processes are looked at in search of port forwarders, how many of them at once, and how many forwarders are kept. */
const MAX_PROCESSES = 16 * 1024;
const PROCESSES_AT_ONCE = 32;
const MAX_FORWARDERS = 1_024;
/** The kernel keeps 15 characters of a process's name. */
const MAX_NAME_BYTES = 64;
/** Clock ticks per second in /proc, the same on every Linux this runs on. */
const TICKS_PER_S = 100;

/** A value as it may be shown, or null: nothing empty, no control characters, not too long. */
export function shown(value: string | null | undefined): string | null {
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

/** Does this value behind a switch's "=" leave it on? */
const isOn = (value: string) => /^(true|1)$/i.test(value);

/** A port as a command line gives it: a whole number from 1 to 65535, or null. */
function portFrom(value: string | undefined): number | null {
  const port = /^[1-9]\d{0,4}$/.test(value ?? "") ? Number(value) : 0;
  return port >= 1 && port <= 65_535 ? port : null;
}

/**
 * The engine a command line starts, with its model, the listed settings, its
 * port and whether it may have a page; null for any other program. cut: more may have
 * followed, another port or a socket file too, so the port is not known.
 */
export function engineOf(argv: string[], { cut = false } = {}): EngineStart | null {
  for (const engine of ENGINES) {
    const args = argumentsOf(engine, argv);
    if (!args) continue;
    const known = [engine.model, ...engine.flags];
    // By the first spelling of each flag; given twice, the last one counts.
    const values = new Map<string, string>();
    let portGiven = false;
    let portElsewhere = false;
    let noPort = cut;
    let page = !engine.pageOnlyWith;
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
      if (engine.portMayBeIn?.includes(spelling)) portElsewhere = true;
      if (engine.noPortWith?.includes(spelling)) noPort = true;
      if (engine.pageOnlyWith?.includes(spelling)) page = equals < 0 || isOn(arg.slice(equals + 1));
      const flag = known.find((spellings) => spellings.includes(spelling))?.[0];
      if (flag === undefined) continue;
      if (flag === "--port") portGiven = true;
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
      // The default only when nothing else can have set the port.
      port: noPort
        ? null
        : portGiven || portElsewhere
          ? portFrom(values.get("--port"))
          : (engine.defaultPort ?? null),
      page,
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
 * The IPv4 addresses that are a network's own, without the loopback's, from
 * its table as /proc/<pid>/net/fib_trie prints it: an address on one line and
 * what it is on the lines below.
 */
export function addressesIn(table: string): Set<string> {
  const own = new Set<string>();
  let address: string | undefined;
  for (const line of table.split("\n")) {
    if (line.includes("|--")) address = /^\s*\|-- (\d{1,3}(?:\.\d{1,3}){3})$/.exec(line)?.[1];
    else if (address && !address.startsWith("127.") && /^\s*\/32 host LOCAL\b/.test(line)) own.add(address);
  }
  return own;
}

/** Where a container runtime's port forwarder listens on this server, and what it leads to. */
type Forwarder = { hostPort: number; address: string; port: number };

/** What a forwarder's command line says; null unless it forwards TCP from this server's local address. */
function forwarderOf(argv: string[]): Forwarder | null {
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i]!.startsWith("-") && value !== undefined && !value.startsWith("-")) flags.set(argv[i++]!, value);
  }
  const hostPort = portFrom(flags.get("-host-port"));
  const address = flags.get("-container-ip");
  const port = portFrom(flags.get("-container-port"));
  const local = ["127.0.0.1", "0.0.0.0"].includes(flags.get("-host-ip") ?? "");
  if (flags.get("-proto") !== "tcp" || !local || !hostPort || !address || !port) return null;
  return { hostPort, address, port };
}

/** Why a file could not be read. "gone": there is no such file or process; "unreadable": any other reason. */
export type ReadFailure = "gone" | "unreadable";

/** Of a process that ends while its file is open the system says ESRCH. */
export function readFailureOf(err: unknown): ReadFailure {
  const { code } = (err ?? {}) as { code?: unknown };
  return code === "ENOENT" || code === "ESRCH" ? "gone" : "unreadable";
}

/**
 * The start of a file, or null when it cannot be read; failed is told why, before that.
 * Never read in one go by its size: the files of /proc say 0. Not the synchronous kind
 * either: the kernel can hold a read of a stuck process, and the server must go on.
 */
export async function readStart(
  path: string,
  maxBytes: number,
  failed?: (why: ReadFailure) => void,
): Promise<string | null> {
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
  } catch (err) {
    failed?.(readFailureOf(err));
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
function createProcessReader({
  procRoot,
  cgroupRoot,
  readFile,
  known,
}: Required<Pick<HolderSystem, "procRoot" | "cgroupRoot" | "readFile">> & {
  /** Processes that hold a card and were read before: none of them is a forwarder. */
  known: ReadonlySet<number>;
}) {
  const once = new Map<string, Promise<string | null>>();
  const read = (path: string, maxBytes = MAX_FILE_BYTES) => {
    let text = once.get(path);
    if (!text) once.set(path, (text = readFile(path, maxBytes)));
    return text;
  };
  const ofProcess = (pid: number | "self", name: string, maxBytes?: number) =>
    read(join(procRoot, String(pid), name), maxBytes);

  /** The command line's words, none when it cannot be read; cut: there may be more of them. */
  async function commandLine(pid: number): Promise<{ argv: string[]; cut: boolean }> {
    const text = await ofProcess(pid, "cmdline", MAX_COMMAND_LINE_BYTES);
    if (!text) return { argv: [], cut: false };
    const argv = text.split("\0");
    // Behind the last NUL is nothing, or an argument that the limit may have cut.
    const cut = Buffer.byteLength(text) >= MAX_COMMAND_LINE_BYTES;
    if (argv.length > 1 && (argv.at(-1) === "" || cut)) argv.pop();
    return { argv, cut };
  }
  const uid = async (pid: number) => numberOf("Uid:", await ofProcess(pid, "status"));

  /** A forwarder is a process of the system account: anyone can take its name. */
  async function forwarderAt(pid: number): Promise<Forwarder | null> {
    const name = await readFile(join(procRoot, String(pid), "comm"), MAX_NAME_BYTES);
    if (name !== "docker-proxy\n" || (await uid(pid)) !== 0) return null;
    const { argv, cut } = await commandLine(pid);
    // Behind the cut a flag may stand again, and the last one counts.
    return cut ? null : forwarderOf(argv);
  }

  async function findForwarders(): Promise<Forwarder[]> {
    const names = await readdir(procRoot).catch(() => []);
    const pids = names
      .filter((name) => /^[1-9]\d*$/.test(name))
      .map(Number)
      .filter((pid) => !known.has(pid))
      .slice(0, MAX_PROCESSES);
    const found: Forwarder[] = [];
    for (let at = 0; at < pids.length && found.length < MAX_FORWARDERS; at += PROCESSES_AT_ONCE) {
      const some = await Promise.all(pids.slice(at, at + PROCESSES_AT_ONCE).map(forwarderAt));
      found.push(...some.filter((each) => each !== null));
    }
    return found.slice(0, MAX_FORWARDERS);
  }
  let forwarders: Promise<Forwarder[]> | undefined;

  return {
    commandLine,
    uid,
    /** Those that lead from this server into a container; looked for once, and only when asked for. */
    forwarders: () => (forwarders ??= findForwarders()),
    /** The own addresses of the network a process lives in; null when they cannot be read whole. */
    async addresses(pid: number | "self"): Promise<Set<string> | null> {
      const table = await ofProcess(pid, "net/fib_trie");
      return table === null || Buffer.byteLength(table) >= MAX_FILE_BYTES ? null : addressesIn(table);
    },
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

/** An engine and the process whose command line started it. */
type FoundEngine = EngineStart & { pid: number };

async function engineAt(processes: ProcessReader, pid: number): Promise<FoundEngine | null> {
  const { argv, cut } = await processes.commandLine(pid);
  const engine = engineOf(argv, { cut });
  return engine && { ...engine, pid };
}

/**
 * The port on this server that leads to an engine's own. With the server's own
 * addresses the engine shares its network, and the port is the same one. Else
 * it is where a forwarder listens for the engine's address and port, the
 * lowest of several. Null when neither can be told.
 */
async function portOnServer(
  processes: ProcessReader,
  { pid, port }: FoundEngine,
): Promise<number | null> {
  if (port === null) return null;
  const server = await processes.addresses("self");
  const own = await processes.addresses(pid);
  if (!server?.size || !own?.size) return null;
  if (own.size === server.size && [...own].every((address) => server.has(address))) return port;
  const hostPorts = (await processes.forwarders())
    .filter((each) => each.port === port && own.has(each.address))
    .map((each) => each.hostPort);
  return hostPorts.length === 0 ? null : Math.min(...hostPorts);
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

/**
 * The names of the accounts by their numbers; of two names for one number the first.
 * Null when the account file cannot be read.
 */
export async function accountNames(
  passwdPath: string,
  read: typeof readStart = readStart,
): Promise<Map<string, string> | null> {
  const text = await read(passwdPath, MAX_FILE_BYTES);
  if (text === null) return null;
  const accounts = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [name, , uid] = line.split(":");
    if (name && uid && !accounts.has(uid)) accounts.set(uid, name);
  }
  return accounts;
}

/** What was read of one process, once. What could not be read then is null and stays null. */
type ProcessFacts = {
  pid: number;
  /** Clock ticks from the boot to its start: with its number, this is who it is. */
  ticks: number | null;
  startedAtS: number | null;
  /** The number of its account. Read only of a process that the driver lists, like the next two. */
  uid: number | null;
  account: string | null;
  own: boolean;
  program: string | null;
};

/** What is known of a holder, without what the driver's rows say. */
type HolderFacts = {
  container: Container | null;
  /** The control groups its listed processes were found in, with the container's own folder. */
  folders: Set<string>;
  /** Those of its processes that were read, by their numbers; also ones the driver does not list. */
  processes: Map<number, ProcessFacts>;
  /** The process whose start is the holder's; it may have left the list since. */
  oldest: ProcessFacts;
  engine: EngineStart | null;
  enginePort: number | null;
};

/** What is known of every process in one list, by the process's number: for the list after it. */
export type ListedProcesses = Map<number, HolderFacts>;

/** Oldest first; those whose start is not known come last. */
function byAge(processes: ProcessFacts[]): ProcessFacts[] {
  return [...processes].sort(
    (a, b) => (a.ticks ?? Infinity) - (b.ticks ?? Infinity) || a.pid - b.pid,
  );
}

/** The driver's rows as holders, sorted by their lowest card. Never throws. */
export async function holdersOf(rows: CardProcess[], system?: HolderSystem): Promise<HostHolder[]> {
  return (await listHolders(rows, system)).list;
}

/**
 * The same as one of several lists. before: what the list before handed on.
 *
 * A process is read when the driver first lists its number. While it stays in the list, no
 * file is opened for it, and what could not be read of it is not asked again. What leaves the
 * list is forgotten. A new process of a known container is read together with those of the
 * container that were not read yet; when they name an engine, it takes the place of the one
 * before, so a container that was started again shows its settings of now.
 *
 * check: lists may have been missed since the one before. Then one file is read for each
 * process, for its start: another start, or none, is a new process.
 */
export async function listHolders(
  rows: CardProcess[],
  {
    procRoot = "/proc",
    cgroupRoot = "/sys/fs/cgroup",
    passwdPath = "/etc/passwd",
    ownUid = process.getuid?.() ?? null,
    enginePorts = false,
    readFile = readStart,
  }: HolderSystem = {},
  before: ListedProcesses = new Map(),
  check = false,
): Promise<{ list: HostHolder[]; listed: ListedProcesses }> {
  const listed: ListedProcesses = new Map();
  if (rows.length === 0) return { list: [], listed };
  /** The numbers that are still the processes they were: no file of theirs is opened but the one for their start. */
  const same = new Set<number>();
  const processes = createProcessReader({ procRoot, cgroupRoot, readFile, known: same });
  let accounts: Promise<Map<string, string> | null> | undefined;

  /** What is known of a process, when it is still the one it was in the list before. */
  async function knownOf(pid: number): Promise<HolderFacts | null> {
    const facts = before.get(pid) ?? null;
    if (!facts || !check) return facts;
    const ticks = await processes.startTicks(pid);
    return ticks !== null && ticks === facts.processes.get(pid)?.ticks ? facts : null;
  }

  type Group = {
    container: Container | null;
    rows: CardProcess[];
    /** From the list before; null when nothing of this holder was in it. */
    known: HolderFacts | null;
    /** Its processes that are new in this list, and the control groups those sit in. */
    fresh: number[];
    folders: Set<string>;
  };
  const groups = new Map<string, Group>();
  const groupOf = new Map<number, Group>();
  for (const row of rows) {
    const { pid } = row;
    let group = groupOf.get(pid);
    if (!group) {
      const known = await knownOf(pid);
      const container = known ? known.container : await processes.container(pid);
      // By the container's own folder: its processes may sit in groups nested
      // below it, and two folders may carry the same id.
      const key = container ? container.folder : String(pid);
      group = groups.get(key) ?? { container, rows: [], known: null, fresh: [], folders: new Set() };
      groups.set(key, group);
      groupOf.set(pid, group);
      if (known) {
        group.known = known;
        same.add(pid);
      } else {
        group.fresh.push(pid);
        if (container) group.folders.add(container.folder).add(container.group);
      }
    }
    group.rows.push(row);
  }

  async function readProcess(pid: number, isListed: boolean): Promise<ProcessFacts> {
    const ticks = await processes.startTicks(pid);
    const bootS = ticks === null ? null : await processes.bootS();
    const uid = isListed ? await processes.uid(pid) : null;
    const names = uid === null ? null : await (accounts ??= accountNames(passwdPath, readFile));
    return {
      pid,
      ticks,
      startedAtS: ticks === null || bootS === null ? null : bootS + Math.floor(ticks / TICKS_PER_S),
      uid,
      account: uid === null ? null : (shown(names?.get(String(uid))) ?? String(uid)),
      own: uid !== null && uid === ownUid,
      program: programName((await processes.commandLine(pid)).argv[0]),
    };
  }

  type EngineWithPort = Pick<HolderFacts, "engine" | "enginePort">;

  async function withPort(engine: FoundEngine | null): Promise<EngineWithPort | null> {
    return engine && { engine, enginePort: enginePorts ? await portOnServer(processes, engine) : null };
  }

  /**
   * The engine of a new process outside a container: its own command line, then its parents'.
   * A parent that is known answers from what was read of it, and only when it is outside a
   * container too: a container's engine may have been found at a process of another account.
   */
  async function engineAbove(pid: number): Promise<EngineWithPort | null> {
    const uid = await processes.uid(pid);
    let at = pid;
    for (let up = 0; ; up++) {
      const engine = await engineAt(processes, at);
      if (engine || up === MAX_ANCESTORS) return withPort(engine);
      const parent = await processes.parent(at);
      if (!parent || uid === null) return null;
      const known = same.has(parent) ? before.get(parent) : undefined;
      if (known) {
        const sameAccount = known.processes.get(parent)?.uid === uid;
        return known.engine && !known.container && sameAccount ? known : null;
      }
      if ((await processes.uid(parent)) !== uid) return null;
      at = parent;
    }
  }

  /** What is known of a holder now. Opens files only when one of its processes is new. */
  async function factsOf({ container, known, fresh, folders: newFolders }: Group): Promise<HolderFacts> {
    const read = new Map<number, ProcessFacts>(known ? known.processes : []);
    // What has left the list, or is another process now, is forgotten.
    for (const pid of before.keys()) if (!same.has(pid)) read.delete(pid);
    if (known && fresh.length === 0) return { ...known, processes: read };

    const folders = new Set<string>([...(known ? known.folders : []), ...newFolders]);
    const members = new Set<number>();
    for (const folder of folders) for (const pid of await processes.groupPids(folder)) members.add(pid);
    // The lowest numbers first: a container's first process is usually among them.
    const others = [...members].filter((pid) => !read.has(pid) && !same.has(pid)).sort((a, b) => a - b);
    const added: ProcessFacts[] = [];
    for (const pid of [...new Set([...fresh, ...others])].slice(0, MAX_CONTAINER_PROCESSES)) {
      added.push(await readProcess(pid, fresh.includes(pid)));
    }
    const started = container
      ? await withPort(await firstOf(byAge(added), ({ pid }) => engineAt(processes, pid)))
      : await engineAbove(fresh[0]!);

    /** Was its number read anew just now, with another start? Then it is another process's. */
    const isReplaced = ({ pid, ticks }: ProcessFacts): boolean => {
      const now = added.find((each) => each.pid === pid)?.ticks ?? null;
      return now !== null && ticks !== null && now !== ticks;
    };
    const earlier = [...read.values()].filter((each) => !isReplaced(each));
    // Started again, a container is as old as its processes of now. Only where neither an
    // engine nor the control group tells of a new start does the old one stand.
    let older = earlier.filter(({ pid }) => members.has(pid));
    if (known && !started && members.size === 0) {
      const first = known.oldest;
      const since = first.ticks ?? 0;
      // Without the oldest one the next counts. What is older than it was had ended before.
      older = isReplaced(first)
        ? earlier.filter(({ ticks }) => (ticks ?? Infinity) >= since)
        : [first];
    }
    const oldest = byAge([...older, ...added])[0]!;
    // What is not in the container any more: its number may come again. While the driver still
    // lists it, it has ended, and the program and the account are those of the others.
    if (members.size > 0) {
      for (const [pid, each] of read) {
        if (members.has(pid)) continue;
        if (same.has(pid)) read.set(pid, { ...each, account: null, own: false, program: null });
        else read.delete(pid);
      }
    }
    for (const each of added) read.set(each.pid, each);
    return {
      container,
      folders,
      processes: read,
      oldest,
      // Both from the same one: a new engine whose port is not known does not get the old one's.
      engine: (started ?? known)?.engine ?? null,
      enginePort: (started ?? known)?.enginePort ?? null,
    };
  }

  /** The container's id; when several folders carry it, "#2" and so on, by their folders. */
  function containerKey({ id, folder }: Container): string {
    const folders = [...groups.values()].flatMap(({ container }) =>
      container?.id === id ? [container.folder] : [],
    );
    const place = folders.sort().indexOf(folder);
    return place > 0 ? `c:${id}#${place + 1}` : `c:${id}`;
  }

  /** The holder as this list tells it: from what is known and the driver's rows, without a file. */
  function holderOf(rows: CardProcess[], facts: HolderFacts): HostHolder {
    const { container, oldest, engine } = facts;
    const numbers = new Set(rows.map((row) => row.pid));
    const all = byAge([...facts.processes.values()]);
    const holding = all.filter(({ pid }) => numbers.has(pid));
    const owner = holding.find(({ account }) => account !== null);
    const program =
      [...holding, ...all].map((each) => each.program).find((name) => name !== null) ??
      rows.map((row) => driverProgramName(row.name)).find((name) => name !== null);
    return {
      id: container ? containerKey(container) : `p:${rows[0]!.pid}:${oldest.ticks ?? "?"}`,
      kind: container ? "container" : "process",
      container: container ? container.id.slice(0, 12) : null,
      account: owner?.account ?? null,
      own: owner?.own ?? false,
      startedAtS: oldest.startedAtS,
      engine: engine?.engine ?? null,
      model: engine?.model ?? null,
      program: program ?? null,
      settings: engine?.settings ?? [],
      enginePort: facts.enginePort,
      enginePage: engine?.page ?? false,
      cards: cardsOf(rows),
    };
  }

  const list: HostHolder[] = [];
  for (const group of groups.values()) {
    const facts = await factsOf(group);
    list.push(holderOf(group.rows, facts));
    for (const { pid } of group.rows) listed.set(pid, facts);
  }
  list.sort(
    (a, b) => a.cards[0]!.index - b.cards[0]!.index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return { list, listed };
}
