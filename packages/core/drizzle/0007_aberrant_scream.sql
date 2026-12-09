ALTER TABLE `cases` ADD `variant_id` text;--> statement-breakpoint
ALTER TABLE `cases` ADD `variant_key` text;--> statement-breakpoint
CREATE INDEX `cases_tenant_variant_idx` ON `cases` (`tenant_id`,`variant_id`);--> statement-breakpoint
CREATE INDEX `cases_tenant_variant_key_idx` ON `cases` (`tenant_id`,`variant_key`);