// SPDX-License-Identifier: MIT
// The part of the R2 API rhizome uses, on the local file system.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

/** One part of a key as a file name: what Windows forbids (and the escape character itself) is percent-encoded. */
function fileName(part: string): string {
  return part.replace(/[%<>:"|?*\\\x00-\x1f]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

export class LocalBucket {
  private root: string;
  constructor(dir: string) {
    this.root = resolve(dir);
  }

  /**
   * The file of a key. Scopes carry a colon ("project:atlas"), which Windows does not allow in
   * a file name, so the characters Windows forbids are percent-encoded on every system. `encoded`
   * false gives the plain path that earlier versions wrote.
   */
  private path(key: string, encoded = true): string {
    if (!key || key.includes("\0") || key.split("/").some((p) => p === ".." || p === "")) throw new Error(`invalid object key: ${key}`);
    const p = resolve(join(this.root, encoded ? key.split("/").map(fileName).join("/") : key));
    if (!p.startsWith(this.root + sep)) throw new Error(`invalid object key: ${key}`);
    return p;
  }

  /** Where an earlier version stored this key, when that is another file and this system could have written it. */
  private earlierPath(key: string): string | null {
    if (process.platform === "win32") return null;
    const plain = this.path(key, false);
    return plain === this.path(key) ? null : plain;
  }

  async put(key: string, value: string | ArrayBuffer | ArrayBufferView | Blob | null) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const data =
      value === null ? new Uint8Array()
      : typeof value === "string" ? value
      : value instanceof Blob ? new Uint8Array(await value.arrayBuffer())
      : value instanceof ArrayBuffer ? new Uint8Array(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    await writeFile(p, data);
    return { key, size: typeof data === "string" ? Buffer.byteLength(data) : data.byteLength };
  }

  async get(key: string) {
    let buf: Buffer | undefined;
    for (const p of [this.path(key), this.earlierPath(key)]) {
      if (!p) continue;
      try {
        buf = await readFile(p);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    if (!buf) return null;
    const data = buf;
    return {
      key,
      size: data.byteLength,
      text: async () => data.toString("utf8"),
      json: async <T>() => JSON.parse(data.toString("utf8")) as T,
      arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    };
  }

  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      await rm(this.path(k), { force: true });
      const earlier = this.earlierPath(k);
      if (earlier) await rm(earlier, { force: true });
    }
  }
}
