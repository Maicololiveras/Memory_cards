// Package perf measures end-to-end wall time. All stores live in private temp dirs.
package perf

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/Maicololiveras/Memory_cards/internal/cards"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func samples(b *testing.B, run func() error) {
	b.Helper()
	times := make([]float64, 0, b.N)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		start := time.Now()
		if err := run(); err != nil {
			b.Fatal(err)
		}
		times = append(times, float64(time.Since(start).Microseconds()))
	}
	b.StopTimer()
	sort.Float64s(times)
	for _, p := range []int{50, 95} {
		b.ReportMetric(times[int(math.Ceil(float64(len(times))*float64(p)/100))-1], fmt.Sprintf("p%d-us", p))
	}
}
func BenchmarkResolve(b *testing.B) {
	ctx := context.Background()
	dir := b.TempDir()
	path := filepath.Join(dir, "bench.db")
	s, err := cards.Open(ctx, path)
	if err != nil {
		b.Fatal(err)
	}
	defer s.DB.Close()
	for i := 0; i < 200; i++ {
		id := fmt.Sprintf("benchmark%d", i)
		_, err = s.Save(ctx, cards.SaveInput{ID: id, Topic: id, Title: id, Procedure: "Complete the procedure"})
		if err != nil {
			b.Fatal(err)
		}
	}
	binary := os.Getenv("MEMORY_CARDS_BIN")
	if binary == "" {
		b.Fatal("set MEMORY_CARDS_BIN to the built executable")
	}
	binary, err = filepath.Abs(binary)
	if err != nil {
		b.Fatal(err)
	}
	intent := cards.ResolveInput{Intent: "benchmark70"}
	payload, _ := json.Marshal(intent)
	for _, load := range []string{"idle", "writer"} {
		b.Run(load, func(b *testing.B) {
			if load == "writer" {
				wctx, cancel := context.WithCancel(ctx)
				done := make(chan error, 1)
				go func() {
					v := 1
					for wctx.Err() == nil {
						_, err := s.Save(wctx, cards.SaveInput{ID: "benchmark0", Topic: "benchmark0", Title: "benchmark0", Procedure: "Concurrent revision", ExpectedVersion: v})
						if err != nil {
							if wctx.Err() != nil {
								break
							}
							done <- err
							return
						}
						v++
						time.Sleep(2 * time.Millisecond)
					}
					done <- nil
				}()
				defer func() {
					cancel()
					if err := <-done; err != nil {
						b.Error(err)
					}
				}()
			}
			for _, mode := range []string{"warm", "fresh-pool", "cli-start", "mcp-start"} {
				b.Run(mode, func(b *testing.B) {
					samples(b, func() error {
						switch mode {
						case "cli-start":
							cmd := exec.CommandContext(ctx, binary, "-db", path, "resolve")
							cmd.Stdin = bytes.NewReader(payload)
							body, err := cmd.Output()
							if err != nil {
								return err
							}
							var result cards.Resolution
							if err = json.Unmarshal(body, &result); err != nil {
								return err
							}
							if result.Status != "resolved" {
								return fmt.Errorf("CLI: %s", result.Status)
							}
						case "mcp-start":
							client := mcp.NewClient(&mcp.Implementation{Name: "bench", Version: "1"}, nil)
							session, err := client.Connect(ctx, &mcp.CommandTransport{Command: exec.CommandContext(ctx, binary, "-db", path, "mcp")}, nil)
							if err != nil {
								return err
							}
							defer session.Close()
							res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "memory_resolve", Arguments: intent})
							if err != nil {
								return err
							}
							if res.IsError {
								return fmt.Errorf("MCP: %v", res.Content)
							}
							data, _ := json.Marshal(res.StructuredContent)
							var result cards.Resolution
							if err = json.Unmarshal(data, &result); err != nil || result.Status != "resolved" {
								return fmt.Errorf("unexpected MCP response %s", data)
							}
						default:
							store := s
							if mode == "fresh-pool" {
								var err error
								store, err = cards.Open(ctx, path)
								if err != nil {
									return err
								}
								defer store.DB.Close()
							}
							res, err := store.Resolve(ctx, intent)
							if err != nil {
								return err
							}
							if res.Status != "resolved" {
								return fmt.Errorf("unexpected %s", res.Status)
							}
						}
						return nil
					})
				})
			}
		})
	}
}
func BenchmarkRevisions(b *testing.B) {
	ctx := context.Background()
	path := filepath.Join(b.TempDir(), "growth.db")
	s, err := cards.Open(ctx, path)
	if err != nil {
		b.Fatal(err)
	}
	defer s.DB.Close()
	size := func() int64 {
		var busy, log, done int
		if err := s.DB.QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &log, &done); err != nil || busy != 0 {
			b.Fatalf("checkpoint busy=%d err=%v", busy, err)
		}
		f, err := os.Stat(path)
		if err != nil {
			b.Fatal(err)
		}
		return f.Size()
	}
	start := size()
	i := 0
	samples(b, func() error {
		_, err := s.Save(ctx, cards.SaveInput{ID: "x", Topic: "x", Title: "Growth", Procedure: fmt.Sprintf("Revision %d: %s", i, bytes.Repeat([]byte("a"), 1024)), ExpectedVersion: i})
		i++
		return err
	})
	end := size()
	b.ReportMetric(float64(end), "db-bytes")
	b.ReportMetric(float64(end-start)/float64(b.N), "bytes/revision")
}

func BenchmarkPragmas(b *testing.B) {
	for _, variant := range []struct{ name, pragma string }{{"default", "PRAGMA mmap_size=0"}, {"temp-memory", "PRAGMA temp_store=MEMORY"}, {"mmap64", "PRAGMA mmap_size=67108864"}} {
		b.Run(variant.name, func(b *testing.B) {
			ctx := context.Background()
			s, err := cards.Open(ctx, filepath.Join(b.TempDir(), "tuning.db"))
			if err != nil {
				b.Fatal(err)
			}
			defer s.DB.Close()
			s.DB.SetMaxOpenConns(1)
			if _, err = s.DB.Exec(variant.pragma); err != nil {
				b.Fatal(err)
			}
			for i := 0; i < 200; i++ {
				id := fmt.Sprintf("topic%d", i)
				if _, err := s.Save(ctx, cards.SaveInput{ID: id, Topic: id, Title: id, Procedure: "Shared activation terms"}); err != nil {
					b.Fatal(err)
				}
			}
			samples(b, func() error { _, err := s.Resolve(ctx, cards.ResolveInput{Intent: "topic70"}); return err })
		})
	}
}

func BenchmarkConnectedResolve(b *testing.B) {
	ctx := context.Background()
	s, err := cards.Open(ctx, filepath.Join(b.TempDir(), "linked.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer s.DB.Close()
	for i := 0; i < 64; i++ {
		id := fmt.Sprintf("node%d", i)
		if _, err := s.Save(ctx, cards.SaveInput{ID: id, Title: id, Topic: id, Procedure: "Inspect"}); err != nil {
			b.Fatal(err)
		}
		if i > 0 {
			if _, err := s.Link(ctx, cards.Link{Source: fmt.Sprintf("node%d", (i-1)/3), Target: id, Relation: "requires"}); err != nil {
				b.Fatal(err)
			}
		}
	}
	samples(b, func() error {
		r, err := s.Resolve(ctx, cards.ResolveInput{Intent: "node0", Budget: 100000})
		if err == nil && len(r.Dependencies) != 63 {
			return fmt.Errorf("expected 63 dependencies, got %d", len(r.Dependencies))
		}
		return err
	})
}
