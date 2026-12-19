CREATE TABLE `execution_history` (
	`session_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`message` text NOT NULL,
	PRIMARY KEY(`session_id`, `sequence`),
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action
);
