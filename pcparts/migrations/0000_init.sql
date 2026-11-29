CREATE TABLE `baselines` (
	`product_key` text NOT NULL,
	`cond_group` text NOT NULL,
	`subcat` text NOT NULL,
	`window_days` integer NOT NULL,
	`ask_n` integer NOT NULL,
	`ask_p25` real,
	`ask_median` real,
	`ask_p75` real,
	`sold_n` integer NOT NULL,
	`sold_p25` real,
	`sold_median` real,
	`sold_p75` real,
	`median_days_to_sell` real,
	`computed_at` text NOT NULL,
	PRIMARY KEY(`product_key`, `cond_group`)
);
--> statement-breakpoint
CREATE TABLE `classifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`listing_id` integer NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`model` text NOT NULL,
	`catalog_version` text NOT NULL,
	`content_hash` text NOT NULL,
	`used_photos` integer DEFAULT false NOT NULL,
	`product_key` text,
	`product_conf` real,
	`product_note` text,
	`condition` text,
	`condition_conf` real,
	`not_sale_prob` real,
	`bundle_prob` real,
	`quantity` integer,
	`quantity_conf` real,
	`warranty_prob` real,
	`attrs` text DEFAULT '{}' NOT NULL,
	`answers` text DEFAULT '{}' NOT NULL,
	`cost` real DEFAULT 0 NOT NULL,
	`needs_review` integer DEFAULT false NOT NULL,
	`is_current` integer DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE INDEX `classifications_listing_current` ON `classifications` (`listing_id`,`is_current`);--> statement-breakpoint
CREATE INDEX `classifications_review` ON `classifications` (`needs_review`,`is_current`);--> statement-breakpoint
CREATE TABLE `corrections` (
	`listing_id` integer PRIMARY KEY NOT NULL,
	`product_key` text,
	`condition` text,
	`exclude` integer,
	`quantity` integer,
	`note` text,
	`reviewed_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `jev_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`day` text NOT NULL,
	`listing_id` integer,
	`pass` text NOT NULL,
	`ok` integer NOT NULL,
	`status` integer,
	`cost` real DEFAULT 0 NOT NULL,
	`input_tokens` integer,
	`error` text
);
--> statement-breakpoint
CREATE INDEX `jev_calls_day` ON `jev_calls` (`day`);--> statement-breakpoint
CREATE TABLE `listings` (
	`id` integer PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`category_id` integer NOT NULL,
	`subcat` text NOT NULL,
	`price_value` real,
	`price_currency` text,
	`price_type` text DEFAULT 'price' NOT NULL,
	`negotiable` integer DEFAULT false NOT NULL,
	`previous_price` real,
	`olx_state` text,
	`fallback_key` text,
	`params` text DEFAULT '[]' NOT NULL,
	`business` integer DEFAULT false NOT NULL,
	`user_id` integer,
	`region_id` integer,
	`region_name` text,
	`city_name` text,
	`photo_count` integer DEFAULT 0 NOT NULL,
	`photos` text DEFAULT '[]' NOT NULL,
	`created_time` text,
	`last_refresh_time` text,
	`valid_to_time` text,
	`raw` text NOT NULL,
	`content_hash` text NOT NULL,
	`change_hash` text NOT NULL,
	`first_seen_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`last_seen_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`last_sweep_id` integer,
	`missed_sweeps` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`sold_at` text
);
--> statement-breakpoint
CREATE INDEX `listings_subcat_status` ON `listings` (`subcat`,`status`);--> statement-breakpoint
CREATE INDEX `listings_status_last_seen` ON `listings` (`status`,`last_seen_at`);--> statement-breakpoint
CREATE INDEX `listings_content_hash` ON `listings` (`content_hash`);--> statement-breakpoint
CREATE TABLE `observations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`listing_id` integer NOT NULL,
	`sweep_id` integer,
	`observed_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`kind` text NOT NULL,
	`price_value` real,
	`title` text,
	`raw` text
);
--> statement-breakpoint
CREATE INDEX `observations_listing` ON `observations` (`listing_id`,`observed_at`);--> statement-breakpoint
CREATE TABLE `product_daily` (
	`day` text NOT NULL,
	`product_key` text NOT NULL,
	`cond_group` text NOT NULL,
	`subcat` text NOT NULL,
	`active_n` integer NOT NULL,
	`new_n` integer NOT NULL,
	`sold_n` integer NOT NULL,
	`ask_p25` real,
	`ask_median` real,
	`ask_p75` real,
	`sold_median` real,
	`median_days_on_market` real,
	PRIMARY KEY(`day`, `product_key`, `cond_group`)
);
--> statement-breakpoint
CREATE INDEX `product_daily_key` ON `product_daily` (`product_key`);--> statement-breakpoint
CREATE TABLE `subcat_daily` (
	`day` text NOT NULL,
	`subcat` text NOT NULL,
	`active_n` integer NOT NULL,
	`new_n` integer NOT NULL,
	`sold_n` integer NOT NULL,
	`median_days_on_market` real,
	PRIMARY KEY(`day`, `subcat`)
);
--> statement-breakpoint
CREATE TABLE `sweeps` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`started_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`finished_at` text,
	`status` text DEFAULT 'running' NOT NULL,
	`requests` integer DEFAULT 0 NOT NULL,
	`offers_seen` integer DEFAULT 0 NOT NULL,
	`new_count` integer DEFAULT 0 NOT NULL,
	`changed_count` integer DEFAULT 0 NOT NULL,
	`sold_count` integer DEFAULT 0 NOT NULL,
	`coverage` text DEFAULT '[]' NOT NULL,
	`stats` text DEFAULT '{}' NOT NULL,
	`error` text
);
