ALTER TABLE "audit_events" ALTER COLUMN "event_type" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_events_actor_created_idx" ON "audit_events" USING btree ("actor_user_id","created_at" desc);--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_idx" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "sessions_user_last_seen_idx" ON "sessions" USING btree ("user_id","last_seen_at" desc);--> statement-breakpoint
CREATE INDEX "account_action_tokens_expires_idx" ON "account_action_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "marks_workspace_created_idx" ON "marks" USING btree ("workspace_id","created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "canvases_workspace_updated_idx" ON "canvases" USING btree ("workspace_id","updated_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "knowledge_sources_workspace_updated_idx" ON "knowledge_sources" USING btree ("workspace_id","updated_at" desc,"source_key");--> statement-breakpoint
CREATE INDEX "wiki_jobs_workspace_context_ready_idx" ON "wiki_jobs" USING btree ("workspace_id","context_id","ready_at","id");--> statement-breakpoint
CREATE INDEX "memories_workspace_status_updated_idx" ON "memories" USING btree ("workspace_id","status","updated_at" desc,"id" desc);