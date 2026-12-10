
ALTER TABLE notifications ADD COLUMN category TEXT NOT NULL DEFAULT 'GENERAL',
  ADD COLUMN target_url TEXT, ADD COLUMN entity_id TEXT, ADD COLUMN action_taken_at TIMESTAMP(3),
  ADD COLUMN last_reminded_at TIMESTAMP(3),
  ADD CONSTRAINT notifications_category_check CHECK (category IN ('GENERAL','ORDER','STOCK','PAYMENT','CONNECTION'));

CREATE FUNCTION sharvin_notification_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.category = 'GENERAL' THEN
    NEW.category := CASE
      WHEN NEW.action_url LIKE '/ledger%' OR NEW.notification_type ~* 'payment|khata|voucher' THEN 'PAYMENT'
      WHEN NEW.reference_type = 'order' OR NEW.action_url LIKE '/orders%' THEN 'ORDER'
      WHEN NEW.reference_type IN ('stock','stock_alert','product') OR NEW.notification_type ~* 'stock_alert|low_stock' THEN 'STOCK'
      WHEN NEW.reference_type = 'connection' OR NEW.notification_type ~* 'connection' THEN 'CONNECTION'
      ELSE 'GENERAL' END;
  END IF;
  NEW.entity_id := COALESCE(NEW.entity_id, CASE WHEN NEW.category = 'PAYMENT' THEN
    COALESCE(substring(NEW.action_url from '[?&]partnerId=([^&]+)'), CASE WHEN NEW.reference_type = 'connection' THEN NEW.reference_id END)
    ELSE NEW.reference_id END);
  NEW.target_url := COALESCE(NEW.target_url, CASE NEW.category
    WHEN 'ORDER' THEN '/orders' || COALESCE('?orderId=' || NEW.entity_id, '')
    WHEN 'STOCK' THEN '/inventory?tab=alerts'
    WHEN 'PAYMENT' THEN '/ledger' || COALESCE('?partnerId=' || NEW.entity_id, '')
    WHEN 'CONNECTION' THEN '/connections'
    ELSE COALESCE(NEW.action_url, '/') END);
  RETURN NEW;
END $$;

CREATE TRIGGER notifications_context BEFORE INSERT OR UPDATE OF notification_type, action_url, reference_id, reference_type
ON notifications FOR EACH ROW EXECUTE FUNCTION sharvin_notification_context();
UPDATE notifications SET notification_type = notification_type;
CREATE INDEX notifications_user_id_category_action_taken_at_created_at_idx ON notifications(user_id, category, action_taken_at, created_at);
CREATE INDEX notifications_created_at_idx ON notifications(created_at);

CREATE FUNCTION sharvin_stock_alert_notice() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(NEW.action_taken, 'pending') = 'pending' AND NEW.current_stock <= NEW.low_stock_threshold THEN
    INSERT INTO notifications(notification_id, user_id, notification_type, title, message, category, entity_id, target_url)
    SELECT gen_random_uuid()::text, NEW.retailer_id, 'stock_alert', 'Low stock', p.product_name, 'STOCK', NEW.product_id, '/inventory?tab=alerts'
    FROM products p WHERE p.product_id = NEW.product_id
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = NEW.retailer_id AND n.category = 'STOCK'
        AND n.entity_id = NEW.product_id AND n.action_taken_at IS NULL AND NOT n.is_deleted);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_alert_notification AFTER INSERT ON stock_alerts FOR EACH ROW EXECUTE FUNCTION sharvin_stock_alert_notice();

CREATE FUNCTION sharvin_order_event_notice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE recipient TEXT; order_label TEXT;
BEGIN
  IF NEW.actor_user_id IS NOT NULL THEN
    UPDATE notifications SET action_taken_at = CURRENT_TIMESTAMP, is_read = true, read_at = COALESCE(read_at,CURRENT_TIMESTAMP)
    WHERE user_id = NEW.actor_user_id AND category = 'ORDER' AND entity_id = NEW.order_id AND action_taken_at IS NULL AND NOT is_deleted;
  END IF;
  IF NEW.from_status IS DISTINCT FROM NEW.to_status AND NEW.to_status::text IN ('submitted','accepted','dispatched','delivered') THEN
    SELECT CASE WHEN retailer_id = NEW.actor_user_id THEN wholesaler_id ELSE retailer_id END, order_number
    INTO recipient, order_label FROM orders WHERE order_id = NEW.order_id;
    IF recipient IS NOT NULL THEN
      INSERT INTO notifications(notification_id,user_id,notification_type,title,message,category,entity_id,target_url)
      VALUES (gen_random_uuid()::text,recipient,'order_update','Order ' || order_label,
        'Order status: ' || NEW.to_status::text,'ORDER',NEW.order_id,'/orders?orderId=' || NEW.order_id);
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_event_notification AFTER INSERT ON order_events FOR EACH ROW EXECUTE FUNCTION sharvin_order_event_notice();

CREATE FUNCTION sharvin_order_payment_notice_resolve() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.order_id IS NOT NULL AND NEW.transaction_type::text = 'payment_received' THEN
    UPDATE notifications n SET action_taken_at = CURRENT_TIMESTAMP, is_read = true, read_at = COALESCE(read_at,CURRENT_TIMESTAMP)
    FROM ledger_accounts a WHERE a.ledger_id = NEW.ledger_id AND n.user_id = a.retailer_id
      AND n.category = 'ORDER' AND n.entity_id = NEW.order_id AND n.action_taken_at IS NULL AND NOT n.is_deleted;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_payment_notification_resolution AFTER INSERT ON ledger_transactions
FOR EACH ROW EXECUTE FUNCTION sharvin_order_payment_notice_resolve();
