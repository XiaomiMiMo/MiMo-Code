-- Pending marker for the v2 background scan that moves inline user file media,
-- tool attachments, and large (>= 32 KiB) completed tool outputs out of part rows
-- into the blob store (src/session/attachment-blob-migration.ts). Databases that
-- already completed v1 deleted the version=1 row, so v2 queues a single pass
-- whenever part rows exist.
DELETE FROM attachment_blob_migration WHERE version < 2;--> statement-breakpoint
INSERT OR IGNORE INTO attachment_blob_migration(version) SELECT 2 WHERE EXISTS (SELECT 1 FROM part);
