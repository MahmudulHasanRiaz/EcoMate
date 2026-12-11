// Package provider sends outbound Unified Inbox messages to Meta
// (Messenger + Instagram), WhatsApp Cloud API and TikTok Business
// Messaging — the Go equivalent of Node's providers.ts, extended
// (Boss decision, Round 2 Step 4) from text-only to media + catalog
// so attachments/catalog staff attach are actually delivered instead
// of silently dropped.
//
// Capability matrix (what each provider API can carry; anything a
// provider cannot carry is sent as the best equivalent, never
// silently dropped — see SENDS.md):
//
//	channel    text            image/video/voice(file)     catalog
//	MESSENGER  text (≤2000)    attachment by URL           generic template cards (≤10/part)
//	INSTAGRAM  text (≤1000)    attachment by URL           generic template cards (≤10/part)
//	WHATSAPP   text (≤4096)    media by link + caption     product image+caption cards*
//	TIKTOK     text (≤6000)    image via media upload†     text cards (one text part)
//
// * WhatsApp interactive product messages need a Meta catalog_id +
// retailer ids; the metadata.catalog snapshot carries neither (it is
// the tenant's own product snapshot), so catalog sends as product
// cards. † TikTok has no video/audio/file DM type: those send as a
// text part carrying the link. TikTok image needs an upload first
// (media_id), JPG/PNG ≤3MB.
//
// No provider here offers a client idempotency key for sends
// (verified against current docs, Dec 2026): a lost response after
// the provider accepted can duplicate on retry. Mitigations live in
// the sender (atomic claim, per-part progress); the residual risk is
// documented in SENDS.md, not hidden.
package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// Error is Node's ProviderError: message + HTTP status + retryable
// (network/timeout, 429, ≥500). Ambiguous marks failures where the
// provider may already have accepted the message (lost response) —
// retrying those can duplicate, which the sender logs/metrics.
type Error struct {
	Message   string
	Status    int
	Retryable bool
	Ambiguous bool
}

func (e *Error) Error() string { return e.Message }

// Client calls provider APIs. Base URLs are fields so tests run
// against fake provider servers; production defaults match Node.
type Client struct {
	HTTPClient *http.Client // default 15s timeout (Node jsonFetch parity)
	GraphBase  string       // default https://graph.facebook.com
	TikTokBase string       // default https://business-api.tiktok.com/open_api/v1.3
	FetchMedia func(ctx context.Context, rawURL string) ([]byte, string, error)
	PublicBase string // absolutizes same-origin attachment/product URLs
}

const (
	defaultGraphBase  = "https://graph.facebook.com"
	defaultTikTokBase = "https://business-api.tiktok.com/open_api/v1.3"
	defaultGraphVer   = "v23.0" // Node DEFAULT_GRAPH_VERSION
)

var graphVersionPattern = regexp.MustCompile(`^v\d+\.\d+$`)

// GraphVersion mirrors Node's graphVersion(): configured value when
// well-formed, else the default.
func GraphVersion(configured *string) string {
	if configured != nil && graphVersionPattern.MatchString(*configured) {
		return *configured
	}
	return defaultGraphVer
}

func (c *Client) httpClient() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: 15 * time.Second}
}

func (c *Client) graphBase() string {
	if c.GraphBase != "" {
		return strings.TrimRight(c.GraphBase, "/")
	}
	return defaultGraphBase
}

func (c *Client) tiktokBase() string {
	if c.TikTokBase != "" {
		return strings.TrimRight(c.TikTokBase, "/")
	}
	return defaultTikTokBase
}

// ---------------------------------------------------------------------------
// Send planning: one stored message -> ordered provider parts
// ---------------------------------------------------------------------------

// PartKind is one provider call.
type PartKind string

const (
	PartText            PartKind = "text"
	PartMedia           PartKind = "media"            // Meta attachment / WhatsApp media / TikTok image
	PartCatalogTemplate PartKind = "catalog_template" // Meta generic template
	PartProductCard     PartKind = "product_card"     // WhatsApp image+caption or text card
	PartQuickReplies    PartKind = "quick_replies"    // WhatsApp interactive buttons / TikTok QA card
)

// QuickReply is one staff chip. Title is what the customer sees and
// taps; Payload rides back on the tap (defaults to the title —
// metadata.quickReplies stores plain strings).
type QuickReply struct {
	Title   string
	Payload string
}

// PlanOptions carries quote + quick-reply transmission (Node
// buildSendParts parity).
type PlanOptions struct {
	// QuoteExternalID is the quoted message's provider id. Instagram
	// sends reply_to, WhatsApp context, TikTok
	// referenced_message_info; Messenger has no quote parameter —
	// the local snapshot renders in admin, never faked.
	QuoteExternalID string
	QuickReplies    []string
}

// Part is one provider call in a send. A message with body +
// attachment + catalog is several parts; progress is persisted per
// part so retries resume instead of duplicating delivered parts.
type Part struct {
	Kind       PartKind
	Text       string                  // text part body / media caption / quick-reply prompt
	Attachment *domain.Attachment      // media part (URL already absolutized)
	Products   []domain.CatalogProduct // catalog part (URLs absolutized where possible)
	// QuickReplies ride this part (Meta quick_replies on a text
	// part; WhatsApp interactive / TikTok QA card parts).
	QuickReplies []QuickReply
	// QuoteExternalID quotes this provider message on this part.
	QuoteExternalID string
}

// Text limits per provider (chars). Longer bodies split into
// consecutive text parts — never truncated silently.
func textLimit(channel string) int {
	switch channel {
	case domain.ChannelMessenger:
		return 2000
	case domain.ChannelInstagram:
		return 1000
	case domain.ChannelWhatsApp:
		return 4096
	case domain.ChannelTikTok:
		return 6000
	}
	return 2000
}

// NormalizeCatalog accepts metadata.catalog in either shape it
// arrives in: *domain.Catalog (Go-created) or decoded JSON map
// (Node-created / Postgres jsonb).
func NormalizeCatalog(raw any) (*domain.Catalog, error) {
	if raw == nil {
		return nil, nil
	}
	switch c := raw.(type) {
	case *domain.Catalog:
		return c, nil
	case domain.Catalog:
		return &c, nil
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	var cat domain.Catalog
	if err := json.Unmarshal(b, &cat); err != nil {
		return nil, err
	}
	if len(cat.Products) == 0 {
		return nil, nil
	}
	return &cat, nil
}

// absolutize turns a same-origin path into a public URL using the
// configured public base. Media links must end up https (providers
// fetch them server-side); product links may be http(s).
func (c *Client) absolutize(raw string, media bool) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("empty url")
	}
	if strings.HasPrefix(raw, "/") {
		if c.PublicBase == "" {
			return "", fmt.Errorf("relative url %q with no public base configured", raw)
		}
		raw = strings.TrimRight(c.PublicBase, "/") + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("invalid url %q", raw)
	}
	if media && u.Scheme != "https" {
		return "", fmt.Errorf("media url must be https: %q", raw)
	}
	if !media && u.Scheme != "https" && u.Scheme != "http" {
		return "", fmt.Errorf("invalid url scheme: %q", raw)
	}
	return raw, nil
}

// Plan splits a stored outbound message into provider parts for its
// channel. A planning error is a clear, staff-visible FAILED reason
// (non-retryable): the content cannot be delivered as-is.
func (c *Client) Plan(channel, body string, attachment *domain.Attachment, catalog *domain.Catalog) ([]Part, error) {
	return c.PlanWithOptions(channel, body, attachment, catalog, PlanOptions{})
}

// PlanWithOptions is Plan plus quote transmission and quick replies.
func (c *Client) PlanWithOptions(channel, body string, attachment *domain.Attachment, catalog *domain.Catalog, opts PlanOptions) ([]Part, error) {
	body = strings.TrimSpace(body)
	var parts []Part

	// Attachment first for Meta/TikTok (text reads as the caption
	// after the media); WhatsApp carries the body as the media
	// caption when it fits (≤1024), else as following text.
	var media *Part
	if attachment != nil && (attachment.Kind == "location" || attachment.Kind == "contact") {
		if channel == domain.ChannelWhatsApp {
			att := *attachment
			media = &Part{Kind: PartMedia, Attachment: &att}
		} else {
			// Meta/TikTok have no structured location/contact send:
			// honest text rendering, never a failed file send.
			rendered := renderStructuredAttachment(attachment)
			if body != "" {
				body += "\n"
			}
			body += rendered
			attachment = nil
		}
	}
	if attachment != nil && media == nil {
		abs, err := c.absolutize(attachment.URL, true)
		if err != nil {
			return nil, &Error{Message: "Attachment could not be sent to " + channelName(channel) + ": " + err.Error() + ". Re-attach the file or send a public https link.", Retryable: false}
		}
		att := *attachment
		att.URL = abs
		media = &Part{Kind: PartMedia, Attachment: &att}
	}

	catalogParts, err := c.planCatalog(channel, catalog)
	if err != nil {
		return nil, err
	}

	switch channel {
	case domain.ChannelWhatsApp:
		if media != nil && body != "" && utf8.RuneCountInString(body) <= 1024 && attachment.Kind != "voice" {
			media.Text = body // caption
			body = ""
		}
		if media != nil {
			parts = append(parts, *media)
		}
		parts = append(parts, textParts(channel, body)...)
		parts = append(parts, catalogParts...)
	case domain.ChannelTikTok:
		if media != nil && attachment.Kind == "image" {
			parts = append(parts, *media)
			parts = append(parts, textParts(channel, body)...)
		} else if media != nil {
			// No video/audio/file DM type on TikTok: best equivalent
			// is a text part carrying the link — never a silent drop.
			link := attachmentLabel(attachment.Kind) + ": " + media.Attachment.URL
			combined := body
			if combined != "" {
				combined += "\n"
			}
			combined += link
			parts = append(parts, textParts(channel, combined)...)
		} else {
			parts = append(parts, textParts(channel, body)...)
		}
		parts = append(parts, catalogParts...)
	default: // MESSENGER, INSTAGRAM
		if media != nil && len(catalogParts) == 0 {
			parts = append(parts, *media)
			parts = append(parts, textParts(channel, body)...)
		} else {
			parts = append(parts, textParts(channel, body)...)
			if media != nil {
				parts = append(parts, *media)
			}
		}
		parts = append(parts, catalogParts...)
	}

	parts = applyQuickReplies(channel, parts, opts.QuickReplies)
	applyQuote(channel, parts, opts.QuoteExternalID)

	if len(parts) == 0 {
		return nil, &Error{Message: "Nothing to send: the message has no text, attachment or catalog.", Retryable: false}
	}
	return parts, nil
}

func renderStructuredAttachment(a *domain.Attachment) string {
	if a.Kind == "location" {
		label := ""
		if a.Name != nil {
			label = *a.Name
		} else if a.Address != nil {
			label = *a.Address
		}
		out := "Location: " + label
		if a.Latitude != nil && a.Longitude != nil {
			out += fmt.Sprintf(" https://maps.google.com/?q=%v,%v", *a.Latitude, *a.Longitude)
		}
		return strings.TrimSpace(out)
	}
	name, phone := "", ""
	if a.Contact != nil {
		name, phone = a.Contact.Name, a.Contact.Phone
	}
	return strings.TrimSpace("Contact: " + name + " " + phone)
}

func normalizeQuickReplies(raw []string) []QuickReply {
	var out []QuickReply
	for _, r := range raw {
		title := strings.TrimSpace(r)
		if title == "" {
			continue
		}
		out = append(out, QuickReply{Title: title, Payload: title})
		if len(out) == 13 {
			break
		}
	}
	return out
}

// applyQuickReplies attaches chips per channel capability:
//   - Meta: quick_replies on the last text part (max 13).
//   - WhatsApp: interactive reply buttons (max 3; extras stay
//     visible as a numbered list). The last text part becomes the
//     interactive body when it fits 1024 chars, else a separate
//     prompt part follows so no body text is truncated away.
//   - TikTok: TEMPLATE QA_BUTTON_CARD (official shape; Node's
//     QUESTION_ANSWER_CARD is not in TikTok's docs). Max 3 buttons,
//     title <=40; a short single text part becomes the card title,
//     otherwise the card follows with a prompt title.
func applyQuickReplies(channel string, parts []Part, raw []string) []Part {
	quick := normalizeQuickReplies(raw)
	if len(quick) == 0 {
		return parts
	}
	lastText := -1
	for i, part := range parts {
		if part.Kind == PartText {
			lastText = i
		}
	}
	switch channel {
	case domain.ChannelMessenger, domain.ChannelInstagram:
		if lastText < 0 {
			parts = append(parts, Part{Kind: PartText, Text: "Please choose an option:"})
			lastText = len(parts) - 1
		}
		for i := range quick {
			quick[i].Title = truncateRunes(quick[i].Title, 20)
			quick[i].Payload = truncateRunes(quick[i].Payload, 1000)
		}
		parts[lastText].QuickReplies = quick
	case domain.ChannelWhatsApp:
		buttons := quick
		var extra []QuickReply
		if len(quick) > 3 {
			buttons, extra = quick[:3], quick[3:]
		}
		for i := range buttons {
			buttons[i].Title = truncateRunes(buttons[i].Title, 20)
			buttons[i].Payload = truncateRunes(buttons[i].Payload, 256)
		}
		extraText := ""
		for n, q := range extra {
			extraText += fmt.Sprintf("\n%d. %s", n+4, q.Title)
		}
		if lastText >= 0 && utf8.RuneCountInString(parts[lastText].Text+extraText) <= 1024 {
			parts[lastText].Kind = PartQuickReplies
			parts[lastText].Text += extraText
			parts[lastText].QuickReplies = buttons
		} else {
			if extraText != "" {
				if lastText >= 0 {
					parts[lastText].Text += extraText
				} else {
					parts = append(parts, Part{Kind: PartText, Text: strings.TrimPrefix(extraText, "\n")})
				}
			}
			parts = append(parts, Part{
				Kind: PartQuickReplies, Text: "Please choose an option:",
				QuickReplies: buttons,
			})
		}
	case domain.ChannelTikTok:
		buttons := quick
		var extra []QuickReply
		if len(quick) > 3 {
			buttons, extra = quick[:3], quick[3:]
		}
		for i := range buttons {
			buttons[i].Title = truncateRunes(buttons[i].Title, 20)
			buttons[i].Payload = truncateRunes(buttons[i].Payload, 40)
		}
		extraText := ""
		for n, q := range extra {
			extraText += fmt.Sprintf("\n%d. %s", n+4, q.Title)
		}
		textCount := 0
		for _, part := range parts {
			if part.Kind == PartText {
				textCount++
			}
		}
		if lastText >= 0 && textCount == 1 && extraText == "" &&
			utf8.RuneCountInString(parts[lastText].Text) <= 40 {
			parts[lastText].Kind = PartQuickReplies
			parts[lastText].QuickReplies = buttons
		} else {
			if extraText != "" {
				if lastText >= 0 {
					parts[lastText].Text += extraText
				} else {
					parts = append(parts, Part{Kind: PartText, Text: strings.TrimPrefix(extraText, "\n")})
				}
			}
			parts = append(parts, Part{
				Kind: PartQuickReplies, Text: "Please choose an option:",
				QuickReplies: buttons,
			})
		}
	}
	return parts
}

// applyQuote stamps the quote on the first eligible part only
// (Node stamps attachment + first text, which can double-quote;
// one provider quote per message is the honest equivalent).
// TikTok quotes are text-only per official docs: an image-only
// message sends unquoted rather than inventing visible text.
func applyQuote(channel string, parts []Part, quoteExternalID string) {
	if quoteExternalID == "" || len(parts) == 0 {
		return
	}
	switch channel {
	case domain.ChannelInstagram, domain.ChannelWhatsApp:
		parts[0].QuoteExternalID = quoteExternalID
	case domain.ChannelTikTok:
		for i, part := range parts {
			if part.Kind == PartText {
				parts[i].QuoteExternalID = quoteExternalID
				return
			}
		}
	case domain.ChannelMessenger:
		// No Send API quote parameter; local snapshot only.
	}
}

func attachmentLabel(kind string) string {
	switch kind {
	case "video":
		return "Video"
	case "voice":
		return "Voice message"
	default:
		return "File"
	}
}

func channelName(channel string) string {
	switch channel {
	case domain.ChannelMessenger:
		return "Messenger"
	case domain.ChannelInstagram:
		return "Instagram"
	case domain.ChannelWhatsApp:
		return "WhatsApp"
	case domain.ChannelTikTok:
		return "TikTok"
	}
	return channel
}

// ChannelName is the staff-facing channel label (FAILED reasons).
func ChannelName(channel string) string { return channelName(channel) }

func textParts(channel, body string) []Part {
	if strings.TrimSpace(body) == "" {
		return nil
	}
	chunks := splitText(body, textLimit(channel))
	parts := make([]Part, len(chunks))
	for i, chunk := range chunks {
		parts[i] = Part{Kind: PartText, Text: chunk}
	}
	return parts
}

// splitText splits on rune boundaries at or under limit, preferring
// the last newline/space in the second half of the window.
func splitText(s string, limit int) []string {
	if utf8.RuneCountInString(s) <= limit {
		return []string{s}
	}
	var out []string
	runes := []rune(s)
	for len(runes) > limit {
		window := runes[:limit]
		cut := limit
		for i := limit - 1; i > limit/2; i-- {
			if window[i] == '\n' || window[i] == ' ' {
				cut = i
				break
			}
		}
		out = append(out, strings.TrimRight(string(runes[:cut]), " \n"))
		runes = []rune(strings.TrimLeft(string(runes[cut:]), " \n"))
	}
	if len(runes) > 0 {
		out = append(out, string(runes))
	}
	return out
}

func (c *Client) planCatalog(channel string, catalog *domain.Catalog) ([]Part, error) {
	if catalog == nil || len(catalog.Products) == 0 {
		return nil, nil
	}
	products := make([]domain.CatalogProduct, len(catalog.Products))
	copy(products, catalog.Products)
	for i := range products {
		if products[i].ImageURL != nil {
			if abs, err := c.absolutize(*products[i].ImageURL, true); err == nil {
				products[i].ImageURL = &abs
			} else {
				products[i].ImageURL = nil // card without image beats no card
			}
		}
		if products[i].URL != nil {
			if abs, err := c.absolutize(*products[i].URL, false); err == nil {
				products[i].URL = &abs
			} else {
				products[i].URL = nil
			}
		}
	}
	switch channel {
	case domain.ChannelMessenger, domain.ChannelInstagram:
		// Generic template: max 10 elements per message.
		var parts []Part
		for i := 0; i < len(products); i += 10 {
			end := min(i+10, len(products))
			parts = append(parts, Part{Kind: PartCatalogTemplate, Products: products[i:end]})
		}
		return parts, nil
	case domain.ChannelWhatsApp:
		parts := make([]Part, len(products))
		for i, p := range products {
			parts[i] = Part{Kind: PartProductCard, Products: []domain.CatalogProduct{p}, Text: productCaption(p)}
		}
		return parts, nil
	case domain.ChannelTikTok:
		var lines []string
		for _, p := range products {
			lines = append(lines, productCaption(p))
		}
		return textParts(channel, strings.Join(lines, "\n\n")), nil
	}
	return nil, &Error{Message: "Catalog cannot be sent on " + channelName(channel) + ".", Retryable: false}
}

// productCaption is the text form of a catalog card: name, variant,
// price, link — everything the snapshot carries, nothing invented
// (the snapshot has no currency, so the price is a plain number).
func productCaption(p domain.CatalogProduct) string {
	var b strings.Builder
	b.WriteString(p.Name)
	if p.VariantName != nil && *p.VariantName != "" {
		b.WriteString(" (")
		b.WriteString(*p.VariantName)
		b.WriteString(")")
	}
	b.WriteString("\nPrice: ")
	b.WriteString(formatPrice(p.Price))
	if p.URL != nil && *p.URL != "" {
		b.WriteString("\n")
		b.WriteString(*p.URL)
	}
	return b.String()
}

func formatPrice(v float64) string {
	s := strconv.FormatFloat(v, 'f', 2, 64)
	s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	intPart, frac, hasFrac := strings.Cut(s, ".")
	neg := strings.HasPrefix(intPart, "-")
	intPart = strings.TrimPrefix(intPart, "-")
	var grouped []string
	for len(intPart) > 3 {
		grouped = append([]string{intPart[len(intPart)-3:]}, grouped...)
		intPart = intPart[:len(intPart)-3]
	}
	grouped = append([]string{intPart}, grouped...)
	out := strings.Join(grouped, ",")
	if neg {
		out = "-" + out
	}
	if hasFrac && frac != "" {
		out += "." + frac
	}
	return out
}

func truncateRunes(s string, limit int) string {
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit])
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

// SendRequest is one message delivery (all parts).
type SendRequest struct {
	Channel      string
	GraphVersion string // Meta/WhatsApp; empty = default
	AccountID    string // page/IG id, WhatsApp phone-number id, TikTok open_id
	RecipientID  string // PSID/IGSID, WhatsApp number, TikTok conversation id
	Token        string
	Parts        []Part
	// StartPart resumes after already-delivered parts (retry).
	StartPart int
	// OnPart persists progress after each delivered part. An error
	// aborts the send as retryable (that part may duplicate on
	// resume — documented residual risk).
	OnPart func(ctx context.Context, index int, externalID string) error
}

// Send delivers parts from StartPart onward, returning the external
// ids of the parts sent in THIS call. The last part's id is the
// message's externalMessageId (status webhooks reference it).
func (c *Client) Send(ctx context.Context, req SendRequest) ([]string, error) {
	var sent []string
	for i := req.StartPart; i < len(req.Parts); i++ {
		extID, err := c.sendPart(ctx, req, req.Parts[i])
		if err != nil {
			return sent, err
		}
		sent = append(sent, extID)
		if req.OnPart != nil {
			if err := req.OnPart(ctx, i, extID); err != nil {
				return sent, &Error{Message: "record send progress: " + err.Error(), Retryable: true, Ambiguous: true}
			}
		}
	}
	return sent, nil
}

func (c *Client) sendPart(ctx context.Context, req SendRequest, part Part) (string, error) {
	switch req.Channel {
	case domain.ChannelMessenger, domain.ChannelInstagram:
		return c.metaSend(ctx, req, part)
	case domain.ChannelWhatsApp:
		return c.whatsappSend(ctx, req, part)
	case domain.ChannelTikTok:
		return c.tiktokSend(ctx, req, part)
	}
	return "", &Error{Message: "Unsupported channel " + req.Channel, Retryable: false}
}

// jsonFetch mirrors Node's providers.ts jsonFetch: 15s timeout (via
// client), error.message extraction, retryable = network/429/5xx.
func (c *Client) jsonFetch(ctx context.Context, method, rawURL string, headers map[string]string, payload any) (map[string]any, error) {
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return nil, &Error{Message: err.Error(), Retryable: false}
		}
		body = bytes.NewReader(b)
	}
	httpReq, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, &Error{Message: err.Error(), Retryable: false}
	}
	httpReq.Header.Set("content-type", "application/json")
	for k, v := range headers {
		httpReq.Header.Set(k, v)
	}
	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		// The request may have reached the provider: ambiguous.
		return nil, &Error{Message: "Provider unreachable: " + err.Error(), Status: 0, Retryable: true, Ambiguous: true}
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	decoded := map[string]any{}
	_ = json.Unmarshal(raw, &decoded)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := ""
		if errObj, ok := decoded["error"].(map[string]any); ok {
			msg, _ = errObj["message"].(string)
		}
		if msg == "" {
			msg, _ = decoded["message"].(string)
		}
		if msg == "" {
			msg = fmt.Sprintf("Provider HTTP %d", resp.StatusCode)
		}
		return nil, &Error{Message: msg, Status: resp.StatusCode, Retryable: resp.StatusCode >= 500 || resp.StatusCode == 429}
	}
	return decoded, nil
}

func (c *Client) graphURL(req SendRequest, suffix string) string {
	version := req.GraphVersion
	if !graphVersionPattern.MatchString(version) {
		version = defaultGraphVer
	}
	return c.graphBase() + "/" + version + suffix
}

// metaSend: Messenger + Instagram Send API (Node metaSendText shape,
// extended with attachment + generic template).
func (c *Client) metaSend(ctx context.Context, req SendRequest, part Part) (string, error) {
	message := map[string]any{}
	switch part.Kind {
	case PartText:
		message["text"] = part.Text
	case PartMedia:
		attType := map[string]string{"image": "image", "video": "video", "voice": "audio", "file": "file"}[part.Attachment.Kind]
		if attType == "" {
			attType = "file"
		}
		message["attachment"] = map[string]any{
			"type":    attType,
			"payload": map[string]any{"url": part.Attachment.URL, "is_reusable": false},
		}
	case PartCatalogTemplate:
		elements := make([]map[string]any, 0, len(part.Products))
		for _, p := range part.Products {
			el := map[string]any{
				"title":    truncateRunes(p.Name, 80),
				"subtitle": truncateRunes(productSubtitle(p), 80),
			}
			if p.ImageURL != nil && *p.ImageURL != "" {
				el["image_url"] = *p.ImageURL
			}
			if p.URL != nil && *p.URL != "" {
				el["default_action"] = map[string]any{"type": "web_url", "url": *p.URL}
				el["buttons"] = []map[string]any{{"type": "web_url", "url": *p.URL, "title": "View product"}}
			}
			elements = append(elements, el)
		}
		message["attachment"] = map[string]any{
			"type": "template",
			"payload": map[string]any{
				"template_type": "generic",
				"elements":      elements,
			},
		}
	default:
		return "", &Error{Message: "Unsupported part for " + channelName(req.Channel), Retryable: false}
	}
	if len(part.QuickReplies) > 0 {
		quick := make([]map[string]any, len(part.QuickReplies))
		for i, q := range part.QuickReplies {
			quick[i] = map[string]any{
				"content_type": "text", "title": q.Title, "payload": q.Payload,
			}
		}
		message["quick_replies"] = quick
	}
	if req.Channel == domain.ChannelInstagram && part.QuoteExternalID != "" {
		message["reply_to"] = map[string]any{"mid": part.QuoteExternalID}
	}
	body, err := c.jsonFetch(ctx, http.MethodPost,
		c.graphURL(req, "/"+url.PathEscape(req.AccountID)+"/messages"),
		map[string]string{"authorization": "Bearer " + req.Token},
		map[string]any{
			"recipient":      map[string]any{"id": req.RecipientID},
			"messaging_type": "RESPONSE",
			"message":        message,
		})
	if err != nil {
		return "", err
	}
	extID, _ := body["message_id"].(string)
	return extID, nil
}

func productSubtitle(p domain.CatalogProduct) string {
	s := "Price: " + formatPrice(p.Price)
	if p.VariantName != nil && *p.VariantName != "" {
		s = *p.VariantName + " · " + s
	}
	return s
}

// whatsappSend: WhatsApp Cloud API (Node whatsappSendText shape,
// extended with media-by-link + product cards).
func (c *Client) whatsappSend(ctx context.Context, req SendRequest, part Part) (string, error) {
	to := strings.TrimPrefix(req.RecipientID, "+")
	payload := map[string]any{"messaging_product": "whatsapp", "to": to}
	if part.QuoteExternalID != "" {
		payload["context"] = map[string]any{"message_id": part.QuoteExternalID}
	}
	switch part.Kind {
	case PartQuickReplies:
		buttons := make([]map[string]any, len(part.QuickReplies))
		for i, q := range part.QuickReplies {
			buttons[i] = map[string]any{
				"type":  "reply",
				"reply": map[string]any{"id": q.Payload, "title": q.Title},
			}
		}
		payload["type"] = "interactive"
		payload["interactive"] = map[string]any{
			"type":   "button",
			"body":   map[string]any{"text": truncateRunes(part.Text, 1024)},
			"action": map[string]any{"buttons": buttons},
		}
	case PartText:
		payload["type"] = "text"
		payload["text"] = map[string]any{"body": part.Text}
	case PartMedia:
		if part.Attachment.Kind == "location" {
			loc := map[string]any{}
			if part.Attachment.Latitude != nil {
				loc["latitude"] = *part.Attachment.Latitude
			}
			if part.Attachment.Longitude != nil {
				loc["longitude"] = *part.Attachment.Longitude
			}
			if part.Attachment.Name != nil && *part.Attachment.Name != "" {
				loc["name"] = *part.Attachment.Name
			}
			if part.Attachment.Address != nil && *part.Attachment.Address != "" {
				loc["address"] = *part.Attachment.Address
			}
			payload["type"] = "location"
			payload["location"] = loc
			break
		}
		if part.Attachment.Kind == "contact" && part.Attachment.Contact != nil {
			card := part.Attachment.Contact
			contact := map[string]any{
				"name": map[string]any{
					"formatted_name": card.Name,
					"first_name":     strings.Fields(card.Name + " ")[0],
				},
				"phones": []map[string]any{{"phone": card.Phone, "type": "CELL"}},
			}
			if card.Email != nil && *card.Email != "" {
				contact["emails"] = []map[string]any{{"email": *card.Email}}
			}
			if card.Organization != nil && *card.Organization != "" {
				contact["org"] = map[string]any{"company": *card.Organization}
			}
			payload["type"] = "contacts"
			payload["contacts"] = []map[string]any{contact}
			break
		}
		mediaType := map[string]string{"image": "image", "video": "video", "voice": "audio", "file": "document", "sticker": "sticker"}[part.Attachment.Kind]
		if mediaType == "" {
			mediaType = "document"
		}
		obj := map[string]any{"link": part.Attachment.URL}
		if part.Text != "" && mediaType != "audio" {
			obj["caption"] = truncateRunes(part.Text, 1024)
		}
		if mediaType == "document" && part.Attachment.Name != nil && *part.Attachment.Name != "" {
			obj["filename"] = *part.Attachment.Name
		}
		payload["type"] = mediaType
		payload[mediaType] = obj
	case PartProductCard:
		p := part.Products[0]
		if p.ImageURL != nil && *p.ImageURL != "" {
			payload["type"] = "image"
			payload["image"] = map[string]any{"link": *p.ImageURL, "caption": truncateRunes(part.Text, 1024)}
		} else {
			payload["type"] = "text"
			payload["text"] = map[string]any{"body": part.Text}
		}
	default:
		return "", &Error{Message: "Unsupported part for WhatsApp", Retryable: false}
	}
	body, err := c.jsonFetch(ctx, http.MethodPost,
		c.graphURL(req, "/"+url.PathEscape(req.AccountID)+"/messages"),
		map[string]string{"authorization": "Bearer " + req.Token},
		payload)
	if err != nil {
		return "", err
	}
	if messages, ok := body["messages"].([]any); ok && len(messages) > 0 {
		if first, ok := messages[0].(map[string]any); ok {
			extID, _ := first["id"].(string)
			return extID, nil
		}
	}
	return "", nil
}

// tiktokSend: TikTok Business Messaging (Node tiktokSendText shape
// plus the documented `recipient` field; image via media upload).
// TikTok answers HTTP 200 with code != 0 on API errors — Node's
// jsonFetch never checked that (a TikTok error read as success with
// an empty id); Go treats code != 0 as a real, non-retryable error
// unless the HTTP layer already classified it retryable.
func (c *Client) tiktokSend(ctx context.Context, req SendRequest, part Part) (string, error) {
	payload := map[string]any{
		"business_id":    req.AccountID,
		"recipient_type": "CONVERSATION",
		"recipient":      req.RecipientID,
		// Node sent conversation_id; current TikTok docs name the
		// field `recipient`. Both are sent so either contract works;
		// unverified against the real API (see SENDS.md).
		"conversation_id": req.RecipientID,
	}
	if part.QuoteExternalID != "" && part.Kind == PartText {
		payload["referenced_message_info"] = map[string]any{
			"referenced_message_id": part.QuoteExternalID,
		}
	}
	switch part.Kind {
	case PartQuickReplies:
		buttons := make([]map[string]any, len(part.QuickReplies))
		for i, q := range part.QuickReplies {
			buttons[i] = map[string]any{"type": "REPLY", "title": q.Title, "id": q.Payload}
		}
		payload["message_type"] = "TEMPLATE"
		payload["template"] = map[string]any{
			"type":    "QA_BUTTON_CARD",
			"title":   truncateRunes(part.Text, 40),
			"buttons": buttons,
		}
	case PartText:
		payload["message_type"] = "TEXT"
		payload["text"] = map[string]any{"body": part.Text}
	case PartMedia:
		if part.Attachment.Kind != "image" {
			return "", &Error{Message: "TikTok cannot send " + part.Attachment.Kind + " attachments.", Retryable: false}
		}
		mediaID, err := c.tiktokUploadImage(ctx, req, part.Attachment.URL)
		if err != nil {
			return "", err
		}
		payload["message_type"] = "IMAGE"
		payload["image"] = map[string]any{"media_id": mediaID}
	default:
		return "", &Error{Message: "Unsupported part for TikTok", Retryable: false}
	}
	body, err := c.jsonFetch(ctx, http.MethodPost, c.tiktokBase()+"/business/message/send/",
		map[string]string{"Access-Token": req.Token}, payload)
	if err != nil {
		return "", err
	}
	if err := tiktokCodeError(body); err != nil {
		return "", err
	}
	data, _ := body["data"].(map[string]any)
	if id, _ := data["message_id"].(string); id != "" {
		return id, nil
	}
	if msg, ok := data["message"].(map[string]any); ok {
		id, _ := msg["message_id"].(string)
		return id, nil
	}
	return "", nil
}

func tiktokCodeError(body map[string]any) error {
	code, ok := body["code"].(float64)
	if !ok || code == 0 {
		return nil
	}
	msg, _ := body["message"].(string)
	if msg == "" {
		msg = fmt.Sprintf("TikTok error code %v", code)
	}
	return &Error{Message: msg, Status: 200, Retryable: false}
}

// tiktokUploadImage fetches the attachment bytes and uploads them
// for a media_id (TikTok image DMs cannot reference a URL).
func (c *Client) tiktokUploadImage(ctx context.Context, req SendRequest, rawURL string) (string, error) {
	fetch := c.FetchMedia
	if fetch == nil {
		fetch = fetchMediaGuarded
	}
	data, filename, err := fetch(ctx, rawURL)
	if err != nil {
		return "", err
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("business_id", req.AccountID)
	_ = mw.WriteField("media_type", "IMAGE")
	fw, err := mw.CreateFormFile("file", filename)
	if err != nil {
		return "", &Error{Message: err.Error(), Retryable: false}
	}
	if _, err := fw.Write(data); err != nil {
		return "", &Error{Message: err.Error(), Retryable: false}
	}
	if err := mw.Close(); err != nil {
		return "", &Error{Message: err.Error(), Retryable: false}
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost,
		c.tiktokBase()+"/business/message/media/upload/", &buf)
	if err != nil {
		return "", &Error{Message: err.Error(), Retryable: false}
	}
	httpReq.Header.Set("Access-Token", req.Token)
	httpReq.Header.Set("content-type", mw.FormDataContentType())
	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return "", &Error{Message: "Provider unreachable: " + err.Error(), Retryable: true, Ambiguous: false}
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	decoded := map[string]any{}
	_ = json.Unmarshal(raw, &decoded)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := decoded["message"].(string)
		if msg == "" {
			msg = fmt.Sprintf("Provider HTTP %d", resp.StatusCode)
		}
		return "", &Error{Message: msg, Status: resp.StatusCode, Retryable: resp.StatusCode >= 500 || resp.StatusCode == 429}
	}
	if err := tiktokCodeError(decoded); err != nil {
		return "", err
	}
	dataObj, _ := decoded["data"].(map[string]any)
	mediaID, _ := dataObj["media_id"].(string)
	if mediaID == "" {
		return "", &Error{Message: "TikTok media upload returned no media_id", Retryable: false}
	}
	return mediaID, nil
}

// fetchMediaGuarded downloads an image for TikTok upload with SSRF
// guardrails: https only, no localhost/private-IP literal hosts,
// 3MB cap (TikTok's limit), JPG/PNG sniffed from magic bytes (the
// Content-Type header is not trusted). Redirects are followed by
// the default client; the initial-host check plus https keeps the
// surface to public URLs staff already attached. Residual risk is
// documented in SENDS.md.
func fetchMediaGuarded(ctx context.Context, rawURL string) ([]byte, string, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, "", &Error{Message: "TikTok image must be a public https URL.", Retryable: false}
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return nil, "", &Error{Message: "TikTok image URL host is not public.", Retryable: false}
	}
	if ip := net.ParseIP(host); ip != nil && (ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified()) {
		return nil, "", &Error{Message: "TikTok image URL host is not public.", Retryable: false}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "", &Error{Message: err.Error(), Retryable: false}
	}
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return nil, "", &Error{Message: "Could not fetch the image to send to TikTok: " + err.Error(), Retryable: true}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, "", &Error{Message: fmt.Sprintf("Could not fetch the image to send to TikTok (HTTP %d).", resp.StatusCode), Retryable: resp.StatusCode >= 500}
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 3<<20+1))
	if err != nil {
		return nil, "", &Error{Message: "Could not read the image to send to TikTok: " + err.Error(), Retryable: true}
	}
	if len(data) > 3<<20 {
		return nil, "", &Error{Message: "Image is too large for TikTok (max 3 MB). Send a smaller image.", Retryable: false}
	}
	filename := path.Base(u.Path)
	switch {
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		if !strings.HasSuffix(strings.ToLower(filename), ".jpg") && !strings.HasSuffix(strings.ToLower(filename), ".jpeg") {
			filename = "image.jpg"
		}
	case len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}):
		if !strings.HasSuffix(strings.ToLower(filename), ".png") {
			filename = "image.png"
		}
	default:
		return nil, "", &Error{Message: "TikTok image messages support JPG or PNG only.", Retryable: false}
	}
	return data, filename, nil
}

// RefreshResult is a refreshed TikTok token pair.
type RefreshResult struct {
	AccessToken  string
	RefreshToken string // empty = keep the stored one (Node parity)
	ExpiresAt    *time.Time
}

// RefreshTikTokToken mirrors Node's tiktokRefreshToken endpoint/body.
func (c *Client) RefreshTikTokToken(ctx context.Context, clientID, clientSecret, refreshToken string) (RefreshResult, error) {
	body, err := c.jsonFetch(ctx, http.MethodPost, c.tiktokBase()+"/tt_user/oauth2/refresh_token/",
		nil, map[string]any{
			"client_id":     clientID,
			"client_secret": clientSecret,
			"grant_type":    "refresh_token",
			"refresh_token": refreshToken,
		})
	if err != nil {
		return RefreshResult{}, err
	}
	if err := tiktokCodeError(body); err != nil {
		return RefreshResult{}, err
	}
	data, _ := body["data"].(map[string]any)
	access, _ := data["access_token"].(string)
	if access == "" {
		return RefreshResult{}, &Error{Message: "TikTok token refresh returned no access token", Retryable: false}
	}
	refresh, _ := data["refresh_token"].(string)
	var expiresAt *time.Time
	if secs, ok := data["expires_in"].(float64); ok && secs > 0 {
		t := time.Now().Add(time.Duration(secs) * time.Second).UTC()
		expiresAt = &t
	}
	return RefreshResult{AccessToken: access, RefreshToken: refresh, ExpiresAt: expiresAt}, nil
}
