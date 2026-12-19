CREATE TABLE `workspace_legacy_mappings` (
	`label` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `workspace_projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `workspace_memberships` (
	`project_id` text NOT NULL,
	`entity_kind` text NOT NULL,
	`entity_id` text NOT NULL,
	PRIMARY KEY(`project_id`, `entity_kind`, `entity_id`),
	FOREIGN KEY (`project_id`) REFERENCES `workspace_projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `workspace_memberships_entity` ON `workspace_memberships` (`entity_kind`,`entity_id`);--> statement-breakpoint
CREATE TABLE `workspace_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`project` text,
	`state` text NOT NULL,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `workspace_notes_state_id` ON `workspace_notes` (`state`,`id`);--> statement-breakpoint
CREATE INDEX `workspace_notes_project_id` ON `workspace_notes` (`project`,`id`);--> statement-breakpoint
CREATE TABLE `workspace_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workspace_relationships` (
	`kind` text NOT NULL,
	`from_kind` text NOT NULL,
	`from_id` text NOT NULL,
	`to_kind` text NOT NULL,
	`to_id` text NOT NULL,
	PRIMARY KEY(`kind`, `from_kind`, `from_id`, `to_kind`, `to_id`)
);
--> statement-breakpoint
CREATE INDEX `workspace_relationships_from` ON `workspace_relationships` (`from_kind`,`from_id`);--> statement-breakpoint
CREATE INDEX `workspace_relationships_to` ON `workspace_relationships` (`to_kind`,`to_id`);--> statement-breakpoint
CREATE TABLE `workspace_tag_assignments` (
	`tag_id` text NOT NULL,
	`entity_kind` text NOT NULL,
	`entity_id` text NOT NULL,
	PRIMARY KEY(`tag_id`, `entity_kind`, `entity_id`),
	FOREIGN KEY (`tag_id`) REFERENCES `workspace_tags`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `workspace_tag_assignments_entity` ON `workspace_tag_assignments` (`entity_kind`,`entity_id`);--> statement-breakpoint
CREATE TABLE `workspace_tags` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_tags_name` ON `workspace_tags` (`name`);--> statement-breakpoint
CREATE TABLE `workspace_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`project` text,
	`priority` integer NOT NULL,
	`status` text NOT NULL,
	`revision` integer NOT NULL,
	`sources` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `workspace_tasks_status_id` ON `workspace_tasks` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `workspace_tasks_project_id` ON `workspace_tasks` (`project`,`id`);--> statement-breakpoint
CREATE TABLE `workspace_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`catalog_revision` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workspace_write_guard` (
	`id` integer PRIMARY KEY NOT NULL,
	`expected_revision` integer NOT NULL,
	`actual_revision` integer NOT NULL,
	CONSTRAINT "workspace_revision_guard" CHECK("workspace_write_guard"."expected_revision" = "workspace_write_guard"."actual_revision")
);
--> statement-breakpoint
CREATE TABLE `execution_attempts` (
	`attempt_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`request_key` text NOT NULL,
	`turn_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`incarnation_id` text NOT NULL,
	`claim_operation_id` text NOT NULL,
	`state` text NOT NULL,
	`committed_through` integer DEFAULT -1 NOT NULL,
	`outcome` text,
	`interruption` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`request_key`) REFERENCES `execution_requests`(`request_key`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`machine_id`) REFERENCES `execution_machines`(`machine_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "execution_attempt_state" CHECK("execution_attempts"."state" IN ('Running', 'Interrupted', 'Finished', 'Reconciled')),
	CONSTRAINT "execution_attempt_outcome" CHECK(("execution_attempts"."state" = 'Finished') = ("execution_attempts"."outcome" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `execution_one_unresolved_attempt` ON `execution_attempts` (`session_id`) WHERE "execution_attempts"."state" IN ('Running', 'Interrupted');--> statement-breakpoint
CREATE UNIQUE INDEX `execution_claim_operation` ON `execution_attempts` (`machine_id`,`claim_operation_id`);--> statement-breakpoint
CREATE INDEX `execution_attempt_request` ON `execution_attempts` (`request_key`);--> statement-breakpoint
CREATE TABLE `execution_controls` (
	`session_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`control` text NOT NULL,
	`acknowledged` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`session_id`, `operation_id`),
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `execution_attempts`(`attempt_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `execution_pending_control` ON `execution_controls` (`attempt_id`,`operation_id`);--> statement-breakpoint
CREATE TABLE `execution_events` (
	`attempt_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`event` text NOT NULL,
	PRIMARY KEY(`attempt_id`, `sequence`),
	FOREIGN KEY (`attempt_id`) REFERENCES `execution_attempts`(`attempt_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `execution_guards` (
	`key` integer PRIMARY KEY NOT NULL,
	`valid` integer NOT NULL,
	CONSTRAINT "execution_revision_guard" CHECK("execution_guards"."valid" = 1)
);
--> statement-breakpoint
CREATE TABLE `execution_incarnations` (
	`machine_id` text NOT NULL,
	`incarnation_id` text NOT NULL,
	PRIMARY KEY(`machine_id`, `incarnation_id`),
	FOREIGN KEY (`machine_id`) REFERENCES `execution_machines`(`machine_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `execution_machines` (
	`machine_id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`capabilities` text NOT NULL,
	`credential_hash` text NOT NULL,
	`incarnation_id` text,
	`revoked` integer DEFAULT false NOT NULL,
	`presence` text NOT NULL,
	`last_seen_at` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `execution_operations` (
	`session_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`kind` text NOT NULL,
	`input` text NOT NULL,
	`result` text NOT NULL,
	PRIMARY KEY(`session_id`, `operation_id`),
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `execution_requests` (
	`request_key` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`payload` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `execution_request_turn` ON `execution_requests` (`turn_id`);--> statement-breakpoint
CREATE INDEX `execution_pending_request` ON `execution_requests` (`state`,`session_id`,`request_key`);--> statement-breakpoint
CREATE INDEX `execution_request_session` ON `execution_requests` (`session_id`,`state`,`request_key`);--> statement-breakpoint
CREATE TABLE `execution_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`ended` integer DEFAULT false NOT NULL,
	`successor_id` text,
	FOREIGN KEY (`machine_id`) REFERENCES `execution_machines`(`machine_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `execution_live_thread` ON `execution_sessions` (`thread_id`) WHERE "execution_sessions"."ended" = 0;--> statement-breakpoint
CREATE INDEX `execution_session_machine` ON `execution_sessions` (`machine_id`);