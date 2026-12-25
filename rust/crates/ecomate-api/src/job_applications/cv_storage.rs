//! CV private storage (Node cv-file.ts + StorageService backup
//! legs): key `private-local/cvs/<uuid>.<ext>` under
//! `BACKUP_STORAGE_DIR` (else `<cwd>/backup-storage`), atomic put
//! via the integrations ObjectStorage seam. Node's
//! `storeBackupStream` routes `private-local/*` to that local root
//! even when BACKUP_R2_* is configured (only `private-r2/*` keys
//! go to R2, and cvStorageKey never mints those).
use ecomate_integrations::seams::ObjectStorage;
use std::path::PathBuf;
use uuid::Uuid;

pub(crate) const CV_STORAGE_PREFIX: &str = "private-local/cvs/";
pub(crate) const CV_MAX_BYTES: usize = 5 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CvKind {
    Pdf,
    Doc,
    Docx,
}

impl CvKind {
    pub(crate) fn ext(self) -> &'static str {
        match self {
            CvKind::Pdf => ".pdf",
            CvKind::Doc => ".doc",
            CvKind::Docx => ".docx",
        }
    }
    pub(crate) fn mime(self) -> &'static str {
        match self {
            CvKind::Pdf => "application/pdf",
            CvKind::Doc => "application/msword",
            CvKind::Docx => {
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            }
        }
    }
}

/// Node detectCvKind: magic bytes only, client MIME never trusted.
pub(crate) fn detect_cv_kind(buffer: &[u8]) -> Option<CvKind> {
    if buffer.starts_with(&[0x25, 0x50, 0x44, 0x46]) {
        Some(CvKind::Pdf) // %PDF
    } else if buffer.starts_with(&[0xd0, 0xcf, 0x11, 0xe0]) {
        Some(CvKind::Doc) // OLE2
    } else if buffer.starts_with(&[0x50, 0x4b, 0x03, 0x04]) {
        Some(CvKind::Docx) // ZIP local header
    } else {
        None
    }
}

fn ext_of_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    match base.rfind('.') {
        // Node path.extname: a leading-dot file has no extension.
        Some(i) if i > 0 => base[i..].to_lowercase(),
        _ => String::new(),
    }
}

/// Node validateCvBuffer: extension allowlist AND magic bytes must
/// agree; 5MB cap. Err = exact BadRequest message.
pub(crate) fn validate_cv_buffer(buffer: &[u8], original_name: &str) -> Result<CvKind, String> {
    if buffer.is_empty() {
        return Err("CV file is empty".into());
    }
    if buffer.len() > CV_MAX_BYTES {
        return Err("CV must be 5 MB or smaller".into());
    }
    let expected = match ext_of_name(original_name).as_str() {
        ".pdf" => CvKind::Pdf,
        ".doc" => CvKind::Doc,
        ".docx" => CvKind::Docx,
        _ => return Err("CV must be a PDF, DOC or DOCX file".into()),
    };
    let Some(kind) = detect_cv_kind(buffer) else {
        return Err("CV file contents do not match a PDF, DOC or DOCX document".into());
    };
    if kind != expected {
        return Err("CV file extension does not match its contents".into());
    }
    Ok(kind)
}

/// Node cvStorageKey: randomised, user filename never on disk.
pub(crate) fn cv_storage_key(kind: CvKind) -> String {
    format!("{CV_STORAGE_PREFIX}{}{}", Uuid::new_v4(), kind.ext())
}

fn private_local_storage() -> ObjectStorage {
    // Same root rule as tenant_backup/storage.rs (Node
    // privateBackupPath): BACKUP_STORAGE_DIR else <cwd>/backup-storage.
    let root = std::env::var("BACKUP_STORAGE_DIR")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("backup-storage"));
    ObjectStorage::local(root)
}

/// Node storeBackupStream(private-local key).
pub(crate) async fn store_cv(key: &str, buffer: Vec<u8>, mime: &str) -> Result<(), String> {
    private_local_storage().put(key, buffer, mime).await
}

#[cfg(test)]
async fn store_cv_in(
    storage: &ObjectStorage,
    key: &str,
    buffer: Vec<u8>,
    mime: &str,
) -> Result<(), String> {
    storage.put(key, buffer, mime).await
}

/// Node readBackupStream(private-local key); Err = not-found leg
/// (caller maps to Node's 404 'CV file not found in storage').
pub(crate) async fn read_cv(key: &str) -> Result<Vec<u8>, String> {
    private_local_storage().get(key).await
}

/// Node deleteBackup(private-local key): ENOENT is success.
pub(crate) async fn delete_cv_file(key: &str) -> Result<(), String> {
    private_local_storage().delete(key).await
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn validate_magic_and_extension() {
        assert_eq!(
            validate_cv_buffer(b"%PDF-1.7 body", "cv.pdf").unwrap(),
            CvKind::Pdf
        );
        assert_eq!(
            validate_cv_buffer(&[0xd0, 0xcf, 0x11, 0xe0, 1], "cv.DOC").unwrap(),
            CvKind::Doc
        );
        assert_eq!(
            validate_cv_buffer(&[0x50, 0x4b, 0x03, 0x04, 1], "cv.docx").unwrap(),
            CvKind::Docx
        );
        assert_eq!(
            validate_cv_buffer(b"", "cv.pdf").unwrap_err(),
            "CV file is empty"
        );
        assert_eq!(
            validate_cv_buffer(b"%PDF", "cv.exe").unwrap_err(),
            "CV must be a PDF, DOC or DOCX file"
        );
        assert_eq!(
            validate_cv_buffer(b"MZ....", "cv.pdf").unwrap_err(),
            "CV file contents do not match a PDF, DOC or DOCX document"
        );
        assert_eq!(
            validate_cv_buffer(&[0x50, 0x4b, 0x03, 0x04], "cv.pdf").unwrap_err(),
            "CV file extension does not match its contents"
        );
        let big = vec![0u8; CV_MAX_BYTES + 1];
        assert_eq!(
            validate_cv_buffer(&big, "cv.pdf").unwrap_err(),
            "CV must be 5 MB or smaller"
        );
    }

    #[test]
    fn storage_key_shape() {
        let k = cv_storage_key(CvKind::Pdf);
        assert!(k.starts_with("private-local/cvs/"));
        assert!(k.ends_with(".pdf"));
        assert_ne!(k, cv_storage_key(CvKind::Pdf));
    }

    #[tokio::test]
    async fn store_read_delete_round_trip() {
        let root = std::env::temp_dir().join(format!("cv-test-{}", Uuid::new_v4()));
        let storage = ObjectStorage::local(root.clone());
        let key = cv_storage_key(CvKind::Pdf);
        store_cv_in(&storage, &key, b"%PDF-hello".to_vec(), "application/pdf")
            .await
            .unwrap();
        assert_eq!(storage.get(&key).await.unwrap(), b"%PDF-hello");
        storage.delete(&key).await.unwrap();
        assert!(storage.get(&key).await.is_err());
        // Delete again: ENOENT = success (Node deleteBackup).
        storage.delete(&key).await.unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }
}
