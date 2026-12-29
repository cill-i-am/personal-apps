CREATE TABLE workspace (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES user(id),
  name TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX workspace_owner ON workspace(owner_id);
--> statement-breakpoint
CREATE TABLE address (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  name TEXT NOT NULL,
  UNIQUE (workspace_id, id)
);
--> statement-breakpoint
CREATE TABLE design (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  address_id TEXT NOT NULL,
  name TEXT NOT NULL,
  FOREIGN KEY (workspace_id, address_id) REFERENCES address(workspace_id, id),
  UNIQUE (workspace_id, id)
);
--> statement-breakpoint
CREATE INDEX design_address ON design(workspace_id, address_id);
--> statement-breakpoint
CREATE TABLE invitation (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  design_id TEXT,
  email TEXT NOT NULL,
  invited_by TEXT NOT NULL REFERENCES user(id),
  accepted_by TEXT REFERENCES user(id),
  FOREIGN KEY (workspace_id, design_id) REFERENCES design(workspace_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX member_invitation ON invitation(workspace_id, email) WHERE design_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX design_invitation ON invitation(design_id, email) WHERE design_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX invitation_inbox ON invitation(email) WHERE accepted_by IS NULL;
--> statement-breakpoint
CREATE INDEX invitation_grants ON invitation(accepted_by, workspace_id, design_id);
--> statement-breakpoint
CREATE TABLE revision (
  id TEXT PRIMARY KEY NOT NULL,
  design_id TEXT NOT NULL REFERENCES design(id),
  number INTEGER NOT NULL CHECK (number > 0),
  created_at INTEGER NOT NULL,
  publisher_id TEXT NOT NULL REFERENCES user(id),
  UNIQUE (design_id, number)
);
--> statement-breakpoint
CREATE TABLE revision_notification (
  revision_id TEXT NOT NULL REFERENCES revision(id),
  recipient_id TEXT NOT NULL REFERENCES user(id),
  PRIMARY KEY (revision_id, recipient_id)
);
--> statement-breakpoint
-- Acceptance binds an invitation to one account. Deleting the grant revokes it
-- immediately, even when the recipient still has a valid sign-in session.
CREATE VIEW workspace_access AS
SELECT w.id AS workspace_id, w.owner_id AS user_id, w.name, 'owner' AS role
  FROM workspace w JOIN user u ON u.id = w.owner_id AND u.email_verified = 1
UNION ALL
SELECT w.id, i.accepted_by, w.name, 'member'
  FROM invitation i JOIN workspace w ON w.id = i.workspace_id
  JOIN user u ON u.id = i.accepted_by AND u.email_verified = 1
  WHERE i.design_id IS NULL;
--> statement-breakpoint
-- A design invitation grants no access to the parent workspace or siblings.
-- Prefer an existing practice role when both grants apply to the same design.
CREATE VIEW design_access AS
SELECT d.workspace_id, d.address_id, d.id AS design_id, d.name, a.user_id, a.role
  FROM design d JOIN workspace_access a ON a.workspace_id = d.workspace_id
UNION ALL
SELECT d.workspace_id, d.address_id, d.id, d.name, i.accepted_by, 'commenter'
  FROM invitation i JOIN design d ON d.id = i.design_id AND d.workspace_id = i.workspace_id
  JOIN user u ON u.id = i.accepted_by AND u.email_verified = 1
  WHERE NOT EXISTS (
    SELECT 1 FROM workspace_access a WHERE a.workspace_id = d.workspace_id AND a.user_id = i.accepted_by
  );
