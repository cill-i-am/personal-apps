import type { Column } from "drizzle-orm";
import { getTableColumns, getViewSelectedFields, sql } from "drizzle-orm";

import * as auth from "./auth-schema";
import * as practice from "./workspace-schema";

const { designAccess, workspaceAccess, ...workspace } = practice;
const tables = [...Object.values(auth), ...Object.values(workspace)];
const views = [designAccess, workspaceAccess];
const columns = [
  ...tables.flatMap((table) => Object.values<Column>(getTableColumns(table))),
  ...views.flatMap((view) => Object.values<Column>(getViewSelectedFields(view))),
];
const comma = sql.raw(", ");
export const readiness = sql`SELECT ${sql.join(columns, comma)}
  FROM ${sql.join([...tables, ...views], comma)} LIMIT 0`;
