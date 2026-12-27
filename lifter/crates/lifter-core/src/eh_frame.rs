//! Minimal .eh_frame (DWARF CFI) parser: extracts FDE pc ranges (function boundaries).
//! Supports the pointer encodings emitted by GCC/Clang for i386 ELF (pcrel+sdata4 etc).
//! CIE instructions and LSDA contents are skipped (boundaries only).

use std::collections::BTreeMap;

use crate::elf::Elf32;

#[derive(Debug, Clone, Copy)]
pub struct Fde {
    pub start: u32,
    pub end: u32,
}

#[derive(Debug, Clone, Copy)]
struct Cie {
    fde_encoding: u8,
    has_z: bool,
}

fn rd_u32(d: &[u8], p: usize) -> Result<u32, String> {
    d.get(p..p + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| format!("eh_frame truncated u32 at {p:#x}"))
}
fn rd_u16(d: &[u8], p: usize) -> Result<u16, String> {
    d.get(p..p + 2)
        .map(|s| u16::from_le_bytes([s[0], s[1]]))
        .ok_or_else(|| format!("eh_frame truncated u16 at {p:#x}"))
}
fn rd_u64(d: &[u8], p: usize) -> Result<u64, String> {
    d.get(p..p + 8)
        .map(|s| u64::from_le_bytes(s.try_into().unwrap()))
        .ok_or_else(|| format!("eh_frame truncated u64 at {p:#x}"))
}
fn uleb(d: &[u8], p: &mut usize) -> Result<u64, String> {
    let mut v = 0u64;
    let mut shift = 0;
    loop {
        let b = *d.get(*p).ok_or("eh_frame truncated uleb")?;
        *p += 1;
        v |= ((b & 0x7f) as u64) << shift;
        if b & 0x80 == 0 {
            return Ok(v);
        }
        shift += 7;
        if shift > 63 {
            return Err("eh_frame uleb overflow".into());
        }
    }
}
fn sleb(d: &[u8], p: &mut usize) -> Result<i64, String> {
    let mut v = 0i64;
    let mut shift = 0;
    loop {
        let b = *d.get(*p).ok_or("eh_frame truncated sleb")?;
        *p += 1;
        v |= ((b & 0x7f) as i64) << shift;
        shift += 7;
        if b & 0x80 == 0 {
            if shift < 64 && (b & 0x40) != 0 {
                v |= !0i64 << shift;
            }
            return Ok(v);
        }
        if shift > 63 {
            return Err("eh_frame sleb overflow".into());
        }
    }
}
fn cstr(d: &[u8], p: &mut usize) -> Result<String, String> {
    let start = *p;
    while *p < d.len() && d[*p] != 0 {
        *p += 1;
    }
    if *p >= d.len() {
        return Err("eh_frame unterminated string".into());
    }
    let s = String::from_utf8_lossy(&d[start..*p]).into_owned();
    *p += 1;
    Ok(s)
}

fn read_raw(d: &[u8], p: &mut usize, enc: u8) -> Result<u64, String> {
    let fmt = enc & 0x0f;
    let v = match fmt {
        0x00 => {
            let v = rd_u32(d, *p)? as u64;
            *p += 4;
            v
        }
        0x01 => uleb(d, p)?,
        0x02 => {
            let v = rd_u16(d, *p)? as u64;
            *p += 2;
            v
        }
        0x03 => {
            let v = rd_u32(d, *p)? as u64;
            *p += 4;
            v
        }
        0x04 => {
            let v = rd_u64(d, *p)?;
            *p += 8;
            v
        }
        0x09 => sleb(d, p)? as u64,
        0x0a => {
            let v = rd_u16(d, *p)? as i16 as i64 as u64;
            *p += 2;
            v
        }
        0x0b => {
            let v = rd_u32(d, *p)? as i32 as i64 as u64;
            *p += 4;
            v
        }
        0x0c => {
            let v = rd_u64(d, *p)? as i64 as u64;
            *p += 8;
            v
        }
        _ => return Err(format!("eh_frame pointer format {fmt:#x} unsupported")),
    };
    Ok(v)
}

// Size in bytes of a pointer encoded with `enc`, and its decoded value.
fn read_encoded(d: &[u8], p: &mut usize, enc: u8, field_addr: u64) -> Result<u64, String> {
    if enc == 0xff {
        return Ok(0);
    }
    let v = read_raw(d, p, enc)?;
    let mut val = v as i64;
    if enc & 0x70 == 0x10 {
        val = val.wrapping_add(field_addr as i64);
    }
    Ok(val as u64)
}

fn parse_cie(d: &[u8], mut p: usize, rec_end: usize) -> Result<Cie, String> {
    let version = *d.get(p).ok_or("eh_frame CIE truncated")?;
    p += 1;
    let aug = cstr(d, &mut p)?;
    if version >= 4 {
        p += 2; // address_size, segment_selector_size
    }
    let _code_align = uleb(d, &mut p)?;
    let _data_align = sleb(d, &mut p)?;
    if version == 1 {
        p += 1;
    } else {
        let _ = uleb(d, &mut p)?;
    }
    let mut fde_encoding = 0x00u8;
    let has_z = aug.starts_with('z');
    if has_z {
        let aug_len = uleb(d, &mut p)? as usize;
        let _ = aug_len;
        let _ = rec_end;
        for ch in aug.as_bytes().iter().skip(1) {
            match *ch {
                b'L' => {
                    p += 1;
                }
                b'R' => {
                    fde_encoding = *d.get(p).ok_or("eh_frame CIE R encoding truncated")?;
                    p += 1;
                }
                b'P' => {
                    let enc = *d.get(p).ok_or("eh_frame CIE P encoding truncated")?;
                    p += 1;
                    let _ = read_raw(d, &mut p, enc)?;
                }
                b'S' => {}
                _ => break,
            }
        }
    }
    Ok(Cie {
        fde_encoding,
        has_z,
    })
}

pub fn parse_fdes(elf: &Elf32) -> Result<Vec<Fde>, String> {
    let sec = elf.section(".eh_frame").ok_or("no .eh_frame section")?;
    let start = sec.addr as usize;
    let end = start + sec.size as usize;
    let d = elf
        .image
        .get(start..end)
        .ok_or(".eh_frame outside loaded image")?;
    let vaddr = sec.addr as u64;

    let mut cies: BTreeMap<usize, Cie> = BTreeMap::new();
    let mut fdes = Vec::new();
    let mut p = 0usize;
    while p + 4 <= d.len() {
        let rec_start = p;
        let mut len = rd_u32(d, p)? as u64;
        p += 4;
        if len == 0 {
            break;
        }
        if len == 0xffff_ffff {
            len = rd_u64(d, p)?;
            p += 8;
        }
        let rec_end = (p as u64 + len) as usize;
        if rec_end > d.len() || rec_end < p {
            return Err(format!("eh_frame bad record end at {rec_start:#x}"));
        }
        let id_pos = p;
        let id = rd_u32(d, p)?;
        p += 4;
        if id == 0 {
            let cie = parse_cie(d, p, rec_end)?;
            cies.insert(rec_start, cie);
            p = rec_end;
        } else {
            let cie_off = id_pos
                .checked_sub(id as usize)
                .ok_or("eh_frame FDE bad CIE pointer")?;
            let cie = *cies
                .get(&cie_off)
                .ok_or_else(|| format!("eh_frame FDE missing CIE at {cie_off:#x}"))?;
            let field_addr = vaddr + p as u64;
            let pc_begin = read_encoded(d, &mut p, cie.fde_encoding, field_addr)?;
            let range_start = p;
            let pc_range = read_encoded(d, &mut p, cie.fde_encoding & !0x70, 0)?;
            let _ = range_start;
            if cie.has_z {
                let _aug_len = uleb(d, &mut p)?;
                let _ = _aug_len;
            }
            let begin = pc_begin as u32;
            let end = begin.wrapping_add(pc_range as u32);
            if end > begin {
                fdes.push(Fde { start: begin, end });
            }
            p = rec_end;
        }
    }
    fdes.sort_by_key(|f| (f.start, f.end));
    fdes.dedup_by_key(|f| (f.start, f.end));
    Ok(fdes)
}
