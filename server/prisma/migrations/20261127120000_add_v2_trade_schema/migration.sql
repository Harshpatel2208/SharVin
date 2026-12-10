BEGIN;

-- CreateEnum
CREATE TYPE "BusinessTier" AS ENUM ('factory', 'distributor', 'wholesaler', 'retailer');

-- CreateEnum
CREATE TYPE "OverduePolicy" AS ENUM ('auto_block', 'soft_warning_approval', 'reminder_only');

-- CreateEnum
CREATE TYPE "SchemeType" AS ENUM ('quantity_free', 'percentage_discount', 'cash_discount');

-- CreateEnum
CREATE TYPE "BackorderStatus" AS ENUM ('none', 'pending_buyer_decision', 'kept_for_next_dispatch', 'fulfilled', 'cancelled');

-- CreateEnum
CREATE TYPE "ReturnBucketReason" AS ENUM ('delivery_damage', 'delivery_shortage', 'near_expiry', 'expired', 'defective');

-- CreateEnum
CREATE TYPE "ReturnBucketStatus" AS ENUM ('open_in_bucket', 'pickup_scheduled', 'picked_up', 'settled_in_khata', 'rejected');

-- AlterTable
ALTER TABLE "invoices" ADD COLUMN     "is_gst_bill" BOOLEAN NOT NULL DEFAULT true,
ALTER COLUMN "wholesaler_gstin" DROP NOT NULL,
ALTER COLUMN "retailer_gstin" DROP NOT NULL;

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "backorder_quantity" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "backorder_status" "BackorderStatus" NOT NULL DEFAULT 'none',
ADD COLUMN     "base_unit_quantity" INTEGER,
ADD COLUMN     "dispatched_quantity" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "unit_name" TEXT,
ADD COLUMN     "unit_tier_id" TEXT;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "cancellation_penalty" DECIMAL(12,2),
ADD COLUMN     "client_event_id" TEXT,
ADD COLUMN     "is_gst_bill" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "tempo_loaded_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "payment_records" ADD COLUMN     "confirmation_expires_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "search_aliases" TEXT;

-- AlterTable
ALTER TABLE "retailer_inventory" ADD COLUMN     "mrp" DECIMAL(10,2),
ADD COLUMN     "preferred_wholesaler_id" TEXT;

-- AlterTable
ALTER TABLE "retailer_profiles" ADD COLUMN     "schemes_enabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "retailer_sale_items" ADD COLUMN     "base_unit_quantity" INTEGER,
ADD COLUMN     "batch_id" TEXT,
ADD COLUMN     "unit_name" TEXT,
ADD COLUMN     "unit_tier_id" TEXT;

-- AlterTable
ALTER TABLE "retailer_sales" ADD COLUMN     "client_event_id" TEXT,
ADD COLUMN     "is_gst_bill" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "public_bill_token" TEXT;

-- AlterTable
ALTER TABLE "retailer_wholesaler_connections" ADD COLUMN     "cash_discount_days" INTEGER,
ADD COLUMN     "cash_discount_percent" DECIMAL(5,2),
ADD COLUMN     "overdue_policy" "OverduePolicy" NOT NULL DEFAULT 'soft_warning_approval',
ADD COLUMN     "pairing_code_hash" TEXT,
ADD COLUMN     "pairing_expires_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "user_subscriptions" ALTER COLUMN "trial_days_remaining" SET DEFAULT 60;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "business_tier" "BusinessTier",
ADD COLUMN     "can_buy" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "can_sell" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "whatsapp_number" TEXT;

-- AlterTable
ALTER TABLE "wholesaler_profiles" ADD COLUMN     "schemes_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "product_unit_tiers" (
    "unit_tier_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "owner_id" TEXT,
    "tier_name" TEXT NOT NULL,
    "tier_level" INTEGER NOT NULL DEFAULT 0,
    "conversion_factor" INTEGER NOT NULL DEFAULT 1,
    "barcode" TEXT,
    "wholesale_price" DECIMAL(10,2),
    "retail_price" DECIMAL(10,2),
    "is_base_unit" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_unit_tiers_pkey" PRIMARY KEY ("unit_tier_id")
);

-- CreateTable
CREATE TABLE "inventory_batches" (
    "batch_id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "batch_number" TEXT NOT NULL,
    "mrp" DECIMAL(10,2),
    "cost_price" DECIMAL(10,2),
    "expiry_date" DATE,
    "received_base_qty" INTEGER NOT NULL,
    "remaining_base_qty" INTEGER NOT NULL,
    "source_order_id" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_batches_pkey" PRIMARY KEY ("batch_id")
);

-- CreateTable
CREATE TABLE "product_schemes" (
    "scheme_id" TEXT NOT NULL,
    "seller_id" TEXT NOT NULL,
    "product_id" TEXT,
    "scheme_type" "SchemeType" NOT NULL,
    "title" TEXT NOT NULL,
    "min_quantity" INTEGER,
    "free_quantity" INTEGER,
    "discount_percent" DECIMAL(5,2),
    "early_pay_days" INTEGER,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "valid_from" TIMESTAMP(3),
    "valid_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_schemes_pkey" PRIMARY KEY ("scheme_id")
);

-- CreateTable
CREATE TABLE "return_bucket_items" (
    "return_item_id" TEXT NOT NULL,
    "retailer_id" TEXT NOT NULL,
    "wholesaler_id" TEXT NOT NULL,
    "order_id" TEXT,
    "product_id" TEXT NOT NULL,
    "batch_number" TEXT,
    "expiry_date" DATE,
    "quantity_base_units" INTEGER NOT NULL,
    "unit_price" DECIMAL(10,2) NOT NULL,
    "total_value" DECIMAL(12,2) NOT NULL,
    "reason" "ReturnBucketReason" NOT NULL,
    "proof_image_url" TEXT,
    "status" "ReturnBucketStatus" NOT NULL DEFAULT 'open_in_bucket',
    "batch_month" TEXT NOT NULL,
    "credit_note_id" TEXT,
    "settled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "return_bucket_items_pkey" PRIMARY KEY ("return_item_id")
);

-- CreateTable
CREATE TABLE "sync_outbox_logs" (
    "sync_log_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "client_event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "client_timestamp" TIMESTAMP(3) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'applied',
    "error_message" TEXT,
    "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sync_outbox_logs_pkey" PRIMARY KEY ("sync_log_id")
);

-- CreateIndex
CREATE INDEX "product_unit_tiers_product_id_idx" ON "product_unit_tiers"("product_id");

-- CreateIndex
CREATE INDEX "product_unit_tiers_owner_id_barcode_idx" ON "product_unit_tiers"("owner_id", "barcode");

-- CreateIndex
CREATE INDEX "product_unit_tiers_barcode_idx" ON "product_unit_tiers"("barcode");

-- CreateIndex
CREATE UNIQUE INDEX "product_unit_tiers_product_id_owner_id_tier_name_key" ON "product_unit_tiers"("product_id", "owner_id", "tier_name");

-- CreateIndex
CREATE INDEX "inventory_batches_owner_id_product_id_expiry_date_idx" ON "inventory_batches"("owner_id", "product_id", "expiry_date");

-- CreateIndex
CREATE INDEX "inventory_batches_owner_id_expiry_date_idx" ON "inventory_batches"("owner_id", "expiry_date");

-- CreateIndex
CREATE INDEX "inventory_batches_batch_number_idx" ON "inventory_batches"("batch_number");

-- CreateIndex
CREATE INDEX "product_schemes_seller_id_is_active_idx" ON "product_schemes"("seller_id", "is_active");

-- CreateIndex
CREATE INDEX "product_schemes_product_id_idx" ON "product_schemes"("product_id");

-- CreateIndex
CREATE INDEX "return_bucket_items_retailer_id_wholesaler_id_status_idx" ON "return_bucket_items"("retailer_id", "wholesaler_id", "status");

-- CreateIndex
CREATE INDEX "return_bucket_items_wholesaler_id_batch_month_idx" ON "return_bucket_items"("wholesaler_id", "batch_month");

-- CreateIndex
CREATE UNIQUE INDEX "sync_outbox_logs_client_event_id_key" ON "sync_outbox_logs"("client_event_id");

-- CreateIndex
CREATE INDEX "sync_outbox_logs_tenant_id_client_timestamp_idx" ON "sync_outbox_logs"("tenant_id", "client_timestamp");

-- CreateIndex
CREATE INDEX "sync_outbox_logs_device_id_processed_at_idx" ON "sync_outbox_logs"("device_id", "processed_at");

-- CreateIndex
CREATE UNIQUE INDEX "orders_client_event_id_key" ON "orders"("client_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "retailer_sales_public_bill_token_key" ON "retailer_sales"("public_bill_token");

-- CreateIndex
CREATE UNIQUE INDEX "retailer_sales_client_event_id_key" ON "retailer_sales"("client_event_id");

-- AddForeignKey
ALTER TABLE "product_unit_tiers" ADD CONSTRAINT "product_unit_tiers_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_unit_tiers" ADD CONSTRAINT "product_unit_tiers_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_batches" ADD CONSTRAINT "inventory_batches_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_batches" ADD CONSTRAINT "inventory_batches_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_schemes" ADD CONSTRAINT "product_schemes_seller_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_schemes" ADD CONSTRAINT "product_schemes_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_bucket_items" ADD CONSTRAINT "return_bucket_items_retailer_id_fkey" FOREIGN KEY ("retailer_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_bucket_items" ADD CONSTRAINT "return_bucket_items_wholesaler_id_fkey" FOREIGN KEY ("wholesaler_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_bucket_items" ADD CONSTRAINT "return_bucket_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("order_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_bucket_items" ADD CONSTRAINT "return_bucket_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("product_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_outbox_logs" ADD CONSTRAINT "sync_outbox_logs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
