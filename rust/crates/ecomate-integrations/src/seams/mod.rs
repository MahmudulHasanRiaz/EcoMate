//! Seam IO bodies (wave 16): cipher, object storage, platform
//! relay, direct SMTP. Trait seams live in ecomate-api / ecomate-worker;
//! adapters there wrap these bodies. No live call at construction.

pub mod cipher;
pub mod relay;
pub mod smtp;
pub mod storage;

pub use cipher::AppCipher;
pub use relay::{PlatformRelay, RelayError, RelayOutcome, normalize_platform_base};
pub use smtp::{SmtpMail, SmtpServer, SmtpTls, sanitize_smtp_error, send_smtp};
pub use storage::{ObjectStorage, S3Config};
