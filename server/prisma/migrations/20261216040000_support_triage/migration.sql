CREATE TYPE "SupportPriority" AS ENUM ('LOW', 'NORMAL', 'HIGH', 'URGENT');
ALTER TABLE "support_tickets"
  ADD COLUMN "priority" "SupportPriority" NOT NULL DEFAULT 'NORMAL',
  ADD COLUMN "assigned_admin_id" TEXT REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD COLUMN "triage_version" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "support_tickets_priority_created_at_idx" ON "support_tickets"("priority", "created_at");
CREATE INDEX "support_tickets_assigned_admin_id_idx" ON "support_tickets"("assigned_admin_id");
