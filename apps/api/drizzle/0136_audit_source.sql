/* Verlauf: Herkunft bei Dienstzugängen (Node-RED-Ablauf und Baustein) – Issue #10 */
ALTER TABLE "audit_log" ADD COLUMN "source" varchar(120);
