CREATE TABLE `persistence_archive_records` (
	`workspace_id` text NOT NULL,
	`import_id` text NOT NULL,
	`source_store` text NOT NULL,
	`source_key` text NOT NULL,
	`record` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `import_id`, `source_store`, `source_key`)
);
--> statement-breakpoint
CREATE TABLE `persistence_connection_owners` (
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`connector_id` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `connection_id`)
);
--> statement-breakpoint
CREATE TABLE `persistence_connection_records` (
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`shard_id` text NOT NULL,
	`connector_id` text NOT NULL,
	`revision` integer NOT NULL,
	`resume` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `connection_id`, `shard_id`)
);
--> statement-breakpoint
CREATE TABLE `persistence_import_sources` (
	`workspace_id` text NOT NULL,
	`import_id` text NOT NULL,
	`source` text NOT NULL,
	`sealed` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `import_id`)
);
--> statement-breakpoint
CREATE TABLE `persistence_plugin_records` (
	`workspace_id` text NOT NULL,
	`scope_kind` text NOT NULL,
	`scope_owner` text NOT NULL,
	`plugin` text NOT NULL,
	`key` text NOT NULL,
	`revision` integer NOT NULL,
	`value` text NOT NULL,
	`provenance` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `scope_kind`, `scope_owner`, `plugin`, `key`)
);
--> statement-breakpoint
DROP INDEX `execution_pending_control`;--> statement-breakpoint
ALTER TABLE `execution_controls` ADD `admission_sequence` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `execution_pending_control` ON `execution_controls` (`attempt_id`,`admission_sequence`,`operation_id`);--> statement-breakpoint
DROP INDEX `execution_pending_request`;--> statement-breakpoint
DROP INDEX `execution_request_session`;--> statement-breakpoint
ALTER TABLE `execution_requests` ADD `prompt` text;--> statement-breakpoint
ALTER TABLE `execution_requests` ADD `admission_sequence` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `execution_pending_request` ON `execution_requests` (`state`,`created_at`,`admission_sequence`,`request_key`);--> statement-breakpoint
CREATE INDEX `execution_request_session` ON `execution_requests` (`session_id`,`state`,`admission_sequence`,`request_key`);--> statement-breakpoint
ALTER TABLE `execution_sessions` ADD `snapshot` text DEFAULT '{"history":[],"environment":null,"system":null,"turnId":null,"promptHeld":false,"resumed":false,"usage":{"inputTokens":0,"outputTokens":0,"costUsd":0,"cacheRead":0,"cacheWrite":0,"contextTokens":0}}' NOT NULL;