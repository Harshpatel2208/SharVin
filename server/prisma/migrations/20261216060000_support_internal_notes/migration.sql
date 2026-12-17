CREATE TABLE "support_internal_notes" (
  "note_id" TEXT PRIMARY KEY,
  "ticket_id" TEXT NOT NULL REFERENCES "support_tickets"("ticket_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "author_id" TEXT REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE,
  "body" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "support_internal_notes_ticket_id_created_at_idx" ON "support_internal_notes"("ticket_id", "created_at");
