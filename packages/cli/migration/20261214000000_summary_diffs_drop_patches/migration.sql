-- Summaries now hold per-file stats only; patch text is computed on request. Older engines stored
-- full-context patches in user messages' summary.diffs (hundreds of MB after a branch switch),
-- which every message read still parses and re-serializes. Keep file / additions / deletions /
-- status and clear the patch text.
UPDATE `message` SET `data` = json_set(`data`, '$.summary.diffs', (
  SELECT json_group_array(json_set(j.value, '$.patch', '')) FROM json_each(`message`.`data`, '$.summary.diffs') AS j
))
WHERE instr(`data`, '"diffs"') > 0
  AND json_type(`data`, '$.summary.diffs') = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`message`.`data`, '$.summary.diffs') AS j WHERE json_extract(j.value, '$.patch') <> ''
  );--> statement-breakpoint
UPDATE `session` SET `summary_diffs` = (
  SELECT json_group_array(json_set(j.value, '$.patch', '')) FROM json_each(`session`.`summary_diffs`) AS j
)
WHERE json_type(`summary_diffs`) = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(`session`.`summary_diffs`) AS j WHERE json_extract(j.value, '$.patch') <> ''
  );
