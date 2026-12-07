CREATE TABLE `attributions` (
	`id` text PRIMARY KEY NOT NULL,
	`case_id` text NOT NULL,
	`category` text NOT NULL,
	`hypothesis` text NOT NULL,
	`confidence` integer,
	`evidence` text,
	`status` text DEFAULT 'proposed' NOT NULL,
	`proposed_by` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`case_id`) REFERENCES `cases`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `attributions_case_idx` ON `attributions` (`case_id`);--> statement-breakpoint
CREATE TABLE `case_events` (
	`id` text PRIMARY KEY NOT NULL,
	`case_id` text NOT NULL,
	`actor_type` text NOT NULL,
	`actor_id` text,
	`kind` text NOT NULL,
	`from_status` text,
	`to_status` text,
	`payload` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`case_id`) REFERENCES `cases`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `case_events_case_created_idx` ON `case_events` (`case_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `cases` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`query` text NOT NULL,
	`title` text,
	`description` text,
	`source` text NOT NULL,
	`status` text DEFAULT 'new' NOT NULL,
	`severity` text DEFAULT 'medium' NOT NULL,
	`assignee_id` text,
	`current_attribution_id` text,
	`recurrence_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `cases_tenant_status_idx` ON `cases` (`tenant_id`,`status`);--> statement-breakpoint
CREATE INDEX `cases_tenant_query_idx` ON `cases` (`tenant_id`,`query`);--> statement-breakpoint
CREATE TABLE `search_connectors` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`endpoint` text NOT NULL,
	`auth_config` text NOT NULL,
	`request_tpl` text NOT NULL,
	`response_map` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`case_id` text,
	`connector_id` text NOT NULL,
	`query` text NOT NULL,
	`items` text NOT NULL,
	`raw_json` text,
	`truncated` integer DEFAULT false NOT NULL,
	`diff_summary` text,
	`trigger` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`case_id`) REFERENCES `cases`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `snapshots_tenant_case_idx` ON `snapshots` (`tenant_id`,`case_id`);--> statement-breakpoint
CREATE INDEX `snapshots_tenant_created_idx` ON `snapshots` (`tenant_id`,`created_at`);