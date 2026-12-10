//! Product-feed XML item rendering — exact port of FeedService's
//! `stripHtml` + `escapeXml` + `mapToItemXml` (apps/backend/src/feed).
//!
//! Why Rust: generateFeed already streams gzip with backpressure and
//! cursor-chunks products 250 at a time (staging), but every item is
//! still string-built on the event loop: 5 regex passes to escape,
//! 3 regex passes to strip HTML, and the (up to 5000-char) description
//! is re-escaped for every variant of a variable product. Measured
//! 2026-12-10: strip+escape for 50k items = ~3.0 s of event-loop CPU
//! (~15 ms bursts per 250-chunk, interleaved with DB reads). Meta /
//! Google / TikTok fetch feeds per tenant on their own schedules; at
//! thousands of tenants those bursts land on shared processes.
//! Rendering one 250-product chunk as a single napi AsyncTask moves
//! it off-loop and parallelises with rayon; the escaped description
//! is computed once per product and reused across variants (output
//! byte-identical to the TS per-variant escaping).
//!
//! Parity notes:
//! * escapeXml: single pass ≡ TS's five chained replaces (& first).
//! * stripHtml: `<[^>]*>` removal, literal `\n|\r|\t` (backslash
//!   sequences in stored text) → space, JS `\s+` → one space, JS
//!   trim, truncate to maxLen-1 UTF-16 code units + '…'. JS `\s`
//!   set is implemented explicitly (it includes U+FEFF, which Rust
//!   `char::is_whitespace` excludes). One deliberate deviation: if
//!   truncation would split a surrogate pair, JS emits a lone
//!   surrogate (which UTF-8 encoding turns into U+FFFD); Rust drops
//!   the split char instead. Same visible result, valid UTF-8.
//! * mapToItemXml: field order, indentation, optional-element
//!   truthiness (empty string = absent), custom_label_0..4 skipping
//!   empties, ` BDT` suffix, unescaped availability (fixed strings
//!   'in stock' / 'out of stock' from the caller).

use rayon::prelude::*;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedItem {
    pub id: String,
    /// Raw (unstripped) title; stripped to 150 here, as TS does.
    pub title_raw: String,
    /// Index into `FeedBatch::descriptions` (raw, unstripped).
    pub desc_idx: usize,
    pub link: String,
    pub image_link: String,
    #[serde(default)]
    pub additional_image_links: Vec<String>,
    pub availability: String,
    /// Pre-stringified by the adapter (`String(price ?? '')` — Prisma
    /// Decimal stringification stays in TS where the type lives).
    pub price: String,
    pub sale_price: Option<String>,
    pub google_product_category: Option<String>,
    pub product_type: Option<String>,
    pub brand: String,
    pub color: Option<String>,
    pub size: Option<String>,
    pub gender: Option<String>,
    pub material: Option<String>,
    pub pattern: Option<String>,
    #[serde(default)]
    pub custom_labels: Vec<String>,
    pub item_group_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FeedBatch {
    /// Unique raw descriptions for the chunk (adapter dedupes so a
    /// variable product's description crosses the boundary once).
    pub descriptions: Vec<String>,
    pub items: Vec<FeedItem>,
}

pub fn escape_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

fn is_js_whitespace(c: char) -> bool {
    matches!(c,
        '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}'
        | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn utf16_len(s: &str) -> usize {
    s.chars().map(|c| c.len_utf16()).sum()
}

pub fn strip_html(input: &str, max_len: Option<usize>) -> String {
    // Pass 1: remove <[^>]*>
    let mut no_tags = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<' {
            // Consume until '>' inclusive; unterminated '<' with no
            // closing '>' is NOT matched by the regex and stays.
            let mut lookahead: Vec<char> = Vec::new();
            let mut closed = false;
            for n in chars.by_ref() {
                if n == '>' {
                    closed = true;
                    break;
                }
                lookahead.push(n);
            }
            if !closed {
                no_tags.push('<');
                no_tags.extend(lookahead);
            }
        } else {
            no_tags.push(c);
        }
    }
    // Pass 2: literal \n \r \t sequences -> space.
    let mut unescaped = String::with_capacity(no_tags.len());
    let mut it = no_tags.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\\' && matches!(it.peek(), Some('n' | 'r' | 't')) {
            it.next();
            unescaped.push(' ');
        } else {
            unescaped.push(c);
        }
    }
    // Pass 3: \s+ -> single space, then trim (JS trim set ⊇ \s set
    // for everything pass 3 can leave at the edges: one ASCII space).
    let mut collapsed = String::with_capacity(unescaped.len());
    let mut in_ws = false;
    for c in unescaped.chars() {
        if is_js_whitespace(c) {
            if !in_ws {
                collapsed.push(' ');
                in_ws = true;
            }
        } else {
            collapsed.push(c);
            in_ws = false;
        }
    }
    let clean = collapsed.trim_matches(' ');
    // Truncate by UTF-16 code units, as JS String.slice does.
    if let Some(max) = max_len {
        if utf16_len(clean) > max {
            let budget = max.saturating_sub(1);
            let mut out = String::new();
            let mut used = 0usize;
            for c in clean.chars() {
                if used + c.len_utf16() > budget {
                    break;
                }
                out.push(c);
                used += c.len_utf16();
            }
            out.push('…');
            return out;
        }
    }
    clean.to_string()
}

fn opt_element(out: &mut String, tag: &str, value: &Option<String>) {
    if let Some(v) = value {
        if !v.is_empty() {
            out.push_str(&format!("      <g:{tag}>{}</g:{tag}>\n", escape_xml(v)));
        }
    }
}

fn render_item(item: &FeedItem, escaped_description: &str) -> String {
    let title = escape_xml(&strip_html(&item.title_raw, Some(150)));
    let mut xml = String::with_capacity(escaped_description.len() + 512);
    xml.push_str("    <item>\n");
    xml.push_str(&format!("      <g:id>{}</g:id>\n", escape_xml(&item.id)));
    xml.push_str(&format!("      <g:title>{title}</g:title>\n"));
    xml.push_str(&format!(
        "      <g:description>{escaped_description}</g:description>\n"
    ));
    xml.push_str(&format!(
        "      <g:link>{}</g:link>\n",
        escape_xml(&item.link)
    ));
    xml.push_str(&format!(
        "      <g:image_link>{}</g:image_link>\n",
        escape_xml(&item.image_link)
    ));
    for url in &item.additional_image_links {
        xml.push_str(&format!(
            "      <g:additional_image_link>{}</g:additional_image_link>\n",
            escape_xml(url)
        ));
    }
    xml.push_str(&format!(
        "      <g:availability>{}</g:availability>\n",
        item.availability
    ));
    xml.push_str(&format!(
        "      <g:price>{} BDT</g:price>\n",
        escape_xml(&item.price)
    ));
    if let Some(sale) = &item.sale_price {
        if !sale.is_empty() {
            xml.push_str(&format!(
                "      <g:sale_price>{} BDT</g:sale_price>\n",
                escape_xml(sale)
            ));
        }
    }
    opt_element(
        &mut xml,
        "google_product_category",
        &item.google_product_category,
    );
    opt_element(&mut xml, "product_type", &item.product_type);
    xml.push_str(&format!(
        "      <g:brand>{}</g:brand>\n",
        escape_xml(&item.brand)
    ));
    opt_element(&mut xml, "color", &item.color);
    opt_element(&mut xml, "size", &item.size);
    opt_element(&mut xml, "gender", &item.gender);
    opt_element(&mut xml, "material", &item.material);
    opt_element(&mut xml, "pattern", &item.pattern);
    xml.push_str("      <g:condition>new</g:condition>\n");
    for (i, label) in item.custom_labels.iter().take(5).enumerate() {
        if !label.is_empty() {
            xml.push_str(&format!(
                "      <g:custom_label_{i}>{}</g:custom_label_{i}>\n",
                escape_xml(label)
            ));
        }
    }
    opt_element(&mut xml, "item_group_id", &item.item_group_id);
    xml.push_str("    </item>\n");
    xml
}

/// Render one chunk (≤250 products, variants expanded by the caller).
/// Descriptions are stripped+escaped once each, in parallel; items
/// render in parallel and concatenate in input order.
pub fn render_feed_batch(batch: &FeedBatch) -> String {
    let escaped_descs: Vec<String> = batch
        .descriptions
        .par_iter()
        .map(|d| escape_xml(&strip_html(d, Some(5000))))
        .collect();
    let parts: Vec<String> = batch
        .items
        .par_iter()
        .map(|item| {
            let desc = escaped_descs
                .get(item.desc_idx)
                .map(String::as_str)
                .unwrap_or("");
            render_item(item, desc)
        })
        .collect();
    parts.concat()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_all_five() {
        assert_eq!(
            escape_xml(r#"a&b<c>d"e'f"#),
            "a&amp;b&lt;c&gt;d&quot;e&apos;f"
        );
        assert_eq!(escape_xml(""), "");
    }

    #[test]
    fn strip_html_parity() {
        assert_eq!(strip_html("<p>Hello <b>world</b></p>", None), "Hello world");
        assert_eq!(strip_html("a\\nb\\tc", None), "a b c");
        assert_eq!(strip_html("  a \u{00a0}\u{feff} b  ", None), "a b");
        // Unterminated '<' survives (regex needs the closing '>').
        assert_eq!(strip_html("price < 100", None), "price < 100");
        assert_eq!(strip_html("a <b c", None), "a <b c");
    }

    #[test]
    fn strip_truncates_utf16() {
        let s = "x".repeat(200);
        let out = strip_html(&s, Some(150));
        assert_eq!(utf16_len(&out), 150);
        assert!(out.ends_with('…'));
        // Astral chars count 2 UTF-16 units.
        let s = "😀".repeat(100);
        let out = strip_html(&s, Some(150));
        assert!(utf16_len(&out) <= 150 && out.ends_with('…'));
    }

    #[test]
    fn render_item_exact_shape() {
        let batch = FeedBatch {
            descriptions: vec!["<p>Desc & more</p>".into()],
            items: vec![FeedItem {
                id: "SKU-1".into(),
                title_raw: "Widget <Pro>".into(),
                desc_idx: 0,
                link: "https://shop.example/products/widget?variant=v1".into(),
                image_link: "https://cdn.example/1.jpg".into(),
                additional_image_links: vec!["https://cdn.example/2.jpg".into()],
                availability: "in stock".into(),
                price: "1200".into(),
                sale_price: Some("999".into()),
                google_product_category: None,
                product_type: Some("Gadgets".into()),
                brand: "Acme".into(),
                color: Some("Red".into()),
                size: None,
                gender: None,
                material: None,
                pattern: None,
                custom_labels: vec!["Gadgets".into(), "".into(), "Sale".into()],
                item_group_id: Some("prod-1".into()),
            }],
        };
        let xml = render_feed_batch(&batch);
        let expected = concat!(
            "    <item>\n",
            "      <g:id>SKU-1</g:id>\n",
            "      <g:title>Widget</g:title>\n",
            "      <g:description>Desc &amp; more</g:description>\n",
            "      <g:link>https://shop.example/products/widget?variant=v1</g:link>\n",
            "      <g:image_link>https://cdn.example/1.jpg</g:image_link>\n",
            "      <g:additional_image_link>https://cdn.example/2.jpg</g:additional_image_link>\n",
            "      <g:availability>in stock</g:availability>\n",
            "      <g:price>1200 BDT</g:price>\n",
            "      <g:sale_price>999 BDT</g:sale_price>\n",
            "      <g:product_type>Gadgets</g:product_type>\n",
            "      <g:brand>Acme</g:brand>\n",
            "      <g:color>Red</g:color>\n",
            "      <g:condition>new</g:condition>\n",
            "      <g:custom_label_0>Gadgets</g:custom_label_0>\n",
            "      <g:custom_label_2>Sale</g:custom_label_2>\n",
            "      <g:item_group_id>prod-1</g:item_group_id>\n",
            "    </item>\n",
        );
        assert_eq!(xml, expected);
    }
}
