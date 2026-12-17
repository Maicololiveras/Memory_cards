package cards

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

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
	Dependencies []Card   `json:"dependencies,omitempty"`
	Related      []string `json:"related,omitempty"`
	Missing      []string `json:"missing,omitempty"`

	Status     string  `json:"status"`
	Candidates []Match `json:"candidates,omitempty"`
	Card       *Card   `json:"card,omitempty"`
}

// Keep dotted identifiers and long options intact on both sides of FTS MATCH.
var words = regexp.MustCompile(`(--)?[\pL\pN_]+([.-][\pL\pN_]+)*`)
var stop = func() map[string]bool {
	result := map[string]bool{}
	for _, word := range strings.Fields("el la los las de del en y o un una para por con al es se me que como cuando no esta the a of in to and hacer evitar definir separar poner usar tener configurar") {
		result[word] = true
	}
	return result
}()

const minScore = 0.000001
const maxDepth = 8

func (s *Store) Resolve(ctx context.Context, in ResolveInput) (Resolution, error) {
	out := Resolution{Status: "no_match"}
	if in.Budget < 0 || len(in.Intent) > 4096 {
		return out, errors.New("invalid budget or intent too long")
	}
	if in.Budget == 0 {
		in.Budget = 4000
	}
	raw := words.FindAllString(foldSpanish(in.Intent), -1)
	if len(raw) == 0 || len(raw) > 64 {
		return out, errors.New("intent requires 1 to 64 terms")
	}
	terms := []string{}
	intentTokens := []string{}
	seen := map[string]bool{}

	for _, w := range raw {
		if !stop[w] && !seen[w] {
			intentTokens = append(intentTokens, w)
			terms = append(terms, `"`+w+`"`)
			seen[w] = true
		}
	}
	if len(terms) == 0 {
		return out, nil
	}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `WITH hits AS MATERIALIZED (
 SELECT c.topic,c.title,c.triggers,bm25(cards_fts,6,8,1) score FROM cards_fts JOIN cards c ON c.rowid=cards_fts.rowid
 WHERE cards_fts MATCH ? AND c.status='published' AND c.project IN ('',?)
 ) SELECT c.id,c.title,c.version,-min(h.score),c.title || ' ' || c.triggers || ' ' || group_concat(h.title || ' ' || h.triggers,' ')
 FROM hits h JOIN cards c ON c.topic=h.topic
 WHERE c.status='published' AND (c.project=? OR (c.project='' AND NOT EXISTS(
 SELECT 1 FROM cards p WHERE p.topic=c.topic AND p.project=? AND p.project<>'' AND p.status='published')))
 GROUP BY c.id ORDER BY min(h.score),c.id LIMIT 3`, strings.Join(terms, " OR "), in.Project, in.Project, in.Project)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	ranked := []decisionCandidate{}
	for rows.Next() {
		var m Match
		var candidate decisionCandidate
		if err = rows.Scan(&m.ID, &m.Title, &m.Version, &candidate.score, &candidate.activation); err != nil {
			return out, err
		}
		if candidate.score >= minScore {
			ranked = append(ranked, candidate)
			out.Candidates = append(out.Candidates, m)
		}
	}
	if err = rows.Err(); err != nil {
		return out, err
	}
	rows.Close()
	status, winnerIdx := selectDecision(intentTokens, ranked)
	out.Status = status
	if out.Status == "no_match" {
		out.Candidates = nil
	}
	if out.Status != "resolved" {
		return out, nil
	}
	if winnerIdx > 0 {
		out.Candidates[0], out.Candidates[winnerIdx] = out.Candidates[winnerIdx], out.Candidates[0]
	}
	rootID := out.Candidates[0].ID
	var root Card
	var isolated bool
	err = tx.QueryRowContext(ctx, `SELECT id,topic,project,title,triggers,procedure,version,status,updated_at,last_verified_at,verified_version,evidence,
 NOT EXISTS(SELECT 1 FROM card_links WHERE source=c.id OR target=c.id)
 FROM cards c WHERE id=?`, rootID).Scan(&root.ID, &root.Topic, &root.Project, &root.Title, &root.Triggers, &root.Procedure, &root.Version, &root.Status, &root.UpdatedAt, &root.LastVerifiedAt, &root.VerifiedVersion, &root.Evidence, &isolated)
	if err != nil {
		return out, err
	}
	root.updateReviewState()
	body, err := json.Marshal(root)
	if err != nil {
		return out, err
	}
	remaining := in.Budget - len(body)
	if remaining < 0 {
		out.Status = "budget_exceeded"
		out.Missing = []string{rootID}
		return out, nil
	}
	out.Status = "resolved"
	out.Card = &root
	if isolated {
		return out, nil
	}
	graph, err := loadSubgraph(ctx, tx, in.Project, rootID)
	if err != nil {
		return out, err
	}
	return admitSubgraph(out, graph, in.Project, remaining)
}
