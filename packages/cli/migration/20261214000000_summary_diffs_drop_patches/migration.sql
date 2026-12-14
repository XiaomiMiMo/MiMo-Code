-- Summaries now hold per-file stats only; patch text is computed on request. Older engines stored
-- full-context patches in user messages' summary.diffs (hundreds of MB after a branch switch),
-- which every message read still parses and re-serializes. Keep file / additions / deletions /
-- status and clear the patch text. Malformed JSON rows and non-object array entries are left as
-- they are: the CASE and j.type guards keep every json_* call away from non-JSON values, since
-- one parse error would abort the migration and startup. Wrap the scalar subquery in json(...)
-- because SQLite does not guarantee JSON subtypes survive a subquery boundary (stripped in e.g.
-- node:sqlite 3.54.1, which would otherwise double-encode summary.diffs as a JSON string).
UPDATE `message` SET `data` = json_set(`data`, '$.summary.diffs', json((
  SELECT json_group_array(
    CASE j.type
      WHEN 'object' THEN json_replace(j.value, '$.patch', '')
      WHEN 'array' THEN json(j.value)
      WHEN 'true' THEN json('true')
      WHEN 'false' THEN json('false')
      ELSE j.value
    END
  ) FROM json_each(`message`.`data`, '$.summary.diffs') AS j
)))
WHERE CASE
  WHEN instr(`data`, '"diffs"') = 0 OR NOT json_valid(`data`) THEN 0
  WHEN json_type(`data`, '$.summary.diffs') IS NOT 'array' THEN 0
  ELSE EXISTS (
    SELECT 1 FROM json_each(`message`.`data`, '$.summary.diffs') AS j
    WHERE j.type = 'object' AND json_extract(j.value, '$.patch') <> ''
  )
END;--> statement-breakpoint
UPDATE `session` SET `summary_diffs` = (
  SELECT json_group_array(
    CASE j.type
      WHEN 'object' THEN json_replace(j.value, '$.patch', '')
      WHEN 'array' THEN json(j.value)
      WHEN 'true' THEN json('true')
      WHEN 'false' THEN json('false')
      ELSE j.value
    END
  ) FROM json_each(`session`.`summary_diffs`) AS j
)
WHERE CASE
  WHEN `summary_diffs` IS NULL OR NOT json_valid(`summary_diffs`) THEN 0
  WHEN json_type(`summary_diffs`) IS NOT 'array' THEN 0
  ELSE EXISTS (
    SELECT 1 FROM json_each(`session`.`summary_diffs`) AS j
    WHERE j.type = 'object' AND json_extract(j.value, '$.patch') <> ''
  )
END;
