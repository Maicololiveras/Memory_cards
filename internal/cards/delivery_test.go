package cards

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"
)

func bank(t *testing.T) *Store {
	t.Helper()
	s, err := Open(context.Background(), filepath.Join(t.TempDir(), "bank.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.DB.Close() })
	return s
}
func TestEditorialExpansion(t *testing.T) {
	ctx := context.Background()
	s := bank(t)
	save := func(in SaveInput) Card {
		t.Helper()
		c, err := s.Save(ctx, in)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	create := func(id string) SaveInput {
		return SaveInput{ID: id, Topic: id, Title: id, Procedure: "Realizar prueba"}
	}
	root := save(create("root"))
	for _, id := range []string{"left", "right", "shared", "extra"} {
		save(create(id))
	}
	for _, l := range []Link{{"root", "left", "requires"}, {"root", "right", "extends"}, {"left", "shared", "requires"}, {"right", "shared", "requires"}, {"root", "extra", "related"}} {
		if _, err := s.Link(ctx, l); err != nil {
			t.Fatal(err)
		}
	}
	resolve := func(b int) Resolution {
		out, err := s.Resolve(ctx, ResolveInput{Intent: "root", Budget: b})
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	full := resolve(0)
	if len(full.Dependencies) != 3 || len(full.Related) != 1 || !full.Card.NeedsReview {
		t.Fatal(full)
	}
	body, _ := json.Marshal(root)
	cut := resolve(len(body))
	if cut.Status != "incomplete" || len(cut.Missing) != 3 || cut.Missing[0] != "left" || cut.Missing[1] != "right" || cut.Missing[2] != "shared" {
		t.Fatal(cut)
	}
	if _, err := s.Verify(ctx, VerifyInput{"root", 1, " "}); err == nil {
		t.Fatal("empty evidence")
	}
	checked, err := s.Verify(ctx, VerifyInput{"root", 1, "Regression passed"})
	if err != nil || checked.UpdatedAt != root.UpdatedAt || resolve(0).Card.NeedsReview {
		t.Fatal(checked, err)
	}
	edit := create("root")
	edit.ExpectedVersion = 1
	save(edit)
	if !resolve(0).Card.NeedsReview {
		t.Fatal("stale verification")
	}
	if _, err = s.Verify(ctx, VerifyInput{"root", 1, "stale"}); err == nil {
		t.Fatal("verified stale version")
	}
	draft := create("unreviewed")
	draft.Origin = "inferred"
	save(draft)
	hit, err := s.Resolve(ctx, ResolveInput{Intent: draft.Title})
	if err != nil || hit.Status != "no_match" {
		t.Fatal(hit, err)
	}
	draft.Origin = "local_correction"
	if _, err = s.Save(ctx, draft); err == nil {
		t.Fatal("local correction without project")
	}
}
func TestReaderSnapshotAllowsWriter(t *testing.T) {
	s := bank(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	count := func() int {
		var n int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM cards").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if count() != 0 {
		t.Fatal("expected empty snapshot")
	}
	if _, err = s.Save(ctx, SaveInput{ID: "c", Topic: "c", Title: "Card", Procedure: "Test"}); err != nil {
		t.Fatal(err)
	}
	if count() != 0 {
		t.Fatal("reader lost snapshot")
	}
}

// Exercise alternative temporary-storage settings on each native runner. A
// private connection keeps this experiment independent of production defaults.
func TestPragmaVariantsBackupCleanup(t *testing.T) {
	for _, settings := range []struct{ name, pragma string }{{"default", "PRAGMA mmap_size=0"}, {"memory-temp", "PRAGMA temp_store=MEMORY"}, {"mapped", "PRAGMA mmap_size=67108864"}} {
		t.Run(settings.name, func(t *testing.T) {
			ctx := context.Background()
			dir := t.TempDir()
			path := filepath.Join(dir, "live.db")
			s, err := Open(ctx, path)
			if err != nil {
				t.Fatal(err)
			}
			defer s.DB.Close()
			s.DB.SetMaxOpenConns(1)
			if _, err = s.DB.Exec(settings.pragma); err != nil {
				t.Fatal(err)
			}
			if _, err = s.Save(ctx, SaveInput{ID: "one", Topic: "one", Title: "One", Procedure: "Go"}); err != nil {
				t.Fatal(err)
			}
			if _, err = s.Resolve(ctx, ResolveInput{Intent: "one"}); err != nil {
				t.Fatal(err)
			}
			copyPath := filepath.Join(dir, "copy.db")
			if _, err = s.Backup(ctx, BackupInput{copyPath}); err != nil {
				t.Fatal(err)
			}
			restored, err := Open(ctx, copyPath)
			if err != nil {
				t.Fatal(err)
			}
			defer restored.DB.Close()
			c, err := restored.Get(ctx, GetInput{ID: "one"})
			if err != nil || c.Version != 1 {
				t.Fatal(c, err)
			}
		})
	}
}
