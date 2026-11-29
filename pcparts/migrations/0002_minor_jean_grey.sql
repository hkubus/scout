CREATE INDEX `listings_status_first_seen` ON `listings` (`status`,`first_seen_at`);--> statement-breakpoint
CREATE INDEX `listings_status_price` ON `listings` (`status`,`price_value`);--> statement-breakpoint
CREATE INDEX `listings_status_sold_at` ON `listings` (`status`,`sold_at`);