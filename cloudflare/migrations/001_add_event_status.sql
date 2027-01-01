-- Migration 001: Add bill reconciliation status columns to existing personal_events table
-- Run once on existing D1 databases before deploying updated Worker code:
--   npx wrangler d1 execute personal-rag-db --remote --file=migrations/001_add_event_status.sql

ALTER TABLE personal_events ADD COLUMN status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE personal_events ADD COLUMN matched_tx_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL;
