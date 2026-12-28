import { primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const recordsTable = sqliteTable(
  "records",
  {
    project: text().notNull(),
    id: text().notNull(),
    body: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.project, table.id] })],
);
