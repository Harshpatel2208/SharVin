CREATE TABLE "admin_announcements" (
  "announcement_id" TEXT PRIMARY KEY,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "recipient_count" INTEGER NOT NULL CHECK ("recipient_count" BETWEEN 1 AND 100),
  "request_hash" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "admin_announcements_created_at_idx" ON "admin_announcements"("created_at");
