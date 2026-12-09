import {
  ProviderFailure,
  type CreateReply,
  type LeafStatus,
  type ProviderError,
  type ProviderInfo,
  type Size,
} from "../protocol.ts";

export const MAX_HANDLE_BYTES = 4096;

const PROTOCOL_MAJOR = 1;

const STATUSES: readonly LeafStatus[] = ["running", "starting", "stopped", "missing", "error"];

function bad(what: string): never {
  throw new ProviderFailure({ code: "bad_reply", message: `bad reply: ${what}`, retryable: false });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkSize(v: unknown, where: string): Size {
  if (!isObject(v)) {
    bad(`${where} is not an object`);
  }
  for (const k of ["cpu", "memoryMb", "diskGb"] as const) {
    const n = v[k];
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
      bad(`${where}.${k} is not a positive number`);
    }
  }
  return v as unknown as Size;
}

function checkEnumList<T extends string>(v: unknown, allowed: readonly T[], where: string): T[] {
  if (!Array.isArray(v) || v.length === 0) {
    bad(`${where} is not a non-empty list`);
  }
  for (const x of v) {
    if (!allowed.includes(x as T)) {
      bad(`${where} has unknown value ${JSON.stringify(x)}`);
    }
  }
  return v as T[];
}

function protocolMajor(protocol: unknown): number | undefined {
  if (typeof protocol !== "string") {
    return undefined;
  }
  const m = /^(\d+)\.(\d+)$/.exec(protocol);
  return m ? Number(m[1]) : undefined;
}

export function checkInfo(v: unknown): ProviderInfo {
  if (!isObject(v)) {
    bad("info is not an object");
  }

  const major = protocolMajor(v.protocol);
  if (major === undefined) {
    bad(`info.protocol ${JSON.stringify(v.protocol)} is not "MAJOR.MINOR"`);
  }
  if (major !== PROTOCOL_MAJOR) {
    throw new ProviderFailure({
      code: "protocol_mismatch",
      message: `provider speaks protocol ${String(v.protocol)}; this core speaks ${PROTOCOL_MAJOR}.x`,
      retryable: false,
    });
  }

  if (typeof v.name !== "string" || !v.name) {
    bad("info.name is not a non-empty string");
  }
  if (typeof v.version !== "string" || !v.version) {
    bad("info.version is not a non-empty string");
  }

  const c = v.capabilities;
  if (!isObject(c)) {
    bad("info.capabilities is not an object");
  }
  const images = checkEnumList(c.images, ["oci"], "capabilities.images");
  const arch = checkEnumList(c.arch, ["amd64", "arm64"], "capabilities.arch");
  const channel = c.channel;
  if (channel !== "dial-home" && channel !== "stdio") {
    bad("capabilities.channel is not dial-home or stdio");
  }
  if (!Array.isArray(c.sizes) || c.sizes.length === 0) {
    bad("capabilities.sizes is not a non-empty list");
  }
  const sizes = c.sizes.map((s, i) => checkSize(s, `capabilities.sizes[${i}]`));

  if (!isObject(v.configSchema)) {
    bad("info.configSchema is not an object");
  }
  return {
    protocol: String(v.protocol),
    name: v.name,
    version: v.version,
    capabilities: { images, arch, channel, sizes },
    configSchema: v.configSchema,
  };
}

export function handleBytes(handle: unknown): number {
  return Buffer.byteLength(JSON.stringify(handle), "utf8");
}

export function checkCreateReply(v: unknown): CreateReply {
  if (!isObject(v)) {
    bad("create reply is not an object");
  }
  if (!isObject(v.handle)) {
    bad("create reply has no handle object");
  }
  const n = handleBytes(v.handle);
  if (n > MAX_HANDLE_BYTES) {
    bad(`handle is ${n} bytes; the limit is ${MAX_HANDLE_BYTES}`);
  }
  checkSize(v.size, "create reply size");
  return { handle: v.handle, size: v.size as Size };
}

export function checkStatusReply(v: unknown): { status: LeafStatus; message?: string } {
  if (!isObject(v)) {
    bad("status reply is not an object");
  }
  const status = v.status as LeafStatus;
  if (!STATUSES.includes(status)) {
    bad(`status ${JSON.stringify(v.status)} is not one of ${STATUSES.join(", ")}`);
  }
  if (v.message !== undefined && typeof v.message !== "string") {
    bad("status message is not a string");
  }
  if (v.message === undefined) {
    return { status };
  }
  return { status, message: v.message };
}

export function checkEmptyReply(v: unknown, verb: string): void {
  if (!isObject(v)) {
    bad(`${verb} reply is not an object`);
  }
}

export function asErrorReply(v: unknown): ProviderError | undefined {
  if (!isObject(v) || !isObject(v.error)) {
    return undefined;
  }
  const { code, message, retryable } = v.error;
  if (typeof code !== "string" || !code || typeof message !== "string" || typeof retryable !== "boolean") {
    return undefined;
  }
  return { code, message, retryable };
}
