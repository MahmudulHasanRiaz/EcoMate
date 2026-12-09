//! Media ingest fingerprinting — exact port of the TypeScript pair
//! `validateMagicBytes` (`apps/backend/src/common/utils/file-validation.ts`)
//! and `sha256(buffer)` (`apps/backend/src/media/media.service.ts`),
//! plus the batch form the TS code never had.
//!
//! Why this is in Rust at all (honest scope): Node's `createHash` is
//! already native OpenSSL and `validateMagicBytes` only reads the first
//! 12 bytes. The win is not raw hash speed — it is (a) moving the
//! synchronous 15–25 MB hash OFF the Node event loop (the TS call blocks
//! it), and (b) one coarse napi call fingerprinting a whole batch in
//! parallel (rayon) instead of N sequential JS calls, with in-batch
//! dedup grouping so bulk ingest can skip re-uploading byte-identical
//! files. The DB dedup lookup (`findFirst({hash, tenantId})`) stays in
//! TypeScript — tenant isolation is not this crate's business.
//!
//! Parity rule: semantics are reproduced EXACTLY, including quirks.
//! Notably the TS TIFF rule lists two alternative signatures as two
//! separate rules and the TS loop requires EVERY rule to match, so a
//! TIFF can never pass `validateMagicBytes` today. This port preserves
//! that behaviour (a Rust-only "fix" would silently change which files
//! the platform accepts depending on a flag). Fixing TIFF belongs in a
//! deliberate TS+Rust change, not in this slice.

use rayon::prelude::*;
use sha2::{Digest, Sha256};

/// One magic-bytes rule: bytes at `offset` must equal one of `any`
/// (OR semantics), mirroring the TS `MagicRule`.
struct MagicRule {
    offset: usize,
    any: &'static [&'static [u8]],
}

const HEIC_BRANDS: &[&[u8]] = &[
    b"heic", b"heix", b"hevc", b"heim", b"heis", b"hevs", b"hevm",
];

/// The TS `MAGIC_RULES` table, verbatim. Order of rules per MIME matters
/// only for which rule fails first; every rule must match (AND across
/// rules, OR inside `any`) — exactly as the TS loop.
fn magic_rules(mime: &str) -> Option<&'static [MagicRule]> {
    // Statics so the table is allocation-free.
    static JPEG: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[&[0xff, 0xd8, 0xff]],
    }];
    static PNG: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    }];
    static GIF: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[b"GIF8"],
    }];
    static WEBP: &[MagicRule] = &[
        MagicRule {
            offset: 0,
            any: &[b"RIFF"],
        },
        MagicRule {
            offset: 8,
            any: &[b"WEBP"],
        },
    ];
    static AVIF: &[MagicRule] = &[
        MagicRule {
            offset: 4,
            any: &[b"ftyp"],
        },
        MagicRule {
            offset: 8,
            any: &[b"avif"],
        },
    ];
    static HEIC: &[MagicRule] = &[
        MagicRule {
            offset: 4,
            any: &[b"ftyp"],
        },
        MagicRule {
            offset: 8,
            any: HEIC_BRANDS,
        },
    ];
    static BMP: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[&[0x42, 0x4d]],
    }];
    // Preserved quirk (see module docs): two rules, ANDed — never passes.
    static TIFF: &[MagicRule] = &[
        MagicRule {
            offset: 0,
            any: &[&[0x49, 0x49, 0x2a, 0x00]],
        },
        MagicRule {
            offset: 0,
            any: &[&[0x4d, 0x4d, 0x00, 0x2a]],
        },
    ];
    static FTYP: &[MagicRule] = &[MagicRule {
        offset: 4,
        any: &[b"ftyp"],
    }];
    static EBML: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[&[0x1a, 0x45, 0xdf, 0xa3]],
    }];
    static AVI: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[b"RIFF"],
    }];
    static MP3: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[
            &[0x49, 0x44, 0x33],
            &[0xff, 0xfb],
            &[0xff, 0xf3],
            &[0xff, 0xf2],
        ],
    }];
    static OGG: &[MagicRule] = &[MagicRule {
        offset: 0,
        any: &[b"OggS"],
    }];
    static WAV: &[MagicRule] = &[
        MagicRule {
            offset: 0,
            any: &[b"RIFF"],
        },
        MagicRule {
            offset: 8,
            any: &[b"WAVE"],
        },
    ];

    Some(match mime {
        "image/jpeg" => JPEG,
        "image/png" => PNG,
        "image/gif" => GIF,
        "image/webp" => WEBP,
        "image/avif" => AVIF,
        "image/heic" | "image/heif" => HEIC,
        "image/bmp" => BMP,
        "image/tiff" => TIFF,
        "video/mp4" | "video/quicktime" | "audio/mp4" | "audio/x-m4a" => FTYP,
        "video/webm" | "video/x-matroska" | "audio/webm" => EBML,
        "video/x-msvideo" => AVI,
        "audio/mpeg" => MP3,
        "audio/ogg" => OGG,
        "audio/wav" | "audio/x-wav" => WAV,
        _ => return None,
    })
}

/// Normalise a declared MIME exactly as TS does:
/// `mimetype.split(';')[0].trim().toLowerCase()`.
pub fn normalize_mime(mimetype: &str) -> String {
    mimetype
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase()
}

fn check_bytes(buffer: &[u8], offset: usize, bytes: &[u8]) -> bool {
    buffer.len() >= offset + bytes.len() && &buffer[offset..offset + bytes.len()] == bytes
}

/// Exact port of TS `validateMagicBytes` as a boolean: non-media MIME
/// passes, unknown media MIME passes (no rules), known MIME must match
/// every rule. The TS version throws `BadRequestException` on mismatch;
/// the adapter re-creates that throw with the identical message.
pub fn magic_bytes_valid(buffer: &[u8], mimetype: &str) -> bool {
    let mime = normalize_mime(mimetype);
    if !mime.starts_with("image/") && !mime.starts_with("video/") && !mime.starts_with("audio/") {
        return true;
    }
    let Some(rules) = magic_rules(&mime) else {
        return true;
    };
    rules
        .iter()
        .all(|rule| rule.any.iter().any(|b| check_bytes(buffer, rule.offset, b)))
}

/// SHA-256 hex digest — identical output to Node
/// `createHash('sha256').update(buffer).digest('hex')`.
pub fn sha256_hex(buffer: &[u8]) -> String {
    let digest = Sha256::digest(buffer);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Fingerprint of one ingested file: magic verdict + dedup hash + size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fingerprint {
    pub magic_valid: bool,
    pub sha256: String,
    pub size: usize,
}

pub fn fingerprint(buffer: &[u8], mimetype: &str) -> Fingerprint {
    Fingerprint {
        magic_valid: magic_bytes_valid(buffer, mimetype),
        sha256: sha256_hex(buffer),
        size: buffer.len(),
    }
}

/// Batch fingerprint with in-batch dedup grouping.
///
/// `duplicate_of[i]` is the index of the first entry with the same
/// SHA-256, or `None` when entry `i` is the first occurrence. Only
/// magic-valid entries participate as canonical targets AND as
/// duplicates: an invalid file must fail on its own merits, never be
/// silently deduped into a valid twin (and vice versa).
///
/// Parallelism: rayon over entries when the batch is large enough to
/// amortise scheduling (total bytes ≥ 1 MiB or ≥ 8 entries); small
/// batches run sequentially. Output order always matches input order
/// (rayon `collect` on an indexed iterator preserves it), so the
/// parallel and sequential results are identical — asserted in tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchFingerprint {
    pub entries: Vec<Fingerprint>,
    pub duplicate_of: Vec<Option<usize>>,
}

pub fn fingerprint_batch(items: &[(&[u8], &str)]) -> BatchFingerprint {
    let total_bytes: usize = items.iter().map(|(b, _)| b.len()).sum();
    let entries: Vec<Fingerprint> = if items.len() >= 8 || total_bytes >= 1024 * 1024 {
        items
            .par_iter()
            .map(|(buffer, mime)| fingerprint(buffer, mime))
            .collect()
    } else {
        items
            .iter()
            .map(|(buffer, mime)| fingerprint(buffer, mime))
            .collect()
    };

    let mut first_seen: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let mut duplicate_of = Vec::with_capacity(entries.len());
    for (i, entry) in entries.iter().enumerate() {
        if !entry.magic_valid {
            duplicate_of.push(None);
            continue;
        }
        match first_seen.get(entry.sha256.as_str()) {
            Some(&first) => duplicate_of.push(Some(first)),
            None => {
                first_seen.insert(entry.sha256.as_str(), i);
                duplicate_of.push(None);
            }
        }
    }
    BatchFingerprint {
        entries,
        duplicate_of,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
    const JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0xe0, 0, 0x10];

    #[test]
    fn sha256_known_vectors() {
        // FIPS 180-4 / Node createHash reference values.
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn magic_matches_ts_table() {
        assert!(magic_bytes_valid(PNG, "image/png"));
        assert!(magic_bytes_valid(JPEG, "image/jpeg; charset=binary"));
        assert!(!magic_bytes_valid(PNG, "image/jpeg"));
        assert!(!magic_bytes_valid(b"", "image/png"));
        assert!(!magic_bytes_valid(&[0x89, 0x50], "image/png"));
        // WebP needs both RIFF and WEBP at offset 8.
        assert!(magic_bytes_valid(
            b"RIFF\x00\x00\x00\x00WEBPxx",
            "image/webp"
        ));
        assert!(!magic_bytes_valid(
            b"RIFF\x00\x00\x00\x00WAVE",
            "image/webp"
        ));
        // HEIC brand alternatives.
        assert!(magic_bytes_valid(b"\x00\x00\x00\x18ftyphevc", "image/heic"));
        assert!(!magic_bytes_valid(
            b"\x00\x00\x00\x18ftypavif",
            "image/heic"
        ));
        assert!(magic_bytes_valid(b"\x00\x00\x00\x18ftypavif", "image/avif"));
        // MP3: ID3 or frame sync.
        assert!(magic_bytes_valid(b"ID3\x04\x00", "audio/mpeg"));
        assert!(magic_bytes_valid(&[0xff, 0xfb, 0x90], "audio/mpeg"));
        assert!(!magic_bytes_valid(b"NOPE", "audio/mpeg"));
        // Unknown media MIME and non-media MIME pass, as in TS.
        assert!(magic_bytes_valid(b"anything", "image/svg+xml"));
        assert!(magic_bytes_valid(b"anything", "application/pdf"));
    }

    #[test]
    fn tiff_quirk_preserved() {
        // TS ANDs the two TIFF signatures; neither endianness can pass.
        // Preserved deliberately for flag-on/flag-off parity.
        assert!(!magic_bytes_valid(
            &[0x49, 0x49, 0x2a, 0x00, 8, 0],
            "image/tiff"
        ));
        assert!(!magic_bytes_valid(
            &[0x4d, 0x4d, 0x00, 0x2a, 0, 8],
            "image/tiff"
        ));
    }

    #[test]
    fn batch_dedup_groups_first_occurrence() {
        let items: Vec<(&[u8], &str)> = vec![
            (PNG, "image/png"),
            (JPEG, "image/jpeg"),
            (PNG, "image/png"),
            (b"not a png", "image/png"),
            (PNG, "image/png"),
        ];
        let batch = fingerprint_batch(&items);
        assert_eq!(batch.duplicate_of, vec![None, None, Some(0), None, Some(0)]);
        assert!(batch.entries[0].magic_valid);
        assert!(!batch.entries[3].magic_valid);
        assert_eq!(batch.entries[0].sha256, batch.entries[2].sha256);
    }

    #[test]
    fn batch_parallel_equals_sequential() {
        // ≥8 entries triggers the rayon path; results must be identical
        // to fingerprinting one by one, in order.
        let buffers: Vec<Vec<u8>> = (0..64u8)
            .map(|i| {
                let mut b = PNG.to_vec();
                b.extend(std::iter::repeat_n(i, 4096));
                b
            })
            .collect();
        let items: Vec<(&[u8], &str)> = buffers
            .iter()
            .map(|b| (b.as_slice(), "image/png"))
            .collect();
        let batch = fingerprint_batch(&items);
        for (i, (buffer, mime)) in items.iter().enumerate() {
            assert_eq!(batch.entries[i], fingerprint(buffer, mime));
        }
    }
}
