/**
 * The saved Spaces, in the file the retired native clients used too (`connections.json`,
 * `[{id, name, url, isDefault}]`, src/shared/paths.ts for where), with core's rules
 * (src/core/connections.ts, url.ts): https anywhere, plain http only to this
 * computer's loopback; exactly one default while any exist. A file that cannot be read is set
 * aside as `connections.unreadable.json` and the list starts empty. No
 * Electron here.
 */
import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { type Connection, ConnectionList, decodeConnections, displayName, encodeConnections } from "../core/connections.ts";
import { normalizeConnectionUrl, sameOrigin } from "../core/url.ts";
import { JsonFile } from "./files.ts";

export type { Connection };

/** A new id as the native clients wrote them (an upper-case UUID). */
export const newConnectionId = () => randomUUID().toUpperCase();

export class Connections {
  private list = new ConnectionList([], newConnectionId);
  private readonly file: JsonFile<Connection[]>;
  private readonly listeners = new Set<() => void>();
  /** The file was unreadable and set aside at this path. */
  setAside?: string;

  constructor(readonly dir: string, file = "connections.json") {
    this.file = new JsonFile(join(dir, file));
  }

  async load(): Promise<Connection[]> {
    const text = await this.file.read();
    if (text === undefined) {
      this.list = new ConnectionList([], newConnectionId);
      return this.all();
    }
    try {
      this.list = new ConnectionList(decodeConnections(text), newConnectionId);
    } catch {
      const aside = join(this.dir, "connections.unreadable.json");
      await rename(this.file.path, aside).catch(() => {});
      this.setAside = aside;
      this.list = new ConnectionList([], newConnectionId);
    }
    return this.all();
  }

  all(): Connection[] {
    return this.list.connections.map((c) => ({ ...c }));
  }

  get(id: string): Connection | undefined {
    const c = this.list.connections.find((x) => x.id.toLowerCase() === id.toLowerCase());
    return c ? { ...c } : undefined;
  }

  get default(): Connection | undefined {
    const d = this.list.default;
    return d ? { ...d } : undefined;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private async save(): Promise<void> {
    await this.file.write(encodeConnections(this.list.connections));
    for (const l of this.listeners) l();
  }

  /** The saved Space at this address's origin. */
  at(url: string): Connection | undefined {
    const c = this.list.connections.find((x) => sameOrigin(x.url, url));
    return c ? { ...c } : undefined;
  }

  /** A Space by what was typed; one whose origin is saved already is that one, renamed when a name is given. `id`: a new one's, made before for its session. */
  async add(name: string, url: string, opts: { makeDefault?: boolean; id?: string; paired?: boolean } = {}): Promise<Connection> {
    const normalized = normalizeConnectionUrl(url);
    const same = this.list.connections.find((c) => sameOrigin(c.url, normalized));
    if (same) {
      if (name.trim()) this.list.update(same.id, name, same.url);
      if (opts.makeDefault) this.list.setDefault(same.id);
      if (opts.paired) this.list.setPaired(same.id);
      await this.save();
      return this.get(same.id)!;
    }
    const c = this.list.add(displayName(name, normalized), normalized, opts);
    if (opts.paired) this.list.setPaired(c.id);
    await this.save();
    return { ...c };
  }

  /** A new name or address; true when the address now names another origin (its sign-in no longer applies). */
  async update(id: string, name: string, url: string): Promise<boolean> {
    const c = this.get(id);
    if (!c) return false;
    const moved = this.list.update(c.id, name, normalizeConnectionUrl(url));
    await this.save();
    return moved;
  }

  async setDefault(id: string): Promise<void> {
    const c = this.get(id);
    if (!c) return;
    this.list.setDefault(c.id);
    await this.save();
  }

  async remove(id: string): Promise<void> {
    const c = this.get(id);
    if (!c) return;
    this.list.remove(c.id);
    await this.save();
  }
}

