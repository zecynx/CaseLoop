CREATE TABLE `llm_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`purpose` text NOT NULL,
	`type` text NOT NULL,
	`base_url` text,
	`model` text NOT NULL,
	`api_key` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `patrol_hits` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`run_id` text NOT NULL,
	`task_id` text NOT NULL,
	`query` text NOT NULL,
	`rule` text NOT NULL,
	`detail` text NOT NULL,
	`case_id` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `patrol_hits_tenant_created_idx` ON `patrol_hits` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `patrol_queries` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`query` text NOT NULL,
	`layer` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `patrol_queries_tenant_layer_idx` ON `patrol_queries` (`tenant_id`,`layer`);--> statement-breakpoint
CREATE TABLE `patrol_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`task_id` text NOT NULL,
	`status` text NOT NULL,
	`stats` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `patrol_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`connector_id` text NOT NULL,
	`layers` text NOT NULL,
	`interval_minutes` integer DEFAULT 60 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`rule_config` text,
	`llm_judge` integer DEFAULT false NOT NULL,
	`sample_size` integer DEFAULT 10 NOT NULL,
	`llm_threshold` integer DEFAULT 2 NOT NULL,
	`last_run_at` integer,
	`next_run_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `patrol_tasks_enabled_next_run_at_idx` ON `patrol_tasks` (`enabled`,`next_run_at`);