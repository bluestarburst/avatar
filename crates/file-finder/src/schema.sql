CREATE TABLE IF NOT EXISTS files (
  row INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  root TEXT NOT NULL,
  relative TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER NOT NULL,
  modified INTEGER NOT NULL,
  created INTEGER NOT NULL,
  taken INTEGER,
  seen INTEGER NOT NULL,
  -- 0 not read yet, 1 read, 2 nothing to read, 3 holds a private key and stays out
  read_state INTEGER NOT NULL DEFAULT 0,
  -- 0 not described yet, 1 described, 2 could not be described
  described INTEGER NOT NULL DEFAULT 0,
  UNIQUE (root, relative)
);
CREATE INDEX IF NOT EXISTS files_unread ON files (read_state, modified);
CREATE INDEX IF NOT EXISTS files_undescribed ON files (kind, described, modified);
CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5 (name, folder, description, body, tokenize = 'porter unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS names USING fts5 (name, tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS vocabulary USING fts5vocab (names, 'row');
