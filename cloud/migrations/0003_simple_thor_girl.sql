CREATE TABLE `persistence_notices` (
	`workspace_id` text NOT NULL,
	`scope_kind` text NOT NULL,
	`scope_owner` text NOT NULL,
	`key` text NOT NULL,
	`connection_id` text NOT NULL,
	`phase` text NOT NULL,
	`revision` integer NOT NULL,
	`record` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `scope_kind`, `scope_owner`, `key`)
);
--> statement-breakpoint
CREATE INDEX `persistence_notices_delivery_page` ON `persistence_notices` (`workspace_id`,`scope_kind`,`scope_owner`,`connection_id`,`phase`,`key`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_execution_history` (
	`session_id` text NOT NULL,
	`generation` text NOT NULL,
	`sequence` integer NOT NULL,
	`message` text NOT NULL,
	PRIMARY KEY(`session_id`, `generation`, `sequence`),
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_execution_history`("session_id", "generation", "sequence", "message") SELECT "session_id", "generation", "sequence", "message" FROM `execution_history`;--> statement-breakpoint
DROP TABLE `execution_history`;--> statement-breakpoint
ALTER TABLE `__new_execution_history` RENAME TO `execution_history`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
ALTER TABLE `execution_machines` ADD `ready_capabilities` text DEFAULT '[]' NOT NULL;