//! Bangla-digit folding for phone input.
//!
//! BD customers routinely type their mobile in Bangla digits
//! (০১২৩৪৫৬৭৮৯). ASCII-only digit filters (`is_ascii_digit`, `\d`)
//! silently drop them, so every phone validate/normalize path folds
//! Bangla digits to ASCII first, then applies its existing rules
//! unchanged. This is the one backend copy; the canonical BD-mobile
//! normalizer itself lives in `ecomate_domain::orders::normalize_phone`.

/// Fold Bangla digits ০-৯ (U+09E6..=U+09EF) to ASCII 0-9.
/// Every other character passes through untouched.
pub fn fold_bangla_digits(input: &str) -> String {
    if input.is_ascii() {
        return input.to_string();
    }
    input
        .chars()
        .map(|c| match c {
            '০'..='৯' => char::from_digit(c as u32 - 0x09e6, 10).unwrap_or(c),
            _ => c,
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::fold_bangla_digits;

    #[test]
    fn folds_bangla_digits_only() {
        assert_eq!(fold_bangla_digits("০১২৩৪৫৬৭৮৯"), "0123456789");
        assert_eq!(fold_bangla_digits("+৮৮০ ১৭১২-৩৪৫৬৭৮"), "+880 1712-345678");
        assert_eq!(fold_bangla_digits("০17১২"), "01712");
        assert_eq!(fold_bangla_digits("01712345678"), "01712345678");
        assert_eq!(fold_bangla_digits("ঢাকা"), "ঢাকা");
        assert_eq!(fold_bangla_digits(""), "");
    }
}
