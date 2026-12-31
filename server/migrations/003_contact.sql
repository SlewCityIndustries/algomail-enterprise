-- Named in the payment request, for senders who think they should not have to pay. Mail to it is never held. Empty: none.
ALTER TABLE domains ADD COLUMN contact_address text NOT NULL DEFAULT '';
