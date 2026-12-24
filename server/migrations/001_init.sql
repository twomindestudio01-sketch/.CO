-- ARENA production database schema (PostgreSQL 14+)
-- FIXED in audit (see AUDIT.md):
--   * seasons table created BEFORE player_ranks (FK target must exist first)
--   * username uses TEXT + lower() UNIQUE index instead of CITEXT extension
--     (original used CITEXT without CREATE EXTENSION -> clean DB error;
--      functional index = same case-insensitive uniqueness, works everywhere)
--   * added users.token_version (token revocation), refresh_tokens, blocks
--   * extra indexes for friendships / match_results(session) / reports(status)
-- Dev server uses SQLite (server/db.js). Production: apply this file to a
-- clean Postgres (Neon/Supabase/RDS), set DATABASE_URL.

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  username      TEXT NOT NULL,
  pass_hash     TEXT NOT NULL,
  salt          TEXT NOT NULL,
  token_version INT NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_ci ON users (lower(username));

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked     BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);

CREATE TABLE IF NOT EXISTS seasons (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  starts_at  TIMESTAMPTZ NOT NULL,
  ends_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS player_profiles (
  user_id       BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name  TEXT NOT NULL,
  xp            BIGINT NOT NULL DEFAULT 0,
  gold          BIGINT NOT NULL DEFAULT 250,
  diamonds      INT NOT NULL DEFAULT 15,
  level         INT NOT NULL DEFAULT 1,
  rank_tier     TEXT NOT NULL DEFAULT 'BRONZE',
  settings      JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS player_statistics (
  user_id   BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  matches   INT NOT NULL DEFAULT 0,
  wins      INT NOT NULL DEFAULT 0,
  kills     INT NOT NULL DEFAULT 0,
  damage    BIGINT NOT NULL DEFAULT 0,
  best_place INT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS player_inventory (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type   TEXT NOT NULL CHECK (item_type IN ('preset','gun_skin','gun','emote','frame')),
  item_id     TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, item_type, item_id)
);

CREATE TABLE IF NOT EXISTS player_characters (
  user_id    BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  outfit     JSONB NOT NULL DEFAULT '{}'::jsonb,
  preset_id  TEXT NOT NULL DEFAULT 'default',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS player_cosmetics (
  user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind      TEXT NOT NULL CHECK (kind IN ('gun_skin','emote','frame','headwear','mask')),
  item_id   TEXT NOT NULL,
  equipped  BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, kind, item_id)
);

CREATE TABLE IF NOT EXISTS player_progress (
  user_id     BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  season_xp   BIGINT NOT NULL DEFAULT 0,
  battle_pass_tier INT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS player_ranks (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season_id  INT NOT NULL REFERENCES seasons(id),
  tier       TEXT NOT NULL DEFAULT 'BRONZE',
  points     INT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, season_id)
);

CREATE TABLE IF NOT EXISTS player_missions (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL,
  set_name   TEXT NOT NULL,
  mission_type TEXT NOT NULL,
  progress   INT NOT NULL DEFAULT 0,
  target     INT NOT NULL,
  reward     INT NOT NULL DEFAULT 0,
  claimed    BOOLEAN NOT NULL DEFAULT false,
  reset_at   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, mission_id, reset_at)
);

CREATE TABLE IF NOT EXISTS friends (
  user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, friend_id)
);
CREATE INDEX IF NOT EXISTS idx_friends_friend ON friends(friend_id);

CREATE TABLE IF NOT EXISTS friend_requests (
  id          BIGSERIAL PRIMARY KEY,
  from_user   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (from_user, to_user)
);
CREATE INDEX IF NOT EXISTS idx_freq_to ON friend_requests(to_user, status);

CREATE TABLE IF NOT EXISTS blocks (
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id  BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS parties (
  id          UUID PRIMARY KEY,
  join_code   TEXT NOT NULL,
  leader_id   BIGINT NOT NULL REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_parties_code ON parties(join_code);

CREATE TABLE IF NOT EXISTS party_members (
  party_id UUID NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
  user_id  BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (party_id, user_id)
);

CREATE TABLE IF NOT EXISTS match_sessions (
  id            UUID PRIMARY KEY,
  mode          TEXT NOT NULL,
  map_level     INT NOT NULL DEFAULT 0,
  server_node   TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at      TIMESTAMPTZ,
  winner_userid BIGINT REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS match_results (
  id         BIGSERIAL PRIMARY KEY,
  session_id UUID NOT NULL REFERENCES match_sessions(id),
  user_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  place      INT NOT NULL,
  kills      INT NOT NULL DEFAULT 0,
  damage     INT NOT NULL DEFAULT 0,
  xp_gain    INT NOT NULL DEFAULT 0,
  gold_gain  INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_match_results_user ON match_results(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_match_results_session ON match_results(session_id);
CREATE INDEX IF NOT EXISTS idx_profiles_xp ON player_profiles(xp DESC);

CREATE TABLE IF NOT EXISTS events (
  id         BIGSERIAL PRIMARY KEY,
  kind       TEXT NOT NULL,
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  starts_at  TIMESTAMPTZ,
  ends_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reports (
  id              BIGSERIAL PRIMARY KEY,
  reporter_id     BIGINT NOT NULL REFERENCES users(id),
  target_username TEXT NOT NULL,
  reason          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewed','actioned')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);

INSERT INTO seasons (id, name, starts_at, ends_at)
VALUES (1, 'Season 1 — NEON UPRISING', now(), now() + interval '90 days')
ON CONFLICT (id) DO NOTHING;
