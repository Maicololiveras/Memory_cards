package cards

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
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
	if cut.Status != "incomplete" || len(cut.Missing) != 2 || cut.Missing[0] != "left" || cut.Missing[1] != "right" {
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

func TestBudgetCannotOrphanDescendant(t *testing.T) {
	ctx := context.Background()
	s := bank(t)
	save := func(id, body string) Card {
		t.Helper()
		c, err := s.Save(ctx, SaveInput{ID: id, Title: id, Topic: id, Procedure: body})
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	root := save("root", "Start")
	save("parent", strings.Repeat("x", 4000))
	child := save("child", "Finish")
	for _, l := range []Link{{"root", "parent", "requires"}, {"parent", "child", "requires"}} {
		if _, err := s.Link(ctx, l); err != nil {
			t.Fatal(err)
		}
	}
	r, _ := json.Marshal(root)
	c, _ := json.Marshal(child)
	out, err := s.Resolve(ctx, ResolveInput{Intent: "root", Budget: len(r) + len(c)})
	if err != nil || out.Status != "incomplete" || len(out.Dependencies) != 0 || len(out.Missing) != 1 || out.Missing[0] != "parent" {
		t.Fatal(out, err)
	}
}
func TestDepthLimitDoesNotFetchTargetBody(t *testing.T) {
	ctx := context.Background()
	s := bank(t)
	for i := 0; i <= maxDepth+1; i++ {
		id := fmt.Sprintf("node%d", i)
		if _, err := s.Save(ctx, SaveInput{ID: id, Title: id, Topic: id, Procedure: "Step"}); err != nil {
			t.Fatal(err)
		}
		if i > 0 {
			if _, err := s.Link(ctx, Link{fmt.Sprintf("node%d", i-1), id, "requires"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	// A deliberately unreadable version distinguishes fetching the frontier row
	// from merely reporting its ID. SQLite permits TEXT in this INTEGER column.
	frontier := fmt.Sprintf("node%d", maxDepth+1)
	if _, err := s.DB.Exec("UPDATE cards SET version='unreadable' WHERE id=?", frontier); err != nil {
		t.Fatal(err)
	}
	out, err := s.Resolve(ctx, ResolveInput{Intent: "node0", Budget: 100000})
	if err != nil || out.Status != "incomplete" || len(out.Dependencies) != maxDepth || len(out.Missing) != 1 || out.Missing[0] != frontier {
		t.Fatal(out, err)
	}
}
func TestLocalCorrectionDraftLifecycle(t *testing.T) {
	ctx := context.Background()
	s := bank(t)
	in := SaveInput{ID: "local", Title: "Local", Procedure: "Inspect", Topic: "testing", Project: "demo", Origin: "local_correction", Status: "published"}
	if _, err := s.Save(ctx, in); err == nil {
		t.Fatal("published local creation accepted")
	}
	in.Status = ""
	in.OperationID = "create"
	for i := 0; i < 2; i++ {
		c, err := s.Save(ctx, in)
		if err != nil || c.Status != "draft" || c.NeedsReview {
			t.Fatal(c, err)
		}
	}
	out, err := s.Resolve(ctx, ResolveInput{Intent: "Local", Project: "demo"})
	if err != nil || out.Status != "no_match" {
		t.Fatal(out, err)
	}
	in.OperationID = ""
	in.Origin = "approved"
	in.ExpectedVersion = 1
	in.Status = "published"
	c, err := s.Save(ctx, in)
	if err != nil || !c.NeedsReview {
		t.Fatal(c, err)
	}
	old, err := s.Get(ctx, GetInput{"local", 1})
	if err != nil || old.NeedsReview {
		t.Fatal(old, err)
	}
}
func TestPublishedV2MigrationNeedsReview(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "v2.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(schema + graphSchema + `INSERT INTO cards(id,title,topic,triggers,procedure,version) VALUES ('legacy','Legacy','legacy','','Run',1);
 INSERT INTO revisions(card_id,version,snapshot) VALUES('legacy',1,'{"id":"legacy","version":1}');`)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.DB.Close()
	for _, version := range []int{0, 1} {
		c, err := s.Get(ctx, GetInput{"legacy", version})
		if err != nil || !c.NeedsReview || c.Status != "published" || c.VerifiedVersion != 0 {
			t.Fatal(c, err)
		}
	}
	out, err := s.Resolve(ctx, ResolveInput{Intent: "Legacy"})
	if err != nil || out.Card == nil || !out.Card.NeedsReview {
		t.Fatal(out, err)
	}
}
func TestPoolBusyTimeout(t *testing.T) {
	s := bank(t)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		conn, err := s.DB.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		var timeout int
		if err = conn.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&timeout); err != nil || timeout != 500 {
			t.Fatalf("connection %d: busy_timeout=%d err=%v", i, timeout, err)
		}
	}
}

func TestEditorialPolicyMatrix(t *testing.T) {
	// Expected results by input status: omitted, draft, published, unknown.
	cases := []struct {
		origin, project string
		create          bool
		wants           [4]string
	}{
		{"", "demo", true, [4]string{"published", "draft", "published", "error"}},
		{"", "demo", false, [4]string{"", "draft", "published", "error"}},
		{"approved", "demo", true, [4]string{"published", "draft", "published", "error"}},
		{"approved", "demo", false, [4]string{"", "draft", "published", "error"}},
		{"local_correction", "demo", true, [4]string{"draft", "draft", "error", "error"}},
		{"local_correction", "demo", false, [4]string{"", "draft", "published", "error"}},
		{"local_correction", "", true, [4]string{"error", "error", "error", "error"}},
		{"local_correction", "", false, [4]string{"error", "error", "error", "error"}},
		{"inferred", "demo", true, [4]string{"draft", "draft", "error", "error"}},
		{"inferred", "demo", false, [4]string{"draft", "draft", "error", "error"}},
		{"unknown", "demo", true, [4]string{"error", "error", "error", "error"}},
		{"unknown", "demo", false, [4]string{"error", "error", "error", "error"}},
	}
	for _, tc := range cases {
		for i, status := range []string{"", "draft", "published", "unknown"} {
			t.Run(fmt.Sprintf("%s/project=%s/create=%t/status=%s", tc.origin, tc.project, tc.create, status), func(t *testing.T) {
				c := Card{Project: tc.project, Status: status}
				err := applyEditorialPolicy(&c, tc.origin, tc.create)
				if (err != nil) != (tc.wants[i] == "error") || (err == nil && c.Status != tc.wants[i]) {
					t.Fatalf("status=%q err=%v want=%q", c.Status, err, tc.wants[i])
				}
			})
		}
	}
}

func TestRootBudgetSkipsUnreadableSubgraph(t *testing.T) {
	ctx := context.Background()
	s := bank(t)
	for _, id := range []string{"root", "child"} {
		if _, err := s.Save(ctx, SaveInput{ID: id, Topic: id, Title: id, Procedure: "Inspect"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Link(ctx, Link{"root", "child", "requires"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec("UPDATE cards SET version='unreadable' WHERE id='child'"); err != nil {
		t.Fatal(err)
	}
	out, err := s.Resolve(ctx, ResolveInput{Intent: "root", Budget: 1})
	if err != nil || out.Status != "budget_exceeded" || out.Card != nil || len(out.Missing) != 1 || out.Missing[0] != "root" {
		t.Fatal(out, err)
	}
}

func TestResolveRequiresActivationEvidence(t *testing.T) {
	ctx := context.Background()
	s := bank(t)
	for _, c := range []SaveInput{
		{ID: "guide", Title: "Configurar la bienvenida", Topic: "ux", Triggers: "primer día", Procedure: "Solicita DNS y certificado SSL en Cloudflare."},
		{ID: "restore", Title: "Recuperación", Topic: "ops", Triggers: "respaldo", Procedure: "Restaurar contenido."},
	} {
		if _, err := s.Save(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	for _, q := range []string{"configurar dns y certificado ssl en cloudflare", "cuándo usar cómo poner", "hacer evitar definir separar poner usar tener configurar"} {
		r, err := s.Resolve(ctx, ResolveInput{Intent: q})
		if err != nil || r.Status != "no_match" || len(r.Candidates) > 0 || r.Card != nil {
			t.Fatal(q, r, err)
		}
	}
	r, err := s.Resolve(ctx, ResolveInput{Intent: "cómo configurar respaldo"})
	if err != nil || r.Card == nil || r.Card.ID != "restore" {
		t.Fatal(r, err)
	}
}
