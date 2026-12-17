package cards

import (
	"strings"
	"testing"
)

func TestDecisionEvidence(t *testing.T) {
	cases := []struct {
		name, intent string
		ranked       []decisionCandidate
		want         string
		wantIdx      int
	}{
		{"no lexical support", "factura", nil, "no_match", -1},
		{"body-only leader promotes strong runner-up with activation", "paquetes perdidos", []decisionCandidate{{8, "red local"}, {7, "paquetes"}}, "resolved", 1},
		{"body-only leader abstains when runner-up is too weak", "paquetes perdidos", []decisionCandidate{{8, "red local"}, {3, "paquetes"}}, "no_match", -1},
		{"body-only leader with competing third option returns candidates", "paquetes perdidos", []decisionCandidate{{8, "red local"}, {7, "paquetes"}, {6, "perdidos"}}, "candidates", -1},
		{"single body-only hit still abstains (Cloudflare regression)", "dns certificado ssl cloudflare", []decisionCandidate{{9, "configurar bienvenida primer dia"}}, "no_match", -1},
		{"generic activation excluded", "cómo configurar dns", []decisionCandidate{{2, "Cómo configurar"}}, "no_match", -1},
		{"generic rival excluded", "respaldo definir", []decisionCandidate{{9, "respaldo"}, {6, "definir"}}, "resolved", 0},
		{"below floor", "factura", []decisionCandidate{{minScore / 2, "factura"}}, "no_match", -1},
		{"near tie with specific trigger", "conexión remota", []decisionCandidate{{8, "conexion remota"}, {7.99, "conexión"}}, "resolved", 0},
		{"different intent clauses", "compilar paquete firmar manifiesto", []decisionCandidate{{9, "compilar paquete"}, {3, "firmar manifiesto"}}, "candidates", -1},
		{"same evidence near tie", "protocolo anterior", []decisionCandidate{{5, "protocolo anterior"}, {4.8, "protocolo anterior"}}, "candidates", -1},
		{"unaccented query and accented card", "configuracion regional", []decisionCandidate{{6, "Configuración regional"}, {5.99, "Regional"}}, "resolved", 0},
		{"decomposed accent inside activation", "configuracion regional", []decisionCandidate{{6, "Configuracio\u0301n regional"}, {5.99, "Regional"}}, "resolved", 0},
		{"isolated low-score hit in long request", "configurar respaldo incremental del banco durante la madrugada", []decisionCandidate{{10, "configurar respaldo incremental banco"}, {0.2, "madrugada"}}, "resolved", 0},
		{"technical tokens stay distinct", "--json v1.2", []decisionCandidate{{5, "--json v1.2"}, {4.99, "json v1.3"}}, "resolved", 0},
		{"third option covers independent intent", "crear copia verificar firma", []decisionCandidate{{9, "crear copia"}, {7, "crear"}, {5, "verificar firma"}}, "candidates", -1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, idx := selectDecision(strings.Fields(tc.intent), tc.ranked)
			if got != tc.want || idx != tc.wantIdx {
				t.Fatalf("got (%s, %d) want (%s, %d)", got, idx, tc.want, tc.wantIdx)
			}
			if status := decideResolution(strings.Fields(tc.intent), tc.ranked); status != tc.want {
				t.Fatalf("decideResolution got %s want %s", status, tc.want)
			}
		})
	}
}
