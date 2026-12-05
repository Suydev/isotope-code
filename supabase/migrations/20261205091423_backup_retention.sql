-- Backup history retention policy (owner decision, 2026-12-05)
-- ============================================================
-- In the `user-content` Storage bucket, each user has two backup history
-- streams:
--     <uid>/backups/history/<timestamped>.json
--     <uid>/cloud-snapshot/history/<timestamped>.json
-- Keep only the NEWEST 3 history files per user per stream. When a new
-- history file lands, older ones in the same stream are deleted.
-- The always-current latest.json pointers live outside the history
-- folders and are NEVER touched by this rule.
--
-- This trigger is the in-database guarantee: it enforces the policy no
-- matter which client or code path writes the backup. The app server
-- enforces the same rule through the Storage API on its normal write
-- path (server/backup-manager.mjs + server.mjs pruneOldStorageFiles);
-- the two mechanisms are complementary and idempotent.
--
-- Known caveat: deleting storage.objects rows removes the database
-- record (and its metering) and makes the object unreachable through
-- the API, but it does not by itself delete the backing file from the
-- storage backend — only a Storage API delete does that. The trigger
-- therefore guarantees the retention rule at the record level; the
-- app-code prune remains the path that reclaims the physical files on
-- the normal write flow.
--
-- Pruning failures must never break the backup write, so the delete is
-- wrapped in an exception block that only raises a warning.

CREATE OR REPLACE FUNCTION public.prune_backup_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, storage
AS $func$
DECLARE
  stream_prefix text;
BEGIN
  -- Only the user-content bucket is in scope.
  IF NEW.bucket_id IS DISTINCT FROM 'user-content' THEN
    RETURN NEW;
  END IF;

  -- Match "<uid>/backups/history/..." or "<uid>/cloud-snapshot/history/..."
  -- and capture the stream prefix (everything up to and including
  -- "history/"). Anything else — including latest.json pointers, which
  -- live outside the history folders — is not part of the rotation.
  stream_prefix := substring(NEW.name FROM '^[^/]+/(?:backups|cloud-snapshot)/history/');
  IF stream_prefix IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.name LIKE '%/latest.json' THEN
    RETURN NEW;
  END IF;

  BEGIN
    -- storage.protect_delete refuses direct SQL deletes on
    -- storage.objects unless this flag is set; set it for this
    -- transaction only (the Storage API does the same per request).
    PERFORM set_config('storage.allow_delete_query', 'true', true);

    DELETE FROM storage.objects AS o
    WHERE o.bucket_id = NEW.bucket_id
      AND starts_with(o.name, stream_prefix)
      -- direct children of the history folder only (no nested paths)
      AND position('/' IN substring(o.name FROM length(stream_prefix) + 1)) = 0
      AND o.id NOT IN (
        SELECT o2.id
        FROM storage.objects AS o2
        WHERE o2.bucket_id = NEW.bucket_id
          AND starts_with(o2.name, stream_prefix)
          AND position('/' IN substring(o2.name FROM length(stream_prefix) + 1)) = 0
        ORDER BY o2.created_at DESC, o2.name DESC
        LIMIT 3
      );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'prune_backup_history: pruning failed for %: %', NEW.name, SQLERRM;
  END;

  RETURN NEW;
END;
$func$;

DROP TRIGGER IF EXISTS prune_backup_history_after_insert ON storage.objects;

CREATE TRIGGER prune_backup_history_after_insert
AFTER INSERT ON storage.objects
FOR EACH ROW
EXECUTE FUNCTION public.prune_backup_history();
