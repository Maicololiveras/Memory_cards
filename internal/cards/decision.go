package cards

import (
	"strings"
	"unicode"
)

// Candidates arrive in descending BM25 relevance. Activation text combines
// the selected variant with applicable matches for the same topic.
type decisionCandidate struct {
	score      float64
	activation string
}

var accents = strings.NewReplacer("á", "a", "é", "e", "í", "i", "ó", "o", "ú", "u", "ü", "u", "ñ", "n")

// Spanish NFC letters and their decomposed forms must produce the same
// token boundaries as unicode61 remove_diacritics=2.
func foldSpanish(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Mn, r) {
			return -1
		}
		return r
	}, accents.Replace(strings.ToLower(text)))
}

func coverage(intent []string, text string) map[string]bool {
	vocabulary := map[string]bool{}
	for _, w := range words.FindAllString(foldSpanish(text), -1) {
		vocabulary[w] = true
	}
	matched := map[string]bool{}
	for _, w := range intent {
		w = foldSpanish(w)
		if !stop[w] && vocabulary[w] {
			matched[w] = true
		}
	}
	return matched
}

func addsEvidence(a, b map[string]bool) bool {
	for w := range a {
		if !b[w] {
			return true
		}
	}
	return false
}

// A runner-up activating a different part of the request is a competing
// intent. A near tie with identical activation evidence remains ambiguous.
// A strict superset of matched terms can disambiguate even a near tie.
// If ranked[0] lacks activation evidence (body-only match) while ranked[1]
// carries explicit activation evidence at >= 55% of ranked[0].score, ranked[1]
// is conditionally promoted; single body-only hits still abstain as no_match.
func selectDecision(intent []string, ranked []decisionCandidate) (string, int) {
	if len(ranked) == 0 || ranked[0].score < minScore {
		return "no_match", -1
	}
	winnerIdx := 0
	leader := ranked[0]
	first := coverage(intent, leader.activation)
	if len(first) == 0 {
		if len(ranked) > 1 && ranked[1].score >= minScore && ranked[1].score >= 0.55*leader.score {
			second := coverage(intent, ranked[1].activation)
			if len(second) > 0 {
				winnerIdx = 1
				leader = ranked[1]
				first = second
			}
		}
		if len(first) == 0 {
			return "no_match", -1
		}
	}
	for _, runner := range ranked[winnerIdx+1:] {
		if runner.score < minScore {
			continue
		}
		other := coverage(intent, runner.activation)
		// One incidental activation in a distant result is too little
		// evidence to introduce another intent.
		if len(other) == 1 && runner.score < 0.20*leader.score {
			continue
		}
		if addsEvidence(other, first) {
			return "candidates", -1
		}
		if !addsEvidence(first, other) && (leader.score-runner.score)/leader.score < 0.20 {
			return "candidates", -1
		}
	}
	return "resolved", winnerIdx
}

func decideResolution(intent []string, ranked []decisionCandidate) string {
	status, _ := selectDecision(intent, ranked)
	return status
}
