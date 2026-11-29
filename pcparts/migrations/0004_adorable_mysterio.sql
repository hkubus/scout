CREATE TABLE `data_epoch` (
	`id` integer PRIMARY KEY NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL,
	`stats_version` integer DEFAULT 0 NOT NULL,
	`stats_at` text,
	`at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	CONSTRAINT "data_epoch_single_row" CHECK("data_epoch"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE `baselines` ADD `ask_kept_n` integer;--> statement-breakpoint
ALTER TABLE `baselines` ADD `sold_kept_n` integer;--> statement-breakpoint
ALTER TABLE `product_daily` ADD `ask_kept_n` integer;--> statement-breakpoint
ALTER TABLE `product_daily` ADD `sold_kept_n` integer;--> statement-breakpoint
CREATE INDEX `classifications_current_product` ON `classifications` (`product_key`,`listing_id`) WHERE is_current = 1;--> statement-breakpoint
CREATE INDEX `listings_fallback_key` ON `listings` (`fallback_key`) WHERE fallback_key IS NOT NULL;--> statement-breakpoint
INSERT INTO `data_epoch` (`id`, `epoch`, `stats_version`, `stats_at`) SELECT 1, 1, CASE WHEN EXISTS (SELECT 1 FROM `baselines`) THEN 1 ELSE 0 END, (SELECT MAX(`computed_at`) FROM `baselines`) WHERE NOT EXISTS (SELECT 1 FROM `data_epoch`);
