import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createEngineReader } from "./host-monitor-engines";
import {
  addressesIn,
  containerIn,
  engineOf,
  holdersOf,
  listHolders,
  readFailureOf,
  readStart,
  type CardProcess,
  type HolderSystem,
  type ListedProcesses,
  type ReadFailure,
} from "./host-monitor-holders";

// Every process here is a fixture in a temporary folder; the real process
// table is never read.

const GIB = 1024 ** 3;
const BOOT_S = 1_700_000_000;
const ID_A = "a1b2c3d4e5f6".padEnd(64, "0");
const ID_B = "b1b2c3d4e5f6".padEnd(64, "1");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "holders-"));
  // The boot time stands far behind the start of the file on a large server.
  put("proc/stat", `cpu 1 2 3\nintr ${"0 ".repeat(20_000)}\nctxt 5\nbtime ${BOOT_S}\n`);
  put("passwd", "root:x:0:0:root:/root:/bin/sh\ndemo:x:1000:1000::/home/demo:/bin/sh\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function addProcess(
  pid: number,
  {
    argv = ["python"],
    uid = 1000,
    ppid = 1,
    ticks = 100 * pid,
    cgroup = "/user.slice",
    comm = "python",
  }: Partial<{
    argv: string[];
    uid: number;
    ppid: number;
    ticks: number;
    cgroup: string;
    comm: string;
  }> = {},
) {
  put(`proc/${pid}/cmdline`, argv.map((arg) => `${arg}\0`).join(""));
  put(`proc/${pid}/status`, `Name:\t${comm}\nPPid:\t${ppid}\nUid:\t${uid}\t7\t7\t7\n`);
  const between = Array.from({ length: 18 }, (_, i) => i + 1).join(" ");
  put(`proc/${pid}/stat`, `${pid} (${comm}) S ${between} ${ticks} 0 0\n`);
  put(`proc/${pid}/cgroup`, `0::${cgroup}\n`);
}

const row = (gpuIndex: number, pid: number, over: Partial<CardProcess> = {}): CardProcess => ({
  gpuIndex,
  pid,
  memoryUsedBytes: 2 * GIB,
  name: null,
  ...over,
});

const system = (over: HolderSystem = {}): HolderSystem => ({
  procRoot: join(root, "proc"),
  cgroupRoot: join(root, "cgroup"),
  passwdPath: join(root, "passwd"),
  ownUid: 1000,
  ...over,
});
const read = (rows: CardProcess[], over?: HolderSystem) => holdersOf(rows, system(over));
/** Lists one after another, each with what the one before had; opened: the files the newest one opened, sorted. */
function lists(over?: HolderSystem) {
  let listed: ListedProcesses | undefined;
  const opened: string[] = [];
  const readFile: typeof readStart = (path, maxBytes) => {
    opened.push(relative(root, path));
    return readStart(path, maxBytes);
  };
  const next = async (rows: CardProcess[], { check = false } = {}) => {
    opened.length = 0;
    const read = await listHolders(rows, system({ readFile, ...over }), listed, check);
    listed = read.listed;
    opened.sort();
    return read.list;
  };
  return Object.assign(next, { opened });
}
/** The process table has nothing of it any more. */
const end = (pid: number) => rmSync(join(root, `proc/${pid}`), { recursive: true });

describe("why a file could not be read", () => {
  test("only what is not there, or has ended, is gone", () => {
    const codes = ["ENOENT", "ESRCH", "EACCES", "EPERM", "EIO", "EISDIR", undefined];
    const gone = codes.filter((code) => readFailureOf(Object.assign(new Error("no"), { code })) === "gone");
    expect(gone).toEqual(["ENOENT", "ESRCH"]);
    expect([readFailureOf(null), readFailureOf("ENOENT")]).toEqual(["unreadable", "unreadable"]);
  });

  test("whoever reads the start of a file is told, and the answer is null as before", async () => {
    addProcess(50);
    // A folder can be opened, but not read as a file, whoever runs the test.
    mkdirSync(join(root, "proc/50/comm"));
    const told: Array<[string, ReadFailure]> = [];
    const start = (file: string) => readStart(join(root, "proc", file), 100, (why) => told.push([file, why]));
    expect([await start("50/cgroup"), await start("50/comm"), await start("51/comm")]).toEqual(["0::/user.slice\n", null, null]);
    expect(told).toEqual([["50/comm", "unreadable"], ["51/comm", "gone"]]);
    expect(await readStart(join(root, "proc/51/comm"), 100)).toBeNull();
  });
});

describe("the container of a process", () => {
  test.each([
    [`0::/system.slice/docker-${ID_A}.scope`, `/system.slice/docker-${ID_A}.scope`],
    [`0::/docker/${ID_A}`, `/docker/${ID_A}`],
    [`0::/machine.slice/libpod-${ID_A}.scope/container`, `/machine.slice/libpod-${ID_A}.scope/container`],
    [`0::/kubepods.slice/cri-containerd-${ID_A}.scope`, `/kubepods.slice/cri-containerd-${ID_A}.scope`],
    [`0::/kubepods.slice/crio-${ID_A}.scope`, `/kubepods.slice/crio-${ID_A}.scope`],
    [`12:cpu,cpuacct:/docker/${ID_A}\n1:name=systemd:/docker/${ID_A}`, `/cpu,cpuacct/docker/${ID_A}`],
    [`1:name=systemd:/docker/${ID_A}\n0::/`, `/systemd/docker/${ID_A}`],
    [`4:memory:/docker/${ID_A}\n0::/docker/${ID_A}`, `/docker/${ID_A}`],
  ])("%p", (text, group) => {
    // The container's own folder ends with its id; the process may be further down.
    const folder = group.replace(/\/container$/, "");
    expect(containerIn(`${text}\n`)).toEqual({ id: ID_A, folder, group });
  });

  test("a container inside a container: the inner one", () => {
    const folder = `/docker/${ID_A}/docker/${ID_B}`;
    expect(containerIn(`0::${folder}/app\n`)).toEqual({ id: ID_B, folder, group: `${folder}/app` });
  });

  test.each([
    "0::/user.slice/user-1000.slice/session-3.scope",
    "0::/",
    "",
    `0::/docker/${ID_A.slice(1)}`,
    `0::/machine.slice/libpod-conmon-${ID_A}.scope`,
    `0::/../docker/${ID_A}`,
    `0::/docker/${ID_A}/../x`,
    `0::/docker//${ID_A}`,
    `0::docker/${ID_A}`,
    `1:name=..:/docker/${ID_A}`,
    `1:name=:/docker/${ID_A}`,
    `1:a/../..:/docker/${ID_A}`,
  ])("none in %p", (text) => {
    expect(containerIn(text)).toBeNull();
  });
});

describe("engines", () => {
  const words = (line: string) => engineOf(line.split(" "));

  test("vLLM as a command, also behind its interpreter", () => {
    const expected = {
      engine: "vLLM",
      model: "example-org/example-model",
      settings: [
        { name: "tensor-parallel-size", value: "2" },
        { name: "gpu-memory-utilization", value: "0.90" },
        { name: "port", value: "8000" },
      ],
      port: 8000,
      page: true,
    };
    const args =
      "serve example-org/example-model --port 8000 --gpu-memory-utilization=0.90 --tensor-parallel-size 2";
    expect(words(`vllm ${args}`)).toEqual(expected);
    expect(words(`/usr/bin/python3 /usr/local/bin/vllm ${args}`)).toEqual(expected);
  });

  test("vLLM and SGLang as modules", () => {
    expect(
      words("python -m vllm.entrypoints.openai.api_server --model example-org/example-model --dtype auto"),
    ).toEqual({
      engine: "vLLM",
      model: "example-org/example-model",
      settings: [{ name: "dtype", value: "auto" }],
      port: 8000,
      page: true,
    });
    expect(
      words("python3 -m sglang.launch_server --model-path example-org/example-model --tp-size 4 --mem-fraction-static 0.8 --enable-metrics"),
    ).toEqual({
      engine: "SGLang",
      model: "example-org/example-model",
      settings: [
        { name: "tp", value: "4" },
        { name: "mem-fraction-static", value: "0.8" },
      ],
      port: 30_000,
      page: true,
    });
    expect(words("python3 -m sglang.launch_server --model example-org/example-model")!.model).toBe(
      "example-org/example-model",
    );
  });

  test("llama.cpp: short and long spellings have one name, a number may be negative", () => {
    expect(words("/opt/llama/llama-server -m /models/example-model-q4.gguf -c 8192 -ngl -1 -np 4 --batch-size 512")).toEqual({
      engine: "llama.cpp",
      model: "example-model-q4.gguf",
      settings: [
        { name: "ctx-size", value: "8192" },
        { name: "n-gpu-layers", value: "-1" },
        { name: "parallel", value: "4" },
        { name: "batch-size", value: "512" },
      ],
      port: null,
      page: true,
    });
  });

  test("TGI, Ollama and Triton", () => {
    expect(words("text-generation-launcher --model-id example-org/example-model --num-shard 2")).toEqual({
      engine: "TGI",
      model: "example-org/example-model",
      settings: [{ name: "num-shard", value: "2" }],
      port: null,
      page: true,
    });
    expect(words("/usr/bin/ollama runner --model /x --port 1")).toEqual({
      engine: "Ollama",
      model: null,
      settings: [],
      port: null,
      page: true,
    });
    expect(words("tritonserver --model-repository /x")).toEqual({
      engine: "Triton",
      model: null,
      settings: [],
      port: null,
      page: true,
    });
  });

  test("another program is no engine", () => {
    for (const line of ["python train.py --model x", "vllm bench x", "bash -c llama-server", ""]) {
      expect(words(line)).toBeNull();
    }
    expect(engineOf([])).toBeNull();
  });

  test("a flag outside the list is never reported, whatever stands beside it", () => {
    const secret = "example-secret";
    for (const line of [
      `vllm serve example-org/example-model --api-key ${secret} --port 8000`,
      `vllm serve --api-key=${secret} ${secret}2 --model=example-org/example-model --port 8000`,
      `vllm serve --api-key ${secret} ${secret}2 --model example-org/example-model --port=8000`,
    ]) {
      expect(words(line)).toEqual({
        engine: "vLLM",
        model: "example-org/example-model",
        settings: [{ name: "port", value: "8000" }],
        port: 8000,
        page: true,
      });
    }
    // Which bare word is the model cannot be told, so none is shown.
    for (const line of [
      `vllm serve --api-key ${secret} example-org/example-model`,
      `vllm serve --api-key=${secret} ${secret}2`,
      "vllm serve --port 8000 example-org/example-model",
      "vllm serve -- example-org/example-model",
    ]) {
      expect(words(line)!.model).toBeNull();
    }
  });

  test("a model flag counts more than the bare argument; nothing counts after --", () => {
    expect(words("vllm serve one --model two")!.model).toBe("two");
    expect(words("vllm serve one --port 1 -- --model two --port 2")).toEqual({
      engine: "vLLM",
      model: "one",
      settings: [{ name: "port", value: "1" }],
      port: 1,
      page: true,
    });
  });

  test("an engine is recognised only where a command line starts it", () => {
    for (const line of [
      "python train.py --labels vllm serve PRIVATE",
      "python train.py -m sglang.launch_server --model-path PRIVATE",
      "python -c code -m sglang.launch_server --model-path PRIVATE",
      "python -ccode -m sglang.launch_server --model-path PRIVATE",
      "python -mother -m sglang.launch_server --model-path PRIVATE",
      "python sglang.launch_server --model-path PRIVATE",
      "tool -m sglang.launch_server --model-path PRIVATE",
      "tool vllm serve PRIVATE",
      "python-tool vllm serve PRIVATE",
      "tool llama-server -m PRIVATE",
    ]) {
      expect([line, words(line)]).toEqual([line, null]);
    }
    // A word is compared whole, with its spaces, and a flag is no program.
    for (const argv of [
      ["python", "vllm helper.py", "serve", "PRIVATE"],
      ["vllm helper", "serve", "PRIVATE"],
      ["python helper", "-m", "sglang.launch_server", "--model-path", "PRIVATE"],
      ["python", "--path=/opt/vllm", "serve", "PRIVATE"],
      ["-/vllm", "serve", "PRIVATE"],
      ["llama-server helper", "-m", "PRIVATE"],
    ]) {
      expect([argv, engineOf(argv)]).toEqual([argv, null]);
    }
    for (const line of [
      "/opt/env/bin/python3.12 -u -OO -Xdev -m sglang.launch_server --model-path example-model",
      "python3.12 /opt/env/bin/vllm serve example-model",
      "/opt/env/bin/vllm serve example-model",
    ]) {
      expect([line, words(line)?.model]).toEqual([line, "example-model"]);
    }
  });

  test("a flag without its value is left out, the last of two counts", () => {
    expect(words("vllm serve m --quantization --dtype --port 1 --port 2")!.settings).toEqual([
      { name: "port", value: "2" },
    ]);
    expect(engineOf(["vllm", "serve", "m", "--dtype", "", "--quantization="])!.settings).toEqual([]);
    expect(words("vllm serve m --port")!.settings).toEqual([]);
  });

  test("a long value is cut, one with control characters is dropped", () => {
    expect(
      engineOf(["vllm", "serve", "m".repeat(96), "--dtype", "a\nb", "--served-model-name", "x".repeat(97)]),
    ).toEqual({
      engine: "vLLM",
      model: "m".repeat(96),
      settings: [{ name: "served-model-name", value: "x".repeat(96) }],
      port: 8000,
      page: true,
    });
    expect(engineOf(["vllm", "serve", "a\u001b[31m"])!.model).toBeNull();
  });

  test("the port an engine listens on: its flag's, else its default; not known when the flag says no port", () => {
    expect(words("vllm serve m --port 65535")!.port).toBe(65_535);
    expect(words("vllm serve m --port 1 --port 2")!.port).toBe(2);
    for (const value of ["0", "65536", "-1", "8000.5", "8e3", "080", " 80", "80/x", "", "a\nb"]) {
      expect([value, engineOf(["vllm", "serve", "m", "--port", value])!.port]).toEqual([value, null]);
    }
    for (const line of ["vllm serve m --port", "vllm serve m --port --dtype auto", "vllm serve m --port="]) {
      expect([line, words(line)!.port]).toEqual([line, null]);
    }
    // Nobody confirmed a default of the others.
    expect(words("llama-server -m m.gguf")!.port).toBeNull();
    expect(words("llama-server -m m.gguf --port 8080")!.port).toBe(8080);
    expect(words("text-generation-launcher --model-id m")!.port).toBeNull();
  });

  test("a port that may stand elsewhere is not known: a settings file without --port, a socket file with or without it", () => {
    expect(words("vllm serve m --config serve.yaml")!.port).toBeNull();
    expect(words("vllm serve m --config=serve.yaml")!.port).toBeNull();
    expect(words("vllm serve m --config serve.yaml --port 8003")!.port).toBe(8003);
    expect(words("vllm serve m --port 8003 --config serve.yaml")!.port).toBe(8003);
    expect(words("vllm serve m --uds /run/engine.sock")!.port).toBeNull();
    expect(words("vllm serve m --uds /run/engine.sock --port 8003")!.port).toBeNull();
    const sglang = "python3 -m sglang.launch_server --model-path m --enable-metrics --config serve.yaml";
    expect(words(sglang)!.port).toBeNull();
    expect(words(`${sglang} --port 30001`)!.port).toBe(30_001);
    // Of an engine without such a flag the word says nothing.
    expect(words("llama-server -m m.gguf --port 8080 --uds x")!.port).toBe(8080);
  });

  test("a command line that was cut names no port: another one, or a socket file, may stand behind the cut", () => {
    expect(engineOf(["vllm", "serve", "m"], { cut: true })!.port).toBeNull();
    expect(engineOf(["vllm", "serve", "m", "--port", "80"], { cut: true })!.port).toBeNull();
    // Its settings say what the line said, no more.
    expect(engineOf(["vllm", "serve", "m", "--port", "80"], { cut: true })!.settings).toEqual([{ name: "port", value: "80" }]);
  });

  test("SGLang has a page of figures only with its metrics switch; its port is known without it too", () => {
    const told = (more: string) => {
      const { port, page } = words(`python3 -m sglang.launch_server --model-path m${more}`)!;
      return [more, port, page];
    };
    for (const off of [
      "",
      " -- --enable-metrics",
      " --enable-metrics-for-all",
      ...["false", "0", "", "yes"].map((value) => ` --enable-metrics=${value}`),
      " --enable-metrics --enable-metrics=false",
    ]) {
      expect(told(off)).toEqual([off, 30_000, false]);
    }
    for (const on of ["", "=true", "=True", "=TRUE", "=1"].map((value) => ` --enable-metrics${value}`)) {
      expect(told(on)).toEqual([on, 30_000, true]);
    }
    expect(told(" --port 30001")).toEqual([" --port 30001", 30_001, false]);
    // The others need none.
    expect(words("vllm serve m")!.page).toBe(true);
    expect(words("llama-server -m m.gguf --enable-metrics=false")!.page).toBe(true);
  });

  test.each([
    ["/data/models/example-model/", "example-model"],
    ["./example-model", "example-model"],
    ["../models/example-model", "example-model"],
    ["~/models/example-model", "example-model"],
    ["s3://user:word@bucket/example-model?token=abc", "example-model"],
    ["https://user:word@host.example", null],
    ["https://host.example?token=prefix/PRIVATE", null],
    ["https://host.example#prefix/PRIVATE", null],
    ["s3://bucket?token=prefix/PRIVATE", null],
    ["https:/host.example/example-model?token=PRIVATE", "example-model"],
    ["https://host.example/models/example-model/#PRIVATE", "example-model"],
    ["https://user:PRI/VATE@host.example", null],
    ["https://host.example/a\nb", null],
    ["https:host/example-model?token=x/PRIVATE", "example-model"],
    ["https:user:word@host", null],
    ["s3:user:word@bucket", null],
    ["https://user:12/PRIVATE@host", null],
    ["//host/example-model?token=x", "example-model"],
    ["//user:word@host/example-model", "example-model"],
    ["//host?token=x/PRIVATE", null],
    ["/models/example-model?token=x/PRIVATE", "example-model"],
    ["example-org/example-model?token=x/PRIVATE", "example-org/example-model"],
    ["example-model#x/PRIVATE", "example-model"],
    ["?token=PRIVATE", null],
    ["example-org/example-model:tag", "example-org/example-model:tag"],
    ["example:7b", "example:7b"],
    ["/data/models/example-model-q4.gguf", "example-model-q4.gguf"],
    ["hf://example-org/example-model", "example-model"],
    // Only a plain model id is shown, whatever else the value may be.
    ["user:word@host", null],
    ["example-model@PRIVATE", null],
    ["/models/key=PRIVATE", null],
    ["example model", null],
    [" example-model", null],
    ["'example-model'", null],
    ["key=PRIVATE", null],
    ["a:b:c", null],
    ["example-org//example-model", null],
    ["https://host.example/example%20model", null],
    ["m".repeat(97), null],
    ["/", null],
    ["example-org/example-model", "example-org/example-model"],
  ])("the model %p is shown as %p", (value, shown) => {
    expect(engineOf(["vllm", "serve", value])!.model).toBe(shown);
    expect(engineOf(["vllm", "serve", "--model", value])!.model).toBe(shown);
  });
});

describe("a process outside a container", () => {
  test("is one holder with all its cards", async () => {
    addProcess(4242, { argv: ["/opt/env/bin/python3", "train.py", "--token", "abc"], ticks: 12_345 });
    expect(await read([row(3, 4242), row(1, 4242, { memoryUsedBytes: null })])).toEqual([
      {
        id: "p:4242:12345",
        kind: "process",
        container: null,
        account: "demo",
        own: true,
        startedAtS: BOOT_S + 123,
        engine: null,
        model: null,
        program: "python3",
        settings: [],
        enginePort: null,
        enginePage: false,
        cards: [
          { index: 1, memoryUsedBytes: null, processes: 1 },
          { index: 3, memoryUsedBytes: 2 * GIB, processes: 1 },
        ],
      },
    ]);
  });

  test("a name with spaces and parentheses does not shift the start time", async () => {
    addProcess(7, { comm: "a) S 1 (b c", ticks: 500 });
    expect((await read([row(0, 7)]))[0]).toMatchObject({ id: "p:7:500", startedAtS: BOOT_S + 5 });
  });

  test("the engine of a renamed worker comes from its parent, of the same account", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-org/example-model"] });
    addProcess(51, { argv: ["python", "-c", "spawn"], ppid: 50 });
    addProcess(52, { argv: ["VLLM::Worker_TP0"], ppid: 51 });
    const [holder] = await read([row(0, 52)]);
    expect(holder).toMatchObject({
      engine: "vLLM",
      model: "example-org/example-model",
      program: "VLLM::Worker_TP0",
      startedAtS: BOOT_S + 52,
    });

    addProcess(51, { ppid: 50, uid: 0 });
    expect((await read([row(0, 52)]))[0]!.engine).toBeNull();
  });

  test("no further up than three parents", async () => {
    addProcess(60, { argv: ["ollama", "serve"] });
    for (const pid of [61, 62, 63, 64]) addProcess(pid, { ppid: pid - 1 });
    expect((await read([row(0, 63)]))[0]!.engine).toBe("Ollama");
    expect((await read([row(0, 64)]))[0]!.engine).toBeNull();
  });

  test("an account without a name is its number, and not this server's own", async () => {
    addProcess(5, { uid: 4321 });
    expect((await read([row(0, 5)]))[0]).toMatchObject({ account: "4321", own: false });
  });

  test("a process that has ended keeps its cards; the rest is not known", async () => {
    expect(await read([row(2, 99, { name: "/usr/bin/python3" }), row(0, 98)])).toEqual([
      {
        id: "p:98:?",
        kind: "process",
        container: null,
        account: null,
        own: false,
        startedAtS: null,
        engine: null,
        model: null,
        program: null,
        settings: [],
        enginePort: null,
        enginePage: false,
        cards: [{ index: 0, memoryUsedBytes: 2 * GIB, processes: 1 }],
      },
      expect.objectContaining({ id: "p:99:?", program: "python3" }),
    ]);
  });

  test("a program name carries no argument, also when the title is one long word", async () => {
    addProcess(8, { argv: ["/opt/app/tool --key=abc/def"] });
    expect((await read([row(0, 8)]))[0]!.program).toBe("tool");
    const named = async (name: string) => (await read([row(0, 97, { name })]))[0]!.program;
    expect(await named("/opt/app/tool --key=abc/def")).toBe("tool");
    expect(await named("...bc/def --shared-files")).toBeNull();
    expect(await named("/bin/tool,--token=abc/PRIVATE")).toBe("tool");
  });

  test("a process name cannot forge the account or the parent", async () => {
    addProcess(20, { argv: ["ollama"] });
    for (const end of ["\u2028", "\u2029", "\r"]) {
      addProcess(21, { comm: `x${end}Uid:\t0${end}PPid:\t20`, ppid: 1 });
      expect((await read([row(0, 21)]))[0]).toMatchObject({ account: "demo", own: true, engine: null });
    }
  });

  test("a control group outside the reader's own view is not followed", async () => {
    addProcess(22, { cgroup: `/../docker/${ID_A}` });
    addProcess(23, { argv: ["ollama"] });
    put(`docker/${ID_A}/cgroup.procs`, "23\n");
    expect((await read([row(0, 22)]))[0]).toMatchObject({
      id: "p:22:2200",
      kind: "process",
      container: null,
      engine: null,
    });
  });

  test("a command line is read up to 16 KB; the argument cut there is left out", async () => {
    const head = ["vllm", "serve", "example-model", "--port", "80", "--other"];
    const used = head.join(" ").length + 1;
    const tail = "--max-num-seqs\0";
    const filler = "x".repeat(16 * 1024 - used - 1 - tail.length - 2);
    addProcess(9, { argv: [...head, filler, "--max-num-seqs", "256"] });
    expect((await read([row(0, 9)]))[0]!.settings).toEqual([{ name: "port", value: "80" }]);
  });

  test("files that do not hold what they should give null, not an exception", async () => {
    for (const name of ["cmdline", "status", "stat", "cgroup"]) put(`proc/11/${name}`, "\0?) x\n");
    put("proc/stat", "nothing");
    rmSync(join(root, "passwd"));
    addProcess(12);
    const [broken, fine] = await read([row(0, 11), row(1, 12)]);
    expect(broken).toMatchObject({ id: "p:11:?", account: null, startedAtS: null });
    expect(fine).toMatchObject({ id: "p:12:1200", account: "1000", own: true, startedAtS: null });
  });
});

describe("a container", () => {
  const cgroup = `/system.slice/docker-${ID_A}.scope`;

  test("its processes are one holder; engine and age come from the whole group", async () => {
    addProcess(100, { argv: ["/bin/sh", "start.sh"], uid: 0, ticks: 1_000, cgroup });
    addProcess(101, {
      argv: ["python3", "/usr/bin/vllm", "serve", "example-org/example-model", "--tensor-parallel-size", "2"],
      uid: 0,
      ticks: 2_000,
      cgroup,
    });
    addProcess(102, { argv: ["vllm", "serve", "a-later-one"], uid: 0, ticks: 9_000, cgroup });
    addProcess(110, { argv: ["VLLM::Worker_TP0", ""], uid: 0, ticks: 3_000, cgroup });
    addProcess(111, { argv: ["VLLM::Worker_TP1", ""], uid: 0, ticks: 3_100, cgroup });
    put(`cgroup${cgroup}/cgroup.procs`, "111\n110\n102\n101\n100\n0\n");
    expect(
      await read([row(1, 111), row(0, 110), row(1, 110, { memoryUsedBytes: null })]),
    ).toEqual([
      {
        id: `c:${ID_A}`,
        kind: "container",
        container: "a1b2c3d4e5f6",
        account: "root",
        own: false,
        startedAtS: BOOT_S + 10,
        engine: "vLLM",
        model: "example-org/example-model",
        program: "VLLM::Worker_TP0",
        settings: [{ name: "tensor-parallel-size", value: "2" }],
        enginePort: null,
        enginePage: true,
        cards: [
          { index: 0, memoryUsedBytes: 2 * GIB, processes: 1 },
          // One of the two is not known, so the sum is not either.
          { index: 1, memoryUsedBytes: null, processes: 2 },
        ],
      },
    ]);
  });

  test("nested control groups of one container are one holder", async () => {
    addProcess(40, { argv: ["worker"], cgroup: `${cgroup}/workers` });
    addProcess(41, { argv: ["helper"], cgroup: `${cgroup}/app` });
    addProcess(42, { argv: ["vllm", "serve", "example-model"], cgroup: `${cgroup}/app` });
    addProcess(39, { argv: ["/sbin/init"], cgroup });
    put(`cgroup${cgroup}/workers/cgroup.procs`, "40\n");
    put(`cgroup${cgroup}/app/cgroup.procs`, "41\n42\n");
    put(`cgroup${cgroup}/cgroup.procs`, "39\n");
    const holders = await read([row(0, 40), row(1, 41)]);
    expect(holders).toHaveLength(1);
    expect(holders[0]).toMatchObject({
      id: `c:${ID_A}`,
      engine: "vLLM",
      model: "example-model",
      program: "worker",
      startedAtS: BOOT_S + 39,
      cards: [{ index: 0 }, { index: 1 }],
    });
  });

  test("a process in the container's own folder is found from a nested group", async () => {
    addProcess(40, { argv: ["worker"], cgroup: `${cgroup}/workers` });
    addProcess(41, { argv: ["ollama"], cgroup });
    put(`cgroup${cgroup}/cgroup.procs`, "41\n");
    expect((await read([row(0, 40)]))[0]!.engine).toBe("Ollama");
  });

  test("two containers' folders with the same id are two holders with ids of their own", async () => {
    addProcess(30, { argv: ["ollama"], cgroup: `/b/docker/${ID_A}` });
    addProcess(31, { argv: ["tritonserver"], cgroup: `/a/docker/${ID_A}` });
    addProcess(32, { argv: ["tritonserver"], cgroup: `/a/docker/${ID_A}/nested` });
    const holders = await read([row(0, 30), row(1, 31), row(1, 32)]);
    expect(holders.map(({ id, container, engine }) => [id, container, engine])).toEqual([
      [`c:${ID_A}#2`, "a1b2c3d4e5f6", "Ollama"],
      [`c:${ID_A}`, "a1b2c3d4e5f6", "Triton"],
    ]);
  });

  test("the memory of several processes on one card is their sum", async () => {
    addProcess(110, { cgroup });
    addProcess(111, { cgroup });
    expect((await read([row(0, 110), row(0, 111)]))[0]!.cards).toEqual([
      { index: 0, memoryUsedBytes: 4 * GIB, processes: 2 },
    ]);
  });

  test("a group that cannot be read leaves the listed processes", async () => {
    addProcess(110, { argv: ["llama-server", "-m", "/models/example.gguf"], cgroup });
    expect((await read([row(0, 110)]))[0]).toMatchObject({
      kind: "container",
      engine: "llama.cpp",
      model: "example.gguf",
      program: "llama-server",
    });
  });

  test("the program of a listed process that cannot be read is the oldest process's", async () => {
    addProcess(100, { argv: ["/opt/app/server"], cgroup });
    addProcess(101, { cgroup });
    put(`cgroup${cgroup}/cgroup.procs`, "100\n101\n");
    rmSync(join(root, "proc/101/cmdline"));
    expect((await read([row(0, 101, { name: "worker" })]))[0]!.program).toBe("server");
  });

  test("at most 64 of its processes are read", async () => {
    addProcess(500, { cgroup });
    for (let pid = 1000; pid < 1063; pid++) addProcess(pid, { cgroup });
    addProcess(2000, { argv: ["ollama"], cgroup });
    const pids = [2000, 500, ...Array.from({ length: 63 }, (_, i) => 1000 + i)];
    put(`cgroup${cgroup}/cgroup.procs`, pids.join("\n"));
    expect((await read([row(0, 500)]))[0]!.engine).toBeNull();
    put(`cgroup${cgroup}/cgroup.procs`, pids.slice(0, 64).join("\n"));
    expect((await read([row(0, 500)]))[0]!.engine).toBe("Ollama");
  });
});

describe("the port of an engine on this server", () => {
  const SERVER = ["192.0.2.10", "198.51.100.1"];
  const INSIDE = ["198.51.100.2"];
  const cgroup = `/system.slice/docker-${ID_A}.scope`;
  const ENGINE = ["vllm", "serve", "example-model"];
  const SGLANG = ["python3", "-m", "sglang.launch_server", "--model-path", "example-model"];

  /** A network's table as the kernel prints it: each address twice, with the routes and the loopback around it. */
  const tableOf = (addresses: string[]) => {
    const leaves = addresses.map(
      (address) => `           |-- ${address}\n              /32 host LOCAL\n`,
    );
    const part = [
      "  +-- 0.0.0.0/0 3 0 5\n     |-- 0.0.0.0\n        /0 universe UNICAST\n",
      "     +-- 198.51.100.0/24 2 0 2\n        |-- 198.51.100.0\n           /24 link UNICAST\n",
      ...leaves,
      "        |-- 198.51.100.255\n           /32 link BROADCAST\n",
      "     +-- 127.0.0.0/8 2 0 2\n        |-- 127.0.0.0\n           /8 host LOCAL\n",
      "        |-- 127.0.0.1\n           /32 host LOCAL\n        |-- 127.0.0.53\n           /32 host LOCAL\n",
    ].join("");
    return `Main:\n${part}Local:\n${part}`;
  };
  const network = (of: number | "self", addresses: string[]) =>
    put(`proc/${of}/net/fib_trie`, tableOf(addresses));

  type Flags = Record<string, string | null>;
  /** A port forwarder; a flag that is null is left out. */
  function addForwarder(
    pid: number,
    flags: Flags = {},
    { uid = 0, comm = "docker-proxy", argv }: { uid?: number; comm?: string; argv?: string[] } = {},
  ) {
    const all: Flags = {
      proto: "tcp",
      "host-ip": "127.0.0.1",
      "host-port": "18000",
      "container-ip": INSIDE[0]!,
      "container-port": "8000",
      ...flags,
    };
    const pairs = Object.entries(all).flatMap(([name, value]) => (value === null ? [] : [`-${name}`, value]));
    addProcess(pid, { argv: argv ?? ["/usr/bin/docker-proxy", ...pairs, "-use-listen-fd"], uid, comm });
    put(`proc/${pid}/comm`, `${comm}\n`);
  }
  /** An engine whose first process is its container's first, and a renamed worker that holds the card. */
  function addContainer(argv = ENGINE, { pid = 100, id = ID_A, addresses = INSIDE } = {}) {
    const group = cgroup.replace(ID_A, id);
    addProcess(pid, { argv, uid: 0, cgroup: group, comm: "vllm" });
    addProcess(pid + 1, { argv: ["VLLM::Worker_TP0", ""], uid: 0, ppid: pid, cgroup: group, comm: "worker" });
    put(`cgroup${group}/cgroup.procs`, `${pid}\n${pid + 1}\n`);
    network(pid, addresses);
  }
  const portsOf = async (rows: CardProcess[], over: HolderSystem = {}) =>
    (await read(rows, { enginePorts: true, ...over })).map((holder) => holder.enginePort);
  const portOf = async () => (await portsOf([row(0, 101)]))[0];

  beforeEach(() => network("self", SERVER));

  test("the addresses of a network, without the loopback, each once", () => {
    expect([...addressesIn(tableOf(SERVER))].sort()).toEqual([...SERVER].sort());
    expect([...addressesIn("")]).toEqual([]);
    expect([...addressesIn("|-- 192.0.2.300x\n   /32 host LOCAL\n   /32 host LOCAL\n")]).toEqual([]);
    // The server's or its neighbour's: only the entries that are its own count.
    expect([...addressesIn("|-- 192.0.2.1\n   /32 link UNICAST\n|-- 192.0.2.2\n   /32 host LOCAL\n")]).toEqual(["192.0.2.2"]);
  });

  test("on the server's network it is the engine's own: from its flag, or its default", async () => {
    // The order of the addresses says nothing.
    network(100, [...SERVER].reverse());
    addProcess(100, { argv: [...ENGINE, "--port", "9000"] });
    addProcess(101, { argv: ["VLLM::Worker_TP0"], ppid: 100 });
    // Somebody else's forwarder is no matter here.
    addForwarder(300, { "container-port": "9000", "container-ip": SERVER[0]! });
    expect(await portOf()).toBe(9000);
    addProcess(100, { argv: ENGINE });
    expect(await portOf()).toBe(8000);
    addProcess(100, { argv: [...SGLANG, "--enable-metrics"] });
    expect(await portOf()).toBe(30_000);
    addProcess(100, { argv: ["llama-server", "-m", "example.gguf", "--port", "8080"] });
    expect(await portOf()).toBe(8080);
    for (const argv of [["llama-server", "-m", "example.gguf"], [...ENGINE, "--port", "0"], [...ENGINE, "--port"], ["python", "train.py"]]) {
      addProcess(100, { argv });
      expect([argv, await portOf()]).toEqual([argv, null]);
    }
  });

  test("a container on the server's network: the engine's own as well", async () => {
    addContainer([...ENGINE, "--port", "9000"], { addresses: SERVER });
    expect(await portOf()).toBe(9000);
  });

  test("a container with a network of its own: the port its forwarder has on the server", async () => {
    addContainer();
    addForwarder(300);
    expect(await portsOf([row(0, 101)])).toEqual([18_000]);
    // Also where it listens on every address, and with its flags in another order.
    addForwarder(300, { "host-ip": "0.0.0.0", "host-port": "8000" });
    expect(await portOf()).toBe(8000);
    addForwarder(300, {}, {
      argv: "/usr/bin/docker-proxy -use-listen-fd -container-port 8000 -host-port 65535 -container-ip 198.51.100.2 -host-ip 127.0.0.1 -proto tcp".split(" "),
    });
    expect(await portOf()).toBe(65_535);
    // The engine's own port is the one inside.
    addContainer([...ENGINE, "--port", "9000"]);
    expect(await portOf()).toBeNull();
    addForwarder(300, { "container-port": "9000" });
    expect(await portOf()).toBe(18_000);
  });

  test("of several forwarders that fit the lowest port, whoever comes first", async () => {
    addContainer();
    addForwarder(300, { "host-port": "18001" });
    addForwarder(301, { "host-port": "9100", "host-ip": "0.0.0.0" });
    addForwarder(302, { "host-port": "18002" });
    // Lower ones that do not fit.
    addForwarder(303, { "host-port": "80", "container-port": "80" });
    addForwarder(304, { "host-port": "81", "container-ip": "198.51.100.3" });
    expect(await portOf()).toBe(9100);
  });

  test("any address of its network will do", async () => {
    addContainer(ENGINE, { addresses: ["203.0.113.5", "198.51.100.2"] });
    addForwarder(300);
    expect(await portOf()).toBe(18_000);
  });

  test("not known without a forwarder that fits", async () => {
    addContainer();
    expect(await portOf()).toBeNull();
    const others: Array<[Flags, Parameters<typeof addForwarder>[2]?]> = [
      [{ "container-ip": "198.51.100.3" }],
      [{ "container-port": "8001" }],
      [{ proto: "udp" }],
      [{ "host-ip": "192.0.2.10" }],
      [{ "host-ip": "::" }],
      ...["0", "65536", "080", "x", "", "8000-8010"].map((port): [Flags] => [{ "host-port": port }]),
      [{ "container-port": "8000x" }],
      ...["proto", "host-ip", "host-port", "container-ip", "container-port"].map((flag): [Flags] => [{ [flag]: null }]),
      [{}, { uid: 1000 }],
      [{}, { comm: "docker-proxy2" }],
      [{}, { comm: "proxy" }],
      [{}, { comm: "docker-proxy\nx" }],
      [{}, { argv: [] }],
      [{}, { argv: ["/usr/bin/docker-proxy -proto tcp -host-ip 127.0.0.1 -host-port 1 -container-ip 198.51.100.2 -container-port 8000"] }],
    ];
    for (const [flags, more] of others) {
      addForwarder(300, flags, more);
      expect([flags, more, await portOf()]).toEqual([flags, more, null]);
    }
    addForwarder(300);
    expect(await portOf()).toBe(18_000);
    // One that has ended meanwhile, and one whose account cannot be read.
    rmSync(join(root, "proc/300/cmdline"));
    expect(await portOf()).toBeNull();
    addForwarder(300);
    rmSync(join(root, "proc/300/status"));
    expect(await portOf()).toBeNull();
  });

  test("not known while a network cannot be read, says nothing of the server's own, or is cut", async () => {
    addContainer(ENGINE, { addresses: SERVER });
    addForwarder(300, { "container-ip": SERVER[0]! });
    expect(await portOf()).toBe(8000);
    const filler = " ".repeat(1023) + "\n";
    for (const of of ["100", "self"]) {
      const path = `proc/${of}/net/fib_trie`;
      rmSync(join(root, path));
      expect([of, await portOf()]).toEqual([of, null]);
      put(path, tableOf(SERVER) + filler.repeat(1024));
      expect([of, await portOf()]).toEqual([of, null]);
      put(path, tableOf([]));
      expect([of, await portOf()]).toEqual([of, null]);
      put(path, tableOf(SERVER));
    }
    // No address on either side is not "the same network".
    network(100, []);
    network("self", []);
    expect(await portOf()).toBeNull();
  });

  test("the network is that of the engine's own process, not of the one that holds the card", async () => {
    addContainer();
    addForwarder(300);
    network(101, SERVER);
    expect(await portOf()).toBe(18_000);
  });

  test("an engine that ended keeps its port while it is listed; another one on that port is asked only after that", async () => {
    const asked: number[] = [];
    const reader = createEngineReader({
      fetchPage: async (port) => {
        asked.push(port);
        return null;
      },
    });
    const [ofA, ofB] = [ID_A, ID_B].map((id) => ({ id: `c:${id}`, engine: "vLLM", enginePort: 18_000, enginePage: true }));
    addContainer();
    addForwarder(300);
    const next = lists({ enginePorts: true });
    const alone = await next([row(0, 101)]);
    expect(alone).toMatchObject([ofA!]);
    end(100);
    end(101);
    // Dead and still listed: its page is asked for as before.
    expect(await next([row(0, 101)])).toEqual(alone);
    await reader.read(alone);
    expect(asked).toEqual([18_000]);
    addContainer(ENGINE, { pid: 200, id: ID_B });
    const both = await next([row(0, 101), row(1, 201)]);
    expect(both).toMatchObject([ofA!, ofB!]);
    await reader.read(both);
    expect(asked).toEqual([18_000]);
    const left = await next([row(1, 201)]);
    expect(left).toMatchObject([ofB!]);
    await reader.read(left);
    expect(asked).toEqual([18_000, 18_000]);
  });

  test("a new engine beside a known holder: the search for its forwarder opens no file of the known one", async () => {
    addProcess(400);
    const next = lists({ enginePorts: true });
    const [known] = await next([row(0, 400)]);
    addContainer();
    addForwarder(300);
    expect(await next([row(0, 400), row(1, 101)])).toMatchObject([known!, { engine: "vLLM", enginePort: 18_000 }]);
    expect(next.opened).toContain("proc/300/comm");
    expect(next.opened.filter((path) => path.startsWith("proc/400/"))).toEqual([]);
  });

  test("a worker that appears later has the engine and the port of its known parent, and no file of the parent is opened", async () => {
    addProcess(100, { argv: [...ENGINE, "--port", "9000"] });
    network(100, SERVER);
    const next = lists({ enginePorts: true });
    const [parent] = await next([row(0, 100)]);
    expect(parent).toMatchObject({ engine: "vLLM", enginePort: 9000, enginePage: true });
    addProcess(101, { argv: ["VLLM::Worker_TP0"], ppid: 100 });
    // One of another account has the engine of nobody.
    addProcess(102, { argv: ["worker"], ppid: 100, uid: 0 });
    const { engine, model, settings, enginePort, enginePage } = parent!;
    expect(await next([row(0, 100), row(1, 101), row(2, 102)])).toMatchObject([
      { id: "p:100:10000" },
      { id: "p:101:10100", program: "VLLM::Worker_TP0", engine, model, settings, enginePort, enginePage },
      { id: "p:102:10200", account: "root", engine: null, enginePort: null, enginePage: false },
    ]);
    expect(next.opened).toEqual([
      "passwd",
      ...["101", "102"].flatMap((pid) => ["cgroup", "cmdline", "stat", "status"].map((name) => `proc/${pid}/${name}`)),
      "proc/stat",
    ]);
  });

  test("a second list opens nothing for a port either; one that the first read missed stays unknown", async () => {
    addContainer();
    const next = lists({ enginePorts: true });
    const first = await next([row(0, 101)]);
    expect(first).toMatchObject([{ engine: "vLLM", enginePort: null, enginePage: true }]);
    // The engine's own process is looked at, the server's network, and every process in search of a forwarder.
    for (const path of ["proc/self/net/fib_trie", "proc/100/net/fib_trie", "proc/100/comm", "proc/101/comm"]) {
      expect(next.opened).toContain(path);
    }
    addForwarder(300);
    for (let i = 0; i < 2; i++) {
      expect(await next([row(0, 101)])).toEqual(first);
      expect(next.opened).toEqual([]);
    }
    // Nor is it asked again after a pause.
    expect(await next([row(0, 101)], { check: true })).toEqual(first);
    expect(next.opened).toEqual(["proc/101/stat"]);
    // Whoever is read now is told it.
    expect(await read([row(0, 101)], { enginePorts: true })).toMatchObject([{ enginePort: 18_000 }]);
  });

  test("two containers, each with its own forwarder; a plain program has none", async () => {
    addContainer();
    addContainer(ENGINE, { pid: 200, id: ID_B, addresses: ["198.51.100.3"] });
    addProcess(400);
    network(400, SERVER);
    addForwarder(300);
    addForwarder(301, { "container-ip": "198.51.100.3", "host-port": "18001" });
    expect(await portsOf([row(0, 101), row(1, 201), row(2, 400)])).toEqual([18_000, 18_001, null]);
  });

  test("nothing but the number leaves: no address, no word of the forwarder", async () => {
    addContainer();
    addForwarder(300);
    const [holder] = await read([row(0, 101)], { enginePorts: true });
    expect(holder!.enginePort).toBe(18_000);
    expect(JSON.stringify(holder)).not.toMatch(/172\.17|docker-proxy|192\.0/);
    const [without] = await read([row(0, 101)]);
    expect(holder).toEqual({ ...without!, enginePort: 18_000 });
  });

  test("unless it is asked for, it is not known and none of those files is opened", async () => {
    addContainer();
    addContainer(ENGINE, { pid: 200, id: ID_B, addresses: SERVER });
    addForwarder(300);
    const rows = [row(0, 101), row(1, 201)];
    expect(await portsOf(rows)).toEqual([18_000, 8000]);
    // A pipe without a writer in the place of each: whoever opens one hangs.
    for (const path of ["100/net/fib_trie", "200/net/fib_trie", "self/net/fib_trie", "300/comm", "300/cmdline", "300/status"]) {
      rmSync(join(root, "proc", path));
      expect(Bun.spawnSync(["mkfifo", join(root, "proc", path)]).exitCode).toBe(0);
    }
    for (const over of [{}, { enginePorts: false }]) {
      expect((await read(rows, over)).map((holder) => holder.enginePort)).toEqual([null, null]);
    }
  });

  test("the forwarders are looked for only when a holder needs one", async () => {
    addContainer(ENGINE, { addresses: SERVER });
    addProcess(400);
    addForwarder(300);
    rmSync(join(root, "proc/300/comm"));
    expect(Bun.spawnSync(["mkfifo", join(root, "proc/300/comm")]).exitCode).toBe(0);
    expect(await portsOf([row(0, 101), row(1, 400)])).toEqual([8000, null]);
    // Nor for an engine whose own port is not known.
    addContainer([...ENGINE, "--port", "x"]);
    expect(await portOf()).toBeNull();
  });

  test("a command line that was cut names no port, whether or not one stands before the cut", async () => {
    network(100, SERVER);
    const filler = ["--other", "x".repeat(16 * 1024)];
    for (const argv of [[...ENGINE, ...filler, "--port", "9000"], [...ENGINE, "--port", "9000", ...filler, "--uds", "/run/x"]]) {
      addProcess(100, { argv });
      expect(await portsOf([row(0, 100)])).toEqual([null]);
    }
  });

  test("a forwarder whose command line was cut is none: a flag behind the cut may say otherwise", async () => {
    addContainer();
    addForwarder(300);
    expect(await portOf()).toBe(18_000);
    const flags = "-proto tcp -host-ip 127.0.0.1 -host-port 18000 -container-ip 198.51.100.2 -container-port 8000".split(" ");
    addForwarder(300, {}, { argv: ["/usr/bin/docker-proxy", ...flags, "-x", "y".repeat(16 * 1024), "-host-port", "18001"] });
    expect(await portOf()).toBeNull();
  });

  test("an SGLang without its metrics switch tells its port, is never asked, and stands in the way of who else names that port", async () => {
    const asked: number[] = [];
    const reader = createEngineReader({
      fetchPage: async (port) => {
        asked.push(port);
        return null;
      },
    });
    const askedOf = async (...lines: string[][]) => {
      asked.length = 0;
      lines.forEach((argv, i) => {
        addProcess(100 + i, { argv: [...argv, "--port", "30001"] });
        network(100 + i, SERVER);
      });
      const holders = await read(lines.map((_, i) => row(i, 100 + i)), { enginePorts: true });
      await reader.read(holders);
      return [holders.map(({ enginePort, enginePage }) => [enginePort, enginePage]), [...asked]];
    };
    const [without, withPage] = [[30_001, false], [30_001, true]];
    expect(await askedOf(SGLANG)).toEqual([[without], []]);
    expect(await askedOf([...SGLANG, "--enable-metrics=false"])).toEqual([[without], []]);
    expect(await askedOf([...SGLANG, "--enable-metrics"])).toEqual([[withPage], [30_001]]);
    expect(await askedOf(ENGINE, SGLANG)).toEqual([[withPage, without], []]);
    expect(await askedOf(ENGINE)).toEqual([[withPage], [30_001]]);
  });
});

test("holders come by their lowest card, then by id; no rows are no holders", async () => {
  addProcess(30);
  addProcess(20);
  addProcess(10, { cgroup: `/docker/${ID_B}` });
  const holders = await read([row(3, 10), row(2, 30), row(0, 30), row(0, 20)]);
  expect(holders.map((holder) => holder.id)).toEqual(["p:20:2000", "p:30:3000", `c:${ID_B}`]);
  expect(await read([])).toEqual([]);
});

describe("a process that is read once", () => {
  const cgroup = `/docker/${ID_A}`;
  const procs = `cgroup${cgroup}/cgroup.procs`;

  test("a second list with the same processes opens no file; the cards and the memory are the driver's of now", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-model", "--dtype", "auto"], uid: 0, cgroup });
    addProcess(51, { argv: ["worker"], uid: 0, cgroup });
    addProcess(60, { argv: ["python"] });
    put(procs, "50\n51\n");
    const next = lists();
    const [container, plain] = await next([row(0, 51), row(1, 60)]);
    expect(container).toMatchObject({ engine: "vLLM", program: "worker", account: "root", startedAtS: BOOT_S + 50 });
    expect(plain).toMatchObject({ id: "p:60:6000", program: "python", account: "demo" });
    expect(new Set(next.opened).size).toBe(next.opened.length);
    expect(next.opened).toContain("proc/51/cmdline");
    // Whatever the files say by now.
    addProcess(50, { argv: ["ollama"], cgroup });
    addProcess(60, { argv: ["other"], uid: 0 });
    expect(await next([row(2, 51, { memoryUsedBytes: GIB }), row(1, 60), row(3, 60)])).toEqual([
      {
        ...plain!,
        cards: [
          { index: 1, memoryUsedBytes: 2 * GIB, processes: 1 },
          { index: 3, memoryUsedBytes: 2 * GIB, processes: 1 },
        ],
      },
      { ...container!, cards: [{ index: 2, memoryUsedBytes: GIB, processes: 1 }] },
    ]);
    expect(next.opened).toEqual([]);
  });

  test("a new process is read whole, each file once, and nothing of the known one beside it", async () => {
    addProcess(60);
    addProcess(61, { argv: ["ollama"] });
    const next = lists();
    await next([row(0, 60)]);
    expect(await next([row(0, 60), row(1, 61), row(2, 61)])).toMatchObject([
      { id: "p:60:6000" },
      { id: "p:61:6100", engine: "Ollama", program: "ollama", account: "demo", own: true, startedAtS: BOOT_S + 61 },
    ]);
    expect(next.opened).toEqual([
      "passwd",
      "proc/61/cgroup",
      "proc/61/cmdline",
      "proc/61/stat",
      "proc/61/status",
      "proc/stat",
    ]);
  });

  test("a new process of a known container is read with those not read yet, and their engine replaces the old one", async () => {
    addProcess(100, { argv: ["sh"], uid: 0, cgroup });
    addProcess(101, { argv: ["vllm", "serve", "example-model", "--max-num-seqs", "8"], uid: 0, cgroup });
    put(procs, "100\n101\n");
    const next = lists();
    expect(await next([row(0, 101)])).toMatchObject([{ engine: "vLLM", startedAtS: BOOT_S + 100 }]);
    addProcess(120, { argv: ["llama-server", "-m", "another-model.gguf"], uid: 0, cgroup });
    addProcess(121, { argv: ["worker"], uid: 0, cgroup });
    put(procs, "100\n101\n120\n121\n");
    const rows = [row(0, 101), row(1, 121)];
    const after = await next(rows);
    expect(after).toMatchObject([
      {
        id: `c:${ID_A}`,
        engine: "llama.cpp",
        model: "another-model.gguf",
        settings: [],
        // Its first process still runs, so the container is as old as before.
        startedAtS: BOOT_S + 100,
        cards: [{ index: 0 }, { index: 1 }],
      },
    ]);
    expect(next.opened).toEqual([
      procs,
      "passwd",
      "proc/120/cmdline",
      "proc/120/stat",
      "proc/121/cgroup",
      "proc/121/cmdline",
      "proc/121/stat",
      "proc/121/status",
      "proc/stat",
    ]);
    expect(await next(rows)).toEqual(after);
    expect(next.opened).toEqual([]);
  });

  test("a known process whose container was not read is not read with a new one of that container", async () => {
    addProcess(50, { argv: ["ollama"], cgroup });
    rmSync(join(root, "proc/50/cgroup"));
    const next = lists();
    const [known] = await next([row(0, 50)]);
    expect(known).toMatchObject({ id: "p:50:5000", kind: "process" });
    addProcess(60, { argv: ["worker"], cgroup });
    put(procs, "50\n60\n");
    expect(await next([row(0, 50), row(1, 60)])).toMatchObject([known!, { id: `c:${ID_A}`, engine: null }]);
    expect(next.opened.filter((path) => path.startsWith("proc/50/"))).toEqual([]);
  });

  test("a new process outside a container does not get the engine of a known parent inside one", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-model"], uid: 0, cgroup });
    addProcess(51, { argv: ["worker"], ppid: 50, cgroup });
    put(procs, "50\n51\n");
    const next = lists();
    expect(await next([row(0, 51)])).toMatchObject([{ engine: "vLLM", account: "demo" }]);
    // The parent's account is its own, the engine's is not.
    addProcess(60, { argv: ["helper"], ppid: 51, cgroup });
    rmSync(join(root, "proc/60/cgroup"));
    expect(await next([row(0, 51), row(1, 60)])).toMatchObject([
      { id: `c:${ID_A}`, engine: "vLLM" },
      { id: "p:60:6000", account: "demo", engine: null, model: null, enginePage: false },
    ]);
    expect(next.opened.filter((path) => path.startsWith("proc/51/"))).toEqual([]);
  });

  test("a number that another process has by the time it is listed does not keep the old start", async () => {
    for (const groupIsRead of [true, false]) {
      addProcess(40, { argv: ["sh"], cgroup });
      addProcess(51, { argv: ["worker"], cgroup });
      put(procs, "40\n51\n");
      const next = lists();
      expect(await next([row(0, 51)])).toMatchObject([{ startedAtS: BOOT_S + 40 }]);
      addProcess(40, { argv: ["python"], ticks: 99_000, cgroup });
      if (!groupIsRead) rmSync(join(root, "cgroup"), { recursive: true });
      // The oldest one that is still there is the known one beside it.
      expect(await next([row(0, 51), row(0, 40)])).toMatchObject([{ program: "worker", startedAtS: BOOT_S + 51 }]);
      expect(next.opened.filter((path) => path.startsWith("proc/51/"))).toEqual([]);
    }
  });

  test("a number read anew whose start cannot be read proves nothing: the old start stands", async () => {
    addProcess(40, { argv: ["sh"], cgroup });
    addProcess(51, { argv: ["worker"], cgroup });
    put(procs, "40\n51\n");
    const next = lists();
    expect(await next([row(0, 51)])).toMatchObject([{ startedAtS: BOOT_S + 40 }]);
    rmSync(join(root, "proc/40/stat"));
    expect(await next([row(0, 51), row(0, 40)])).toMatchObject([{ startedAtS: BOOT_S + 40 }]);
  });

  test("a new process that names no engine leaves its container the one it had", async () => {
    addProcess(100, { argv: ["vllm", "serve", "example-model"], cgroup });
    const next = lists();
    const [before] = await next([row(0, 100)]);
    addProcess(130, { argv: ["worker"], cgroup });
    const cards = [
      { index: 0, memoryUsedBytes: 2 * GIB, processes: 1 },
      { index: 1, memoryUsedBytes: 2 * GIB, processes: 1 },
    ];
    expect(await next([row(0, 100), row(1, 130)])).toEqual([{ ...before!, cards }]);
  });

  test("one that left and comes back under its number with another start is a new one", async () => {
    addProcess(50, { argv: ["ollama"] });
    addProcess(60);
    const next = lists();
    expect(await next([row(0, 50), row(1, 60)])).toMatchObject([{ id: "p:50:5000", engine: "Ollama" }, { id: "p:60:6000" }]);
    await next([row(1, 60)]);
    expect(next.opened).toEqual([]);
    addProcess(50, { argv: ["tritonserver"], uid: 0, ticks: 99_000 });
    expect(await next([row(0, 50), row(1, 60)])).toMatchObject([
      { id: "p:50:99000", engine: "Triton", account: "root", startedAtS: BOOT_S + 990 },
      { id: "p:60:6000" },
    ]);
    expect(next.opened).toContain("proc/50/cmdline");
    expect(next.opened.filter((path) => path.startsWith("proc/60/"))).toEqual([]);
  });

  test("after lists that were missed one file per process is read, and with the same start the facts stay", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-model"], cgroup });
    addProcess(51, { argv: ["worker"], cgroup });
    addProcess(60);
    put(procs, "50\n51\n");
    const next = lists();
    const rows = [row(0, 51), row(1, 51), row(2, 60)];
    const first = await next(rows);
    rmSync(join(root, "proc/51/cmdline"));
    rmSync(join(root, "proc/60/status"));
    expect(await next(rows, { check: true })).toEqual(first);
    expect(next.opened).toEqual(["proc/51/stat", "proc/60/stat"]);
    expect(await next(rows)).toEqual(first);
    expect(next.opened).toEqual([]);
  });

  test("after lists that were missed another start, or none, is a new process", async () => {
    addProcess(50, { argv: ["ollama"] });
    addProcess(60, { argv: ["ollama"], cgroup });
    addProcess(61, { argv: ["worker"], cgroup });
    const next = lists();
    const rows = [row(0, 50), row(1, 60), row(2, 61)];
    expect(await next(rows)).toMatchObject([{ id: "p:50:5000" }, { id: `c:${ID_A}`, engine: "Ollama" }]);
    addProcess(50, { argv: ["tritonserver"], ticks: 99_000 });
    end(60);
    const alone = { id: "p:60:?", kind: "process", container: null, engine: null, program: null } as const;
    expect(await next(rows, { check: true })).toMatchObject([
      { id: "p:50:99000", engine: "Triton" },
      alone,
      // What is known of the container stays with the process that is the same.
      { id: `c:${ID_A}`, engine: "Ollama", program: "worker", cards: [{ index: 2, processes: 1 }] },
    ]);
    expect(next.opened.filter((path) => path.startsWith("proc/61/"))).toEqual(["proc/61/stat"]);
  });

  test("what the first read missed is not known for as long as the process is listed, and is not asked again", async () => {
    addProcess(50, { argv: ["ollama"] });
    for (const file of ["cmdline", "status"]) rmSync(join(root, "proc/50", file));
    const next = lists();
    const first = await next([row(0, 50)]);
    expect(first).toMatchObject([{ id: "p:50:5000", account: null, own: false, engine: null, model: null, program: null }]);
    addProcess(50, { argv: ["ollama"] });
    for (let i = 0; i < 3; i++) {
      expect(await next([row(0, 50)])).toEqual(first);
      expect(next.opened).toEqual([]);
    }
    expect(await next([row(0, 50)], { check: true })).toEqual(first);
    expect(next.opened).toEqual(["proc/50/stat"]);
    // Listed anew it is read anew.
    await next([]);
    expect(await next([row(0, 50)])).toMatchObject([{ engine: "Ollama", account: "demo" }]);
  });

  test("an engine that stops opens no file: not when its process leaves the list, nor when all have", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-model"], uid: 0, cgroup });
    addProcess(51, { argv: ["worker"], cgroup });
    put(procs, "50\n51\n");
    const next = lists();
    expect(await next([row(0, 50), row(0, 51)])).toMatchObject([{ engine: "vLLM", program: "vllm", account: "root" }]);
    end(50);
    put(procs, "51\n");
    // Its container is not read again, so what was known of it stays with the worker.
    expect(await next([row(0, 51)])).toMatchObject([
      { engine: "vLLM", model: "example-model", program: "worker", account: "demo", startedAtS: BOOT_S + 50 },
    ]);
    expect(next.opened).toEqual([]);
    expect(await next([])).toEqual([]);
    expect(next.opened).toEqual([]);
  });
});

describe("a process that the table no longer has", () => {
  const cgroup = `/docker/${ID_A}`;

  test("stays with its container for as long as it is listed, engine and page too, with the cards of now", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-model"], uid: 0, cgroup });
    addProcess(51, { argv: ["worker"], uid: 0, cgroup });
    put(`cgroup${cgroup}/cgroup.procs`, "50\n51\n");
    const next = lists();
    const [before] = await next([row(0, 51), row(1, 51)]);
    expect(before).toMatchObject({ id: `c:${ID_A}`, engine: "vLLM", program: "worker", enginePage: true });
    end(50);
    end(51);
    rmSync(join(root, "cgroup"), { recursive: true });
    for (let i = 0; i < 3; i++) {
      expect(await next([row(1, 51, { memoryUsedBytes: GIB, name: "[Not Found]" })])).toEqual([
        { ...before!, cards: [{ index: 1, memoryUsedBytes: GIB, processes: 1 }] },
      ]);
      expect(next.opened).toEqual([]);
    }
    // Forgotten once it has left the list.
    await next([]);
    expect(await next([row(1, 51)])).toMatchObject([
      { id: "p:51:?", kind: "process", container: null, engine: null, program: null },
    ]);
  });

  test("changes nothing of a container whose other processes still run", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-model", "--max-num-seqs", "8"], uid: 0, cgroup });
    addProcess(51, { argv: ["worker"], cgroup });
    const next = lists();
    const rows = [row(0, 50), row(1, 50), row(1, 51)];
    const before = await next(rows);
    expect(before).toMatchObject([
      {
        engine: "vLLM",
        model: "example-model",
        settings: [{ name: "max-num-seqs", value: "8" }],
        startedAtS: BOOT_S + 50,
        account: "root",
        cards: [
          { index: 0, memoryUsedBytes: 2 * GIB, processes: 1 },
          { index: 1, memoryUsedBytes: 4 * GIB, processes: 2 },
        ],
      },
    ]);
    end(50);
    for (let i = 0; i < 2; i++) {
      expect(await next(rows)).toEqual(before);
      expect(next.opened).toEqual([]);
    }
  });

  test("a container that was started again names its engine of now, also when only its worker holds a card", async () => {
    addProcess(50, { argv: ["vllm", "serve", "example-model", "--max-num-seqs", "8"], uid: 0, cgroup });
    const next = lists();
    expect(await next([row(0, 50)])).toMatchObject([
      { engine: "vLLM", program: "vllm", account: "root", own: false, settings: [{ name: "max-num-seqs", value: "8" }] },
    ]);
    end(50);
    addProcess(70, { argv: ["llama-server", "-m", "another-model.gguf"], cgroup });
    addProcess(71, { argv: ["worker"], cgroup });
    put(`cgroup${cgroup}/cgroup.procs`, "70\n71\n");
    // Nothing of the engine before is left, not even a setting that the one of now does not name.
    expect(await next([row(0, 50), row(0, 71)])).toMatchObject([
      {
        id: `c:${ID_A}`,
        engine: "llama.cpp",
        model: "another-model.gguf",
        settings: [],
        enginePage: true,
        // The ended process comes first by its age, and still says nothing here.
        program: "worker",
        account: "demo",
        own: true,
        startedAtS: BOOT_S + 70,
      },
    ]);
  });

  test("a container that was started again shows its settings of now, whichever row comes first", async () => {
    const start = (pid: number, most: string) =>
      addProcess(pid, { argv: ["vllm", "serve", "example-model", "--max-num-seqs", most], cgroup });
    for (const pids of [[50, 70], [70, 50]]) {
      start(50, "8");
      const next = lists();
      expect(await next([row(0, 50)])).toMatchObject([{ settings: [{ name: "max-num-seqs", value: "8" }] }]);
      end(50);
      start(70, "16");
      expect(await next(pids.map((pid) => row(0, pid)))).toMatchObject([
        {
          id: `c:${ID_A}`,
          startedAtS: BOOT_S + 70,
          settings: [{ name: "max-num-seqs", value: "16" }],
          enginePage: true,
          cards: [{ index: 0, memoryUsedBytes: 4 * GIB, processes: 2 }],
        },
      ]);
      end(70);
    }
  });

  test("stays the process it was outside a container too", async () => {
    addProcess(60, { argv: ["ollama"] });
    const next = lists();
    const before = await next([row(0, 60)]);
    expect(before).toMatchObject([{ id: "p:60:6000", engine: "Ollama", account: "demo", enginePage: true }]);
    end(60);
    for (let i = 0; i < 2; i++) expect(await next([row(0, 60)])).toEqual(before);
  });

  test("one that cannot be read and was in no list before is a holder of its own", async () => {
    addProcess(50, { argv: ["ollama"], cgroup });
    const next = lists();
    await next([row(0, 50)]);
    const alone = { id: "p:99:?", kind: "process", container: null, account: null, program: "python3" };
    const rows = [row(0, 50), row(1, 99, { name: "/usr/bin/python3" })];
    // So it stays, list after list, where the host hides the processes of others.
    for (let i = 0; i < 3; i++) expect(await next(rows)).toMatchObject([{ id: `c:${ID_A}` }, alone]);
  });

  test("a number that another process got between two lists is not noticed until it leaves the list", async () => {
    addProcess(50, { argv: ["ollama"], cgroup });
    const next = lists();
    const before = await next([row(0, 50)]);
    end(50);
    addProcess(50, { argv: ["python"], ticks: 99_000 });
    expect(await next([row(0, 50)])).toEqual(before);
    await next([]);
    expect(await next([row(0, 50)])).toMatchObject([{ id: "p:50:99000", container: null, engine: null }]);
    // Read again, it tells what is left of it in the table.
    for (const file of ["cgroup", "stat", "cmdline"]) rmSync(join(root, "proc/50", file));
    expect(await next([row(0, 50)], { check: true })).toMatchObject([{ id: "p:50:?", program: null, account: "demo" }]);
  });
});
