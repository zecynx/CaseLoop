CREATE TABLE `trust_policies` (
	`tenant_id` text NOT NULL,
	`action` text NOT NULL,
	`trust` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	PRIMARY KEY(`tenant_id`, `action`)
);
--> statement-breakpoint
ALTER TABLE `api_tokens` ADD `scopes` text;