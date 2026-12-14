-- Fail visibly if legacy duplicates need reconciliation. Never discard historical drafts.
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS projects_sync_identity ON projects (clerk_user_id,local_id) WHERE local_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS messages_sync_identity ON messages (project_id,local_id) WHERE local_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS attachments_sync_identity ON attachments (project_id,local_id) WHERE local_id IS NOT NULL;
COMMIT;
