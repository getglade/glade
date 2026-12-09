import { ServiceError, type AdminService, type Leaf } from "@glade/core";
import type { Store } from "../store/index.ts";
import { toLeaf, type Leaves } from "./leaves.ts";

/** The operator's actions. Each names its leaf; nothing here acts for a caller. */
export class Admin implements AdminService {
  private store: Store;
  private leafService: Leaves;

  constructor(opts: { store: Store; leaves: Leaves }) {
    this.store = opts.store;
    this.leafService = opts.leaves;
  }

  async leaves(): Promise<Leaf[]> {
    const all = await this.store.allLeaves();
    return all.map(toLeaf);
  }

  async stopLeaf(leafId: string, reason: "operator" | "extension" = "operator"): Promise<Leaf> {
    if (!(await this.store.leaf(leafId))) {
      throw new ServiceError(404, "not_found", "No such leaf.");
    }
    const stopped = await this.leafService.stopLeaf(leafId, reason);
    return toLeaf(stopped);
  }
}
