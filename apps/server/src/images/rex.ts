import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Arch } from "@glade/providers";

/**
 * Rex's Linux builds, from its release list. The scheme is the one in Rex's install script
 * (https://pkgs.superlogical.com/rex/install.sh, `tarball_name` and `download_tarball`):
 *   - `${releasesUrl}/api/releases/rex/<channel>` lists each archive with `os`, `arch`, optional
 *     `libc: "musl"`, `filename`, `sha256` and `downloadUrl`.
 *   - Linux has two archives per arch: `rex-linux-<arch>.tar.gz` (glibc 2.26+) and
 *     `rex-linux-<arch>-musl.tar.gz`, chosen by whether `/lib/ld-musl-<machine>.so.1` exists.
 *   - The archive holds `rex` at its top level.
 */
export type Libc = "musl" | "glibc";

interface RexArtifact {
  os: string;
  arch: string;
  libc?: string;
  filename: string;
  sha256: string;
  downloadUrl: string;
}
export interface RexRelease {
  channel: string;
  version: string;
  commit: string;
  artifacts: RexArtifact[];
}

const REX_RELEASES_URL = "https://blob.superlogical.com";
const REX_CHANNEL = "stable";

export async function fetchRexRelease(): Promise<RexRelease> {
  const res = await fetch(`${REX_RELEASES_URL}/api/releases/rex/${REX_CHANNEL}`);
  if (!res.ok) {
    throw new Error(`Rex release list for ${REX_CHANNEL}: HTTP ${res.status}`);
  }
  const body = (await res.json()) as RexRelease;
  if (!Array.isArray(body.artifacts) || !body.version) {
    throw new Error(`Rex release list for ${REX_CHANNEL} is malformed`);
  }
  return body;
}

function rexArchiveName(arch: Arch, libc: Libc): string {
  return libc === "musl" ? `rex-linux-${arch}-musl.tar.gz` : `rex-linux-${arch}.tar.gz`;
}

export interface RexBinary {
  path: string;
  arch: Arch;
  libc: Libc;
  version: string;
  archiveSha256: string;
}

export async function rexBinary(
  release: RexRelease,
  arch: Arch,
  libc: Libc,
  cacheDir: string,
): Promise<RexBinary> {
  const name = rexArchiveName(arch, libc);
  const art = release.artifacts.find((a) => a.filename === name);
  if (!art) {
    throw new Error(`Rex ${release.version} has no ${name}`);
  }
  if (!/^[0-9a-f]{64}$/.test(art.sha256)) {
    throw new Error(`Rex ${release.version}: ${name} has no valid sha256 in the release list`);
  }

  const dir = join(cacheDir, "rex", art.sha256);
  const bin = join(dir, "rex");
  if (!existsSync(bin)) {
    await mkdir(dir, { recursive: true });
    const res = await fetch(art.downloadUrl);
    if (!res.ok) {
      throw new Error(`download ${art.downloadUrl}: HTTP ${res.status}`);
    }

    const bytes = Buffer.from(await res.arrayBuffer());
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== art.sha256) {
      throw new Error(`${name}: sha256 ${got} does not match the release list's ${art.sha256}`);
    }

    const data = extractFile(gunzipSync(bytes), "rex");
    if (!data) {
      throw new Error(`${name} has no rex at its top level`);
    }
    await writeFile(`${bin}.tmp`, data);
    await chmod(`${bin}.tmp`, 0o755);
    await rename(`${bin}.tmp`, bin);
  }
  return { path: bin, arch, libc, version: release.version, archiveSha256: art.sha256 };
}

function extractFile(tar: Buffer, wanted: string): Buffer | undefined {
  let off = 0;
  let longName: string | undefined;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) {
      return undefined;
    }

    const field = (s: number, n: number) => {
      return h
        .subarray(s, s + n)
        .toString("utf8")
        .replace(/\0.*$/s, "");
    };
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    const prefix = field(345, 155);
    let name = longName;
    if (name === undefined) {
      const shortName = field(0, 100);
      name = prefix ? `${prefix}/${shortName}` : shortName;
    }
    longName = undefined;

    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    name = name.replace(/^\.\//, "");
    if ((type === "0" || type === "") && name === wanted) {
      return Buffer.from(body);
    }
  }
  return undefined;
}
