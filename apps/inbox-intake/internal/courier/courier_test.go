package courier

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func hmacHex(body, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(body))
	return hex.EncodeToString(mac.Sum(nil))
}

func strPtr(s string) *string { return &s }

type fakeCipher struct{ plain map[string]string }

func (f fakeCipher) Decrypt(stored string) (string, error) {
	if v, ok := f.plain[stored]; ok {
		return v, nil
	}
	return "", errors.New("decrypt failed")
}

func TestVerifyHMACVectors(t *testing.T) {
	body := []byte(`{"consignment_id":"C1","status":"delivered"}`)
	sig := hmacHex(string(body), "s3cret")
	if !VerifyHMACSHA256Hex(body, sig, "s3cret") {
		t.Fatal("valid HMAC rejected")
	}
	if !VerifyHMACSHA256Hex(body, strings.ToUpper(sig), "s3cret") {
		t.Fatal("uppercase hex HMAC rejected (Node regex allows A-F)")
	}
	for name, bad := range map[string]string{
		"empty":    "",
		"short":    sig[:63],
		"long":     sig + "0",
		"non-hex":  strings.Repeat("z", 64),
		"wrong":    hmacHex(string(body), "other"),
		"prefixed": "sha256=" + sig,
	} {
		if VerifyHMACSHA256Hex(body, bad, "s3cret") {
			t.Errorf("%s signature accepted", name)
		}
	}
	if VerifyHMACSHA256Hex(body, sig, "") {
		t.Error("empty secret verified")
	}
	if VerifyHMACSHA256Hex([]byte(`{"consignment_id":"C1"}`), sig, "s3cret") {
		t.Error("HMAC over different bytes verified")
	}
}

func TestVerifyVerbatim(t *testing.T) {
	if !VerifyVerbatim("abc", "abc") {
		t.Fatal("equal secrets rejected")
	}
	for _, pair := range [][2]string{{"", "abc"}, {"abc", ""}, {"ab", "abc"}, {"abd", "abc"}, {"", ""}} {
		if VerifyVerbatim(pair[0], pair[1]) {
			t.Errorf("VerifyVerbatim(%q,%q) = true", pair[0], pair[1])
		}
	}
}

func TestAuthenticateSteadfast(t *testing.T) {
	body := []byte(`{"consignment_id":"C1","notification_type":"delivery_status","status":"delivered"}`)
	cipher := fakeCipher{plain: map[string]string{"enc-a": "set-a-secret", "enc-b": "set-b-secret"}}
	secrets := Secrets{
		LegacyWebhookSecret: strPtr("legacy-secret"),
		Sets: []SetSecret{
			{ID: "set-a", WebhookSecretEnc: strPtr("enc-a")},
			{ID: "set-b", WebhookSecretEnc: strPtr("enc-b")},
			{ID: "set-broken", WebhookSecretEnc: strPtr("enc-broken")},
			{ID: "set-none"},
		},
		PreferredSetID: strPtr("set-b"),
	}
	// Preferred set, other set, and legacy all verify; matched set
	// id is reported (nil for legacy).
	for secret, wantSet := range map[string]string{
		"set-b-secret": "set-b", "set-a-secret": "set-a", "legacy-secret": "",
	} {
		d := Authenticate(Steadfast, body, Headers{SteadfastSignature: hmacHex(string(body), secret)}, "", secrets, cipher, "")
		if d.Result != Matched {
			t.Errorf("secret %q: result %s, want MATCHED", secret, d.Result)
		}
		got := ""
		if d.CredentialSetID != nil {
			got = *d.CredentialSetID
		}
		if got != wantSet {
			t.Errorf("secret %q: credentialSetId %q, want %q", secret, got, wantSet)
		}
	}
	// Wrong / missing signature with secrets configured: MISMATCH,
	// never UNCONFIGURED (Bearer is not even an input here).
	for _, sig := range []string{"", hmacHex(string(body), "nope")} {
		d := Authenticate(Steadfast, body, Headers{SteadfastSignature: sig}, "", secrets, cipher, "")
		if d.Result != Mismatch {
			t.Errorf("sig %q: result %s, want MISMATCH", sig, d.Result)
		}
	}
	// Nothing configured anywhere: UNCONFIGURED, fail closed.
	d := Authenticate(Steadfast, body, Headers{}, "", Secrets{}, cipher, "")
	if d.Result != Unconfigured || d.Result.Passed() || !strings.Contains(d.Detail, "fail closed") {
		t.Errorf("unconfigured = %+v", d)
	}
	// A set secret that cannot decrypt still counts as configured:
	// MISMATCH, not accept-all.
	broken := Secrets{Sets: []SetSecret{{ID: "x", WebhookSecretEnc: strPtr("enc-broken")}}}
	d = Authenticate(Steadfast, body, Headers{SteadfastSignature: hmacHex(string(body), "whatever")}, "", broken, cipher, "")
	if d.Result != Mismatch {
		t.Errorf("undecryptable-only = %s, want MISMATCH", d.Result)
	}
	// Legacy secret with surrounding whitespace is trimmed (Node).
	ws := Secrets{LegacyWebhookSecret: strPtr("  legacy-secret  ")}
	d = Authenticate(Steadfast, body, Headers{SteadfastSignature: hmacHex(string(body), "legacy-secret")}, "", ws, cipher, "")
	if d.Result != Matched {
		t.Errorf("whitespace legacy = %s, want MATCHED", d.Result)
	}
}

func TestAuthenticatePathao(t *testing.T) {
	body := []byte(`{"event":"order.delivered","consignment_id":"P1"}`)
	secrets := Secrets{LegacyWebhookSecret: strPtr("pathao-secret")}
	d := Authenticate(Pathao, body, Headers{PathaoSignature: "pathao-secret"}, "", secrets, nil, "")
	if d.Result != Matched || d.EchoName != "X-Pathao-Merchant-Webhook-Integration-Secret" || d.EchoValue != PathaoIntegrationConstant {
		t.Errorf("matched = %+v", d)
	}
	// Custom integration secret wins for the echo.
	custom := Secrets{LegacyWebhookSecret: strPtr("pathao-secret"), PathaoIntegrationSecret: strPtr(" custom-echo ")}
	d = Authenticate(Pathao, body, Headers{PathaoSignature: "pathao-secret"}, "", custom, nil, "")
	if d.EchoValue != "custom-echo" {
		t.Errorf("custom echo = %q", d.EchoValue)
	}
	// Wrong, missing, and the public constant as proof: MISMATCH,
	// and NO echo header leaks on failure.
	for _, sig := range []string{"wrong", "", PathaoIntegrationConstant} {
		d = Authenticate(Pathao, body, Headers{PathaoSignature: sig}, "", secrets, nil, "")
		if d.Result != Mismatch || d.EchoName != "" {
			t.Errorf("sig %q = %+v, want MISMATCH without echo", sig, d)
		}
	}
	// Unconfigured: fail closed, NO echo.
	d = Authenticate(Pathao, body, Headers{}, "", Secrets{}, nil, "")
	if d.Result != Unconfigured || d.Result.Passed() || d.EchoName != "" || d.EchoValue != "" {
		t.Errorf("unconfigured = %+v", d)
	}
}

func TestAuthenticateCarrybee(t *testing.T) {
	body := []byte(`{"event":"order.delivered","consignment_id":"CB1"}`)
	secrets := Secrets{LegacyWebhookSecret: strPtr("cb-secret")}
	for name, h := range map[string]Headers{
		"signature only":   {CarrybeeSignature: "cb-secret"},
		"integration only": {CarrybeeIntegration: "cb-secret"},
		"both":             {CarrybeeSignature: "cb-secret", CarrybeeIntegration: "cb-secret"},
	} {
		d := Authenticate(Carrybee, body, h, "", secrets, nil, "")
		if d.Result != Matched || d.EchoName != "X-CB-Webhook-Integration-Header" || d.EchoValue != "cb-secret" {
			t.Errorf("%s = %+v", name, d)
		}
	}
	// Both arriving with one wrong: MISMATCH, no echo (the echo IS
	// the secret — HIGH-severity invariant).
	for name, h := range map[string]Headers{
		"half-wrong a": {CarrybeeSignature: "cb-secret", CarrybeeIntegration: "wrong"},
		"half-wrong b": {CarrybeeSignature: "wrong", CarrybeeIntegration: "cb-secret"},
		"wrong":        {CarrybeeSignature: "wrong"},
	} {
		d := Authenticate(Carrybee, body, h, "", secrets, nil, "")
		if d.Result != Mismatch || d.EchoName != "" || d.EchoValue != "" {
			t.Errorf("%s = %+v, want MISMATCH without echo", name, d)
		}
	}
	d := Authenticate(Carrybee, body, Headers{}, "", secrets, nil, "")
	if d.Result != Missing || d.EchoName != "" {
		t.Errorf("missing = %+v", d)
	}
	d = Authenticate(Carrybee, body, Headers{}, "", Secrets{}, nil, "")
	if d.Result != Unconfigured || d.Result.Passed() || d.EchoName != "" || d.EchoValue != "" {
		t.Errorf("unconfigured = %+v", d)
	}
}

func TestAuthenticateRedX(t *testing.T) {
	body := []byte(`{"tracking_number":"R1","status":"delivered"}`)
	secrets := Secrets{LegacyWebhookSecret: strPtr("redx-secret")}
	d := Authenticate(RedX, body, Headers{RedXSignature: hmacHex(string(body), "redx-secret")}, "", secrets, nil, "")
	if d.Result != Matched {
		t.Errorf("hmac = %s", d.Result)
	}
	d = Authenticate(RedX, body, Headers{}, "redx-secret", secrets, nil, "")
	if d.Result != Matched {
		t.Errorf("token = %s", d.Result)
	}
	// Present-but-wrong HMAC never falls back to a correct token.
	d = Authenticate(RedX, body, Headers{RedXSignature: hmacHex(string(body), "nope")}, "redx-secret", secrets, nil, "")
	if d.Result != Mismatch {
		t.Errorf("wrong hmac + right token = %s, want MISMATCH", d.Result)
	}
	d = Authenticate(RedX, body, Headers{}, "wrong", secrets, nil, "")
	if d.Result != Mismatch {
		t.Errorf("wrong token = %s", d.Result)
	}
	d = Authenticate(RedX, body, Headers{}, "", secrets, nil, "")
	if d.Result != Missing {
		t.Errorf("neither = %s, want MISSING", d.Result)
	}
	// Env fallback only when no stored secret; stored wins.
	d = Authenticate(RedX, body, Headers{}, "env-secret", Secrets{}, nil, "env-secret")
	if d.Result != Matched {
		t.Errorf("env fallback = %s", d.Result)
	}
	d = Authenticate(RedX, body, Headers{}, "env-secret", secrets, nil, "env-secret")
	if d.Result != Mismatch {
		t.Errorf("stored must win over env = %s", d.Result)
	}
	d = Authenticate(RedX, body, Headers{}, "", Secrets{}, nil, "")
	if d.Result != Unconfigured || d.Result.Passed() {
		t.Errorf("unconfigured = %s", d.Result)
	}
}

func TestParseMeta(t *testing.T) {
	cases := []struct {
		name Name
		body string
		want Meta
	}{
		{Steadfast, `{"notification_type":"delivery_status","status":"delivered","consignment_id":12345,"invoice":" INV-1 "}`,
			Meta{NotificationType: "delivery_status", ConsignmentID: "12345", Invoice: "INV-1"}},
		{Steadfast, `{"status":"pending","consignment_id":"C2"}`,
			Meta{NotificationType: "pending", ConsignmentID: "C2"}},
		{Pathao, `{"event":"order.paid","consignment_id":"P1","invoice_id":"INV-2"}`,
			Meta{NotificationType: "order.paid", ConsignmentID: "P1", Invoice: "INV-2"}},
		{RedX, `{"status":"paid","tracking_number":"R1","invoice_number":"INV-3"}`,
			Meta{ConsignmentID: "R1", Invoice: "INV-3"}},
		{Carrybee, `{"event":"order.paid","consignment_id":"CB1","invoice_number":"INV-4"}`,
			Meta{NotificationType: "order.paid", ConsignmentID: "CB1", Invoice: "INV-4"}},
		{Carrybee, `{"event":"order.paid","consignment_id":"CB1","invoice_id":"INV-5","invoice_number":"INV-6"}`,
			Meta{NotificationType: "order.paid", ConsignmentID: "CB1", Invoice: "INV-5"}},
		{Steadfast, `{"consignment_id":{"nested":true}}`, Meta{}},
	}
	for _, tc := range cases {
		got, err := ParseMeta(tc.name, []byte(tc.body))
		if err != nil || got != tc.want {
			t.Errorf("%s %s = %+v, %v; want %+v", tc.name, tc.body, got, err, tc.want)
		}
	}
	for _, bad := range []string{"", "not json", `[1,2]`, `null`, `"str"`, `{"a":1} trailing`, "{bad}"} {
		if _, err := ParseMeta(Steadfast, []byte(bad)); err == nil {
			t.Errorf("ParseMeta(%q) succeeded, want error", bad)
		}
		if m := BestEffortMeta(Steadfast, []byte(bad)); m != (Meta{}) {
			t.Errorf("BestEffortMeta(%q) = %+v, want empty", bad, m)
		}
	}
}

// TestCourierCorpus pins meta extraction against the synthetic
// corpus in testdata/courier.
func TestCourierCorpus(t *testing.T) {
	want := map[string]struct {
		name Name
		meta Meta
	}{
		"steadfast-delivered.json": {Steadfast, Meta{NotificationType: "delivery_status", ConsignmentID: "SF1001", Invoice: "INV-1001"}},
		"pathao-paid.json":         {Pathao, Meta{NotificationType: "order.paid", ConsignmentID: "PA2001", Invoice: "INV-2001"}},
		"redx-paid.json":           {RedX, Meta{ConsignmentID: "RX3001", Invoice: "INV-3001"}},
		"carrybee-delivered.json":  {Carrybee, Meta{NotificationType: "order.delivered", ConsignmentID: "CB4001", Invoice: "INV-4001"}},
	}
	for file, tc := range want {
		raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "courier", file))
		if err != nil {
			t.Fatal(err)
		}
		got, err := ParseMeta(tc.name, raw)
		if err != nil || got != tc.meta {
			t.Errorf("%s = %+v, %v; want %+v", file, got, err, tc.meta)
		}
	}
}

func TestAllowlistAndStatus(t *testing.T) {
	if (Allowlist{}).Allows("t1") {
		t.Error("empty allowlist allows")
	}
	if !(Allowlist{All: true}).Allows("anyone") {
		t.Error("* allowlist refuses")
	}
	if !(Allowlist{IDs: map[string]bool{"t1": true}}).Allows("t1") {
		t.Error("listed tenant refused")
	}
	if Steadfast.SuccessStatus() != 200 || RedX.SuccessStatus() != 200 ||
		Pathao.SuccessStatus() != 202 || Carrybee.SuccessStatus() != 202 {
		t.Error("success status split wrong")
	}
}
