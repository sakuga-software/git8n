DROP INDEX "i18n_repositories_owner_name_idx";--> statement-breakpoint
ALTER TABLE "i18n_repositories" ADD COLUMN "branch_prefix" text DEFAULT 'i18n' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "i18n_repositories_owner_name_locales_idx" ON "i18n_repositories" USING btree (lower("owner"),lower("name"),"locales_path");--> statement-breakpoint
CREATE UNIQUE INDEX "i18n_repositories_owner_name_prefix_idx" ON "i18n_repositories" USING btree (lower("owner"),lower("name"),"branch_prefix");