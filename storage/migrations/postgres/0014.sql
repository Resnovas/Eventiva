-- Additive delivery-state columns so outbox workers can lease and settle commands without altering immutable command intent.
ALTER TABLE command_outbox
    ADD COLUMN status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'delivered', 'dead-letter')),
    ADD COLUMN lease text,
    ADD COLUMN lease_until bigint;
-- statement-breakpoint
-- migration-policy: allow-destructive protect command_outbox identity and payload while permitting delivery-state transitions
CREATE FUNCTION protect_command_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR NEW.id <> OLD.id OR NEW.command <> OLD.command THEN
        RAISE EXCEPTION 'immutable command outbox';
    END IF;
    RETURN NEW;
END;
$$;
-- statement-breakpoint
-- migration-policy: allow-destructive enforce delivery-state-only mutations and forbid deletion on command_outbox
CREATE TRIGGER protect_command_outbox BEFORE UPDATE OR DELETE ON command_outbox FOR EACH ROW EXECUTE FUNCTION protect_command_outbox();
