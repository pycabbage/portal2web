// Minimal .eh_frame (DWARF CFI) parser: extracts FDE pc ranges.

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
type Res<T> = Result<T, String>;

fn rd_le(d: &[u8], p: usize, n: usize) -> Res<u64> {
    let s = d
        .get(p..p + n)
        .ok_or_else(|| format!("eh_frame truncated u{} at {p:#x}", n * 8))?;
    let mut b = [0u8; 8];
    b[..n].copy_from_slice(s);
    Ok(u64::from_le_bytes(b))
}

fn leb(d: &[u8], p: &mut usize, signed: bool) -> Res<i64> {
    let what = if signed { "sleb" } else { "uleb" };
    let (mut v, mut sh) = (0i64, 0);
    loop {
        let b = *d
            .get(*p)
            .ok_or_else(|| format!("eh_frame truncated {what}"))?;
        *p += 1;
        v |= ((b & 0x7f) as i64) << sh;
        sh += 7;
        if b & 0x80 == 0 {
            if signed && sh < 64 && (b & 0x40) != 0 {
                v |= !0i64 << sh;
            }
            return Ok(v);
        }
        if sh > 63 {
            return Err(format!("eh_frame {what} overflow"));
        }
    }
}
fn uleb(d: &[u8], p: &mut usize) -> Res<u64> {
    Ok(leb(d, p, false)? as u64)
}
fn sleb(d: &[u8], p: &mut usize) -> Res<i64> {
    leb(d, p, true)
}

fn cstr(d: &[u8], p: &mut usize) -> Res<String> {
    let s = *p;
    while *p < d.len() && d[*p] != 0 {
        *p += 1;
    }
    if *p >= d.len() {
        return Err("eh_frame unterminated string".into());
    }
    let v = String::from_utf8_lossy(&d[s..*p]).into_owned();
    *p += 1;
    Ok(v)
}

fn read_raw(d: &[u8], p: &mut usize, enc: u8) -> Res<u64> {
    let fmt = enc & 0x0f;
    if fmt == 1 {
        return uleb(d, p);
    }
    if fmt == 9 {
        return Ok(sleb(d, p)? as u64);
    }
    let (n, s) = match fmt {
        0 | 3 => (4, false),
        2 => (2, false),
        4 => (8, false),
        10 => (2, true),
        11 => (4, true),
        12 => (8, true),
        _ => {
            return Err(format!("eh_frame pointer format {fmt:#x} unsupported"));
        }
    };
    let v = rd_le(d, *p, n)?;
    *p += n;
    if !s {
        return Ok(v);
    }
    let sh = 64 - n * 8;
    Ok(((v << sh) as i64 >> sh) as u64)
}

fn read_encoded(d: &[u8], p: &mut usize, enc: u8, fa: u64) -> Res<u64> {
    if enc == 0xff {
        return Ok(0);
    }
    let mut v = read_raw(d, p, enc)? as i64;
    if enc & 0x70 == 0x10 {
        v = v.wrapping_add(fa as i64);
    }
    Ok(v as u64)
}

fn parse_cie(d: &[u8], mut p: usize) -> Res<Cie> {
    let ver = *d.get(p).ok_or("eh_frame CIE truncated")?;
    p += 1;
    let aug = cstr(d, &mut p)?;
    if ver >= 4 {
        p += 2;
    }
    let _ = uleb(d, &mut p)?;
    let _ = sleb(d, &mut p)?;
    if ver == 1 {
        p += 1;
    } else {
        let _ = uleb(d, &mut p)?;
    }
    let mut fde_encoding = 0u8;
    let has_z = aug.starts_with('z');
    if has_z {
        let _ = uleb(d, &mut p)?;
        for &c in aug.as_bytes().iter().skip(1) {
            match c {
                b'L' => p += 1,
                b'R' => {
                    fde_encoding =
                        *d.get(p).ok_or("eh_frame CIE R encoding truncated")?;
                    p += 1;
                }
                b'P' => {
                    let e =
                        *d.get(p).ok_or("eh_frame CIE P encoding truncated")?;
                    p += 1;
                    let _ = read_raw(d, &mut p, e)?;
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

pub fn parse_fdes(elf: &Elf32) -> Res<Vec<Fde>> {
    let sec = elf.section(".eh_frame").ok_or("no .eh_frame section")?;
    let (start, end) =
        (sec.addr as usize, sec.addr as usize + sec.size as usize);
    let d = elf
        .image
        .get(start..end)
        .ok_or(".eh_frame outside loaded image")?;
    let vaddr = sec.addr as u64;
    let (mut cies, mut fdes, mut p) = (BTreeMap::new(), Vec::new(), 0usize);
    while p + 4 <= d.len() {
        let rec_start = p;
        let mut len = rd_le(d, p, 4)?;
        p += 4;
        if len == 0 {
            break;
        }
        if len == 0xffff_ffff {
            len = rd_le(d, p, 8)?;
            p += 8;
        }
        let rec_end = (p as u64 + len) as usize;
        if rec_end > d.len() || rec_end < p {
            return Err(format!("eh_frame bad record end at {rec_start:#x}"));
        }
        let id_pos = p;
        let id = rd_le(d, p, 4)?;
        p += 4;
        if id == 0 {
            cies.insert(rec_start, parse_cie(d, p)?);
            p = rec_end;
            continue;
        }
        let cie_off = id_pos
            .checked_sub(id as usize)
            .ok_or("eh_frame FDE bad CIE pointer")?;
        let cie = *cies.get(&cie_off).ok_or_else(|| {
            format!("eh_frame FDE missing CIE at {cie_off:#x}")
        })?;
        let fa = vaddr + p as u64;
        let pc_begin = read_encoded(d, &mut p, cie.fde_encoding, fa)?;
        let pc_range = read_encoded(d, &mut p, cie.fde_encoding & !0x70, 0)?;
        if cie.has_z {
            let _ = uleb(d, &mut p)?;
        }
        let begin = pc_begin as u32;
        let end = begin.wrapping_add(pc_range as u32);
        if end > begin {
            fdes.push(Fde { start: begin, end });
        }
        p = rec_end;
    }
    fdes.sort_by_key(|f| (f.start, f.end));
    fdes.dedup_by_key(|f| (f.start, f.end));
    Ok(fdes)
}
