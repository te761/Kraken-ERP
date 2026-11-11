CREATE TABLE "ticket_team_members" (
	"team_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	CONSTRAINT "ticket_team_members_team_id_user_id_pk" PRIMARY KEY("team_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "ticket_teams" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"internal" boolean DEFAULT false NOT NULL,
	"department_id" integer,
	"leader_id" integer,
	"email" varchar(200),
	"description" text,
	"sequence" integer DEFAULT 10 NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "ticket_teams_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "ticket_categories" ADD COLUMN "team_id" integer;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "team_id" integer;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "requester_id" integer;--> statement-breakpoint
ALTER TABLE "ticket_team_members" ADD CONSTRAINT "ticket_team_members_team_id_ticket_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."ticket_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_team_members" ADD CONSTRAINT "ticket_team_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_teams" ADD CONSTRAINT "ticket_teams_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_teams" ADD CONSTRAINT "ticket_teams_leader_id_users_id_fk" FOREIGN KEY ("leader_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_teams" ADD CONSTRAINT "ticket_teams_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_categories" ADD CONSTRAINT "ticket_categories_team_id_ticket_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."ticket_teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_team_id_ticket_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."ticket_teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_requester_id_users_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tickets_team_idx" ON "tickets" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "tickets_requester_idx" ON "tickets" USING btree ("requester_id");