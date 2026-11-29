-- Additive delivery-state columns so outbox workers can lease and settle commands without altering immutable command intent.
ALTER TABLE command_outbox ADD COLUMN status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'delivered', 'dead-letter'));
-- statement-breakpoint
ALTER TABLE command_outbox ADD COLUMN lease text;
-- statement-breakpoint
ALTER TABLE command_outbox ADD COLUMN lease_until integer;
-- statement-breakpoint
-- migration-policy: allow-destructive protect command_outbox identity and payload while permitting delivery-state transitions
CREATE TRIGGER protect_command_outbox_update BEFORE UPDATE ON command_outbox
WHEN NEW.id <> OLD.id OR NEW.command <> OLD.command
BEGIN SELECT RAISE(ABORT, 'immutable command outbox'); END;
-- statement-breakpoint
-- migration-policy: allow-destructive reject command_outbox row deletion at the database level
CREATE TRIGGER protect_command_outbox_delete BEFORE DELETE ON command_outbox
BEGIN SELECT RAISE(ABORT, 'immutable command outbox'); END;
