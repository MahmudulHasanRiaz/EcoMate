//! Image resize codec (wave 28). No image crate exists in the
//! workspace (Cargo.lock has no image/png/jpeg/webp decoder);
//! PNG is decoded/encoded here over the existing `flate2` dep
//! (zlib IDAT, all filters, color types 0/2/3/4/6, bit depths
//! 1/2/4/8/16, non-interlaced) and BMP (24/32bpp uncompressed)
//! is decoded directly. Output is always PNG. Other formats
//! (jpeg/webp/gif/avif/heic, interlaced PNG) return a named
//! codec error the handler maps to honest 501 — never a fake
//! resized body. Scaling is bilinear; fit modes follow sharp.

use std::io::{Read, Write};

use ecomate_domain::media::ResizeFit;

#[derive(Debug)]
pub struct RgbaImage {
    pub width: u32,
    pub height: u32,
    /// RGBA8, row-major.
    pub pixels: Vec<u8>,
}

const MAX_PIXELS: u64 = 25_000_000;

fn check_dims(w: u32, h: u32) -> Result<(), String> {
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err(format!("image dimensions {w}x{h} are not supported"));
    }
    Ok(())
}

// ---- PNG decode ----

fn paeth(a: i32, b: i32, c: i32) -> u8 {
    let p = a + b - c;
    let (pa, pb, pc) = ((p - a).abs(), (p - b).abs(), (p - c).abs());
    if pa <= pb && pa <= pc {
        a as u8
    } else if pb <= pc {
        b as u8
    } else {
        c as u8
    }
}

pub fn decode_png(data: &[u8]) -> Result<RgbaImage, String> {
    if data.len() < 8 || &data[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("not a PNG image".into());
    }
    let (mut width, mut height, mut bit_depth, mut color_type, mut interlace) =
        (0u32, 0u32, 0u8, 0u8, 0u8);
    let mut palette: Vec<[u8; 3]> = Vec::new();
    let mut trns: Vec<u8> = Vec::new();
    let mut idat: Vec<u8> = Vec::new();
    let mut pos = 8usize;
    while pos + 8 <= data.len() {
        let len = u32::from_be_bytes(
            data[pos..pos + 4]
                .try_into()
                .map_err(|_| "corrupt PNG".to_string())?,
        ) as usize;
        let kind = &data[pos + 4..pos + 8];
        let start = pos + 8;
        let end = start.checked_add(len).ok_or("corrupt PNG")?;
        if end > data.len() {
            return Err("corrupt PNG (truncated chunk)".into());
        }
        let chunk = &data[start..end];
        match kind {
            b"IHDR" if len >= 13 => {
                width = u32::from_be_bytes(chunk[0..4].try_into().map_err(|_| "corrupt PNG")?);
                height = u32::from_be_bytes(chunk[4..8].try_into().map_err(|_| "corrupt PNG")?);
                bit_depth = chunk[8];
                color_type = chunk[9];
                interlace = chunk[12];
            }
            b"PLTE" => {
                palette = chunk
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .map(|c| [c[0], c[1], c[2]])
                    .collect();
            }
            b"tRNS" => trns = chunk.to_vec(),
            b"IDAT" => idat.extend_from_slice(chunk),
            b"IEND" => break,
            _ => {}
        }
        pos = end + 4; // skip CRC (decode is best-effort, Node sharp validates)
    }
    check_dims(width, height)?;
    if interlace != 0 {
        return Err("interlaced PNG resize codec".into());
    }
    let channels: usize = match color_type {
        0 => 1,
        2 => 3,
        3 => 1,
        4 => 2,
        6 => 4,
        _ => return Err(format!("PNG color type {color_type} resize codec")),
    };
    if !matches!(bit_depth, 1 | 2 | 4 | 8 | 16) || (channels > 1 && bit_depth < 8) {
        return Err(format!("PNG bit depth {bit_depth} resize codec"));
    }
    let raw = {
        let mut out = Vec::new();
        flate2::read::ZlibDecoder::new(&idat[..])
            .read_to_end(&mut out)
            .map_err(|_| "corrupt PNG (zlib)".to_string())?;
        out
    };
    let bits_per_pixel = channels * usize::from(bit_depth);
    let row_bytes = (width as usize * bits_per_pixel).div_ceil(8);
    let bpp = bits_per_pixel.div_ceil(8).max(1);
    if raw.len() < (row_bytes + 1) * height as usize {
        return Err("corrupt PNG (short image data)".into());
    }
    // Unfilter.
    let mut rows: Vec<u8> = Vec::with_capacity(row_bytes * height as usize);
    let mut prev: Vec<u8> = vec![0; row_bytes];
    for y in 0..height as usize {
        let off = y * (row_bytes + 1);
        let filter = raw[off];
        let line = &raw[off + 1..off + 1 + row_bytes];
        let mut cur = vec![0u8; row_bytes];
        for x in 0..row_bytes {
            let left = if x >= bpp { cur[x - bpp] } else { 0 };
            let up = prev[x];
            let up_left = if x >= bpp { prev[x - bpp] } else { 0 };
            cur[x] = match filter {
                0 => line[x],
                1 => line[x].wrapping_add(left),
                2 => line[x].wrapping_add(up),
                3 => line[x].wrapping_add(((u16::from(left) + u16::from(up)) / 2) as u8),
                4 => {
                    line[x].wrapping_add(paeth(i32::from(left), i32::from(up), i32::from(up_left)))
                }
                _ => return Err("corrupt PNG (filter)".into()),
            };
        }
        rows.extend_from_slice(&cur);
        prev = cur;
    }
    // Expand samples to RGBA8.
    let sample = |row: &[u8], idx: usize| -> u16 {
        match bit_depth {
            16 => u16::from_be_bytes([row[idx * 2], row[idx * 2 + 1]]),
            8 => u16::from(row[idx]),
            bd => {
                let per_byte = 8 / usize::from(bd);
                let byte = row[idx / per_byte];
                let shift = 8 - usize::from(bd) * (idx % per_byte + 1);
                u16::from((byte >> shift) & ((1u8 << bd) - 1))
            }
        }
    };
    let to8 = |v: u16| -> u8 {
        match bit_depth {
            16 => (v >> 8) as u8,
            8 => v as u8,
            bd => {
                let max = (1u16 << bd) - 1;
                (v * 255 / max) as u8
            }
        }
    };
    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    for y in 0..height as usize {
        let row = &rows[y * row_bytes..(y + 1) * row_bytes];
        for x in 0..width as usize {
            let base = x * channels;
            let out = (y * width as usize + x) * 4;
            let (r, g, b, a) = match color_type {
                0 => {
                    let v = to8(sample(row, base));
                    (v, v, v, 255)
                }
                2 => (
                    to8(sample(row, base)),
                    to8(sample(row, base + 1)),
                    to8(sample(row, base + 2)),
                    255,
                ),
                3 => {
                    let idx = sample(row, base) as usize;
                    let c = palette.get(idx).copied().unwrap_or([0, 0, 0]);
                    (c[0], c[1], c[2], trns.get(idx).copied().unwrap_or(255))
                }
                4 => {
                    let v = to8(sample(row, base));
                    (v, v, v, to8(sample(row, base + 1)))
                }
                _ => (
                    to8(sample(row, base)),
                    to8(sample(row, base + 1)),
                    to8(sample(row, base + 2)),
                    to8(sample(row, base + 3)),
                ),
            };
            pixels[out..out + 4].copy_from_slice(&[r, g, b, a]);
        }
    }
    Ok(RgbaImage {
        width,
        height,
        pixels,
    })
}

// ---- BMP decode (24/32bpp BI_RGB) ----

pub fn decode_bmp(data: &[u8]) -> Result<RgbaImage, String> {
    let u16le = |o: usize| -> Result<u16, String> {
        data.get(o..o + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .ok_or_else(|| "corrupt BMP".to_string())
    };
    let u32le = |o: usize| -> Result<u32, String> {
        data.get(o..o + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .ok_or_else(|| "corrupt BMP".to_string())
    };
    if data.len() < 54 || &data[..2] != b"BM" {
        return Err("not a BMP image".into());
    }
    let data_off = u32le(10)? as usize;
    let width = u32le(18)? as i32;
    let height_raw = u32le(22)? as i32;
    let bpp = u16le(28)?;
    let compression = u32le(30)?;
    if width <= 0 || height_raw == 0 || !matches!(bpp, 24 | 32) || compression != 0 {
        return Err(format!(
            "BMP {bpp}bpp compression {compression} resize codec"
        ));
    }
    let (w, h) = (width as u32, height_raw.unsigned_abs());
    check_dims(w, h)?;
    let top_down = height_raw < 0;
    let stride = (bpp as usize * w as usize).div_ceil(32) * 4;
    let mut pixels = vec![0u8; w as usize * h as usize * 4];
    for y in 0..h as usize {
        let src_y = if top_down { y } else { h as usize - 1 - y };
        let row_off = data_off + src_y * stride;
        for x in 0..w as usize {
            let px = row_off + x * (bpp as usize / 8);
            let bgr = data
                .get(px..px + 3)
                .ok_or_else(|| "corrupt BMP (short data)".to_string())?;
            let a = if bpp == 32 {
                data.get(px + 3).copied().unwrap_or(255)
            } else {
                255
            };
            let out = (y * w as usize + x) * 4;
            pixels[out..out + 4].copy_from_slice(&[bgr[2], bgr[1], bgr[0], a]);
        }
    }
    Ok(RgbaImage {
        width: w,
        height: h,
        pixels,
    })
}

pub fn decode_image(data: &[u8]) -> Result<RgbaImage, String> {
    if data.starts_with(b"\x89PNG") {
        decode_png(data)
    } else if data.starts_with(b"BM") {
        decode_bmp(data)
    } else {
        let kind = if data.starts_with(&[0xFF, 0xD8]) {
            "image/jpeg"
        } else if data.starts_with(b"GIF8") {
            "image/gif"
        } else if data.len() > 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
            "image/webp"
        } else if data.len() > 12 && &data[4..8] == b"ftyp" {
            "image/avif/heic"
        } else {
            "unknown format"
        };
        Err(format!("{kind} resize codec"))
    }
}

// ---- scale (bilinear) + fit ----

fn scale(img: &RgbaImage, dst_w: u32, dst_h: u32) -> RgbaImage {
    let (sw, sh) = (img.width as f64, img.height as f64);
    let mut pixels = vec![0u8; dst_w as usize * dst_h as usize * 4];
    for y in 0..dst_h {
        let src_y = ((f64::from(y) + 0.5) * sh / f64::from(dst_h) - 0.5).clamp(0.0, sh - 1.0);
        let y0 = src_y.floor() as u32;
        let y1 = (y0 + 1).min(img.height - 1);
        let fy = src_y - f64::from(y0);
        for x in 0..dst_w {
            let src_x = ((f64::from(x) + 0.5) * sw / f64::from(dst_w) - 0.5).clamp(0.0, sw - 1.0);
            let x0 = src_x.floor() as u32;
            let x1 = (x0 + 1).min(img.width - 1);
            let fx = src_x - f64::from(x0);
            let px = |xx: u32, yy: u32, c: usize| -> f64 {
                f64::from(img.pixels[(yy as usize * img.width as usize + xx as usize) * 4 + c])
            };
            let out = (y as usize * dst_w as usize + x as usize) * 4;
            for c in 0..4 {
                let top = px(x0, y0, c) * (1.0 - fx) + px(x1, y0, c) * fx;
                let bottom = px(x0, y1, c) * (1.0 - fx) + px(x1, y1, c) * fx;
                pixels[out + c] = (top * (1.0 - fy) + bottom * fy).round() as u8;
            }
        }
    }
    RgbaImage {
        width: dst_w,
        height: dst_h,
        pixels,
    }
}

fn crop_center(img: &RgbaImage, w: u32, h: u32) -> RgbaImage {
    let ox = (img.width - w) / 2;
    let oy = (img.height - h) / 2;
    let mut pixels = vec![0u8; w as usize * h as usize * 4];
    for y in 0..h as usize {
        let src = ((oy as usize + y) * img.width as usize + ox as usize) * 4;
        let dst = y * w as usize * 4;
        pixels[dst..dst + w as usize * 4].copy_from_slice(&img.pixels[src..src + w as usize * 4]);
    }
    RgbaImage {
        width: w,
        height: h,
        pixels,
    }
}

fn letterbox(img: &RgbaImage, w: u32, h: u32) -> RgbaImage {
    let ox = (w - img.width) / 2;
    let oy = (h - img.height) / 2;
    let mut pixels = vec![0u8; w as usize * h as usize * 4];
    for y in 0..img.height as usize {
        let src = y * img.width as usize * 4;
        let dst = ((oy as usize + y) * w as usize + ox as usize) * 4;
        pixels[dst..dst + img.width as usize * 4]
            .copy_from_slice(&img.pixels[src..src + img.width as usize * 4]);
    }
    RgbaImage {
        width: w,
        height: h,
        pixels,
    }
}

/// sharp resize semantics: one dimension preserves aspect;
/// both + fit (default cover). Output capped at MAX_PIXELS.
pub fn resize_image(
    img: &RgbaImage,
    width: Option<i64>,
    height: Option<i64>,
    fit: Option<ResizeFit>,
) -> Result<RgbaImage, String> {
    let (sw, sh) = (f64::from(img.width), f64::from(img.height));
    let round = |v: f64| -> u32 { v.round().max(1.0) as u32 };
    let out = match (width, height) {
        (None, None) => scale(img, img.width, img.height),
        (Some(w), None) => scale(img, w as u32, round(sh * w as f64 / sw)),
        (None, Some(h)) => scale(img, round(sw * h as f64 / sh), h as u32),
        (Some(w), Some(h)) => {
            let (w, h) = (w as u32, h as u32);
            match fit.unwrap_or(ResizeFit::Cover) {
                ResizeFit::Fill => scale(img, w, h),
                ResizeFit::Cover => {
                    let ratio = (f64::from(w) / sw).max(f64::from(h) / sh);
                    let scaled = scale(img, round(sw * ratio).max(w), round(sh * ratio).max(h));
                    crop_center(&scaled, w, h)
                }
                ResizeFit::Contain => {
                    let ratio = (f64::from(w) / sw).min(f64::from(h) / sh);
                    let scaled = scale(img, round(sw * ratio).min(w), round(sh * ratio).min(h));
                    letterbox(&scaled, w, h)
                }
                ResizeFit::Inside => {
                    let ratio = (f64::from(w) / sw).min(f64::from(h) / sh);
                    scale(img, round(sw * ratio), round(sh * ratio))
                }
                ResizeFit::Outside => {
                    let ratio = (f64::from(w) / sw).max(f64::from(h) / sh);
                    scale(img, round(sw * ratio), round(sh * ratio))
                }
            }
        }
    };
    check_dims(out.width, out.height)?;
    Ok(out)
}

// ---- PNG encode ----

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], body: &[u8]) {
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    let mut crc_data = Vec::with_capacity(4 + body.len());
    crc_data.extend_from_slice(kind);
    crc_data.extend_from_slice(body);
    out.extend_from_slice(&crc32(&crc_data).to_be_bytes());
}

pub fn encode_png(img: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut raw = Vec::with_capacity((img.width as usize * 4 + 1) * img.height as usize);
    for y in 0..img.height as usize {
        raw.push(0); // filter None
        let row = &img.pixels[y * img.width as usize * 4..(y + 1) * img.width as usize * 4];
        raw.extend_from_slice(row);
    }
    let mut idat = Vec::new();
    flate2::write::ZlibEncoder::new(&mut idat, flate2::Compression::default())
        .write_all(&raw)
        .map_err(|_| "PNG encode failed".to_string())?;
    let mut out = Vec::new();
    out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&img.width.to_be_bytes());
    ihdr.extend_from_slice(&img.height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    chunk(&mut out, b"IHDR", &ihdr);
    chunk(&mut out, b"IDAT", &idat);
    chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn fixture(w: u32, h: u32) -> RgbaImage {
        let mut pixels = Vec::new();
        for y in 0..h {
            for x in 0..w {
                pixels.extend_from_slice(&[(x * 40) as u8, (y * 40) as u8, 128, 255]);
            }
        }
        RgbaImage {
            width: w,
            height: h,
            pixels,
        }
    }

    #[test]
    fn png_roundtrip_and_resize() {
        let img = fixture(4, 2);
        let png = encode_png(&img).unwrap();
        let back = decode_png(&png).unwrap();
        assert_eq!((back.width, back.height), (4, 2));
        assert_eq!(back.pixels, img.pixels);
        let small = resize_image(&img, Some(2), None, None).unwrap();
        assert_eq!((small.width, small.height), (2, 1));
        let cover = resize_image(&img, Some(2), Some(2), Some(ResizeFit::Cover)).unwrap();
        assert_eq!((cover.width, cover.height), (2, 2));
        let contain = resize_image(&img, Some(4), Some(4), Some(ResizeFit::Contain)).unwrap();
        assert_eq!((contain.width, contain.height), (4, 4));
        // Letterbox rows are transparent.
        assert_eq!(contain.pixels[3], 0);
        let inside = resize_image(&img, Some(2), Some(2), Some(ResizeFit::Inside)).unwrap();
        assert_eq!((inside.width, inside.height), (2, 1));
    }

    #[test]
    fn bmp_and_unknown_codec() {
        // 2x1 24bpp bottom-up BMP.
        let mut bmp = vec![0u8; 54 + 8];
        bmp[..2].copy_from_slice(b"BM");
        bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&2i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&1i32.to_le_bytes());
        bmp[28..30].copy_from_slice(&24u16.to_le_bytes());
        // BGR pixels: red, green + padding.
        bmp[54..62].copy_from_slice(&[0, 0, 255, 0, 255, 0, 0, 0]);
        let img = decode_bmp(&bmp).unwrap();
        assert_eq!(&img.pixels[..8], &[255, 0, 0, 255, 0, 255, 0, 255]);
        assert!(
            decode_image(&[0xFF, 0xD8, 0xFF])
                .unwrap_err()
                .contains("jpeg")
        );
    }
}
