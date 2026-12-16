CREATE TABLE "support_tickets" (
  "ticket_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("ticket_id"),
  CONSTRAINT "support_tickets_status_check" CHECK ("status" IN ('OPEN', 'REPLIED', 'CLOSED'))
);

CREATE TABLE "support_replies" (
  "reply_id" TEXT NOT NULL,
  "ticket_id" TEXT NOT NULL,
  "client_request_id" TEXT NOT NULL,
  "admin_user_id" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "delivery_status" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sent_at" TIMESTAMP(3),
  CONSTRAINT "support_replies_pkey" PRIMARY KEY ("reply_id"),
  CONSTRAINT "support_replies_status_check" CHECK ("delivery_status" IN ('SENDING', 'SENT', 'FAILED', 'UNKNOWN')),
  CONSTRAINT "support_replies_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("ticket_id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "support_tickets_status_created_at_idx" ON "support_tickets"("status", "created_at");
CREATE UNIQUE INDEX "support_replies_client_request_id_key" ON "support_replies"("client_request_id");
CREATE INDEX "support_replies_ticket_id_created_at_idx" ON "support_replies"("ticket_id", "created_at");
