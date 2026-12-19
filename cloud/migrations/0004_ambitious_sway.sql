CREATE TABLE `connection_policies` (
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`actor_ids` text NOT NULL,
	`revision` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `connection_id`)
);
--> statement-breakpoint
CREATE TABLE `connection_receipts` (
	`request_key` text PRIMARY KEY NOT NULL,
	`input` text NOT NULL,
	`receipt` text NOT NULL
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_execution_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`ended` integer DEFAULT false NOT NULL,
	`successor_id` text,
	`snapshot` text DEFAULT '{"history":[],"environment":null,"system":null,"turnId":null,"promptHeld":false,"resumed":false,"usage":{"inputTokens":0,"outputTokens":0,"costUsd":null,"cacheRead":0,"cacheWrite":0,"contextTokens":0}}' NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `execution_machines`(`machine_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_execution_sessions`("session_id", "thread_id", "machine_id", "revision", "ended", "successor_id", "snapshot") SELECT "session_id", "thread_id", "machine_id", "revision", "ended", "successor_id", "snapshot" FROM `execution_sessions`;--> statement-breakpoint
DROP TABLE `execution_sessions`;--> statement-breakpoint
ALTER TABLE `__new_execution_sessions` RENAME TO `execution_sessions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `execution_live_thread` ON `execution_sessions` (`thread_id`) WHERE "execution_sessions"."ended" = 0;--> statement-breakpoint
CREATE INDEX `execution_session_machine` ON `execution_sessions` (`machine_id`);--> statement-breakpoint
CREATE INDEX `execution_unresolved_machine` ON `execution_attempts` (`machine_id`,`state`,`attempt_id`);