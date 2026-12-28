CREATE TABLE `client_credentials` (
	`client_id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`credential_hash` text NOT NULL,
	`grants` text NOT NULL,
	`revoked` integer DEFAULT false NOT NULL,
	`revoked_at` integer,
	`expires_at` integer NOT NULL,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "client_credentials_revision" CHECK("client_credentials"."revision" > 0),
	CONSTRAINT "client_credentials_expiry" CHECK("client_credentials"."expires_at" >= 0),
	CONSTRAINT "client_credentials_revocation" CHECK(("client_credentials"."revoked" = 0 AND "client_credentials"."revoked_at" IS NULL) OR ("client_credentials"."revoked" = 1 AND "client_credentials"."revoked_at" IS NOT NULL))
);
