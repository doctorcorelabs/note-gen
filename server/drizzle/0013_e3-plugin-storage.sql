CREATE TABLE "plugin_storage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"plugin_id" text NOT NULL,
	"scope" text NOT NULL,
	"workspace_id" text DEFAULT '' NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_storage_user_plugin_scope_ws_key" UNIQUE("user_id","plugin_id","scope","workspace_id","key"),
	CONSTRAINT "plugin_storage_scope_check" CHECK ("plugin_storage"."scope" IN ('device', 'workspace')),
	CONSTRAINT "plugin_storage_workspace_check" CHECK (("plugin_storage"."scope" = 'device' AND "plugin_storage"."workspace_id" = '') OR ("plugin_storage"."scope" = 'workspace' AND "plugin_storage"."workspace_id" <> '')),
	CONSTRAINT "plugin_storage_revision_check" CHECK ("plugin_storage"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "plugin_control" DROP CONSTRAINT "plugin_control_phase_check";--> statement-breakpoint
ALTER TABLE "plugin_installs" ADD COLUMN "resources" jsonb;--> statement-breakpoint
ALTER TABLE "plugin_storage" ADD CONSTRAINT "plugin_storage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plugin_storage_user_plugin_idx" ON "plugin_storage" USING btree ("user_id","plugin_id");--> statement-breakpoint
ALTER TABLE "plugin_control" ADD CONSTRAINT "plugin_control_phase_check" CHECK ("plugin_control"."phase" IN ('off', 'p1', 'p2'));