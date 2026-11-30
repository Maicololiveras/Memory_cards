package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/Maicololiveras/Memory_cards/internal/cards"
	"github.com/Maicololiveras/Memory_cards/internal/panel"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func register[I, O any](server *mcp.Server, name, desc string, run func(context.Context, I) (O, error)) {
	mcp.AddTool(server, &mcp.Tool{Name: name, Description: desc}, func(ctx context.Context, _ *mcp.CallToolRequest, input I) (*mcp.CallToolResult, O, error) {
		out, err := run(ctx, input)
		return nil, out, err
	})
}
func command[I, O any](ctx context.Context, run func(context.Context, I) (O, error)) error {
	var input I
	d := json.NewDecoder(os.Stdin)
	d.DisallowUnknownFields()
	if err := d.Decode(&input); err != nil {
		return err
	}
	if err := d.Decode(new(any)); err != io.EOF {
		return errors.New("expected one JSON object")
	}
	out, err := run(ctx, input)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(out)
}
func run() error {
	path := flag.String("db", os.Getenv("MEMORY_CARDS_DB"), "SQLite database path")
	flag.Parse()
	if flag.NArg() >= 1 && flag.Arg(0) == "self-test" {
		if flag.NArg() > 2 || (flag.NArg() == 2 && flag.Arg(1) != "--json") {
			return errors.New("usage: memory-cards self-test --json")
		}
		return selfTest(context.Background())
	}
	if flag.NArg() != 1 {
		return errors.New("usage: memory-cards [-db PATH] {mcp|save|get|resolve|backup|link|panel|verify|self-test}")
	}
	if *path == "" {
		dir, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		*path = filepath.Join(dir, "memory-cards", "cards.db")
	}
	ctx := context.Background()
	s, err := cards.Open(ctx, *path)
	if err != nil {
		return err
	}
	defer s.DB.Close()
	switch flag.Arg(0) {
	case "verify":
		return command(ctx, s.Verify)
	case "panel":
		return panel.Serve(s)
	case "link":
		return command(ctx, s.Link)
	case "backup":
		return command(ctx, s.Backup)
	case "save":
		return command(ctx, s.Save)
	case "get":
		return command(ctx, s.Get)
	case "resolve":
		return command(ctx, s.Resolve)
	case "mcp":
		server := mcp.NewServer(&mcp.Implementation{Name: "memory-cards", Version: "0.1.0"}, nil)
		register(server, "memory_verify_card", "Verify the current version with evidence; publication is a separate edit.", s.Verify)
		register(server, "memory_link_cards", "Connect two card IDs using related, requires or extends.", s.Link)
		register(server, "memory_upsert_card", "Set origin=inferred for draft learning or origin=local_correction with project. Use expected_version 0 to create or the current version to edit. Empty project means personal scope.", s.Save)
		register(server, "memory_get_card", "Open a known card by ID, optionally at an exact version.", s.Get)
		register(server, "memory_resolve", "Find procedures for an intent and project. Budget limits the serialized card in UTF-8 bytes (default 4000). Close scores return candidates. Dependencies share the budget.", s.Resolve)
		return server.Run(ctx, &mcp.StdioTransport{})
	default:
		return fmt.Errorf("unknown command %q", flag.Arg(0))
	}
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
