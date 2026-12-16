CREATE TABLE "admin_follow_ups" (
  "user_id" TEXT PRIMARY KEY REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "status" TEXT NOT NULL DEFAULT 'OPEN' CHECK ("status" IN ('OPEN', 'CONTACTED', 'DONE')),
  "note" TEXT NOT NULL DEFAULT '',
  "due_date" DATE,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" > 0),
  "updated_by" TEXT NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "admin_follow_ups_status_due_date_idx" ON "admin_follow_ups"("status", "due_date");
