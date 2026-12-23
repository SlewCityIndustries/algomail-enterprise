-- The Microsoft Entra ID user (object ID) who may manage this mailbox from the Outlook add-in. One person, one mailbox.
ALTER TABLE mailboxes ADD COLUMN entra_oid uuid UNIQUE;
