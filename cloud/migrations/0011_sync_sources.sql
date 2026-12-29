CREATE TABLE `sync_events` (
	`kind` text NOT NULL,
	`cursor` integer NOT NULL,
	`actor_id` text NOT NULL,
	`command_id` text NOT NULL,
	`event` text NOT NULL,
	PRIMARY KEY(`kind`, `cursor`)
);
--> statement-breakpoint
CREATE TABLE `sync_receipts` (
	`kind` text NOT NULL,
	`actor_id` text NOT NULL,
	`command_id` text NOT NULL,
	`generation` text NOT NULL,
	`fingerprint` text NOT NULL,
	`command` text NOT NULL,
	`outcome` text NOT NULL,
	PRIMARY KEY(`kind`, `actor_id`, `command_id`)
);
--> statement-breakpoint
CREATE TABLE `sync_sources` (
	`kind` text PRIMARY KEY NOT NULL,
	`generation` text NOT NULL,
	`cursor` integer NOT NULL,
	`schema_version` integer NOT NULL,
	`state_versions` text NOT NULL
);
