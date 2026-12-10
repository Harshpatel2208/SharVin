CREATE FUNCTION sharvin_order_price_notice_resolve() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE notifications SET action_taken_at = CURRENT_TIMESTAMP, is_read = true, read_at = COALESCE(read_at,CURRENT_TIMESTAMP)
  WHERE user_id = NEW.changed_by_user_id AND category = 'ORDER' AND entity_id = NEW.order_id
    AND action_taken_at IS NULL AND NOT is_deleted;
  RETURN NEW;
END $$;
CREATE TRIGGER order_price_notification_resolution AFTER INSERT ON order_price_history
FOR EACH ROW EXECUTE FUNCTION sharvin_order_price_notice_resolve();
