ALTER TABLE `projects` ADD `blueprint_id` text;
--> statement-breakpoint
ALTER TABLE `tickets` ADD `blueprint_stage` text;
--> statement-breakpoint
ALTER TABLE `tickets` ADD `blueprint_stage_entered_at` integer;
--> statement-breakpoint
CREATE INDEX `tickets_blueprint_stage_idx` ON `tickets` (`blueprint_stage`);
--> statement-breakpoint
ALTER TABLE `runs` ADD `blueprint_id` text;
--> statement-breakpoint
ALTER TABLE `runs` ADD `blueprint_version` integer;
--> statement-breakpoint
ALTER TABLE `runs` ADD `blueprint_stage` text;
--> statement-breakpoint
ALTER TABLE `runs` ADD `blueprint_worker` text;
--> statement-breakpoint
CREATE TABLE `blueprints` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`kind` text DEFAULT 'base' NOT NULL,
	`project_id` text,
	`extends_slug` text,
	`yaml` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`created_by_user_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `blueprints_slug_unique` ON `blueprints` (`slug`);
--> statement-breakpoint
CREATE UNIQUE INDEX `blueprints_project_uidx` ON `blueprints` (`project_id`);
--> statement-breakpoint
CREATE INDEX `blueprints_kind_idx` ON `blueprints` (`kind`);
--> statement-breakpoint
CREATE TABLE `blueprint_gates` (
	`id` text PRIMARY KEY NOT NULL,
	`ticket_id` text NOT NULL,
	`run_id` text,
	`blueprint_id` text,
	`stage` text NOT NULL,
	`target_stage` text,
	`timing` text DEFAULT 'after' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`question` text NOT NULL,
	`artifact` text,
	`approvers` text,
	`feedback` text,
	`decided_by_user_id` text,
	`decided_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`blueprint_id`) REFERENCES `blueprints`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `blueprint_gates_ticket_idx` ON `blueprint_gates` (`ticket_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `blueprint_gates_status_idx` ON `blueprint_gates` (`status`,`created_at`);
--> statement-breakpoint
CREATE INDEX `blueprint_gates_blueprint_idx` ON `blueprint_gates` (`blueprint_id`,`stage`);
--> statement-breakpoint
CREATE TABLE `blueprint_transitions` (
	`id` text PRIMARY KEY NOT NULL,
	`ticket_id` text NOT NULL,
	`run_id` text,
	`blueprint_id` text,
	`blueprint_version` integer,
	`from_stage` text,
	`to_stage` text NOT NULL,
	`worker` text,
	`rule_matched` text,
	`reason` text DEFAULT '' NOT NULL,
	`summary` text,
	`artifact` text,
	`overridden` integer DEFAULT false NOT NULL,
	`gate_id` text,
	`duration_ms` integer,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`blueprint_id`) REFERENCES `blueprints`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `blueprint_transitions_ticket_idx` ON `blueprint_transitions` (`ticket_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `blueprint_transitions_blueprint_idx` ON `blueprint_transitions` (`blueprint_id`,`blueprint_version`,`created_at`);
