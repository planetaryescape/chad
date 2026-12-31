CREATE TABLE `persistence_chat_operations` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`connection_id` text NOT NULL,
	`phase` text NOT NULL,
	`revision` integer NOT NULL,
	`request` text NOT NULL,
	`reservation_id` text,
	`connector_id` text,
	`ownership_generation` integer,
	`result` text,
	PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `persistence_chat_delivery_page` ON `persistence_chat_operations` (`workspace_id`,`connection_id`,`phase`,`id`);