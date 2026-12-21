//! Media pure logic: magic bytes, upload caps, folders,
//! resize validation. Node: media/upload/images modules.

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::MediaError;
pub use model::{
    MAX_BULK_FILES, MAX_FOLDER_DEPTH, MAX_FOLDER_SEGMENT_LENGTH, MAX_UPLOAD_BYTES, MediaCategory,
    ResizeFit, ResizeParams,
};
pub use rules::{
    category_of_media, is_not_modified, normalize_folder, validate_bulk_count,
    validate_magic_bytes, validate_resize_params, validate_upload,
};
