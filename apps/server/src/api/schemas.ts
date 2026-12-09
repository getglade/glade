import { z } from "zod";

const iso = z.iso.datetime();

const nextStep = z.url({ protocol: /^https?$/ }).meta({
  description:
    "Where to take the next step, when an extension's denial (`denied`) names one: e.g. a page to link an account. Shown to people on a line of its own.",
});

const userCode = z
  .string()
  .regex(/^[^\s\p{C}]{1,64}$/u)
  .meta({
    // The document's generator writes a flagged regex with its flag in the pattern.
    pattern: "^[^\\s\\p{C}]{1,64}$",
    description:
      "A code to enter at `link`, when the denial names one: e.g. the code GitHub's device flow asks for. 1 to 64 characters, no spaces or control characters. Shown to people on a line of its own.",
  });

export const ErrorBody = z
  .strictObject({
    error: z.strictObject({
      code: z.string(),
      message: z.string(),
      link: nextStep.optional(),
      userCode: userCode.optional(),
    }),
  })
  .meta({ id: "Error", description: "Every error: a stable code and a message for people." });

export const Me = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("operator") }),
    z.strictObject({ kind: z.literal("owner"), owner: z.string() }),
    z.strictObject({
      kind: z.literal("leaf"),
      owner: z.string(),
      leafId: z.string(),
      leafName: z
        .string()
        .optional()
        .meta({ description: "The calling leaf's name; left out when no leaf has `leafId`" }),
    }),
  ])
  .meta({ id: "Me" });

const name = z.string().trim().min(1).max(64);

const Size = z
  .strictObject({ cpu: z.number(), memoryMb: z.number(), diskGb: z.number() })
  .meta({ id: "Size" });
const LeafState = z.enum(["creating", "starting", "running", "stopping", "stopped", "error"]);
export const Leaf = z
  .strictObject({
    id: z.string(),
    owner: z.string().meta({ description: "Who the leaf belongs to: an SSH key's fingerprint" }),
    name: z.string(),
    provider: z.string(),
    imageId: z.string(),
    size: Size,
    state: LeafState,
    rexSocket: z.string(),
    createdAt: iso,
    updatedAt: iso,
    error: z.string().optional(),
  })
  .meta({ id: "Leaf" });
const leafName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/,
    "use 1–64 letters, numbers, spaces, . _ or -, starting with a letter or number",
  );
export const CreateLeaf = z
  .object({
    name: leafName,
    provider: z.string().min(1).optional(),
    imageId: z.string().min(1).optional(),
    size: z
      .object({
        cpu: z.number().positive(),
        memoryMb: z.number().positive(),
        diskGb: z.number().positive(),
      })
      .partial()
      .optional(),
  })
  .meta({ id: "CreateLeaf" });
export const RenameLeaf = z.object({ name: leafName }).meta({ id: "RenameLeaf" });
export const CreateSession = z
  .object({ label: z.string().min(1).max(64).optional() })
  .meta({ id: "CreateSession" });
export const Session = z
  .strictObject({
    sessionId: z.string(),
    leafId: z.string(),
    label: z.string(),
    waiting: z.boolean().meta({ description: "Made when its leaf, asleep when it was opened, next wakes." }),
    createdAt: iso,
  })
  .meta({ id: "Session" });

const Arch = z.enum(["amd64", "arm64"]);
const ImageArtifact = z
  .strictObject({ kind: z.literal("oci"), ref: z.string(), arch: Arch })
  .meta({ id: "ImageArtifact" });
export const Image = z
  .strictObject({
    id: z.string(),
    owner: z.string().nullable(),
    name: z.string(),
    source: z.string(),
    status: z.enum(["pending", "building", "ready", "failed"]),
    artifacts: z.array(ImageArtifact),
    error: z.string().optional(),
    createdAt: iso,
  })
  .meta({ id: "Image" });
export const RegisterImage = z
  .object({
    name,
    source: z
      .string()
      .min(1)
      .max(512)
      .meta({ description: "OCI reference, e.g. docker.io/library/debian:bookworm-slim" }),
  })
  .meta({ id: "RegisterImage" });

export const Provider = z
  .strictObject({
    name: z.string(),
    version: z.string(),
    capabilities: z.strictObject({
      images: z.array(z.enum(["oci"])),
      arch: z.array(Arch),
      channel: z.enum(["dial-home", "stdio"]),
      sizes: z.array(Size),
    }),
  })
  .meta({ id: "Provider" });

export const Event = z
  .strictObject({ seq: z.number().int(), type: z.string(), at: iso, data: z.record(z.string(), z.unknown()) })
  .meta({
    id: "Event",
    description:
      "One outbox event. On the SSE stream: `id: <seq>`, `event: <type>`, `data: <this object as JSON>`.",
  });
/**
 * An integer query parameter (query values arrive as strings). Not z.coerce.number(): that turns
 * null into 0, and @asteasolutions/zod-to-openapi 9.1.0 decides nullability with
 * `schema.safeParse(null)`, so the document would say `type: [integer, null]`.
 */
function queryInt(schema: z.ZodInt) {
  const fromString = (value: unknown) => (typeof value === "string" ? Number(value) : value);
  return z.preprocess(fromString, schema);
}

export const EventsQuery = z.object({
  after: queryInt(z.int().min(0))
    .optional()
    .meta({ description: "Stream events with seq greater than this. Last-Event-ID wins if sent." }),
});

export const IdParam = z.object({ id: z.string().min(1) });
