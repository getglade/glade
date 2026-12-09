import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { PrebuiltImage } from "@glade/config";
import type { ImageRecord } from "@glade/core";
import { getLogger } from "@glade/log";
import type { Capabilities, ImageArtifact } from "@glade/providers";
import { schema, type Db } from "../store/index.ts";
import { PREBUILT_SOURCE, toRecord } from "./service.ts";

const log = getLogger("server", "images");

export interface PrebuiltRecords {
  find(name: string): Promise<ImageRecord | undefined>;
  insert(image: PrebuiltImage): Promise<ImageRecord>;
  update(id: string, image: PrebuiltImage): Promise<ImageRecord>;
}

export function prebuiltRecords(db: Db): PrebuiltRecords {
  return {
    async find(name) {
      const [row] = await db
        .select()
        .from(schema.images)
        .where(
          and(
            isNull(schema.images.owner),
            eq(schema.images.source, PREBUILT_SOURCE),
            eq(schema.images.name, name),
          ),
        )
        .orderBy(desc(schema.images.createdAt))
        .limit(1);
      if (!row) {
        return undefined;
      }
      return toRecord(row);
    },

    async insert(image) {
      const id = `img_${randomBytes(8).toString("hex")}`;
      const [row] = await db
        .insert(schema.images)
        .values({
          id,
          owner: null,
          name: image.name,
          source: PREBUILT_SOURCE,
          status: "ready",
          artifacts: image.artifacts,
          command: image.command ?? null,
        })
        .returning();
      return toRecord(row!);
    },

    async update(id, image) {
      const [row] = await db
        .update(schema.images)
        .set({ status: "ready", artifacts: image.artifacts, command: image.command ?? null, error: null })
        .where(eq(schema.images.id, id))
        .returning();
      if (!row) {
        throw new Error(`image ${id} vanished`);
      }
      return toRecord(row);
    },
  };
}

function sameArtifacts(a: ImageArtifact[], b: ImageArtifact[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((artifact, i) => {
    const other = b[i]!;
    return artifact.kind === other.kind && artifact.ref === other.ref && artifact.arch === other.arch;
  });
}

function sameCommand(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) {
    return false;
  }
  return left.every((part, i) => part === right[i]);
}

function unchanged(record: ImageRecord, image: PrebuiltImage): boolean {
  if (record.status !== "ready") {
    return false;
  }
  if (!sameArtifacts(record.artifacts, image.artifacts)) {
    return false;
  }
  return sameCommand(record.command, image.command);
}

export async function declareImages(
  records: PrebuiltRecords,
  declared: PrebuiltImage[],
): Promise<Map<string, ImageRecord>> {
  const byName = new Map<string, ImageRecord>();
  for (const image of declared) {
    const existing = await records.find(image.name);
    let record: ImageRecord;
    if (!existing) {
      record = await records.insert(image);
      log.info("Added the prebuilt image {name} ({id})", { name: image.name, id: record.id });
    } else if (unchanged(existing, image)) {
      record = existing;
    } else {
      record = await records.update(existing.id, image);
      log.info("Updated the prebuilt image {name} ({id})", { name: image.name, id: record.id });
    }
    byName.set(image.name, record);
  }
  return byName;
}

function runsOn(image: PrebuiltImage, caps: Capabilities): boolean {
  return image.artifacts.some((a) => caps.images.includes(a.kind) && caps.arch.includes(a.arch));
}

interface ProviderList {
  list(): Array<{ name: string; info: { capabilities: Capabilities } }>;
}

export async function ensurePrebuiltImages(
  records: PrebuiltRecords,
  providers: ProviderList,
  declared: PrebuiltImage[],
  defaultName: string,
): Promise<ImageRecord> {
  const byName = await declareImages(records, declared);
  for (const image of declared) {
    for (const provider of providers.list()) {
      if (!runsOn(image, provider.info.capabilities)) {
        const caps = provider.info.capabilities;
        log.warn(
          "Provider {provider} can't run the prebuilt image {name}: it takes {kinds} images for {arches}, and the image has none",
          { provider: provider.name, name: image.name, kinds: caps.images, arches: caps.arch },
        );
      }
    }
  }

  const image = byName.get(defaultName);
  if (!image) {
    throw new Error(`the default image ${defaultName} isn't among the configured images`);
  }
  return image;
}
