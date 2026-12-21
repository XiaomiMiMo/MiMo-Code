-- Pending marker for the background move of inline base64 media out of part rows
-- (src/session/attachment-blob-migration.ts). The row exists while work remains and
-- is deleted when the scan completes; `cursor` is the last part rowid fully handled.
-- A database without parts has nothing to move and gets no pending row.
CREATE TABLE IF NOT EXISTS attachment_blob_migration(version integer PRIMARY KEY NOT NULL, cursor integer NOT NULL DEFAULT 0);--> statement-breakpoint
INSERT OR IGNORE INTO attachment_blob_migration(version) SELECT 1 WHERE EXISTS (SELECT 1 FROM part);
