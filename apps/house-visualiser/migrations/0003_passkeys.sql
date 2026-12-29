CREATE TABLE passkey (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT,
  public_key TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL,
  counter INTEGER NOT NULL,
  device_type TEXT NOT NULL,
  backed_up INTEGER NOT NULL,
  transports TEXT,
  created_at INTEGER,
  aaguid TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX passkey_credential ON passkey(credential_id);
--> statement-breakpoint
CREATE INDEX passkey_user ON passkey(user_id);
--> statement-breakpoint
CREATE TABLE enrollment_ticket (
  digest TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  invitation_id TEXT UNIQUE REFERENCES invitation(id) ON DELETE CASCADE,
  user_id TEXT UNIQUE REFERENCES user(id) ON DELETE CASCADE,
  CONSTRAINT valid_ticket_digest CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT one_ticket_target CHECK ((invitation_id IS NULL) <> (user_id IS NULL))
);
