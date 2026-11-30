CREATE TABLE cards (
 rowid INTEGER PRIMARY KEY,
 id TEXT NOT NULL UNIQUE,
 topic TEXT NOT NULL,
 project TEXT NOT NULL DEFAULT '',
 title TEXT NOT NULL,
 triggers TEXT NOT NULL,
 procedure TEXT NOT NULL,
 version INTEGER NOT NULL,
 UNIQUE(project,topic)
);
CREATE TABLE revisions (
 card_id TEXT NOT NULL REFERENCES cards(id),
 version INTEGER NOT NULL,
 snapshot TEXT NOT NULL,
 operation_id TEXT UNIQUE,
 PRIMARY KEY(card_id,version)
);
CREATE VIRTUAL TABLE cards_fts USING fts5(title,triggers,procedure,content='cards',content_rowid='rowid',tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER cards_ai AFTER INSERT ON cards BEGIN
 INSERT INTO cards_fts(rowid,title,triggers,procedure) VALUES(new.rowid,new.title,new.triggers,new.procedure);
END;
CREATE TRIGGER cards_au AFTER UPDATE ON cards BEGIN
 INSERT INTO cards_fts(cards_fts,rowid,title,triggers,procedure) VALUES('delete',old.rowid,old.title,old.triggers,old.procedure);
 INSERT INTO cards_fts(rowid,title,triggers,procedure) VALUES(new.rowid,new.title,new.triggers,new.procedure);
END;
CREATE TRIGGER cards_ad AFTER DELETE ON cards BEGIN
 INSERT INTO cards_fts(cards_fts,rowid,title,triggers,procedure) VALUES('delete',old.rowid,old.title,old.triggers,old.procedure);
END;
PRAGMA user_version=1;
