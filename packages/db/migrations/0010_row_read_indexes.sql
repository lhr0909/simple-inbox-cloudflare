CREATE INDEX `messages_outbound_raw_idx` ON `messages` (`raw_sha256`,`mailbox_id`) WHERE "messages"."direction" = 'outbound';--> statement-breakpoint
CREATE INDEX `messages_provider_message_idx` ON `messages` (`provider_message_id`,`mailbox_id`) WHERE "messages"."provider_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `threads_mailbox_order_idx` ON `threads` (`mailbox_id`,"last_message_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `threads_subject_mailbox_order_idx` ON `threads` (`normalized_subject`,`mailbox_id`,"last_message_at" desc,`id`);