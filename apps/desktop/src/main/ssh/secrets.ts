import path from "node:path";
import { fakeEncryptor, safeStorageEncryptor, Secrets } from "../secrets";

/**
 * A host's password (for hosts signed in by password, not a key), encrypted as the app's other secrets are (electron
 * safeStorage: the OS's keychain), in ssh-secrets.json beside ssh-hosts.json, by host id. Only the main process holds it in
 * plain text, and only long enough to run `ssh`.
 */

const made = new Map<string, Secrets>();

const forDir = (dir: string) => {
  const known = made.get(dir);
  if (known) return known;
  const encryptor = process.argv.includes("--mock-ai") ? fakeEncryptor : safeStorageEncryptor;
  const secrets = new Secrets(path.join(dir, "ssh-secrets.json"), encryptor);
  made.set(dir, secrets);
  return secrets;
};

/** The host's password, decrypted; null if it signs in by key (or has none). */
export const hostPassword = (dir: string, id: string): Promise<string | null> => forDir(dir).get(id);

/** Keeps the host's password ("" to clear it); a host added with none signs in by key. */
export const saveHostPassword = async (dir: string, id: string, password: string): Promise<void> => {
  if (password) await forDir(dir).save(id, password);
  else await forDir(dir).clear(id);
};
