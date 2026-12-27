ALTER TABLE `workspace_notes` ADD `authored_by` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_notes` ADD `handoff` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_tasks` ADD `authored_by` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_tasks` ADD `handoff` text DEFAULT 'none' NOT NULL;