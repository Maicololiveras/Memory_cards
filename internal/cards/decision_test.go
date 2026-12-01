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
	}{
		{"no lexical support", "factura", nil, "no_match"},
		{"strong body-only leader", "paquetes perdidos", []decisionCandidate{{8, "red local"}, {7, "paquetes"}}, "no_match"},
		{"generic activation excluded", "cómo configurar dns", []decisionCandidate{{2, "Cómo configurar"}}, "no_match"},
		{"generic rival excluded", "respaldo definir", []decisionCandidate{{9, "respaldo"}, {6, "definir"}}, "resolved"},
		{"below floor", "factura", []decisionCandidate{{minScore / 2, "factura"}}, "no_match"},
		{"near tie with specific trigger", "conexión remota", []decisionCandidate{{8, "conexion remota"}, {7.99, "conexión"}}, "resolved"},
		{"different intent clauses", "compilar paquete firmar manifiesto", []decisionCandidate{{9, "compilar paquete"}, {3, "firmar manifiesto"}}, "candidates"},
		{"same evidence near tie", "protocolo anterior", []decisionCandidate{{5, "protocolo anterior"}, {4.8, "protocolo anterior"}}, "candidates"},
		{"unaccented query and accented card", "configuracion regional", []decisionCandidate{{6, "Configuración regional"}, {5.99, "Regional"}}, "resolved"},
		{"decomposed accent inside activation", "configuracion regional", []decisionCandidate{{6, "Configuracio\u0301n regional"}, {5.99, "Regional"}}, "resolved"},
		{"isolated low-score hit in long request", "configurar respaldo incremental del banco durante la madrugada", []decisionCandidate{{10, "configurar respaldo incremental banco"}, {0.2, "madrugada"}}, "resolved"},
		{"technical tokens stay distinct", "--json v1.2", []decisionCandidate{{5, "--json v1.2"}, {4.99, "json v1.3"}}, "resolved"},
		{"third option covers independent intent", "crear copia verificar firma", []decisionCandidate{{9, "crear copia"}, {7, "crear"}, {5, "verificar firma"}}, "candidates"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := decideResolution(strings.Fields(tc.intent), tc.ranked); got != tc.want {
				t.Fatalf("got %s want %s", got, tc.want)
			}
		})
	}
}
