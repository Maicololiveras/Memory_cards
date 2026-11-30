package cards

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"sort"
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
var stop = strings.Fields("el la los las de del en y o un una para por con al es se me que qué como cómo no está esta the a of in to and")

const minScore = 0.000001
const minMargin = 0.55
const maxDepth = 8

func (s *Store) Resolve(ctx context.Context, in ResolveInput) (Resolution, error) {
	out := Resolution{Status: "no_match"}
	if in.Budget < 0 || len(in.Intent) > 4096 {
		return out, errors.New("invalid budget or intent too long")
	}
	if in.Budget == 0 {
		in.Budget = 4000
	}
	raw := words.FindAllString(strings.ToLower(in.Intent), -1)
	if len(raw) == 0 || len(raw) > 64 {
		return out, errors.New("intent requires 1 to 64 terms")
	}
	terms := []string{}
	seen := map[string]bool{}
	for _, w := range stop {
		seen[w] = true
	}
	for _, w := range raw {
		if !seen[w] {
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
 SELECT c.topic,bm25(cards_fts,6,8,1) score FROM cards_fts JOIN cards c ON c.rowid=cards_fts.rowid
 WHERE cards_fts MATCH ? AND c.status='published' AND c.project IN ('',?)
 ) SELECT c.id,c.title,c.version,-min(h.score)
 FROM hits h JOIN cards c ON c.topic=h.topic
 WHERE c.status='published' AND (c.project=? OR (c.project='' AND NOT EXISTS(
 SELECT 1 FROM cards p WHERE p.topic=c.topic AND p.project=? AND p.project<>'' AND p.status='published')))
 GROUP BY c.id ORDER BY min(h.score),c.id LIMIT 3`, strings.Join(terms, " OR "), in.Project, in.Project, in.Project)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	scores := []float64{}
	for rows.Next() {
		var m Match
		var score float64
		if err = rows.Scan(&m.ID, &m.Title, &m.Version, &score); err != nil {
			return out, err
		}
		if score >= minScore {
			scores = append(scores, score)
			out.Candidates = append(out.Candidates, m)
		}
	}
	if err = rows.Err(); err != nil {
		return out, err
	}
	rows.Close()
	if len(scores) == 0 {
		return out, nil
	}
	if len(scores) > 1 && (scores[0]-scores[1])/scores[0] < minMargin {
		out.Status = "candidates"
		return out, nil
	}
	root, err := currentCard(ctx, tx, out.Candidates[0].ID)
	if err != nil {
		return out, err
	}
	body, err := json.Marshal(root)
	if err != nil {
		return out, err
	}
	remaining := in.Budget - len(body)
	if remaining < 0 {
		out.Status = "budget_exceeded"
		out.Missing = []string{root.ID}
		// Report omitted dependency IDs even when the root alone exceeds budget.
		err = expand(ctx, tx, in.Project, root.ID, 0, &out)
		out.Status = "budget_exceeded"
		return out, err
	}
	out.Card = &root
	out.Status = "resolved"
	err = expand(ctx, tx, in.Project, root.ID, remaining, &out)
	return out, err
}

// Walk dependencies breadth first. Missing IDs identify omitted bodies and the depth-limit
// frontier; a shared target is charged once. Related IDs have no body cost.
func expand(ctx context.Context, tx *sql.Tx, project, root string, remaining int, out *Resolution) error {
	type step struct {
		id    string
		depth int
	}
	queue := []step{{root, 0}}
	visited := map[string]bool{root: true}
	related := map[string]bool{}
	for i := 0; i < len(queue); i++ {
		cur := queue[i]
		rows, err := tx.QueryContext(ctx, `SELECT target,relation FROM card_links WHERE source=?
 UNION ALL SELECT source,relation FROM card_links WHERE target=? AND relation='related'
 ORDER BY 2 DESC,1`, cur.id, cur.id)
		if err != nil {
			return err
		}
		var links []Link
		for rows.Next() {
			var l Link
			if err = rows.Scan(&l.Target, &l.Relation); err != nil {
				rows.Close()
				return err
			}
			links = append(links, l)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		for _, l := range links {
			if l.Relation == "related" {
				var visible int
				err = tx.QueryRowContext(ctx, "SELECT count(*) FROM cards WHERE id=? AND status='published' AND project IN ('',?)", l.Target, project).Scan(&visible)
				if err != nil {
					return err
				}
				if visible > 0 {
					related[l.Target] = true
				}
				continue
			}
			if visited[l.Target] {
				continue
			}
			visited[l.Target] = true
			if cur.depth >= maxDepth {
				out.Missing = append(out.Missing, l.Target)
				out.Status = "incomplete"
				continue
			}
			dep, err := currentCard(ctx, tx, l.Target)
			if err != nil {
				return err
			}
			body, err := json.Marshal(dep)
			if err != nil {
				return err
			}
			if dep.Status != "published" || (dep.Project != "" && dep.Project != project) {
				out.Missing = append(out.Missing, l.Target)
				out.Status = "incomplete"
				continue
			}
			if len(body) > remaining {
				out.Missing = append(out.Missing, l.Target)
				out.Status = "incomplete"
				continue
			}
			remaining -= len(body)
			out.Dependencies = append(out.Dependencies, dep)
			queue = append(queue, step{dep.ID, cur.depth + 1})
		}
	}
	for id := range related {
		out.Related = append(out.Related, id)
	}
	sort.Strings(out.Related)
	sort.Strings(out.Missing)
	return nil
}
