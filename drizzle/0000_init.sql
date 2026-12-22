CREATE TABLE `channels` (
	`id` text PRIMARY KEY NOT NULL,
	`system_id` text NOT NULL,
	`name` text NOT NULL,
	`protocol` text NOT NULL,
	`real_config` text,
	`virtual_config` text,
	`codec` text NOT NULL,
	`correlation` text NOT NULL,
	`behavior` text NOT NULL,
	FOREIGN KEY (`system_id`) REFERENCES `systems`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `environments` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`mode` text NOT NULL,
	`bindings` text NOT NULL,
	`variables` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `interfaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source_system_id` text NOT NULL,
	`target_system_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`request_schema_id` text,
	`response_schema_id` text,
	`definition` text NOT NULL,
	FOREIGN KEY (`source_system_id`) REFERENCES `systems`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_system_id`) REFERENCES `systems`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`request_schema_id`) REFERENCES `message_schemas`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`response_schema_id`) REFERENCES `message_schemas`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `mappings` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source_schema_id` text,
	`target_schema_id` text,
	`rules` text NOT NULL,
	FOREIGN KEY (`source_schema_id`) REFERENCES `message_schemas`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`target_schema_id`) REFERENCES `message_schemas`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `message_schemas` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`format` text NOT NULL,
	`definition` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`scenario_id` text NOT NULL,
	`scenario_name` text NOT NULL,
	`environment_id` text NOT NULL,
	`environment_name` text NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`summary` text,
	`snapshot` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `runs_started` ON `runs` (`started_at`);--> statement-breakpoint
CREATE TABLE `scenarios` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`variables` text NOT NULL,
	`timeout_ms` integer NOT NULL,
	`graph` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `secrets` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`ciphertext` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text
);
--> statement-breakpoint
CREATE TABLE `step_results` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`node_id` text NOT NULL,
	`kind` text NOT NULL,
	`label` text NOT NULL,
	`iteration` text NOT NULL,
	`status` text NOT NULL,
	`started_at` integer NOT NULL,
	`duration_ms` real NOT NULL,
	`attempts` integer NOT NULL,
	`correlation_id` text NOT NULL,
	`message` text NOT NULL,
	`detail` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `steps_run` ON `step_results` (`run_id`,`seq`);--> statement-breakpoint
CREATE TABLE `systems` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`description` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `trace_messages` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`correlation_id` text NOT NULL,
	`system_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`protocol` text NOT NULL,
	`side` text NOT NULL,
	`direction` text NOT NULL,
	`phase` text NOT NULL,
	`operation` text NOT NULL,
	`address` text NOT NULL,
	`status` text NOT NULL,
	`headers` text NOT NULL,
	`payload` text NOT NULL,
	`size` integer NOT NULL,
	`ts` real NOT NULL,
	`duration_ms` real NOT NULL,
	`error` text NOT NULL,
	`faults` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `trace_run` ON `trace_messages` (`run_id`,`ts`);--> statement-breakpoint
CREATE INDEX `trace_correlation` ON `trace_messages` (`run_id`,`correlation_id`);