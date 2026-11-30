ALTER TABLE cards ADD COLUMN status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('draft','published'));
ALTER TABLE cards ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
ALTER TABLE cards ADD COLUMN last_verified_at TEXT NOT NULL DEFAULT '';
ALTER TABLE cards ADD COLUMN verified_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cards ADD COLUMN evidence TEXT NOT NULL DEFAULT '';
CREATE TABLE verifications (
 card_id TEXT NOT NULL, version INTEGER NOT NULL, verified_at TEXT NOT NULL, evidence TEXT NOT NULL CHECK(length(trim(evidence))>0),
 FOREIGN KEY(card_id,version) REFERENCES revisions(card_id,version)
);
CREATE INDEX verification_revision ON verifications(card_id,version,verified_at);
CREATE INDEX cards_topic_project ON cards(topic,project);
DROP TABLE cards_fts;
CREATE VIRTUAL TABLE cards_fts USING fts5(title,triggers,procedure,content='cards',content_rowid='rowid',tokenize="unicode61 remove_diacritics 2 tokenchars '-.'");
INSERT INTO cards_fts(cards_fts) VALUES('rebuild');
PRAGMA user_version=3;
DROP TRIGGER cards_au;
CREATE TRIGGER cards_au AFTER UPDATE OF title,triggers,procedure ON cards BEGIN
 INSERT INTO cards_fts(cards_fts,rowid,title,triggers,procedure) VALUES('delete',old.rowid,old.title,old.triggers,old.procedure);
 INSERT INTO cards_fts(rowid,title,triggers,procedure) VALUES(new.rowid,new.title,new.triggers,new.procedure);
END;
