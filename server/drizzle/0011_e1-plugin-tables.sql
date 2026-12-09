CREATE TABLE "plugin_control" (
	"id" integer PRIMARY KEY NOT NULL,
	"phase" text DEFAULT 'off' NOT NULL,
	"kill_switch_active" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "plugin_control_id_check" CHECK ("plugin_control"."id" = 1),
	CONSTRAINT "plugin_control_phase_check" CHECK ("plugin_control"."phase" IN ('off', 'p1'))
);
--> statement-breakpoint
CREATE TABLE "plugin_host_state" (
	"user_id" uuid NOT NULL,
	"workspace_id" text NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"state" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_host_state_user_id_workspace_id_pk" PRIMARY KEY("user_id","workspace_id"),
	CONSTRAINT "plugin_host_state_revision_check" CHECK ("plugin_host_state"."revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "plugin_installs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"plugin_id" text NOT NULL,
	"version" text NOT NULL,
	"content_hash" text NOT NULL,
	"source" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"entry_source" text,
	"locale" jsonb,
	"usage" text,
	"previous_version" text,
	"pending_activation" jsonb,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_installs_source_check" CHECK ("plugin_installs"."source" IN ('marketplace', 'local', 'development'))
);
--> statement-breakpoint
ALTER TABLE "plugin_control" ADD CONSTRAINT "plugin_control_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_host_state" ADD CONSTRAINT "plugin_host_state_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_installs" ADD CONSTRAINT "plugin_installs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_installs_user_plugin_key" ON "plugin_installs" USING btree ("user_id","plugin_id");