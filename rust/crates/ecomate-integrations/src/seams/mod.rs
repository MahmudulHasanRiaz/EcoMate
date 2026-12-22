//! Seam IO bodies (wave 16): cipher, object storage, platform
//! relay. Trait seams live in ecomate-api / ecomate-worker;
//! adapters there wrap these bodies. No live call at construction.

pub mod cipher;
pub mod relay;
pub mod storage;

pub use cipher::AppCipher;
pub use relay::{PlatformRelay, RelayError, RelayOutcome};
pub use storage::{ObjectStorage, S3Config};
