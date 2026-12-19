CREATE TABLE `connection_command_claims` (
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`event_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`command` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `connection_id`, `event_id`)
);
--> statement-breakpoint
CREATE TABLE `connection_reset_claims` (
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`session_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`actor_id` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `connection_id`, `session_id`, `operation_id`)
);
--> statement-breakpoint
CREATE TABLE `connection_secret_continuations` (
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`event_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`identity` text NOT NULL,
	`session_id` text,
	`canonical_thread_id` text NOT NULL,
	`request_key` text,
	PRIMARY KEY(`workspace_id`, `connection_id`, `event_id`)
);
--> statement-breakpoint
CREATE TABLE `cron_jobs` (
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`job_id` text,
	`target_machine_id` text NOT NULL,
	`timezone` text NOT NULL,
	`revision` integer NOT NULL,
	`enabled` integer NOT NULL,
	`job` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `name`)
);
--> statement-breakpoint
CREATE INDEX `cron_jobs_target_page` ON `cron_jobs` (`workspace_id`,`target_machine_id`,`name`);--> statement-breakpoint
CREATE INDEX `persistence_plugin_generation_retention` ON `persistence_plugin_generations` (`workspace_id`,`scope_kind`,`scope_owner`,`plugin`,`key`,`committed`,`expected_revision`);