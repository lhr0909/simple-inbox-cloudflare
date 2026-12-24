CREATE TABLE `message_labels` (
	`message_id` text PRIMARY KEY NOT NULL,
	`version_id` integer,
	`label` text,
	`decided_by` text,
	`tier` text,
	`support_probability` real,
	`worth_reading_probability` real,
	`low_priority_probability` real,
	`spam_probability` real,
	`failure` text,
	`duration_ms` integer,
	`input_tokens` integer,
	`owner_label` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`version_id`) REFERENCES `sorting_versions`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "message_labels_call_check" CHECK(("message_labels"."failure" IS NULL OR length("message_labels"."failure") BETWEEN 1 AND 64) AND ("message_labels"."duration_ms" IS NULL OR "message_labels"."duration_ms" >= 0) AND ("message_labels"."input_tokens" IS NULL OR "message_labels"."input_tokens" >= 0) AND "message_labels"."created_at" >= 0),
	CONSTRAINT "message_labels_content_check" CHECK("message_labels"."label" IS NOT NULL OR "message_labels"."failure" IS NOT NULL OR "message_labels"."owner_label" IS NOT NULL),
	CONSTRAINT "message_labels_decision_check" CHECK(("message_labels"."label" IS NULL AND "message_labels"."decided_by" IS NULL AND "message_labels"."tier" IS NULL) OR ("message_labels"."version_id" IS NOT NULL AND "message_labels"."label" IS NOT NULL AND "message_labels"."label" IN ('support', 'worth_reading', 'low_priority', 'spam') AND "message_labels"."decided_by" IS NOT NULL AND "message_labels"."decided_by" IN ('rule', 'conversation', 'gemini') AND "message_labels"."tier" IS NOT NULL AND "message_labels"."tier" IN ('hide', 'show', 'check'))),
	CONSTRAINT "message_labels_owner_label_check" CHECK("message_labels"."owner_label" IS NULL OR "message_labels"."owner_label" IN ('support', 'worth_reading', 'low_priority', 'spam')),
	CONSTRAINT "message_labels_probabilities_check" CHECK((coalesce("message_labels"."decided_by", '') <> 'gemini' AND "message_labels"."support_probability" IS NULL AND "message_labels"."worth_reading_probability" IS NULL AND "message_labels"."low_priority_probability" IS NULL AND "message_labels"."spam_probability" IS NULL) OR (coalesce("message_labels"."decided_by", '') = 'gemini' AND "message_labels"."support_probability" IS NOT NULL AND "message_labels"."support_probability" BETWEEN 0 AND 1 AND "message_labels"."worth_reading_probability" IS NOT NULL AND "message_labels"."worth_reading_probability" BETWEEN 0 AND 1 AND "message_labels"."low_priority_probability" IS NOT NULL AND "message_labels"."low_priority_probability" BETWEEN 0 AND 1 AND "message_labels"."spam_probability" IS NOT NULL AND "message_labels"."spam_probability" BETWEEN 0 AND 1))
);
--> statement-breakpoint
CREATE INDEX `message_labels_queue_idx` ON `message_labels` (`tier`,`created_at`) WHERE "message_labels"."decided_by" = 'gemini';--> statement-breakpoint
CREATE TABLE `sorting_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`version_id` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`version_id`) REFERENCES `sorting_versions`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sorting_settings_mode_check" CHECK("sorting_settings"."mode" IN ('off', 'watch', 'on')),
	CONSTRAINT "sorting_settings_single_row_check" CHECK("sorting_settings"."id" = 1),
	CONSTRAINT "sorting_settings_updated_at_check" CHECK("sorting_settings"."updated_at" >= 0),
	CONSTRAINT "sorting_settings_version_check" CHECK("sorting_settings"."mode" = 'off' OR "sorting_settings"."version_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE `sorting_versions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`document` text NOT NULL,
	`note` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "sorting_versions_document_check" CHECK(json_valid("sorting_versions"."document")),
	CONSTRAINT "sorting_versions_note_check" CHECK(length("sorting_versions"."note") <= 500),
	CONSTRAINT "sorting_versions_created_at_check" CHECK("sorting_versions"."created_at" >= 0)
);
--> statement-breakpoint
ALTER TABLE `messages` ADD `low_priority_at` integer;