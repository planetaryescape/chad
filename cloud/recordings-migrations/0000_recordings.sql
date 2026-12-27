CREATE TABLE `recording_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`device_name` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`approved_at` integer,
	`revoked_at` integer,
	CONSTRAINT "recording_devices_state_check" CHECK("recording_devices"."state" IN ('pending', 'approved', 'revoked'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recording_devices_token_hash_unique` ON `recording_devices` (`token_hash`);--> statement-breakpoint
CREATE INDEX `recording_devices_state_expiry` ON `recording_devices` (`state`,`expires_at`);--> statement-breakpoint
CREATE TABLE `recording_pair_rate` (
	`id` integer PRIMARY KEY NOT NULL,
	`window_started_at` integer NOT NULL,
	`attempts` integer NOT NULL,
	`last_attempt_id` text NOT NULL,
	CONSTRAINT "recording_pair_rate_id_check" CHECK("recording_pair_rate"."id" = 1),
	CONSTRAINT "recording_pair_rate_attempts_check" CHECK("recording_pair_rate"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE `recordings` (
	`id` text PRIMARY KEY NOT NULL,
	`sha256` text NOT NULL,
	`bytes` integer NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`linked_id` text,
	`content_type` text NOT NULL,
	`state` text NOT NULL,
	`backed_up_at` integer,
	CONSTRAINT "recordings_bytes_check" CHECK("recordings"."bytes" > 0 AND "recordings"."bytes" <= 67108864),
	CONSTRAINT "recordings_kind_check" CHECK("recordings"."kind" IN ('reminder', 'note', 'append', 'memo')),
	CONSTRAINT "recordings_content_type_check" CHECK("recordings"."content_type" IN ('audio/wav', 'audio/mp4')),
	CONSTRAINT "recordings_state_check" CHECK("recordings"."state" IN ('uploading', 'committed', 'deleted'))
);
