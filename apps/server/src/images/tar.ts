import { gzipSync } from "node:zlib";

/**
 * A minimal, deterministic ustar writer: same entries in, same bytes out (mtime 0, owner root, no
 * extended attributes). macOS's bsdtar adds `._` AppleDouble files and xattrs, and both tars stamp
 * times, so the derived image's build context, and with it the build cache, would change on every
 * build. zlib writes the OS it was built for into the gzip header (RFC 1952: byte 9,
 * e.g. 19 on macOS, 3 on Linux), so the header says Unix whatever the host.
 */
export type TarEntry =
  | { type: "dir"; path: string; mode: number }
  | { type: "file"; path: string; mode: number; data: Buffer }
  | { type: "symlink"; path: string; target: string };

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function splitPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) {
    return { name: path, prefix: "" };
  }
  const cut = path.lastIndexOf("/", 155);
  if (cut > 0) {
    const name = path.slice(cut + 1);
    const prefix = path.slice(0, cut);
    if (Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155) {
      return { name, prefix };
    }
  }
  throw new Error(`tar: path too long: ${path}`);
}

function typeFlag(e: TarEntry): string {
  if (e.type === "dir") {
    return "5";
  }
  if (e.type === "symlink") {
    return "2";
  }
  return "0";
}

function header(e: TarEntry): Buffer {
  const h = Buffer.alloc(512);
  const path = e.type === "dir" && !e.path.endsWith("/") ? `${e.path}/` : e.path;
  const { name, prefix } = splitPath(path);
  const size = e.type === "file" ? e.data.length : 0;
  const mode = e.type === "symlink" ? 0o777 : e.mode;
  h.write(name, 0, 100);
  h.write(octal(mode, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(0, 12), 136);
  h.write("        ", 148); // checksum placeholder: eight spaces
  h.write(typeFlag(e), 156);
  if (e.type === "symlink") {
    h.write(e.target, 157, 100);
  }
  h.write("ustar\0", 257);
  h.write("00", 263);
  h.write("root", 265);
  h.write("root", 297);
  h.write(prefix, 345, 155);
  let sum = 0;
  for (const b of h) {
    sum += b;
  }
  h.write(octal(sum, 7) + " ", 148);
  return h;
}

const GZIP_OS_OFFSET = 9;
const GZIP_OS_UNIX = 3;

export function tarGz(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    parts.push(header(e));
    if (e.type === "file") {
      parts.push(e.data);
      const pad = (512 - (e.data.length % 512)) % 512;
      if (pad) {
        parts.push(Buffer.alloc(pad));
      }
    }
  }
  parts.push(Buffer.alloc(1024));

  const gz = gzipSync(Buffer.concat(parts), { level: 9 });
  gz[GZIP_OS_OFFSET] = GZIP_OS_UNIX;
  return gz;
}
