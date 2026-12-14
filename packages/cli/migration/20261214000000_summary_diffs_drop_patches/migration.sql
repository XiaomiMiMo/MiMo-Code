-- Summaries now hold per-file stats only; patch text is computed on request. Older engines stored
-- full-context patches in user messages' summary.diffs (hundreds of MB after a branch switch),
-- which every message read still parses and re-serializes. Keep file / additions / deletions /
-- status and clear the patch text. Malformed JSON rows are left as they are: the CASE guards keep
-- every json_* call away from them, since one parse error would abort the migration and startup.
UPDATE `message` SET `data` = json_set(`data`, '$.summary.diffs', (
  SELECT json_group_array(json_set(j.value, '$.patch', '')) FROM json_each(`message`.`data`, '$.summary.diffs') AS j
))
WHERE CASE
  WHEN instr(`data`, '"diffs"') = 0 OR NOT json_valid(`data`) THEN 0
  WHEN json_type(`data`, '$.summary.diffs') IS NOT 'array' THEN 0
  ELSE EXISTS (
    SELECT 1 FROM json_each(`message`.`data`, '$.summary.diffs') AS j
    WHERE json_type(j.value) = 'object' AND json_extract(j.value, '$.patch') <> ''
  )
END;--> statement-breakpoint
UPDATE `session` SET `summary_diffs` = (
  SELECT json_group_array(json_set(j.value, '$.patch', '')) FROM json_each(`session`.`summary_diffs`) AS j
)
WHERE CASE
  WHEN `summary_diffs` IS NULL OR NOT json_valid(`summary_diffs`) THEN 0
  WHEN json_type(`summary_diffs`) IS NOT 'array' THEN 0
  ELSE EXISTS (
    SELECT 1 FROM json_each(`session`.`summary_diffs`) AS j
    WHERE json_type(j.value) = 'object' AND json_extract(j.value, '$.patch') <> ''
  )
END;
