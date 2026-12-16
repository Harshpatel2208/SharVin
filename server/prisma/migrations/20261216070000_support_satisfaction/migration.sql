CREATE TABLE "support_satisfaction" (
  "ticket_id" TEXT PRIMARY KEY REFERENCES "support_tickets"("ticket_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "rating" INTEGER NOT NULL CHECK ("rating" BETWEEN 1 AND 5),
  "comment" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
