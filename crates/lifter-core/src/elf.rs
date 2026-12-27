//! Minimal ELF32 loader (PT_LOAD, sections, symtab/dynsym, relocs).

use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct Section {
    pub name: String,
    pub sh_type: u32,
    pub flags: u32,
    pub addr: u32,
    pub offset: u32,
    pub size: u32,
    pub link: u32,
    pub info: u32,
    pub entsize: u32,
}

#[derive(Debug, Clone)]
pub struct Symbol {
    pub name: String,
    pub value: u32,
    pub size: u32,
    pub st_type: u8,
    pub bind: u8,
    pub shndx: u16,
    pub from_symtab: bool,
}

impl Symbol {
    pub fn is_func(&self) -> bool {
        self.st_type == 2
    }
    pub fn is_defined(&self) -> bool {
        self.shndx != 0
    }
}

#[derive(Debug, Clone)]
pub struct Reloc {
    pub offset: u32,
    pub r_type: u32,
    pub sym_idx: u32,
    pub addend: Option<i32>,
    pub sym_name: String,
    pub sym_value: u32,
    pub sym_type: u8,
    pub sym_shndx: u16,
    pub sym_bind: u8,
    pub sym_size: u32,
    pub target_sec: usize,
    pub target_name: String,
}

impl Reloc {
    pub fn is_undefined_func(&self) -> bool {
        self.sym_shndx == 0 && (self.sym_type == 2 || self.r_type == 7)
    }
    pub fn is_undefined_data(&self) -> bool {
        self.sym_shndx == 0 && self.sym_type != 2 && self.r_type != 7
    }
}

#[derive(Debug, Clone)]
pub struct TlsInfo {
    pub vaddr: u32,
    pub offset: u32,
    pub filesz: u32,
    pub memsz: u32,
    pub align: u32,
    /// Initialized TLS image (.tdata), copied from the mapped image/file.
    pub tdata: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct Elf32 {
    pub image: Vec<u8>,
    pub sections: Vec<Section>,
    pub symbols: Vec<Symbol>,
    pub dynsym: Vec<Symbol>,
    pub relocs: Vec<Reloc>,
    pub reloc_counts: BTreeMap<u32, usize>,
    pub needed: Vec<String>,
    pub image_end: u32,
    pub tls: Option<TlsInfo>,
}

type Res<T> = Result<T, String>;

fn rd(b: &[u8], off: usize, n: usize) -> Res<u64> {
    let s = b
        .get(off..off + n)
        .ok_or_else(|| format!("truncated u{} at {off:#x}", n * 8))?;
    let mut v = [0u8; 8];
    v[..n].copy_from_slice(s);
    Ok(u64::from_le_bytes(v))
}

fn rd16(b: &[u8], off: usize) -> Res<u16> {
    Ok(rd(b, off, 2)? as u16)
}
fn rd32(b: &[u8], off: usize) -> Res<u32> {
    Ok(rd(b, off, 4)? as u32)
}

fn cstr(b: &[u8], off: usize) -> String {
    let t = b.get(off..).unwrap_or(&[]);
    let e = t.iter().position(|&c| c == 0).unwrap_or(t.len());
    String::from_utf8_lossy(&t[..e]).into_owned()
}

fn strtab<'a>(
    b: &'a [u8],
    sections: &[Section],
    sec: &Section,
) -> Option<&'a [u8]> {
    let s = sections.get(sec.link as usize)?;
    b.get(s.offset as usize..(s.offset + s.size) as usize)
}

impl Elf32 {
    pub fn parse(b: &[u8]) -> Res<Self> {
        if b.len() < 52 || &b[0..4] != b"\x7fELF" {
            return Err("not an ELF file".into());
        }
        if b[4] != 1 || b[5] != 1 {
            return Err(format!(
                "expected ELF32 little-endian, got \
class={} data={}",
                b[4], b[5]
            ));
        }
        let mach = rd16(b, 18)?;
        if mach != 3 {
            return Err(format!("expected EM_386 (3), got {mach}"));
        }
        let (phoff, shoff) = (rd32(b, 28)? as usize, rd32(b, 32)? as usize);
        let (phent, phnum) = (rd16(b, 42)? as usize, rd16(b, 44)? as usize);
        let (shent, shnum) = (rd16(b, 46)? as usize, rd16(b, 48)? as usize);
        let shstrndx = rd16(b, 50)? as usize;

        // Program headers -> flat virtual image at base 0.
        let (mut image_end, mut loads) = (0u32, Vec::new());
        let mut raw_tls: Option<(u32, u32, u32, u32, u32)> = None;
        for i in 0..phnum {
            let ph = phoff + i * phent;
            let f = |o| rd32(b, ph + o);
            match f(0)? {
                7 => raw_tls = Some((f(8)?, f(4)?, f(16)?, f(20)?, f(28)?)),
                1 => {
                    let (off, va) = (f(4)? as usize, f(8)?);
                    let (fsz, msz) = (f(16)? as usize, f(20)?);
                    loads.push((off, va, fsz, msz));
                    image_end = image_end.max(va.saturating_add(msz));
                }
                _ => {}
            }
        }
        let mut image = vec![0u8; image_end as usize];
        for &(off, va, fsz, msz) in &loads {
            let src = b.get(off..off + fsz).ok_or_else(|| {
                format!("PT_LOAD slice out of bounds at off={off:#x}")
            })?;
            let avail = image.len().saturating_sub(va as usize);
            let n = fsz.min((msz as usize).min(avail));
            image[va as usize..va as usize + n].copy_from_slice(&src[..n]);
        }

        // Section headers.
        let mut raw = Vec::new();
        for i in 0..shnum {
            let sh = shoff + i * shent;
            let f = |o| rd32(b, sh + o);
            raw.push((
                f(0)?,
                f(4)?,
                f(8)?,
                f(12)?,
                f(16)?,
                f(20)?,
                f(24)?,
                f(28)?,
                f(36)?,
            ));
        }
        let shs = raw.get(shstrndx).ok_or("bad e_shstrndx")?;
        let (so, se) = (shs.4 as usize, shs.4 as usize + shs.5 as usize);
        let shstr = b.get(so..se).ok_or("shstrtab out of bounds")?;
        let sections: Vec<Section> = raw
            .into_iter()
            .map(|t| Section {
                name: if (t.0 as usize) < shstr.len() {
                    cstr(shstr, t.0 as usize)
                } else {
                    String::new()
                },
                sh_type: t.1,
                flags: t.2,
                addr: t.3,
                offset: t.4,
                size: t.5,
                link: t.6,
                info: t.7,
                entsize: t.8,
            })
            .collect();

        // Symbols, relocations and DT_NEEDED.
        let (mut symbols, mut dynsym, mut sym_by_sec) =
            (Vec::new(), Vec::new(), BTreeMap::new());
        let mut reloc_counts = BTreeMap::new();
        let (mut needed, mut raw_rel) = (Vec::new(), Vec::new());
        for (si, sec) in sections.iter().enumerate() {
            match sec.sh_type {
                2 | 11 => {
                    let Some(strb) = strtab(b, &sections, sec) else {
                        continue;
                    };
                    let es = if sec.entsize == 0 {
                        16
                    } else {
                        sec.entsize as usize
                    };
                    let mut table = Vec::new();
                    for i in 0..sec.size as usize / es {
                        let e = sec.offset as usize + i * es;
                        let no = rd32(b, e)? as usize;
                        let info = *b.get(e + 12).unwrap_or(&0);
                        let name = if no < strb.len() {
                            cstr(strb, no)
                        } else {
                            String::new()
                        };
                        let sym = Symbol {
                            name,
                            value: rd32(b, e + 4)?,
                            size: rd32(b, e + 8)?,
                            st_type: info & 0xf,
                            bind: info >> 4,
                            shndx: rd16(b, e + 14)?,
                            from_symtab: sec.sh_type == 2,
                        };
                        symbols.push(sym.clone());
                        table.push(sym);
                    }
                    if sec.sh_type == 11 {
                        dynsym = table.clone();
                    }
                    sym_by_sec.insert(si, table);
                }
                9 | 4 => {
                    let es = if sec.entsize != 0 {
                        sec.entsize as usize
                    } else if sec.sh_type == 4 {
                        12
                    } else {
                        8
                    };
                    for i in 0..sec.size as usize / es {
                        let e = sec.offset as usize + i * es;
                        let (off, info) = (rd32(b, e)?, rd32(b, e + 4)?);
                        *reloc_counts.entry(info & 0xff).or_insert(0) += 1;
                        let add = if sec.sh_type == 4 {
                            Some(rd32(b, e + 8)? as i32)
                        } else {
                            None
                        };
                        raw_rel.push((si, off, info, add));
                    }
                }
                6 => {
                    let Some(strb) = strtab(b, &sections, sec) else {
                        continue;
                    };
                    for i in 0..sec.size as usize / 8 {
                        let e = sec.offset as usize + i * 8;
                        let (tag, val) =
                            (rd32(b, e)?, rd32(b, e + 4)? as usize);
                        if tag == 1 && val < strb.len() {
                            needed.push(cstr(strb, val));
                        }
                    }
                }
                _ => {}
            }
        }

        let mut relocs = Vec::new();
        for (rs, off, info, add) in raw_rel {
            let (tsec, link) = sections
                .get(rs)
                .map(|s| (s.info as usize, s.link as usize))
                .unwrap_or((0, 0));
            let si = info >> 8;
            let sym = sym_by_sec.get(&link).and_then(|t| t.get(si as usize));
            let (sn, sv, st, sx, sb, ss) = match sym {
                Some(s) => (
                    s.name.clone(),
                    s.value,
                    s.st_type,
                    s.shndx,
                    s.bind,
                    s.size,
                ),
                None => (String::new(), 0, 0, 0, 0, 0),
            };
            let tname = sections
                .get(tsec)
                .map(|s| s.name.clone())
                .unwrap_or_default();
            relocs.push(Reloc {
                offset: off,
                r_type: info & 0xff,
                sym_idx: si,
                addend: add,
                sym_name: sn,
                sym_value: sv,
                sym_type: st,
                sym_shndx: sx,
                sym_bind: sb,
                sym_size: ss,
                target_sec: tsec,
                target_name: tname,
            });
        }

        let tls = raw_tls.map(|(va, off, fsz, msz, al)| {
            let mut td = Vec::new();
            if fsz > 0 {
                let r = off as usize..off as usize + fsz as usize;
                if let Some(s) = b.get(r) {
                    td.extend_from_slice(s);
                } else if let Some(s) =
                    image.get(va as usize..(va + fsz) as usize)
                {
                    td.extend_from_slice(s);
                }
            }
            TlsInfo {
                vaddr: va,
                offset: off,
                filesz: fsz,
                memsz: msz,
                align: al.max(1),
                tdata: td,
            }
        });
        Ok(Elf32 {
            image,
            sections,
            symbols,
            dynsym,
            relocs,
            reloc_counts,
            needed,
            image_end,
            tls,
        })
    }

    pub fn find_func(&self, name: &str) -> Option<&Symbol> {
        self.symbols
            .iter()
            .find(|s| s.is_func() && s.size > 0 && s.name == name)
    }
    pub fn find_func_at(&self, addr: u32) -> Option<&Symbol> {
        self.symbols.iter().find(|s| s.is_func() && s.value == addr)
    }
    pub fn section(&self, name: &str) -> Option<&Section> {
        self.sections.iter().find(|s| s.name == name)
    }
    pub fn section_data(&self, name: &str) -> Option<&[u8]> {
        let s = self.section(name)?;
        self.image.get(s.addr as usize..(s.addr + s.size) as usize)
    }

    pub fn symbol_count_funcs(&self) -> (usize, usize) {
        let c = |sz: bool| {
            self.symbols
                .iter()
                .filter(|s| s.from_symtab && s.is_func() && (!sz || s.size > 0))
                .count()
        };
        (c(false), c(true))
    }
}
