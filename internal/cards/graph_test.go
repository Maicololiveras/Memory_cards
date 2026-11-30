package cards

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
)

func TestGraphMigrationAndRelations(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "old.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(schema); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("INSERT INTO cards(id,topic,title,triggers,procedure,version) VALUES ('a','core/a','A','','Do A',1)"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.DB.Close()
	for _, id := range []string{"b", "c"} {
		if _, err = s.Save(ctx, SaveInput{ID: id, Topic: id, Title: id, Procedure: id}); err != nil {
			t.Fatal(err)
		}
	}
	for _, l := range []Link{{"a", "b", "requires"}, {"b", "c", "extends"}, {"a", "c", "related"}, {"c", "a", "related"}} {
		if _, err = s.Link(ctx, l); err != nil {
			t.Fatal(err)
		}
	}
	for _, l := range []Link{{"c", "a", "requires"}, {"a", "missing", "related"}, {"b", "b", "related"}} {
		if _, err = s.Link(ctx, l); err == nil {
			t.Fatalf("invalid edge accepted: %+v", l)
		}
	}
	g, err := s.Graph(ctx)
	if err != nil || len(g.Nodes) != 3 || len(g.Links) != 3 {
		t.Fatalf("%+v, %v", g, err)
	}
}
