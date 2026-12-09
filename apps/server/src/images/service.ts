import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { ServiceError, type ExtensionHost, type ImageRecord, type ImageService } from "@glade/core";
import { getLogger } from "@glade/log";
import type { Capabilities, ImageArtifact } from "@glade/providers";
import { schema, writeEvent, type Db } from "../store/index.ts";
import type { ImageBuilder } from "./builder.ts";

const log = getLogger("image-builder", "service");

export interface ImageServiceOptions {
  db: Db;
  host: ExtensionHost;
  builder?: ImageBuilder;
}

const PREBUILT_ONLY = "This server runs only the images in its config; it doesn't build.";

function prebuiltOnly(): ServiceError {
  return new ServiceError(409, "images_prebuilt", PREBUILT_ONLY);
}

type Row = typeof schema.images.$inferSelect;

export function toRecord(r: Row): ImageRecord {
  return {
    id: r.id,
    owner: r.owner,
    name: r.name,
    source: r.source,
    status: r.status as ImageRecord["status"],
    artifacts: r.artifacts as ImageArtifact[],
    ...(r.command ? { command: r.command } : {}),
    ...(r.error ? { error: r.error } : {}),
    createdAt: r.createdAt.toISOString(),
  };
}

const OCI_REF =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/;

export const PREBUILT_SOURCE = "prebuilt";

export class Images implements ImageService {
  private db: Db;
  private host: ExtensionHost;
  private builder: ImageBuilder | undefined;
  private queue: Promise<void> = Promise.resolve();
  private builds = new Map<string, Promise<ImageRecord>>();
  private references = new Map<string, Promise<ImageRecord>>();

  constructor(opts: ImageServiceOptions) {
    this.db = opts.db;
    this.host = opts.host;
    this.builder = opts.builder;
  }

  async register(owner: string | null, input: { name: string; source: string }): Promise<ImageRecord> {
    if (!this.builder) {
      throw prebuiltOnly();
    }
    const name = input.name.trim();
    const source = input.source.trim();
    if (!name || name.length > 64) {
      throw new ServiceError(400, "invalid", "name must be 1 to 64 characters");
    }
    if (!OCI_REF.test(source)) {
      throw new ServiceError(400, "invalid", `"${source}" is not an OCI image reference`);
    }

    return this.host.run("image.register", { owner: owner, source }, () => {
      return this.insert(owner, name, source);
    });
  }

  /**
   * The operator's build of the image an OCI reference names, for a leaf that names the reference.
   * Registered on first use, through image.register like any image, and reused while the reference
   * names the same image ID; a failed build is tried again on the next use. Finding the reference
   * (pulling it if the engine lacks it) is waited for; the build isn't (whenReady).
   */
  forReference(source: string): Promise<ImageRecord> {
    const builder = this.builder;
    if (!builder) {
      return this.prebuiltNamed(source.trim());
    }
    const ref = source.trim();
    if (!OCI_REF.test(ref)) {
      return Promise.reject(new ServiceError(400, "invalid", `"${ref}" is not an OCI image reference`));
    }

    const running = this.references.get(ref);
    if (running) {
      return running;
    }
    const built = this.buildReference(builder, ref).finally(() => {
      this.references.delete(ref);
    });
    this.references.set(ref, built);
    return built;
  }

  private async prebuiltNamed(name: string): Promise<ImageRecord> {
    const [row] = await this.db
      .select()
      .from(schema.images)
      .where(
        and(
          isNull(schema.images.owner),
          eq(schema.images.source, PREBUILT_SOURCE),
          eq(schema.images.name, name),
        ),
      )
      .limit(1);
    if (!row) {
      throw prebuiltOnly();
    }
    return toRecord(row);
  }

  private async buildReference(builder: ImageBuilder, source: string): Promise<ImageRecord> {
    let digest: string;
    try {
      digest = await builder.resolve(source);
    } catch (e) {
      const message = `Couldn't find the image ${source}: ${(e as Error).message}`;
      throw new ServiceError(409, "conflict", message);
    }

    const [row] = await this.db
      .select()
      .from(schema.images)
      .where(
        and(
          isNull(schema.images.owner),
          eq(schema.images.source, source),
          eq(schema.images.digest, digest),
          ne(schema.images.status, "failed"),
        ),
      )
      .orderBy(desc(schema.images.createdAt))
      .limit(1);

    if (row) {
      return toRecord(row);
    }
    const name = source.slice(0, 64);
    return this.host.run("image.register", { owner: null, source }, () => {
      return this.insert(null, name, source, digest);
    });
  }

  /** The image once built: a pending or building image's build is queued here if no build of it is. */
  async whenReady(imageId: string): Promise<ImageRecord> {
    const [row] = await this.db.select().from(schema.images).where(eq(schema.images.id, imageId));
    if (!row) {
      throw new ServiceError(404, "not_found", "no such image");
    }
    const image = toRecord(row);
    if (image.status === "ready" || image.status === "failed") {
      return image;
    }

    if (!this.builds.has(imageId)) {
      this.enqueue(imageId);
    }
    return this.builds.get(imageId)!;
  }

  private async insert(
    owner: string | null,
    name: string,
    source: string,
    digest?: string,
  ): Promise<ImageRecord> {
    const id = `img_${randomBytes(8).toString("hex")}`;
    const [row] = await this.db
      .insert(schema.images)
      .values({ id, owner, name, source, digest, status: "pending", artifacts: [] })
      .returning();
    this.enqueue(id);
    return toRecord(row!);
  }

  async list(owner: string): Promise<ImageRecord[]> {
    const rows = await this.db
      .select()
      .from(schema.images)
      .where(or(eq(schema.images.owner, owner), isNull(schema.images.owner)))
      .orderBy(schema.images.createdAt);
    return rows.map(toRecord);
  }

  async bySource(owner: string | null, source: string): Promise<ImageRecord[]> {
    const ofOwner = owner === null ? isNull(schema.images.owner) : eq(schema.images.owner, owner);
    const rows = await this.db
      .select()
      .from(schema.images)
      .where(and(eq(schema.images.source, source.trim()), ofOwner))
      .orderBy(desc(schema.images.createdAt));
    return rows.map(toRecord);
  }

  async get(owner: string, imageId: string): Promise<ImageRecord> {
    const visible = or(eq(schema.images.owner, owner), isNull(schema.images.owner));
    const [row] = await this.db
      .select()
      .from(schema.images)
      .where(and(eq(schema.images.id, imageId), visible));
    if (!row) {
      throw new ServiceError(404, "not_found", "no such image");
    }
    return toRecord(row);
  }

  artifactFor(image: ImageRecord, caps: Capabilities): ImageArtifact | undefined {
    if (image.status !== "ready") {
      return undefined;
    }
    for (const kind of caps.images) {
      for (const arch of caps.arch) {
        const a = image.artifacts.find((x) => x.kind === kind && x.arch === arch);
        if (a) {
          return a;
        }
      }
    }
    return undefined;
  }

  whenBuilt(imageId: string): Promise<ImageRecord> {
    return this.builds.get(imageId) ?? Promise.reject(new Error(`no build queued for ${imageId}`));
  }

  async resume(): Promise<number> {
    const rows = await this.db
      .select({ id: schema.images.id })
      .from(schema.images)
      .where(inArray(schema.images.status, ["pending", "building"]));
    for (const r of rows) {
      this.enqueue(r.id);
    }
    return rows.length;
  }

  private enqueue(id: string): void {
    const p = this.queue.then(() => this.build(id));
    this.queue = p.then(
      () => undefined,
      () => undefined,
    );
    this.builds.set(id, p);
  }

  private async build(id: string): Promise<ImageRecord> {
    const [row] = await this.db
      .update(schema.images)
      .set({ status: "building", error: null })
      .where(eq(schema.images.id, id))
      .returning();
    if (!row) {
      throw new Error(`image ${id} vanished`);
    }

    let artifacts: ImageArtifact[] = [];
    let command: string[] | null = null;
    let error: string | undefined;
    try {
      if (!this.builder) {
        throw new Error(PREBUILT_ONLY);
      }
      const pull = row.digest ? "missing" : "always";
      const anonymous = row.owner !== null;
      const result = await this.builder.build(row.source, { name: row.name, tag: id, pull, anonymous });
      artifacts = result.artifacts;
      command = result.command ?? null;
    } catch (e) {
      error = (e as Error).message;
      log.warn("image {id} ({source}) failed: {error}", { id, source: row.source, error });
    }

    const ok = error === undefined;
    const outcome = ok
      ? { status: "ready", artifacts, command, error: null }
      : { status: "failed", error: error!.slice(0, 4000) };
    return this.db.transaction(async (tx) => {
      const [done] = await tx.update(schema.images).set(outcome).where(eq(schema.images.id, id)).returning();
      await writeEvent(tx, "image.built", { imageId: id, owner: row.owner, ok });
      return toRecord(done!);
    });
  }
}
