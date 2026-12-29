CREATE TABLE `worker_pair_rate` (
	`id` integer PRIMARY KEY NOT NULL,
	`window_started_at` integer NOT NULL,
	`attempts` integer NOT NULL,
	`last_attempt_id` text NOT NULL,
	CONSTRAINT "worker_pair_rate_singleton" CHECK("worker_pair_rate"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE `worker_pairs` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`machine_id` text NOT NULL,
	`name` text NOT NULL,
	`capabilities` text NOT NULL,
	`approved_capabilities` text DEFAULT '[]' NOT NULL,
	`credential_hash` text NOT NULL,
	`state` text NOT NULL,
	`expires_at` integer NOT NULL,
	`revision` integer NOT NULL,
	CONSTRAINT "worker_pairs_state" CHECK("worker_pairs"."state" IN ('Pending', 'Approved', 'Collected', 'Denied')),
	CONSTRAINT "worker_pairs_revision" CHECK("worker_pairs"."revision" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_pairs_code_unique` ON `worker_pairs` (`code`);