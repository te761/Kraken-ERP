CREATE TABLE "expense_reminders" (
	"kind" varchar(10) NOT NULL,
	"target_id" integer NOT NULL,
	"sent_on" date NOT NULL,
	CONSTRAINT "expense_reminders_kind_target_id_pk" PRIMARY KEY("kind","target_id")
);
