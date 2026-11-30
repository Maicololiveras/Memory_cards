package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/Maicololiveras/Memory_cards/internal/cards"
	"os"
	"path/filepath"
)

// Use a fresh database even when MEMORY_CARDS_DB points at a user's store.
func selfTest(ctx context.Context) error {
	dir, err := os.MkdirTemp("", "memory-cards-selftest-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	check := func() error {
		s, err := cards.Open(ctx, filepath.Join(dir, "test.db"))
		if err != nil {
			return err
		}
		defer s.DB.Close()
		for _, id := range []string{"diagnostico", "binding"} {
			if _, err = s.Save(ctx, cards.SaveInput{ID: id, Topic: id, Title: id, Procedure: "Inspeccionar"}); err != nil {
				return err
			}
		}
		if _, err = s.Link(ctx, cards.Link{Source: "diagnostico", Target: "binding", Relation: "requires"}); err != nil {
			return err
		}
		if _, err = s.Verify(ctx, cards.VerifyInput{ID: "diagnostico", Version: 1, Evidence: "self-test"}); err != nil {
			return err
		}
		path := filepath.Join(dir, "restored.db")
		if _, err = s.Backup(ctx, cards.BackupInput{Path: path}); err != nil {
			return err
		}
		restored, err := cards.Open(ctx, path)
		if err != nil {
			return err
		}
		defer restored.DB.Close()
		out, err := restored.Resolve(ctx, cards.ResolveInput{Intent: "diagnostico"})
		if err != nil {
			return err
		}
		if out.Status != "resolved" || out.Card == nil || out.Card.NeedsReview || len(out.Dependencies) != 1 || out.Dependencies[0].ID != "binding" {
			return errors.New("restore or resolution mismatch")
		}
		return nil
	}
	err = check()
	report := map[string]any{"schema": "memory-cards/self-test/v1", "passed": err == nil}
	if err != nil {
		report["error"] = err.Error()
	}
	if e := json.NewEncoder(os.Stdout).Encode(report); e != nil {
		return e
	}
	if err != nil {
		return fmt.Errorf("self-test failed: %w", err)
	}
	return nil
}
