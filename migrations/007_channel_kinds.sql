-- Notification channels can now be Slack or Discord incoming webhooks as well
-- as generic (signed JSON) webhooks. The payload is formatted per kind at
-- delivery time; the outbox row keeps the neutral event data.
ALTER TABLE notification_channels DROP CONSTRAINT notification_channels_kind_check;
ALTER TABLE notification_channels
  ADD CONSTRAINT notification_channels_kind_check CHECK (kind IN ('webhook', 'slack', 'discord'));
