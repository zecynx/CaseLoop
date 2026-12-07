CREATE TABLE `qj_integrations` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`config` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `regression_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`case_id` text NOT NULL,
	`status` text NOT NULL,
	`verdict_method` text,
	`baseline_snapshot_id` text,
	`candidate_snapshot_id` text,
	`verdict` text,
	`reason` text,
	`qj_round_id` text,
	`qj_status` text,
	`qj_metrics` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `regression_runs_tenant_case_idx` ON `regression_runs` (`tenant_id`,`case_id`);--> statement-breakpoint
ALTER TABLE `patrol_hits` ADD `snapshot_id` text;--> statement-breakpoint
ALTER TABLE `patrol_hits` ADD `rule_config` text;