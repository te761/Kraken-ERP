/* Mengengrenze im Postausgang je Absender (Issue #5): Zählung über die letzten 24 Stunden */
CREATE INDEX "mail_outbox_sender_idx" ON "mail_outbox" ("created_by", "created_at");
