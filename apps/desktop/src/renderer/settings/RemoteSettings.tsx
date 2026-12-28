import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, LoaderCircle, Plus, Server, Trash2 } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import type { RemoteFolder, RemoteHostInput, RemoteHostSummary } from "../../shared/ssh";
import { api, errorMessage } from "../api";
import { useConfirm } from "../ConfirmDialog";
import { Picker, SearchPicker } from "../Picker";
import { useDrawnWithChanges } from "../queries";
import { showError, useErrorPopup } from "../ui/ErrorPopups";
import { IconAction } from "./ProjectSettings";
import "./Settings.css";

/**
 * Settings > Remote: the hosts a session can run on, over SSH. Each row names a host and how it last answered; its trash removes it.
 * "Add a host" opens a small form (name, address, user, port, key or password, where to browse) that connects once to take the
 * host's fingerprint, then shows it in the list. A session picks a host (and a folder on it) in its input box's "Run on" pickers.
 */

const hostsKey = ["ssh-hosts"];
const hostsQuery = { queryKey: hostsKey, queryFn: api.sshHosts, staleTime: 0 };

/** The list of hosts, kept drawn with changes (a host added or removed shows at once). */
export function useHosts() {
  useDrawnWithChanges(hostsKey);
  return useQuery(hostsQuery);
}

const EMPTY: RemoteHostInput = { name: "", host: "", user: "", port: 22, keyPath: "", mirrorRoot: "", password: "" };

/** Settings > Remote's section: the hosts and adding one. */
export function RemoteSettings() {
  const hosts = useHosts();
  const client = useQueryClient();
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const list = hosts.data ?? [];

  const remove = (host: RemoteHostSummary) =>
    void confirm({ title: `Remove ${host.name}?`, description: "Its sessions will run on this computer again.", action: "Remove", danger: true }).then((yes) => {
      if (yes) api.sshRemoveHost(host.id).then(() => void client.invalidateQueries({ queryKey: hostsKey }), (err: unknown) => showError("Couldn't remove the host", err));
    });

  return (
    <>
      {list.map((host) => (
        <div key={host.id} className="setting">
          <span className="setting-label">
            <span className="setting-name"><Server size={14} className="setting-host-icon" />{host.name}</span>
            <span className="setting-value provider-how">{host.address}</span>
            <span className="setting-about">{host.reachable ? "Connected" : "Unreachable"}</span>
          </span>
          <IconAction label="Remove host" onClick={() => remove(host)}><Trash2 size={14} /></IconAction>
        </div>
      ))}
      {adding ? (
        <AddHost onDone={() => { setAdding(false); void client.invalidateQueries({ queryKey: hostsKey }); }} onCancel={() => setAdding(false)} />
      ) : (
        <div className="connect-buttons">
          <button type="button" className="button add-row connect-another" onClick={() => setAdding(true)}><Plus size={14} />Add a host</button>
        </div>
      )}
    </>
  );
}

function AddHost({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [typed, setTyped] = useState<RemoteHostInput>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState<string | null>(null);
  useErrorPopup(error, "Couldn't add the host");
  const set = (key: keyof RemoteHostInput) => (value: string) => setTyped((all) => ({ ...all, [key]: key === "port" ? (Number(value) || 22) : value }));

  const ready = typed.name.trim() && typed.host.trim();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true); setError(null); setTried(null);
    api.sshAddHost(typed).then(() => { setTyped(EMPTY); onDone(); }, (err: unknown) => { setError(errorMessage(err)); setBusy(false); });
  };
  const tryIt = () => {
    setBusy(true); setError(null); setTried(null);
    api.sshTestHost(typed).then(({ reachable, fingerprint, error: reason }) => {
      setBusy(false);
      setTried(reachable ? `Reachable (${fingerprint || "no key"})` : reason || "Couldn't connect");
    }, (err: unknown) => { setError(errorMessage(err)); setBusy(false); });
  };

  return (
    <form className="connect" aria-label="Add a host" onSubmit={submit}>
      <div className="connect-head">
        <button type="button" className="icon-button" aria-label="Back to hosts" onClick={onCancel}><ChevronLeft size={16} /></button>
        <span className="connect-title">Add a host</span>
      </div>
      <Field label="Name" required value={typed.name} onChange={set("name")} placeholder="My Linux box" />
      <Field label="Host" required value={typed.host} onChange={set("host")} placeholder="host.example.com" />
      <Field label="User" value={typed.user} onChange={set("user")} placeholder="root" />
      <Field label="Port" value={String(typed.port)} onChange={set("port")} placeholder="22" />
      <Field label="SSH key" value={typed.keyPath} onChange={set("keyPath")} placeholder="~/.ssh/id_ed25519" />
      <Field label="Password" secret value={typed.password ?? ""} onChange={set("password")} placeholder="For a password sign-in, not a key" />
      <Field label="Browse from" value={typed.mirrorRoot} onChange={set("mirrorRoot")} placeholder="~" />
      <div className="connect-buttons">
        <button type="button" className="button ghost" onClick={tryIt} disabled={busy}>Try</button>
        <button type="submit" className="button primary" disabled={!ready || busy}>{busy && <LoaderCircle size={14} className="spin" />}Connect</button>
      </div>
      {tried && <p className="waiting">{tried}</p>}
    </form>
  );
}

function Field({ label, value, onChange, placeholder, secret, required }: { label: string; value: string; onChange: (v: string) => void; placeholder: string; secret?: boolean; required?: boolean }) {
  return (
    <div className="setting">
      <span className="setting-label"><span className="setting-name">{label}{required && " *"}</span></span>
      <input type={secret ? "password" : "text"} aria-label={`${label}${required ? " (required)" : ""}`} value={value} placeholder={placeholder} autoComplete={secret ? "current-password" : "off"} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/** A host's state, as a small colored dot. */
export function HostDot({ state }: { state: "here" | "connected" | "unreachable" }) {
  return <span className="host-dot" data-host={state} aria-hidden />;
}

function hostState(here: boolean, picked: RemoteHostSummary | undefined): "here" | "connected" | "unreachable" {
  if (here) return "here";
  if (picked?.reachable) return "connected";
  return "unreachable";
}

/**
 * A session's host, in its input box's pickers: this computer, or one added in Settings > Remote. Picking a host runs the
 * session there. Its working folder on the host is picked next (RemoteFolderPicker), or typed in its own pill.
 */
export function ChatHost({ hostId, onChange }: { hostId: string | null | undefined; onChange: (hostId: string) => void }) {
  const hosts = useHosts();
  const list = hosts.data ?? [];
  const value = hostId ?? "";
  const picked = list.find((host) => host.id === value);
  const icon = <HostDot state={hostState(value === "", picked)} />;
  const options = [
    { value: "", label: "This computer", icon: <HostDot state="here" /> },
    ...list.map((host) => ({ value: host.id, label: host.name, icon: <HostDot state={host.reachable ? "connected" : "unreachable"} />, tip: host.address })),
  ];
  return <Picker label="Run on" icon={icon} value={value} placeholder={picked ? picked.name : "This computer"} options={options} onChange={onChange} align="start" />;
}

/**
 * A session's working folder on its host, one level at a time: lists the host's folders under the one shown; a folder's
 * entry opens it (goes in), its parent ("..") goes back up. The folder it's on is what the session runs in once picked.
 */
export function RemoteFolderPicker({ hostId, value, onChange }: { hostId: string; value: string; onChange: (path: string) => void }) {
  // The host's folder is independent of the local worktree: it starts at the host's home, not the chat's local path.
  const [cwd, setCwd] = useState(value || "~");
  const folders = useQuery({ queryKey: ["ssh-folders", hostId, cwd], queryFn: () => api.sshListFolders(hostId, cwd), staleTime: 0 });
  const icon = <Server size={14} />;
  const options: { value: string; label: string; icon: ReactNode; name?: string }[] = (folders.data ?? []).flatMap((f: RemoteFolder) => (f.folder ? [{ value: f.path, label: f.name === ".." ? ".." : f.name, icon, name: `Open ${f.name}` }] : []));
  return (
    <SearchPicker
      label="Folder"
      search="Browse folders"
      empty="No folders"
      icon={icon}
      value={cwd}
      options={options}
      onOpenChange={() => {}}
      onChange={(next) => {
        setCwd(next);
        onChange(next);
      }}
    />
  );
}
