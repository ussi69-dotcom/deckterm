import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { containerIn, engineOf, holdersOf, type CardProcess } from "./host-monitor-holders";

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

const read = (rows: CardProcess[]) =>
  holdersOf(rows, {
    procRoot: join(root, "proc"),
    cgroupRoot: join(root, "cgroup"),
    passwdPath: join(root, "passwd"),
    ownUid: 1000,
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
    });
    expect(
      words("python3 -m sglang.launch_server --model-path example-org/example-model --tp-size 4 --mem-fraction-static 0.8"),
    ).toEqual({
      engine: "SGLang",
      model: "example-org/example-model",
      settings: [
        { name: "tp", value: "4" },
        { name: "mem-fraction-static", value: "0.8" },
      ],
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
    });
  });

  test("TGI, Ollama and Triton", () => {
    expect(words("text-generation-launcher --model-id example-org/example-model --num-shard 2")).toEqual({
      engine: "TGI",
      model: "example-org/example-model",
      settings: [{ name: "num-shard", value: "2" }],
    });
    expect(words("/usr/bin/ollama runner --model /x --port 1")).toEqual({
      engine: "Ollama",
      model: null,
      settings: [],
    });
    expect(words("tritonserver --model-repository /x")).toEqual({
      engine: "Triton",
      model: null,
      settings: [],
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
    });
    expect(engineOf(["vllm", "serve", "a\u001b[31m"])!.model).toBeNull();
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

test("holders come by their lowest card, then by id; no rows are no holders", async () => {
  addProcess(30);
  addProcess(20);
  addProcess(10, { cgroup: `/docker/${ID_B}` });
  const holders = await read([row(3, 10), row(2, 30), row(0, 30), row(0, 20)]);
  expect(holders.map((holder) => holder.id)).toEqual(["p:20:2000", "p:30:3000", `c:${ID_B}`]);
  expect(await read([])).toEqual([]);
});
