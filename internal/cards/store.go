package cards

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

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
	u := url.URL{Scheme: "file", Path: p, RawQuery: "_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_txlock=immediate"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err == nil {
		defer tx.Rollback()
		var v int
		err = tx.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v)
		if err == nil {
			switch v {
			case 0:
				_, err = tx.ExecContext(ctx, schema)
				if err != nil {
					break
				}
				fallthrough
			case 1:
				_, err = tx.ExecContext(ctx, graphSchema)
			case 2:
			default:
				err = fmt.Errorf("unsupported schema version %d", v)
			}
		}
		if err == nil {
			err = tx.Commit()
		}
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db}, nil
}

type Card struct {
	ID        string `json:"id"`
	Topic     string `json:"topic"`
	Project   string `json:"project"`
	Title     string `json:"title"`
	Triggers  string `json:"triggers"`
	Procedure string `json:"procedure"`
	Version   int    `json:"version"`
}
type SaveInput struct {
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
	c := Card{strings.TrimSpace(in.ID), strings.TrimSpace(in.Topic), strings.TrimSpace(in.Project), strings.TrimSpace(in.Title), strings.TrimSpace(in.Triggers), strings.TrimSpace(in.Procedure), in.ExpectedVersion + 1}
	if c.ID == "" || c.Topic == "" || c.Title == "" || c.Procedure == "" || in.ExpectedVersion < 0 {
		return Card{}, errors.New("id, topic, title and procedure are required; expected_version must be nonnegative")
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return Card{}, err
	}
	defer tx.Rollback()
	snapshot, err := json.Marshal(c)
	if err != nil {
		return Card{}, err
	}
	if in.OperationID != "" {
		var previous string
		err = tx.QueryRowContext(ctx, "SELECT snapshot FROM revisions WHERE operation_id=?", in.OperationID).Scan(&previous)
		switch {
		case err == nil && previous == string(snapshot):
			return c, nil
		case err == nil:
			return Card{}, errors.New("operation_id was used with a different payload")
		case !errors.Is(err, sql.ErrNoRows):
			return Card{}, err
		}
	}
	if in.ExpectedVersion == 0 {
		_, err = tx.ExecContext(ctx, "INSERT INTO cards(id,topic,project,title,triggers,procedure,version) VALUES (?,?,?,?,?,?,?)", c.ID, c.Topic, c.Project, c.Title, c.Triggers, c.Procedure, c.Version)
	} else {
		var result sql.Result
		result, err = tx.ExecContext(ctx, "UPDATE cards SET title=?,triggers=?,procedure=?,version=? WHERE id=? AND version=? AND project=? AND topic=?", c.Title, c.Triggers, c.Procedure, c.Version, c.ID, in.ExpectedVersion, c.Project, c.Topic)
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
	var body string
	err := s.DB.QueryRowContext(ctx, "SELECT snapshot FROM revisions WHERE card_id=? AND (?=0 OR version=?) ORDER BY version DESC LIMIT 1", in.ID, in.Version, in.Version).Scan(&body)
	var c Card
	if err == nil {
		err = json.Unmarshal([]byte(body), &c)
	}
	return c, err
}

type ResolveInput struct {
	Intent  string `json:"intent"`
	Project string `json:"project,omitempty"`
	Budget  int    `json:"budget,omitempty"`
}
type Match struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Version int    `json:"version"`
}
type Resolution struct {
	Status     string  `json:"status"`
	Candidates []Match `json:"candidates,omitempty"`
	Card       *Card   `json:"card,omitempty"`
}

var words = regexp.MustCompile(`[\pL\pN_]+`)

func (s *Store) Resolve(ctx context.Context, in ResolveInput) (Resolution, error) {
	if in.Budget < 0 || len(in.Intent) > 4096 {
		return Resolution{}, errors.New("invalid budget or intent too long")
	}
	if in.Budget == 0 {
		in.Budget = 4000
	}
	terms := words.FindAllString(strings.ToLower(in.Intent), -1)
	if len(terms) == 0 || len(terms) > 64 {
		return Resolution{}, errors.New("intent requires 1 to 64 words")
	}
	for i, t := range terms {
		terms[i] = `"` + t + `"`
	}
	// Match topic variants first; a project specialization inherits its parent's activation terms.
	rows, err := s.DB.QueryContext(ctx, `WITH hits AS MATERIALIZED (
 SELECT c.topic,bm25(cards_fts,6,8,1) score FROM cards_fts JOIN cards c ON c.rowid=cards_fts.rowid
 WHERE cards_fts MATCH ? AND (c.project='' OR c.project=?)
 ) SELECT c.id,c.title,c.version,c.topic,c.project,c.triggers,c.procedure FROM cards c
 JOIN (SELECT topic,min(score) AS score FROM hits GROUP BY topic) h ON h.topic=c.topic
 WHERE (c.project=? OR (c.project='' AND NOT EXISTS(SELECT 1 FROM cards p WHERE p.topic=c.topic AND p.project=? AND p.project<>'')))
 ORDER BY h.score,c.id LIMIT 3`, strings.Join(terms, " OR "), in.Project, in.Project, in.Project)
	if err != nil {
		return Resolution{}, err
	}
	defer rows.Close()
	out := Resolution{Status: "no_match"}
	var best Card
	for rows.Next() {
		var c Card
		if err := rows.Scan(&c.ID, &c.Title, &c.Version, &c.Topic, &c.Project, &c.Triggers, &c.Procedure); err != nil {
			return out, err
		}
		if len(out.Candidates) == 0 {
			best = c
		}
		out.Candidates = append(out.Candidates, Match{c.ID, c.Title, c.Version})
	}
	if err := rows.Err(); err != nil {
		return out, err
	}
	switch len(out.Candidates) {
	case 0:
	case 1:
		out.Status = "budget_exceeded"
		body, _ := json.Marshal(best)
		if len(body) <= in.Budget {
			out.Status = "resolved"
			out.Card = &best
		}
	default:
		out.Status = "candidates"
	}
	return out, nil
}
