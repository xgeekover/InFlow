CREATE TABLE `lines` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`definition` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `load_tests` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`definition` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `metrics` (
	`subject` text NOT NULL,
	`ts` integer NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`subject`, `ts`)
);
--> statement-breakpoint
CREATE TABLE `pipelines` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`definition` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `run_state` (
	`run_id` text NOT NULL,
	`key` text NOT NULL,
	`value` blob NOT NULL,
	PRIMARY KEY(`run_id`, `key`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workflows` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`definition` text NOT NULL
);
--> statement-breakpoint
DROP INDEX `trace_correlation`;--> statement-breakpoint
CREATE INDEX `trace_correlation` ON `trace_messages` (`correlation_id`,`run_id`);--> statement-breakpoint
ALTER TABLE `runs` ADD `kind` text DEFAULT 'scenario' NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `origin` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `runs_kind` ON `runs` (`kind`,`started_at`);--> statement-breakpoint
CREATE INDEX `runs_of` ON `runs` (`scenario_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `runs_status` ON `runs` (`status`);