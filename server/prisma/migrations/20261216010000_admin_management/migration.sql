-- Existing accounts retain access. Only new signups explicitly start as PENDING.
ALTER TABLE "users" ADD COLUMN "approval_status" TEXT NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN "approval_reviewed_at" TIMESTAMP(3), ADD COLUMN "approval_reviewed_by" TEXT,
  ADD COLUMN "business_reviewed_at" TIMESTAMP(3),
  ADD CONSTRAINT "users_approval_status_check" CHECK ("approval_status" IN ('PENDING','APPROVED','REJECTED'));
ALTER TABLE "support_tickets" ADD COLUMN "user_id" TEXT, ADD COLUMN "page" TEXT,
  ADD COLUMN "app_version" TEXT, ADD COLUMN "screenshot" TEXT,
  ADD CONSTRAINT "support_tickets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "support_tickets_user_id_created_at_idx" ON "support_tickets"("user_id", "created_at");
ALTER TABLE "support_replies" ADD COLUMN "direction" TEXT NOT NULL DEFAULT 'ADMIN';

CREATE TABLE "admin_audit_events" (
  "event_id" TEXT PRIMARY KEY, "actor_id" TEXT NOT NULL, "action" TEXT NOT NULL, "target_id" TEXT,
  "details" JSONB, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "admin_audit_events_created_at_idx" ON "admin_audit_events"("created_at");
CREATE TABLE "admin_mail_outbox" (
  "mail_id" TEXT PRIMARY KEY, "user_id" TEXT NOT NULL UNIQUE REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "attempts" INTEGER NOT NULL DEFAULT 0, "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease_until" TIMESTAMP(3), "sent_at" TIMESTAMP(3)
);
CREATE INDEX "admin_mail_outbox_sent_at_next_attempt_at_idx" ON "admin_mail_outbox"("sent_at", "next_attempt_at");
CREATE TABLE "admin_site_content" (
  "key" TEXT PRIMARY KEY, "value" JSONB NOT NULL, "updated_by" TEXT NOT NULL, "updated_at" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "admin_subscription_offers" (
  "offer_id" TEXT PRIMARY KEY, "user_id" TEXT NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('NEXT_BILL','LIFETIME')),
  "percent" INTEGER NOT NULL CHECK ("percent" BETWEEN 1 AND 100), "expires_at" TIMESTAMP(3),
  "redeemed_at" TIMESTAMP(3), "revoked_at" TIMESTAMP(3), "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "admin_subscription_offers_user_id_revoked_at_idx" ON "admin_subscription_offers"("user_id", "revoked_at");
CREATE TABLE "subscription_checkout_quotes" (
  "quote_id" TEXT PRIMARY KEY, "user_id" TEXT NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "offer_id" TEXT NOT NULL REFERENCES "admin_subscription_offers"("offer_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "package_code" TEXT NOT NULL, "billing_months" INTEGER NOT NULL, "base_amount" DECIMAL(10,2) NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL, "expires_at" TIMESTAMP(3) NOT NULL, "payment_url" TEXT,
  "payment_link_id" TEXT, "released_at" TIMESTAMP(3), "payment_reference" TEXT UNIQUE, "consumed_at" TIMESTAMP(3), "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "subscription_checkout_quotes_user_id_offer_id_expires_at_idx" ON "subscription_checkout_quotes"("user_id", "offer_id", "expires_at");
CREATE TABLE "subscription_payment_records" (
  "payment_id" TEXT PRIMARY KEY, "user_id" TEXT NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "package_code" TEXT NOT NULL, "billing_months" INTEGER NOT NULL, "amount" DECIMAL(10,2) NOT NULL,
  "base_amount" DECIMAL(10,2) NOT NULL, "payment_reference" TEXT NOT NULL UNIQUE, "source" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "subscription_payment_records_user_id_created_at_idx" ON "subscription_payment_records"("user_id", "created_at");
CREATE TABLE "admin_payment_notes" (
  "note_id" TEXT PRIMARY KEY, "target_type" TEXT NOT NULL, "target_id" TEXT NOT NULL, "body" TEXT NOT NULL,
  "author_id" TEXT NOT NULL, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "admin_payment_notes_target_type_target_id_created_at_idx" ON "admin_payment_notes"("target_type", "target_id", "created_at");
CREATE TABLE "admin_activity_days" (
  "user_id" TEXT NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE, "day" DATE NOT NULL,
  PRIMARY KEY ("user_id", "day")
);
CREATE INDEX "admin_activity_days_day_idx" ON "admin_activity_days"("day");
CREATE TABLE "product_feedback" (
  "feedback_id" TEXT PRIMARY KEY, "user_id" TEXT NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('FEEDBACK','FEATURE','CHURN')), "title" TEXT NOT NULL, "body" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN', "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "product_feedback_kind_status_created_at_idx" ON "product_feedback"("kind", "status", "created_at");
CREATE TABLE "feedback_votes" (
  "feedback_id" TEXT NOT NULL REFERENCES "product_feedback"("feedback_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "user_id" TEXT NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
  PRIMARY KEY ("feedback_id", "user_id")
);
