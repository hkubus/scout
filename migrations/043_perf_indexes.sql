-- Composite and partial indexes for hot read endpoints, analytics, and retention pruning.

-- Listing detail: avoid scanning all of jev_shadow_log when fetching verification trace.
CREATE INDEX IF NOT EXISTS jev_shadow_log_task_hash
  ON jev_shadow_log (task, input_hash, created_at DESC, id DESC);

-- Analytics shadow agreement & retention pruning by created_at.
CREATE INDEX IF NOT EXISTS jev_shadow_log_created
  ON jev_shadow_log (created_at, agreement);

-- Listing detail & placeListing: join watch_listings by listing_id without scanning the whole table.
CREATE INDEX IF NOT EXISTS watch_listings_listing
  ON watch_listings (listing_id, last_seen_at DESC, id DESC);

-- Feed sorting by deal strength and strong-deal filtering.
CREATE INDEX IF NOT EXISTS watch_listings_deal_recent
  ON watch_listings (deal_strength DESC, last_seen_at DESC, id DESC);

-- Market research: ordered pagination and active/ended filtering per watch version.
CREATE INDEX IF NOT EXISTS market_listings_watch_version_status_time
  ON market_listings (market_watch_id, version_id, status, ended_at DESC, last_seen_at DESC);

-- Market research: covering index for per-listing price observation counts.
CREATE INDEX IF NOT EXISTS market_price_obs_listing_version
  ON market_price_observations (market_listing_id, version_id);

-- Flip opportunities & ready-to-list MCP polling.
CREATE INDEX IF NOT EXISTS flips_open_key
  ON flips (listing_key)
  WHERE sold_on IS NULL AND listing_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS flips_ready
  ON flips (listing_ready_at, id)
  WHERE listing_ready_at IS NOT NULL;

-- Analytics & retention pruning indexes on large operational tables.
CREATE INDEX IF NOT EXISTS listing_relevance_checked
  ON listing_relevance (checked_at);

CREATE INDEX IF NOT EXISTS listing_actions_updated
  ON listing_actions (updated_at, marketplace, decision);

CREATE INDEX IF NOT EXISTS scans_kind_started
  ON scans (watch_kind, started_at, marketplace, status);

CREATE INDEX IF NOT EXISTS observations_observed_at
  ON observations (observed_at);

-- Refresh query planner statistics for existing databases adopting these indexes.
PRAGMA analysis_limit = 400;
PRAGMA optimize;
