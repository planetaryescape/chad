CREATE TABLE `connection_reset_pages` (
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`head_session_id` text NOT NULL,
	`head_operation_id` text NOT NULL,
	`cursor_session_id` text NOT NULL,
	`canonical_thread_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`claimed` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`workspace_id`, `connection_id`, `head_session_id`, `head_operation_id`, `cursor_session_id`)
);
--> statement-breakpoint
CREATE INDEX `connection_reset_pages_head` ON `connection_reset_pages` (`head_session_id`,`head_operation_id`,`cursor_session_id`,`claimed`);