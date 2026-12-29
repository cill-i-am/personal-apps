import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  sqliteView,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { user } from "./auth-schema";

export const workspace = sqliteTable(
  "workspace",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id),
    name: text("name").notNull(),
  },
  (table) => [index("workspace_owner").on(table.ownerId)],
);

export const address = sqliteTable(
  "address",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    name: text("name").notNull(),
  },
  (table) => [unique().on(table.workspaceId, table.id)],
);

export const design = sqliteTable(
  "design",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    addressId: text("address_id").notNull(),
    name: text("name").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.addressId],
      foreignColumns: [address.workspaceId, address.id],
    }),
    unique().on(table.workspaceId, table.id),
    index("design_address").on(table.workspaceId, table.addressId),
  ],
);

export const invitation = sqliteTable(
  "invitation",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    designId: text("design_id"),
    email: text("email").notNull(),
    invitedBy: text("invited_by")
      .notNull()
      .references(() => user.id),
    acceptedBy: text("accepted_by").references(() => user.id),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.designId],
      foreignColumns: [design.workspaceId, design.id],
    }),
    uniqueIndex("member_invitation")
      .on(table.workspaceId, table.email)
      .where(sql`${table.designId} IS NULL`),
    uniqueIndex("design_invitation")
      .on(table.designId, table.email)
      .where(sql`${table.designId} IS NOT NULL`),
    index("invitation_inbox")
      .on(table.email)
      .where(sql`${table.acceptedBy} IS NULL`),
    index("invitation_grants").on(table.acceptedBy, table.workspaceId, table.designId),
  ],
);

export const revision = sqliteTable(
  "revision",
  {
    id: text("id").primaryKey(),
    designId: text("design_id")
      .notNull()
      .references(() => design.id),
    number: integer("number").notNull(),
    createdAt: integer("created_at").notNull(),
    publisherId: text("publisher_id")
      .notNull()
      .references(() => user.id),
  },
  (table) => [
    check("positive_revision", sql`${table.number} > 0`),
    unique().on(table.designId, table.number),
  ],
);

export const revisionNotification = sqliteTable(
  "revision_notification",
  {
    revisionId: text("revision_id")
      .notNull()
      .references(() => revision.id),
    recipientId: text("recipient_id")
      .notNull()
      .references(() => user.id),
  },
  (table) => [primaryKey({ columns: [table.revisionId, table.recipientId] })],
);

export const workspaceAccess = sqliteView("workspace_access", {
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  name: text("name").notNull(),
  role: text("role", { enum: ["owner", "member"] }).notNull(),
}).existing();

export const designAccess = sqliteView("design_access", {
  workspaceId: text("workspace_id").notNull(),
  addressId: text("address_id").notNull(),
  designId: text("design_id").notNull(),
  name: text("name").notNull(),
  userId: text("user_id").notNull(),
  role: text("role", { enum: ["owner", "member", "commenter"] }).notNull(),
}).existing();
