#!/usr/bin/env node
/**
 * Void's remote runner: a small, dependency-free program the app copies onto a remote host (main/ssh/runner.ts) and runs over
 * ssh, to run a coding agent there on the app's behalf. It speaks newline-delimited JSON-RPC on stdin/stdout, the same shape
 * the app uses elsewhere (cli-agents/rpc.ts): a `request` is {jsonrpc,id,method,params}; each line of its stdout is either a
 * response {id,result} / {id,error}, or a notification {method,params}. It runs with ELECTRON_RUN_AS_NODE or any Node 18+.
 *
 * What it does, kept small on purpose: the agent's own program (claude, codex, …) is already on the host and signed in there;
 * the app's tools reach it over a reverse-forwarded MCP URL. The runner only starts it, carries its stdio/exit, and mirrors the
 * host's side of a worktree (read/write files, run git) so the app can keep its local copy in step.
 */
import { spawn, execFile } from "node:child_process";
import { readFile, writeFile, rm, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const VERSION = 1;

/** Running children, by id: stopped together, and all as the runner ends. */
const children = new Map();
/** Their stdout buffers, read a line at a time. */
const stdins = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const notify = (method, params) => send({ method, params });
const reply = (id, result) => send({ id, result });
const error = (id, message, code = -32603) => send({ id, error: { code, message } });

const fail = (value) => (value instanceof Error ? value.message : String(value ?? "failed"));

function readLines(stream, onLine) {
  let carry = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    carry += chunk;
    let next;
    while ((next = carry.indexOf("\n")) >= 0) {
      const line = carry.slice(0, next).replace(/\r$/, "");
      carry = carry.slice(next + 1);
      onLine(line);
    }
  });
  return () => onLine(carry ? carry.replace(/\r$/, "") : carry);
}

/** Starts a program on the host. The app reads its output as `out` notifications; it sends `in` requests which are its stdin. */
async function start(command, cwd, env) {
  const id = randomUUID();
  const child = spawn(command, { cwd, env, shell: true, stdio: ["pipe", "pipe", "pipe"] });
  children.set(id, child);
  child.on("error", (err) => notify("exit", { id, code: null, signal: null, failed: fail(err) }));
  child.on("close", (code, signal) => {
    children.delete(id);
    notify("exit", { id, code, signal: signal ?? null, failed: null });
  });
  const flush = readLines(child.stdout, (line) => notify("out", { id, line }));
  readLines(child.stderr, (line) => notify("err", { id, line }));
  child.stdout.on("end", flush);
  child.on("spawn", () => reply(id, { pid: child.pid }));
  return id;
}

function stopChild(id) {
  const child = children.get(id);
  if (!child) return false;
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), 3000).unref();
  return true;
}

function writeChild(id, line) {
  const child = children.get(id);
  if (!child || !child.stdin.writable) return false;
  child.stdin.write(`${line}\n`);
  return true;
}

/** A short command, awaited: its stdout, stderr and exit code. */
function exec(command, cwd, env, timeout) {
  return new Promise((resolve) => {
    execFile(command, { cwd, env, shell: true, maxBuffer: 256 * 1024 * 1024, timeout: timeout || 0 }, (err, stdout, stderr) => {
      if (err && err.code === "ETIMEDOUT") return resolve({ code: "ETIMEDOUT", stdout: "", stderr: "timed out" });
      resolve({ code: err && err.code !== undefined ? err.code : err ? 1 : 0, stdout, stderr: stderr ?? "" });
    });
  });
}

/** A file's bytes as base64 (or null if it isn't a file / doesn't exist). */
async function readBase64(file) {
  const s = await stat(file).catch(() => null);
  if (!s || !s.isFile()) return null;
  return (await readFile(file)).toString("base64");
}

/** Writes bytes (base64) to a file, making its folders. */
async function writeBase64(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.from(data, "base64"));
}

/** A path resolved within a root (no `..` can leave it), for reads/writes the app asks for. */
function within(root, file) {
  const abs = path.resolve(root, file);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error("outside the root");
  return abs;
}

const handlers = {
  initialize: async (params) => ({ version: VERSION, platform: process.platform, arch: process.arch, home: process.env.HOME ?? "~", cwd: process.cwd() }),
  ping: async () => ({ pong: true }),
  start: async (params) => ({ id: await start(params.command, params.cwd, params.env ?? {}) }),
  stop: async (params) => ({ stopped: stopChild(params.id) }),
  input: async (params) => ({ written: writeChild(params.id, params.line) }),
  exec: async (params) => await exec(params.command, params.cwd, params.env ?? {}, params.timeout),
  read: async (params) => ({ data: await readBase64(within(params.cwd, params.file)) }),
  write: async (params) => {
    await writeBase64(within(params.cwd, params.file), params.data);
    return { ok: true };
  },
  rm: async (params) => {
    await rm(within(params.cwd, params.file), { recursive: true, force: true });
    return { ok: true };
  },
  /** Who's still running, so a crash's leftovers are known (a reaper the app can act on). */
  children: async () => ({ ids: [...children.keys()] }),
};

readLines(process.stdin, (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const method = message.method;
  if (method === undefined) return;
  const run = handlers[method];
  if (!run) return error(message.id, `Unknown method: ${method}`, -32601);
  Promise.resolve()
    .then(() => run(message.params ?? {}))
    .then((result) => reply(message.id, result))
    .catch((err) => error(message.id, fail(err)));
});

process.on("exit", () => {
  for (const child of children.values()) child.kill("SIGKILL");
});
