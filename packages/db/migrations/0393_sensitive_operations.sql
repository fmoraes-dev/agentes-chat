ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "env_files_ask" boolean;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "force_push_ask" boolean;
