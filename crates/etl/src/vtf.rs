use crate::{le16, le32, le_i32};

#[derive(Debug, Clone)]
pub struct VtfHeader {
    pub major: u32,
    pub minor: u32,
    pub width: u32,
    pub height: u32,
    pub high_res_format: i32,
    pub mip_count: u32,
    pub high_res_offset: usize,
}

pub struct ConvertedVtf {
    pub pixels: Vec<u8>,
    pub format: &'static str,
    pub row_pitch: u32,
    pub header: VtfHeader,
}

// "id name raw_bpp" entries; raw_bpp 0 = block compressed/unsupported.
const FORMATS: &str = "0 RGBA8888 4;1 ABGR8888 4;2 RGB888 3;3 BGR888 3;\
4 RGB565 2;5 I8 1;6 IA88 2;7 P8 1;8 A8 1;11 ARGB8888 4;12 BGRA8888 4;\
13 DXT1 0;14 DXT3 0;15 DXT5 0;16 BGRX8888 4;17 BGR565 2;\
20 DXT1_ONEBITALPHA 0;24 RGBA16161616F 8;25 RGBA16161616 8;\
37 ATI2N 0;38 ATI1N 0";

// Output channel source byte index; 4 = constant 255.
const SWIZZLE: &[(i32, [u8; 4])] = &[
    (0, [0, 1, 2, 3]),
    (1, [3, 2, 1, 0]),
    (11, [1, 2, 3, 0]),
    (12, [2, 1, 0, 3]),
    (16, [2, 1, 0, 4]),
    (2, [0, 1, 2, 4]),
    (3, [2, 1, 0, 4]),
    (5, [0, 0, 0, 4]),
    (6, [0, 0, 0, 1]),
    (8, [4, 4, 4, 0]),
    (25, [1, 3, 5, 7]),
];

fn fmt_info(fmt: i32) -> Option<(&'static str, usize)> {
    FORMATS.split(';').find_map(|e| {
        let mut it = e.split(' ');
        let id: i32 = it.next()?.parse().ok()?;
        let name = it.next()?;
        let bpp: usize = it.next()?.parse().ok()?;
        (id == fmt).then_some((name, bpp))
    })
}

pub fn format_name(fmt: i32) -> &'static str {
    fmt_info(fmt).map(|x| x.0).unwrap_or("UNKNOWN")
}

pub fn mip_size(fmt: i32, w: u32, h: u32) -> Result<usize, String> {
    let (wu, hu) = (w.max(1) as usize, h.max(1) as usize);
    let (bw, bh) = ((wu + 3) / 4, (hu + 3) / 4);
    if matches!(fmt, 13 | 14 | 15 | 20) {
        let bb = if matches!(fmt, 13 | 20) { 8 } else { 16 };
        return Ok(bw * bh * bb);
    }
    if matches!(fmt, 37 | 38) {
        return Ok(bw * bh * if fmt == 37 { 16 } else { 8 });
    }
    let bpp = fmt_info(fmt).map(|x| x.1).filter(|&b| b > 0);
    let bpp = bpp.ok_or_else(|| format!("bad VTF format {fmt}"))?;
    let n = wu.checked_mul(hu).and_then(|n| n.checked_mul(bpp));
    n.ok_or("VTF dimensions overflow".into())
}

pub fn parse_vtf(data: &[u8]) -> Result<VtfHeader, String> {
    if data.len() < 64 || &data[0..4] != b"VTF\0" {
        return Err("bad VTF signature".into());
    }
    let (major, minor) = (le32(data, 4)?, le32(data, 8)?);
    if major != 7 || minor > 5 {
        return Err(format!("unsupported VTF {major}.{minor}"));
    }
    let hsize = le32(data, 12)? as usize;
    let (width, height) = (le16(data, 16)? as u32, le16(data, 18)? as u32);
    let frames = le16(data, 24)? as u32;
    let high_res_format = le_i32(data, 52)?;
    let mip_count = *data.get(56).ok_or("truncated VTF mips")? as u32;
    let low_fmt = le_i32(data, 57)?;
    let low_w = *data.get(61).ok_or("truncated VTF lowres")? as u32;
    let low_h = *data.get(62).ok_or("truncated VTF lowres")? as u32;
    let depth = if minor >= 2 { le16(data, 63)? as u32 } else { 1 };
    if width == 0 || height == 0 || mip_count == 0 || frames == 0 {
        return Err("zero VTF dims/frames/mips".into());
    }
    if depth != 1 {
        return Err(format!("VTF depth {depth} unsupported"));
    }
    if hsize > data.len() {
        return Err("VTF header past EOF".into());
    }
    let high_res_offset = if minor >= 3 {
        let n = le_i32(data, 68)?;
        if n < 0 || 80 + 8 * n as usize != hsize {
            return Err(format!("bad VTF resources n={n} hs={hsize}"));
        }
        let mut off = None;
        for i in 0..n as usize {
            let p = 80 + i * 8;
            let tag = data[p] as u32
                | (data[p + 1] as u32) << 8
                | (data[p + 2] as u32) << 16;
            if tag == 0x30 {
                off = Some(le32(data, p + 4)? as usize);
            }
        }
        off.ok_or("VTF missing image tag 0x30")?
    } else {
        let mut low = 0;
        if low_fmt >= 0 && low_w > 0 && low_h > 0 {
            low = mip_size(low_fmt, low_w, low_h)?;
        }
        hsize.checked_add(low).ok_or("VTF lowres offset")?
    };
    let mip0 = mip_size(high_res_format, width, height)?;
    let end = high_res_offset.checked_add(mip0);
    if high_res_offset < hsize || end.ok_or("mip offset")? > data.len() {
        let msg = format!("VTF mip0 OOB off={high_res_offset} size={mip0}");
        return Err(msg);
    }
    Ok(VtfHeader {
        major,
        minor,
        width,
        height,
        high_res_format,
        mip_count,
        high_res_offset,
    })
}

fn expand565(v: u16) -> [u8; 3] {
    let (r, g, b) =
        (((v >> 11) & 31) as u32, ((v >> 5) & 63) as u32, (v & 31) as u32);
    let c = [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
    [c[0] as u8, c[1] as u8, c[2] as u8]
}

fn color_block(block: &[u8], four: bool) -> [[u8; 4]; 4] {
    let c0 = u16::from_le_bytes([block[0], block[1]]);
    let c1 = u16::from_le_bytes([block[2], block[3]]);
    let (a, b) = (expand565(c0), expand565(c1));
    let mut pal = [[0u8; 4]; 4];
    let interp = c0 > c1 || four;
    for i in 0..3 {
        pal[0][i] = a[i];
        pal[1][i] = b[i];
        if interp {
            pal[2][i] = ((2 * a[i] as u16 + b[i] as u16) / 3) as u8;
            pal[3][i] = ((a[i] as u16 + 2 * b[i] as u16) / 3) as u8;
        } else {
            pal[2][i] = ((a[i] as u16 + b[i] as u16) / 2) as u8;
        }
    }
    let alphas = if interp { [255, 255, 255, 255] } else { [255, 255, 255, 0] };
    for i in 0..4 {
        pal[i][3] = alphas[i];
    }
    pal
}

fn decode_dxt_block(fmt: i32, block: &[u8]) -> [[u8; 4]; 16] {
    let mut out = [[0u8; 4]; 16];
    let mut al = [255u8; 16];
    let color = if matches!(fmt, 13 | 20) {
        &block[0..8]
    } else {
        if fmt == 14 {
            let bits = u64::from_le_bytes(block[0..8].try_into().unwrap());
            for (i, a) in al.iter_mut().enumerate() {
                *a = (((bits >> (4 * i)) & 0xf) as u8) * 17;
            }
        } else {
            let (a0, a1) = (block[0] as u16, block[1] as u16);
            let mut ap = [0u8; 8];
            ap[0] = a0 as u8;
            ap[1] = a1 as u8;
            let (a0, a1) = (a0 as i32, a1 as i32);
            let (n, den) = if a0 > a1 { (6, 7) } else { (4, 5) };
            for i in 0..n {
                let v = a0 * (n - i) + a1 * (1 + i) + den / 2;
                ap[2 + i as usize] = (v / den) as u8;
            }
            if a0 <= a1 {
                ap[6] = 0;
                ap[7] = 255;
            }
            let mut bits = 0u64;
            for i in 0..6 {
                bits |= (block[2 + i] as u64) << (8 * i);
            }
            for (i, a) in al.iter_mut().enumerate() {
                *a = ap[((bits >> (3 * i)) & 7) as usize];
            }
        }
        &block[8..16]
    };
    let pal = color_block(color, !matches!(fmt, 13 | 20));
    let idx = u32::from_le_bytes(color[4..8].try_into().unwrap());
    let dxt1 = matches!(fmt, 13 | 20);
    for i in 0..16 {
        out[i] = pal[((idx >> (2 * i)) & 3) as usize];
        if !dxt1 {
            out[i][3] = al[i];
        }
    }
    out
}

fn raw_pixel(fmt: i32, s: &[u8]) -> Result<[u8; 4], String> {
    let x = SWIZZLE.iter().find(|x| x.0 == fmt);
    let x = x.ok_or_else(|| format!("unsupported raw VTF format {fmt}"))?;
    let mut p = [0u8; 4];
    for c in 0..4 {
        p[c] = if x.1[c] == 4 { 255 } else { s[x.1[c] as usize] };
    }
    Ok(p)
}

pub fn decode_rgba8(
    fmt: i32,
    src: &[u8],
    w: u32,
    h: u32,
) -> Result<Vec<u8>, String> {
    let (wu, hu) = (w as usize, h as usize);
    let n = wu.checked_mul(hu).ok_or("VTF pixel overflow")?;
    let mut out = vec![0u8; n.checked_mul(4).ok_or("VTF output overflow")?];
    if matches!(fmt, 13 | 14 | 15 | 20) {
        let bb = if matches!(fmt, 13 | 20) { 8 } else { 16 };
        let (bw, bh) = ((wu + 3) / 4, (hu + 3) / 4);
        if src.len() < bw * bh * bb {
            return Err(format!(
                "DXT too short: {} < {}",
                src.len(),
                bw * bh * bb
            ));
        }
        let mut off = 0;
        for by in 0..bh {
            for bx in 0..bw {
                let px = decode_dxt_block(fmt, &src[off..off + bb]);
                off += bb;
                for i in 0..16 {
                    let (x, y) = (bx * 4 + i % 4, by * 4 + i / 4);
                    if x < wu && y < hu {
                        let d = (y * wu + x) * 4;
                        out[d..d + 4].copy_from_slice(&px[i]);
                    }
                }
            }
        }
        return Ok(out);
    }
    let bpp = fmt_info(fmt).map(|x| x.1).filter(|&b| b > 0);
    let bpp = bpp.ok_or_else(|| format!("bad VTF format {fmt}"))?;
    if src.len() < n * bpp {
        return Err(format!("raw VTF too short: {} < {}", src.len(), n * bpp));
    }
    for i in 0..n {
        let p = raw_pixel(fmt, &src[i * bpp..(i + 1) * bpp])?;
        out[i * 4..(i + 1) * 4].copy_from_slice(&p);
    }
    Ok(out)
}

pub fn convert_vtf(data: &[u8]) -> Result<ConvertedVtf, String> {
    let header = parse_vtf(data)?;
    let mip0 = mip_size(header.high_res_format, header.width, header.height)?;
    let src = &data[header.high_res_offset..header.high_res_offset + mip0];
    let (pixels, format, row_pitch) = if header.high_res_format == 24 {
        let pitch = header.width.checked_mul(8).ok_or("row pitch")?;
        (src.to_vec(), "rgba16float", pitch)
    } else {
        let px = decode_rgba8(
            header.high_res_format,
            src,
            header.width,
            header.height,
        )?;
        let pitch = header.width.checked_mul(4).ok_or("row pitch")?;
        (px, "rgba8unorm", pitch)
    };
    Ok(ConvertedVtf { pixels, format, row_pitch, header })
}
