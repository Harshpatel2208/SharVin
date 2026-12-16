CREATE TABLE "support_reply_templates" (
  "template_id" TEXT PRIMARY KEY,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" > 0),
  "created_by" TEXT NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "support_reply_templates_is_active_title_idx" ON "support_reply_templates"("is_active", "title");
