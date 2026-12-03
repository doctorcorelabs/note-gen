DROP INDEX "sessions_user_id_idx";--> statement-breakpoint
DROP INDEX "tags_workspace_idx";--> statement-breakpoint
DROP INDEX "vector_chunks_workspace_source_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "recovery_codes_user_code_hash_key" ON "recovery_codes" USING btree ("user_id","code_hash");--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "revoked_at";--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_response_status_check" CHECK ("idempotency_keys"."response_status" BETWEEN 100 AND 599);--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_kind_check" CHECK ("secrets"."kind" = 'ai_provider');--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_key_version_check" CHECK ("secrets"."key_version" >= 0);--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_credential_epoch_check" CHECK ("sessions"."credential_epoch" >= 0);--> statement-breakpoint
ALTER TABLE "setting_revisions" ADD CONSTRAINT "setting_revisions_revision_check" CHECK ("setting_revisions"."revision" >= 0);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_format_check" CHECK ("users"."email" ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_lower_check" CHECK ("users"."email" = lower("users"."email"));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_length_check" CHECK (char_length("users"."email") BETWEEN 3 AND 254);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_credential_epoch_check" CHECK ("users"."credential_epoch" >= 0);--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_storage_quota_bytes_check" CHECK ("workspaces"."storage_quota_bytes" >= 0);--> statement-breakpoint
ALTER TABLE "account_lockouts" ADD CONSTRAINT "account_lockouts_failures_check" CHECK ("account_lockouts"."consecutive_failures" >= 0);--> statement-breakpoint
ALTER TABLE "account_lockouts" ADD CONSTRAINT "account_lockouts_level_check" CHECK ("account_lockouts"."lockout_level" >= 0);--> statement-breakpoint
ALTER TABLE "agent_tokens" ADD CONSTRAINT "agent_tokens_credential_epoch_check" CHECK ("agent_tokens"."credential_epoch" >= 0);--> statement-breakpoint
ALTER TABLE "login_challenges" ADD CONSTRAINT "login_challenges_attempts_check" CHECK ("login_challenges"."attempts" >= 0);--> statement-breakpoint
ALTER TABLE "rate_limit_buckets" ADD CONSTRAINT "rate_limit_buckets_hits_check" CHECK ("rate_limit_buckets"."hits" >= 0);--> statement-breakpoint
ALTER TABLE "totp_credentials" ADD CONSTRAINT "totp_credentials_key_version_check" CHECK ("totp_credentials"."key_version" >= 0);--> statement-breakpoint
ALTER TABLE "totp_enrollment_stages" ADD CONSTRAINT "totp_enrollment_stages_key_version_check" CHECK ("totp_enrollment_stages"."key_version" >= 0);--> statement-breakpoint
ALTER TABLE "activity_events" ADD CONSTRAINT "activity_events_source_check" CHECK ("activity_events"."source" IN ('record', 'chat', 'writing', 'canvas'));--> statement-breakpoint
ALTER TABLE "marks" ADD CONSTRAINT "marks_version_check" CHECK ("marks"."version" >= 0);--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_original_token_count_check" CHECK ("chat_messages"."original_token_count" >= 0);--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_original_message_count_check" CHECK ("chat_messages"."original_message_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_source_token_count_check" CHECK ("conversation_compactions"."source_token_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_summary_token_count_check" CHECK ("conversation_compactions"."summary_token_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_prompt_version_check" CHECK ("conversation_compactions"."prompt_version" >= 0);--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_revision_check" CHECK ("conversation_compactions"."revision" >= 0);--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_retained_turn_count_check" CHECK ("conversation_compactions"."retained_turn_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_pruned_tool_result_count_check" CHECK ("conversation_compactions"."pruned_tool_result_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_pruned_tool_token_count_check" CHECK ("conversation_compactions"."pruned_tool_token_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_message_count_check" CHECK ("conversations"."message_count" >= 0);--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_version_check" CHECK ("conversations"."version" >= 0);--> statement-breakpoint
ALTER TABLE "canvases" ADD CONSTRAINT "canvases_type_check" CHECK ("canvases"."canvas_type" IN ('blank', 'flowchart', 'mindmap', 'timeline', 'quadrant', 'kanban', 'swot'));--> statement-breakpoint
ALTER TABLE "canvases" ADD CONSTRAINT "canvases_version_check" CHECK ("canvases"."version" >= 0);--> statement-breakpoint
ALTER TABLE "canvases" ADD CONSTRAINT "canvases_schema_version_check" CHECK ("canvases"."schema_version" >= 0);--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_size_bytes_check" CHECK ("files"."size_bytes" >= 0);--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_version_check" CHECK ("files"."version" >= 0);--> statement-breakpoint
ALTER TABLE "image_analysis_cache" ADD CONSTRAINT "image_analysis_cache_width_check" CHECK ("image_analysis_cache"."width" >= 0);--> statement-breakpoint
ALTER TABLE "image_analysis_cache" ADD CONSTRAINT "image_analysis_cache_height_check" CHECK ("image_analysis_cache"."height" >= 0);--> statement-breakpoint
ALTER TABLE "vector_chunks" ADD CONSTRAINT "vector_chunks_chunk_id_check" CHECK ("vector_chunks"."chunk_id" >= 0);--> statement-breakpoint
ALTER TABLE "vector_chunks" ADD CONSTRAINT "vector_chunks_embedding_dimensions_check" CHECK ("vector_chunks"."embedding_dimensions" > 0);--> statement-breakpoint
ALTER TABLE "wiki_jobs" ADD CONSTRAINT "wiki_jobs_status_check" CHECK ("wiki_jobs"."status" IN ('pending', 'running', 'failed', 'paused'));--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_kind_check" CHECK ("wiki_pages"."kind" IN ('source', 'topic'));--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_status_check" CHECK ("wiki_pages"."status" IN ('ready', 'stale', 'archived'));--> statement-breakpoint
ALTER TABLE "wiki_sources" ADD CONSTRAINT "wiki_sources_status_check" CHECK ("wiki_sources"."status" IN ('pending', 'processing', 'ready', 'failed', 'deleted', 'excluded', 'unavailable'));--> statement-breakpoint
ALTER TABLE "wiki_sources" ADD CONSTRAINT "wiki_sources_version_check" CHECK ("wiki_sources"."version" >= 0);--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_kind_check" CHECK ("memories"."kind" IN ('preference', 'fact', 'experience', 'decision'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_scope_type_check" CHECK ("memories"."scope_type" IN ('global', 'workspace'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_apply_mode_check" CHECK ("memories"."apply_mode" IN ('always', 'relevant'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_status_check" CHECK ("memories"."status" IN ('active', 'pending', 'archived'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_origin_check" CHECK ("memories"."origin" IN ('manual', 'explicit_chat', 'auto_chat'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_sensitivity_check" CHECK ("memories"."sensitivity" IN ('normal', 'suspected_sensitive'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_confidence_check" CHECK ("memories"."confidence" >= 0 AND "memories"."confidence" <= 1);--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_embedding_dimensions_check" CHECK ("memories"."embedding_dimensions" > 0);--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_access_count_check" CHECK ("memories"."access_count" >= 0);--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_indexing_status_check" CHECK ("memories"."indexing_status" IN ('ready', 'pending', 'failed'));--> statement-breakpoint
ALTER TABLE "memory_jobs" ADD CONSTRAINT "memory_jobs_revision_check" CHECK ("memory_jobs"."revision" >= 0);--> statement-breakpoint
ALTER TABLE "memory_jobs" ADD CONSTRAINT "memory_jobs_attempt_count_check" CHECK ("memory_jobs"."attempt_count" >= 0);--> statement-breakpoint
ALTER TABLE "memory_policies" ADD CONSTRAINT "memory_policies_defaults_version_check" CHECK ("memory_policies"."defaults_version" >= 0);