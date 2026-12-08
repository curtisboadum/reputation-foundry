import type { Db } from "../db.ts";
import type { Config } from "../config.ts";
import type { WorkerDeps } from "../worker.ts";
import { getLocation, getTenant } from "../requests.ts";
import type { LocationRow, TenantRow } from "../types.ts";
import { HttpError } from "./errors.ts";
import type { Auth } from "./types.ts";

export type App = {
  db: Db;
  config: Config;
  deps: WorkerDeps;
  tenantOf(auth: Auth): TenantRow;
  tenantById(tenantId: string): TenantRow | null;
  locationOf(auth: Auth, locationId: string): LocationRow;
};

export function makeApp(deps: WorkerDeps): App {
  const { db, config } = deps;
  return {
    db,
    config,
    deps,
    tenantOf(auth: Auth): TenantRow {
      const tenant = getTenant(db, auth.tenantId);
      if (!tenant) throw new HttpError(401, "tenant_not_found");
      return tenant;
    },
    tenantById(tenantId: string): TenantRow | null {
      return getTenant(db, tenantId);
    },
    locationOf(auth: Auth, locationId: string): LocationRow {
      const location = getLocation(db, auth.tenantId, locationId);
      if (!location) throw new HttpError(404, "location_not_found");
      return location;
    },
  };
}
