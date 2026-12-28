import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { RemoteFolder, RemoteHost, RemoteHostInput, RemoteHostSummary } from "../../shared/ssh";
import type { Handlers } from "../ipc";
import { readJson, writeJson } from "../store";
import { connect, readFingerprint, run } from "./connection";
import { hostPassword, saveHostPassword } from "./secrets";

/**
 * The remote hosts the app can run a session on, as the user added them, in ssh-hosts.json (their key paths and fingerprints
 * too; nothing a remote can see). Looked up by a thread's hostId (shared/ssh.ts) when its agent's turn runs (cli-agents/reply.ts).
 */

const Host = z.object({
  id: z.string(),
  name: z.string(),
  host: z.string(),
  user: z.string(),
  port: z.number(),
  keyPath: z.string(),
  fingerprint: z.string(),
  reachable: z.boolean(),
  lastSeen: z.number(),
  mirrorRoot: z.string(),
});
type Host = z.infer<typeof Host>;

export const toHost = (value: unknown): RemoteHost | null => {
  const parsed = Host.safeParse(value);
  return parsed.success ? parsed.data : null;
};

const summary = (host: RemoteHost): RemoteHostSummary => ({
  id: host.id,
  name: host.name,
  address: `${host.user ? `${host.user}@` : ""}${host.host}:${host.port}`,
  reachable: host.reachable,
  lastSeen: host.lastSeen,
});

/** What the page can ask for: the hosts added, and to add, test, and remove one. */
export function sshHandlers(dir: string) {
  const file = () => `${dir}/ssh-hosts.json`;
  const list = async (): Promise<RemoteHost[]> => {
    const saved = await readJson<unknown>(file()).catch(() => null);
    if (!Array.isArray(saved)) return [];
    return saved.flatMap((each) => {
      const host = toHost(each);
      return host ? [host] : [];
    });
  };
  const save = async (hosts: RemoteHost[]) => writeJson(file(), hosts);

  const touch = async (host: RemoteHost, password: string | null): Promise<{ host: RemoteHost; error: string }> => {
    try {
      await connect(dir, host, password);
      const fingerprint = (await readFingerprint(dir, host.id)) || host.fingerprint;
      return { host: { ...host, fingerprint, reachable: true, lastSeen: Date.now() }, error: "" };
    } catch (err) {
      return { host: { ...host, reachable: false, lastSeen: Date.now() }, error: err instanceof Error ? err.message : String(err) };
    }
  };

  return {
    sshHosts: async (): Promise<RemoteHostSummary[]> => {
      const hosts = await list();
      return hosts.map(summary);
    },
    sshAddHost: async (input: RemoteHostInput): Promise<RemoteHostSummary> => {
      const id = randomUUID();
      const { password, ...rest } = input;
      const host: RemoteHost = { id, fingerprint: "", reachable: false, lastSeen: 0, ...rest, port: input.port || 22 };
      const checked = await touch(host, password ?? null);
      await saveHostPassword(dir, id, password ?? "");
      const hosts = await list();
      await save([...hosts, checked.host]);
      return summary(checked.host);
    },
    sshTestHost: async (input: RemoteHostInput): Promise<{ reachable: boolean; fingerprint: string; error: string }> => {
      const { password, ...rest } = input;
      const host: RemoteHost = { id: randomUUID(), fingerprint: "", reachable: false, lastSeen: 0, ...rest, port: input.port || 22 };
      const checked = await touch(host, password ?? null);
      return { reachable: checked.host.reachable, fingerprint: checked.host.fingerprint, error: checked.error };
    },
    sshRemoveHost: async (id: string): Promise<void> => {
      await saveHostPassword(dir, id, "");
      const hosts = (await list()).filter((host) => host.id !== id);
      await save(hosts);
    },
    sshListFolders: async (hostId: string, root: string): Promise<RemoteFolder[]> => {
      const host = await hostByIdLocal(hostId);
      if (!host) throw new Error("Host not found.");
      return listFolders(dir, host, root, await hostPassword(dir, hostId));
    },
  } satisfies Partial<Handlers>;

  async function hostByIdLocal(id: string): Promise<RemoteHost | null> {
    return (await list()).find((h) => h.id === id) ?? null;
  }
}

/** A host by id, or null (added in another run, since removed). */
export async function hostById(dir: string, id: string | null | undefined): Promise<RemoteHost | null> {
  if (!id) return null;
  const saved: unknown = await readJson<unknown>(`${dir}/ssh-hosts.json`).catch(() => null);
  if (!Array.isArray(saved)) return null;
  for (const each of saved) {
    const host = toHost(each);
    if (host?.id === id) return host;
  }
  return null;
}

/** The folders under a host's `root`, for a session's remote folder picker: its subfolders, and a parent to go up (on this computer). */
async function listFolders(dir: string, host: RemoteHost, root: string, password: string | null): Promise<RemoteFolder[]> {
  const base = root.trim().replace(/\/$/, "") || host.mirrorRoot || "~";
  const quoted = base.replace(/'/g, `'\\''`);
  const { stdout } = await run(dir, host, `ls -A1p ${quoted} 2>/dev/null`, { timeout: 10_000, password }).catch(() => ({ stdout: "" }));
  const folders: RemoteFolder[] = [];
  // A parent entry, unless the user is already at a root (~, /, or a home's first level).
  const parent = base === "~" || base === "/" ? "" : base.slice(0, base.lastIndexOf("/")) || "/";
  if (parent) folders.push({ path: parent, name: "..", folder: true });
  for (const name of stdout.split("\n").map((n) => n.trim()).filter(Boolean)) {
    const folder = name.endsWith("/");
    const clean = folder ? name.slice(0, -1) : name;
    folders.push({ path: `${base === "/" ? "" : base}/${clean}`, name: clean, folder });
  }
  // Folders first, then files, each alphabetically (as a folder picker lists them).
  return folders.sort((a, b) => {
    if (a.folder !== b.folder) return a.folder ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}
