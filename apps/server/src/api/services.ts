import type { AdminService, ImageService, LeafService, ProviderSummary } from "@glade/core";
import type { Db } from "./db.ts";
import type { EventStreams } from "./events.ts";

export interface Services {
  db: Db;
  leaves: LeafService;
  admin: AdminService;
  images: ImageService;
  providers: () => ProviderSummary[];
  events: EventStreams;
  openapi: () => object;
}
