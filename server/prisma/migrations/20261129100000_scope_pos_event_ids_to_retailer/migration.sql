BEGIN;
CREATE UNIQUE INDEX "retailer_sales_retailer_id_client_event_id_key"
  ON "retailer_sales"("retailer_id", "client_event_id");
DROP INDEX "retailer_sales_client_event_id_key";
COMMIT;
