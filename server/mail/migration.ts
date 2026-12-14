export const leadMailSchema = `
CREATE TABLE lead_mail_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  payload TEXT,
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  last_error TEXT,
  CHECK((sent_at IS NULL AND payload IS NOT NULL) OR
        (sent_at IS NOT NULL AND payload IS NULL))
);
CREATE INDEX lead_mail_due_idx ON lead_mail_outbox(next_attempt_at, lease_until)
WHERE sent_at IS NULL;
`;
