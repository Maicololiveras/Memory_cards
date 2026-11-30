package cards

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

//go:embed v3.sql
var editorialSchema string

type Store struct{ DB *sql.DB }

func Open(ctx context.Context, path string) (*Store, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
		return nil, err
	}
	p := filepath.ToSlash(abs)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	u := url.URL{Scheme: "file", Path: p, RawQuery: "_pragma=busy_timeout(500)&_pragma=synchronous(NORMAL)&_pragma=mmap_size(0)&_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_txlock=immediate"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(4)
	var current int
	err = retryBusy(ctx, func() error { return db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current) })
	if err == nil && current != 3 {
		err = retryBusy(ctx, func() error {
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				return err
			}
			defer tx.Rollback()
			if err = tx.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current); err != nil {
				return err
			}
			migrations := []string{schema, graphSchema, editorialSchema}
			if current < 0 || current > len(migrations) {
				return fmt.Errorf("unsupported schema version %d", current)
			}
			for _, migration := range migrations[current:] {
				if _, err = tx.ExecContext(ctx, migration); err != nil {
					return err
				}
			}
			return tx.Commit()
		})
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db}, nil
}

// modernc skips the immediate begin mode for TxOptions.ReadOnly. Reserve the
// writer at transaction start and retry contention only before any mutation.
func retryBusy(ctx context.Context, fn func() error) error {
	for attempt := 0; ; attempt++ {
		err := fn()
		var se *sqlite.Error
		if !errors.As(err, &se) || se.Code()&255 != 5 || attempt == 4 {
			return err
		}
		delay := time.Duration(5<<attempt) * time.Millisecond
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay + time.Duration(rand.Int64N(int64(delay)))):
		}
	}
}
func (s *Store) beginWrite(ctx context.Context) (tx *sql.Tx, err error) {
	err = retryBusy(ctx, func() error { var e error; tx, e = s.DB.BeginTx(ctx, nil); return e })
	return
}

type Card struct {
	Status          string `json:"status"`
	UpdatedAt       string `json:"updated_at,omitempty"`
	VerifiedVersion int    `json:"verified_version"`
	LastVerifiedAt  string `json:"last_verified_at,omitempty"`
	Evidence        string `json:"evidence,omitempty"`
	NeedsReview     bool   `json:"needs_review"`
	ID              string `json:"id"`
	Topic           string `json:"topic"`
	Project         string `json:"project"`
	Title           string `json:"title"`
	Triggers        string `json:"triggers"`
	Procedure       string `json:"procedure"`
	Version         int    `json:"version"`
}

func (c *Card) updateReviewState() {
	c.NeedsReview = c.Status == "published" && c.VerifiedVersion < c.Version
}

type SaveInput struct {
	Status          string `json:"status,omitempty"`
	Origin          string `json:"origin,omitempty"`
	OperationID     string `json:"operation_id,omitempty"`
	ID              string `json:"id"`
	Topic           string `json:"topic"`
	Project         string `json:"project"`
	Title           string `json:"title"`
	Triggers        string `json:"triggers"`
	Procedure       string `json:"procedure"`
	ExpectedVersion int    `json:"expected_version"`
}

func (s *Store) Save(ctx context.Context, in SaveInput) (Card, error) {
	c := Card{ID: strings.TrimSpace(in.ID), Topic: strings.TrimSpace(in.Topic), Project: strings.TrimSpace(in.Project), Title: strings.TrimSpace(in.Title), Triggers: strings.TrimSpace(in.Triggers), Procedure: strings.TrimSpace(in.Procedure), Version: in.ExpectedVersion + 1, Status: in.Status}
	switch in.Origin {
	case "", "approved":
	case "inferred":
		if c.Status == "published" {
			return Card{}, errors.New("inferred learning must start as draft")
		}
		c.Status = "draft"
	case "local_correction":
		if c.Project == "" {
			return Card{}, errors.New("local correction requires project")
		}
		if in.ExpectedVersion == 0 {
			if c.Status == "published" {
				return Card{}, errors.New("local correction must start as draft")
			}
			if c.Status == "" {
				c.Status = "draft"
			}
		}
	default:
		return Card{}, errors.New("unknown origin")
	}
	if c.Status != "" && c.Status != "draft" && c.Status != "published" {
		return Card{}, errors.New("unknown status")
	}
	if c.ID == "" || c.Topic == "" || c.Title == "" || c.Procedure == "" || in.ExpectedVersion < 0 {
		return Card{}, errors.New("id, topic, title and procedure are required; expected_version must be nonnegative")
	}
	tx, err := s.beginWrite(ctx)
	if err != nil {
		return Card{}, err
	}
	defer tx.Rollback()

	if in.OperationID != "" {
		var previous string
		err = tx.QueryRowContext(ctx, "SELECT snapshot FROM revisions WHERE operation_id=?", in.OperationID).Scan(&previous)
		switch {
		case err == nil:
			var old Card
			if err = json.Unmarshal([]byte(previous), &old); err != nil {
				return Card{}, err
			}
			if old.Status == "" {
				old.Status = "published"
			}
			old.updateReviewState()
			if old.ID == c.ID && old.Project == c.Project && old.Topic == c.Topic && old.Title == c.Title && old.Procedure == c.Procedure && old.Triggers == c.Triggers && old.Version == c.Version && (c.Status == "" || old.Status == c.Status) {
				return old, nil
			}

			return Card{}, errors.New("operation_id was used with a different payload")
		case !errors.Is(err, sql.ErrNoRows):
			return Card{}, err
		}
	}
	c.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if in.ExpectedVersion == 0 {
		if c.Status == "" {
			c.Status = "published"
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO cards(id,topic,project,title,triggers,procedure,version,status,updated_at) VALUES (?,?,?,?,?,?,?,?,?)", c.ID, c.Topic, c.Project, c.Title, c.Triggers, c.Procedure, c.Version, c.Status, c.UpdatedAt)
	} else {
		var prior string
		if err := tx.QueryRowContext(ctx, "SELECT status,verified_version,last_verified_at,evidence FROM cards WHERE id=?", c.ID).Scan(&prior, &c.VerifiedVersion, &c.LastVerifiedAt, &c.Evidence); err != nil {
			return Card{}, err
		}
		if c.Status == "" {
			c.Status = prior
		}
		var result sql.Result
		result, err = tx.ExecContext(ctx, "UPDATE cards SET title=?,triggers=?,procedure=?,version=?,status=?,updated_at=? WHERE id=? AND version=? AND project=? AND topic=?", c.Title, c.Triggers, c.Procedure, c.Version, c.Status, c.UpdatedAt, c.ID, in.ExpectedVersion, c.Project, c.Topic)
		if err == nil {
			var n int64
			n, err = result.RowsAffected()
			if err == nil && n != 1 {
				err = errors.New("stale version or card identity mismatch")
			}
		}
	}
	if err != nil {
		return Card{}, err
	}
	c.updateReviewState()
	snapshot, err := json.Marshal(c)
	if err != nil {
		return Card{}, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO revisions(card_id,version,snapshot,operation_id) VALUES (?,?,?,nullif(?,''))", c.ID, c.Version, string(snapshot), in.OperationID)
	if err != nil {
		return Card{}, err
	}
	return c, tx.Commit()
}

type GetInput struct {
	ID      string `json:"id"`
	Version int    `json:"version,omitempty"`
}

func (s *Store) Get(ctx context.Context, in GetInput) (Card, error) {
	if in.Version < 0 {
		return Card{}, errors.New("invalid version")
	}
	if in.Version == 0 {
		return currentCard(ctx, s.DB, in.ID)
	}
	var body string
	err := s.DB.QueryRowContext(ctx, "SELECT snapshot FROM revisions WHERE card_id=? AND version=?", in.ID, in.Version).Scan(&body)
	var c Card
	if err != nil {
		return c, err
	}
	if err = json.Unmarshal([]byte(body), &c); err != nil {
		return c, err
	}
	if c.Status == "" {
		c.Status = "published"
	}
	err = s.DB.QueryRowContext(ctx, "SELECT verified_at,evidence FROM verifications WHERE card_id=? AND version=? ORDER BY rowid DESC LIMIT 1", in.ID, in.Version).Scan(&c.LastVerifiedAt, &c.Evidence)
	if err == nil {
		c.VerifiedVersion = in.Version
	} else if !errors.Is(err, sql.ErrNoRows) {
		return c, err
	}
	c.updateReviewState()
	return c, nil
}

type queryRow interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func currentCard(ctx context.Context, q queryRow, id string) (Card, error) {
	var c Card
	err := q.QueryRowContext(ctx, "SELECT id,topic,project,title,triggers,procedure,version,status,updated_at,last_verified_at,verified_version,evidence FROM cards WHERE id=?", id).Scan(&c.ID, &c.Topic, &c.Project, &c.Title, &c.Triggers, &c.Procedure, &c.Version, &c.Status, &c.UpdatedAt, &c.LastVerifiedAt, &c.VerifiedVersion, &c.Evidence)
	c.updateReviewState()
	return c, err
}

type VerifyInput struct {
	ID       string `json:"id"`
	Version  int    `json:"version"`
	Evidence string `json:"evidence"`
}

func (s *Store) Verify(ctx context.Context, in VerifyInput) (Card, error) {
	evidence := strings.TrimSpace(in.Evidence)
	if in.Version <= 0 || evidence == "" {
		return Card{}, errors.New("specific version and evidence required")
	}
	tx, err := s.beginWrite(ctx)
	if err != nil {
		return Card{}, err
	}
	defer tx.Rollback()
	c, err := currentCard(ctx, tx, in.ID)
	if err != nil {
		return c, err
	}
	if in.Version != c.Version {
		return c, errors.New("version changed before verification")
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = tx.ExecContext(ctx, "INSERT INTO verifications VALUES(?,?,?,?)", in.ID, in.Version, stamp, evidence)
	if err != nil {
		return c, err
	}
	_, err = tx.ExecContext(ctx, "UPDATE cards SET last_verified_at=?,verified_version=?,evidence=? WHERE id=?", stamp, in.Version, evidence, in.ID)
	if err != nil {
		return c, err
	}
	c.VerifiedVersion, c.LastVerifiedAt, c.Evidence, c.NeedsReview = in.Version, stamp, evidence, false
	return c, tx.Commit()
}
