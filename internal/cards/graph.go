package cards

import (
	"context"
	"database/sql"
	"errors"
)

const graphSchema = `
CREATE TABLE card_links (
 source TEXT NOT NULL REFERENCES cards(id), target TEXT NOT NULL REFERENCES cards(id),
 relation TEXT NOT NULL CHECK(relation IN ('related','requires','extends')),
 PRIMARY KEY(source,target,relation), CHECK(source<>target)
);
CREATE INDEX links_target ON card_links(target);
PRAGMA user_version=2;`

type Link struct {
	Source   string `json:"source"`
	Target   string `json:"target"`
	Relation string `json:"relation"`
}

func (s *Store) Link(ctx context.Context, l Link) (Link, error) {
	tx, err := s.beginWrite(ctx)
	if err != nil {
		return l, err
	}
	defer tx.Rollback()
	if l.Relation == "related" && l.Source > l.Target {
		l.Source, l.Target = l.Target, l.Source
	}
	if l.Relation == "extends" || l.Relation == "requires" {
		var cycle bool
		err = tx.QueryRowContext(ctx, `WITH RECURSIVE reach(id) AS (VALUES(?) UNION SELECT target FROM card_links JOIN reach ON source=reach.id WHERE relation IN ('requires','extends')) SELECT EXISTS(SELECT 1 FROM reach WHERE id=?)`, l.Target, l.Source).Scan(&cycle)
		if err != nil {
			return l, err
		}
		if cycle {
			return l, errors.New("dependency cycle")
		}
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO card_links VALUES (?,?,?) ON CONFLICT DO NOTHING", l.Source, l.Target, l.Relation)
	if err != nil {
		return l, err
	}
	return l, tx.Commit()
}

type Node struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Topic   string `json:"topic"`
	Project string `json:"project"`
	Version int    `json:"version"`
}
type Graph struct {
	Nodes []Node `json:"nodes"`
	Links []Link `json:"links"`
}

func (s *Store) Graph(ctx context.Context) (Graph, error) {
	g := Graph{[]Node{}, []Link{}}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return g, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, "SELECT id,title,topic,project,version FROM cards ORDER BY topic,id")
	if err != nil {
		return g, err
	}
	for rows.Next() {
		var n Node
		if err := rows.Scan(&n.ID, &n.Title, &n.Topic, &n.Project, &n.Version); err != nil {
			rows.Close()
			return g, err
		}
		g.Nodes = append(g.Nodes, n)
	}
	if err := rows.Err(); err != nil {
		return g, err
	}
	rows.Close()
	rows, err = tx.QueryContext(ctx, "SELECT source,target,relation FROM card_links ORDER BY source,target,relation")
	if err != nil {
		return g, err
	}
	defer rows.Close()
	for rows.Next() {
		var l Link
		if err := rows.Scan(&l.Source, &l.Target, &l.Relation); err != nil {
			return g, err
		}
		g.Links = append(g.Links, l)
	}
	return g, rows.Err()
}
