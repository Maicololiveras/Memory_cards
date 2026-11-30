package cards

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
)

type edge struct {
	ID       string
	Relation string
	Status   string
	Project  string
}
type vertex struct {
	card  Card
	edges []edge
}
type subgraph map[string]vertex

// UNION deduplicates (ID,depth) on diamonds. Frontier IDs live in edges;
// their bodies are never selected solely because of an edge at maxDepth.
// Related targets contribute scope metadata but never extend reachability.
const reachableSQL = `
WITH RECURSIVE walk(id,depth) AS (
 VALUES(?,0)
 UNION
 SELECT l.target,w.depth+1 FROM walk w
 JOIN card_links l ON l.source=w.id AND l.relation IN ('requires','extends')
 JOIN cards t ON t.id=l.target
 WHERE w.depth<? AND t.status='published' AND t.project IN ('',?)
), reached AS MATERIALIZED (SELECT DISTINCT id FROM walk),
edges AS (
 SELECT l.source owner,l.target id,l.relation FROM reached r JOIN card_links l ON l.source=r.id
 UNION ALL
 SELECT l.target,l.source,l.relation FROM reached r JOIN card_links l ON l.target=r.id WHERE l.relation='related'
), adjacency AS (
 SELECT e.owner,json_group_array(json_object('ID',e.id,'Relation',e.relation,'Project',t.project,'Status',t.status)
 ORDER BY e.relation DESC,e.id) links
 FROM edges e JOIN cards t ON t.id=e.id GROUP BY e.owner
)
SELECT c.id,c.topic,c.project,c.title,c.triggers,c.procedure,c.version,c.status,c.updated_at,c.last_verified_at,c.verified_version,c.evidence,coalesce(a.links,'[]')
FROM reached r JOIN cards c ON c.id=r.id LEFT JOIN adjacency a ON a.owner=r.id`

func loadSubgraph(ctx context.Context, tx *sql.Tx, project, root string) (subgraph, error) {
	rows, err := tx.QueryContext(ctx, reachableSQL, root, maxDepth, project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	g := subgraph{}
	for rows.Next() {
		var v vertex
		c := &v.card
		var links []byte
		if err := rows.Scan(&c.ID, &c.Topic, &c.Project, &c.Title, &c.Triggers, &c.Procedure, &c.Version, &c.Status, &c.UpdatedAt, &c.LastVerifiedAt, &c.VerifiedVersion, &c.Evidence, &links); err != nil {
			return nil, err
		}
		c.updateReviewState()
		if err := json.Unmarshal(links, &v.edges); err != nil {
			return nil, err
		}
		g[c.ID] = v
	}
	return g, rows.Err()
}
func visible(status, scope, project string) bool {
	return status == "published" && (scope == "" || scope == project)
}

// Admit bodies in breadth-first order so that every included dependency has
// an admitted parent. The budget covers serialized card bodies only.
func admitSubgraph(out Resolution, g subgraph, project string, remaining int) (Resolution, error) {
	root := out.Card.ID
	type step struct {
		id    string
		depth int
	}
	queue := []step{{root, 0}}
	seen := map[string]bool{root: true}
	related := map[string]bool{}
	for i := 0; i < len(queue); i++ {
		cur := queue[i]
		for _, e := range g[cur.id].edges {
			accessible := visible(e.Status, e.Project, project)
			if e.Relation == "related" {
				if accessible {
					related[e.ID] = true
				}
				continue
			}
			if seen[e.ID] {
				continue
			}
			seen[e.ID] = true
			if cur.depth < maxDepth && accessible {
				v, ok := g[e.ID]
				if !ok {
					return out, errors.New("missing reachable card")
				}
				b, err := json.Marshal(v.card)
				if err != nil {
					return out, err
				}
				if len(b) <= remaining {
					remaining -= len(b)
					out.Dependencies = append(out.Dependencies, v.card)
					queue = append(queue, step{e.ID, cur.depth + 1})
					continue
				}
			}
			out.Missing = append(out.Missing, e.ID)
			out.Status = "incomplete"
		}
	}
	for id := range related {
		out.Related = append(out.Related, id)
	}
	sort.Strings(out.Missing)
	sort.Strings(out.Related)
	return out, nil
}
