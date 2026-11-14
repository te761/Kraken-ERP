CREATE TABLE "backup_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" varchar(10) NOT NULL,
	"ok" boolean DEFAULT true NOT NULL,
	"size_bytes" bigint,
	"location" varchar(300),
	"note" text
);
