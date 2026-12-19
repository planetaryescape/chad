CREATE TABLE `persistence_plugin_chunks` (
	`workspace_id` text NOT NULL,
	`scope_kind` text NOT NULL,
	`scope_owner` text NOT NULL,
	`plugin` text NOT NULL,
	`key` text NOT NULL,
	`generation` text NOT NULL,
	`chunk_index` integer NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `scope_kind`, `scope_owner`, `plugin`, `key`, `generation`, `chunk_index`)
);
--> statement-breakpoint
CREATE TABLE `persistence_plugin_generations` (
	`workspace_id` text NOT NULL,
	`scope_kind` text NOT NULL,
	`scope_owner` text NOT NULL,
	`plugin` text NOT NULL,
	`key` text NOT NULL,
	`generation` text NOT NULL,
	`expected_revision` integer NOT NULL,
	`byte_length` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`sha256` text NOT NULL,
	`provenance` text NOT NULL,
	`committed` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `scope_kind`, `scope_owner`, `plugin`, `key`, `generation`)
);
--> statement-breakpoint
CREATE TABLE `import_gate` (
	`id` integer PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`import_id` text NOT NULL,
	`source_digest` text NOT NULL,
	`plan_digest` text NOT NULL,
	`phase` text NOT NULL,
	`revision` integer NOT NULL,
	`receipt_id` text,
	CONSTRAINT "import_gate_singleton" CHECK("import_gate"."id" = 1),
	CONSTRAINT "import_gate_phase" CHECK("import_gate"."phase" IN ('Staging', 'Activating', 'CompletePaused', 'Open')),
	CONSTRAINT "import_gate_revision" CHECK("import_gate"."revision" > 0),
	CONSTRAINT "import_gate_receipt" CHECK("import_gate"."phase" IN ('Staging', 'Activating') OR "import_gate"."receipt_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE `import_execution_receipts` (
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`source_key` text NOT NULL,
	`import_id` text NOT NULL,
	`plan_digest` text NOT NULL,
	`session_id` text,
	`turn_id` text,
	`value` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `kind`, `source_key`),
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `import_receipt_session` ON `import_execution_receipts` (`session_id`,`kind`);--> statement-breakpoint
CREATE TABLE `import_execution_updates` (
	`session_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`import_id` text NOT NULL,
	`plan_digest` text NOT NULL,
	`value` text NOT NULL,
	`consumed_by` text,
	PRIMARY KEY(`session_id`, `sequence`),
	FOREIGN KEY (`session_id`) REFERENCES `execution_sessions`(`session_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `execution_turn_details` (
	`request_key` text PRIMARY KEY NOT NULL,
	`model` text,
	`started_at` integer,
	`ended_at` integer,
	`origin` text,
	`native` text NOT NULL,
	FOREIGN KEY (`request_key`) REFERENCES `execution_requests`(`request_key`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `persistence_plugin_records` ADD `generation` text;