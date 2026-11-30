package cards

import (
	"context"
	"path/filepath"
	"testing"
)

func TestConcurrentRevisionReplayAndBackup(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := Open(ctx, filepath.Join(dir, "live.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.DB.Close()
	in := SaveInput{ID: "a", Topic: "build", Title: "Build", Procedure: "Compile", OperationID: "create"}
	if _, err = s.Save(ctx, in); err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for _, body := range []string{"Link", "Pack"} {
		edit := in
		edit.Procedure = body
		edit.OperationID = body
		edit.ExpectedVersion = 1
		go func() { _, e := s.Save(ctx, edit); results <- e }()
	}
	a, b := <-results, <-results
	if (a == nil) == (b == nil) {
		t.Fatalf("expected one committed edit: %v, %v", a, b)
	}
	replay, err := s.Save(ctx, in)
	if err != nil || replay.Version != 1 {
		t.Fatalf("replay: %v, %v", replay, err)
	}
	changed := in
	changed.Title = "Other"
	if _, err = s.Save(ctx, changed); err == nil {
		t.Fatal("operation ID conflict accepted")
	}
	dest := BackupInput{filepath.Join(dir, "snapshot.db")}
	if _, err = s.Backup(ctx, dest); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Backup(ctx, dest); err == nil {
		t.Fatal("overwrote existing backup")
	}
	restored, err := Open(ctx, dest.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.DB.Close()
	out, err := restored.Resolve(ctx, ResolveInput{Intent: "Build"})
	if err != nil || out.Card == nil || out.Card.Version != 2 {
		t.Fatalf("restored search: %+v, %v", out, err)
	}
}
