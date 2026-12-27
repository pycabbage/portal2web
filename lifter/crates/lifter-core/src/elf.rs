//! Minimal ELF32 little-endian loader (sections, PT_LOAD segments, symtab/dynsym, relocs).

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

fn rd16(b: &[u8], off: usize) -> Result<u16, String> {
    b.get(off..off + 2)
        .map(|s| u16::from_le_bytes([s[0], s[1]]))
        .ok_or_else(|| format!("truncated u16 at {off:#x}"))
}

fn rd32(b: &[u8], off: usize) -> Result<u32, String> {
    b.get(off..off + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| format!("truncated u32 at {off:#x}"))
}

fn cstr(bytes: &[u8], off: usize) -> String {
    let end = bytes[off..]
        .iter()
        .position(|&c| c == 0)
        .map(|n| off + n)
        .unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[off..end]).into_owned()
}

impl Elf32 {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < 52 || &bytes[0..4] != b"\x7fELF" {
            return Err("not an ELF file".into());
        }
        if bytes[4] != 1 || bytes[5] != 1 {
            return Err(format!(
                "expected ELF32 little-endian, got class={} data={}",
                bytes[4], bytes[5]
            ));
        }
        let e_machine = rd16(bytes, 18)?;
        if e_machine != 3 {
            return Err(format!("expected EM_386 (3), got {e_machine}"));
        }
        let e_phoff = rd32(bytes, 28)? as usize;
        let e_shoff = rd32(bytes, 32)? as usize;
        let e_phentsize = rd16(bytes, 42)? as usize;
        let e_phnum = rd16(bytes, 44)? as usize;
        let e_shentsize = rd16(bytes, 46)? as usize;
        let e_shnum = rd16(bytes, 48)? as usize;
        let e_shstrndx = rd16(bytes, 50)? as usize;

        // Program headers -> flat virtual image at base 0.
        let mut image_end = 0u32;
        let mut loads = Vec::new();
        let mut raw_tls: Option<(u32, u32, u32, u32, u32)> = None;
        for i in 0..e_phnum {
            let ph = e_phoff + i * e_phentsize;
            let p_type = rd32(bytes, ph)?;
            if p_type == 7 {
                let p_offset = rd32(bytes, ph + 4)?;
                let p_vaddr = rd32(bytes, ph + 8)?;
                let p_filesz = rd32(bytes, ph + 16)?;
                let p_memsz = rd32(bytes, ph + 20)?;
                let p_align = rd32(bytes, ph + 28)?;
                raw_tls = Some((p_vaddr, p_offset, p_filesz, p_memsz, p_align));
                continue;
            }
            if p_type != 1 {
                continue;
            }
            let p_offset = rd32(bytes, ph + 4)? as usize;
            let p_vaddr = rd32(bytes, ph + 8)?;
            let p_filesz = rd32(bytes, ph + 16)? as usize;
            let p_memsz = rd32(bytes, ph + 20)?;
            loads.push((p_offset, p_vaddr, p_filesz, p_memsz));
            image_end = image_end.max(p_vaddr.saturating_add(p_memsz));
        }
        let mut image = vec![0u8; image_end as usize];
        for (p_offset, p_vaddr, p_filesz, p_memsz) in &loads {
            let src = bytes
                .get(*p_offset..*p_offset + *p_filesz)
                .ok_or_else(|| format!("PT_LOAD slice out of bounds at off={p_offset:#x}"))?;
            let dst = *p_vaddr as usize;
            let n = (*p_filesz).min((*p_memsz as usize).min(image.len().saturating_sub(dst)));
            image[dst..dst + n].copy_from_slice(&src[..n]);
        }

        // Section headers.
        let mut raw_sections = Vec::new();
        for i in 0..e_shnum {
            let sh = e_shoff + i * e_shentsize;
            raw_sections.push((
                rd32(bytes, sh)?,
                rd32(bytes, sh + 4)?,
                rd32(bytes, sh + 8)?,
                rd32(bytes, sh + 12)?,
                rd32(bytes, sh + 16)?,
                rd32(bytes, sh + 20)?,
                rd32(bytes, sh + 24)?,
                rd32(bytes, sh + 28)?,
                rd32(bytes, sh + 36)?,
            ));
        }
        let shstr = raw_sections.get(e_shstrndx).ok_or("bad e_shstrndx")?;
        let shstr_off = shstr.4 as usize;
        let shstr_size = shstr.5 as usize;
        let shstr_bytes = bytes
            .get(shstr_off..shstr_off + shstr_size)
            .ok_or("shstrtab out of bounds")?;
        let mut sections = Vec::new();
        for (name_off, sh_type, flags, addr, offset, size, link, info, entsize) in raw_sections {
            let name = if (name_off as usize) < shstr_bytes.len() {
                cstr(shstr_bytes, name_off as usize)
            } else {
                String::new()
            };
            sections.push(Section {
                name,
                sh_type,
                flags,
                addr,
                offset,
                size,
                link,
                info,
                entsize,
            });
        }

        // Symbols from .symtab / .dynsym, relocation entries and DT_NEEDED.
        let mut symbols = Vec::new();
        let mut dynsym = Vec::new();
        let mut sym_by_sec: BTreeMap<usize, Vec<Symbol>> = BTreeMap::new();
        let mut reloc_counts = BTreeMap::new();
        let mut needed = Vec::new();
        let mut raw_rel = Vec::new();
        for (si, sec) in sections.iter().enumerate() {
            match sec.sh_type {
                2 | 11 => {
                    // SHT_SYMTAB / SHT_DYNSYM
                    let Some(strtab) = sections.get(sec.link as usize) else {
                        continue;
                    };
                    let str_off = strtab.offset as usize;
                    let str_end = str_off + strtab.size as usize;
                    let Some(str_bytes) = bytes.get(str_off..str_end) else {
                        continue;
                    };
                    let entsize = if sec.entsize == 0 {
                        16
                    } else {
                        sec.entsize as usize
                    };
                    let n = sec.size as usize / entsize;
                    let mut table = Vec::new();
                    for i in 0..n {
                        let e = sec.offset as usize + i * entsize;
                        let st_name = rd32(bytes, e)? as usize;
                        let value = rd32(bytes, e + 4)?;
                        let size = rd32(bytes, e + 8)?;
                        let info = *bytes.get(e + 12).unwrap_or(&0);
                        let shndx = rd16(bytes, e + 14)?;
                        let name = if st_name < str_bytes.len() {
                            cstr(str_bytes, st_name)
                        } else {
                            String::new()
                        };
                        let sym = Symbol {
                            name,
                            value,
                            size,
                            st_type: info & 0xf,
                            bind: info >> 4,
                            shndx,
                            from_symtab: sec.sh_type == 2,
                        };
                        table.push(sym.clone());
                        symbols.push(sym);
                    }
                    if sec.sh_type == 11 {
                        dynsym = table.clone();
                    }
                    sym_by_sec.insert(si, table);
                }
                9 | 4 => {
                    // SHT_REL / SHT_RELA (ELF32)
                    let entsize = if sec.entsize == 0 {
                        if sec.sh_type == 4 { 12 } else { 8 }
                    } else {
                        sec.entsize as usize
                    };
                    let n = sec.size as usize / entsize;
                    for i in 0..n {
                        let e = sec.offset as usize + i * entsize;
                        let offset = rd32(bytes, e)?;
                        let info = rd32(bytes, e + 4)?;
                        *reloc_counts.entry(info & 0xff).or_insert(0) += 1;
                        let addend = if sec.sh_type == 4 {
                            Some(rd32(bytes, e + 8)? as i32)
                        } else {
                            None
                        };
                        raw_rel.push((si, offset, info, addend));
                    }
                }
                6 => {
                    // SHT_DYNAMIC: collect DT_NEEDED (1) using linked string table
                    if let Some(strtab) = sections.get(sec.link as usize) {
                        let str_off = strtab.offset as usize;
                        let str_end = str_off + strtab.size as usize;
                        if let Some(str_bytes) = bytes.get(str_off..str_end) {
                            let n = sec.size as usize / 8;
                            for i in 0..n {
                                let e = sec.offset as usize + i * 8;
                                let tag = rd32(bytes, e)?;
                                let val = rd32(bytes, e + 4)? as usize;
                                if tag == 1 && val < str_bytes.len() {
                                    needed.push(cstr(str_bytes, val));
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }

        let mut relocs = Vec::new();
        for (rsec, offset, info, addend) in raw_rel {
            let target_sec = sections.get(rsec).map(|s| s.info as usize).unwrap_or(0);
            let link = sections.get(rsec).map(|s| s.link as usize).unwrap_or(0);
            let sym_idx = info >> 8;
            let sym = sym_by_sec
                .get(&link)
                .and_then(|t| t.get(sym_idx as usize))
                .cloned();
            let (sym_name, sym_value, sym_type, sym_shndx, sym_bind, sym_size) = match sym {
                Some(s) => (s.name, s.value, s.st_type, s.shndx, s.bind, s.size),
                None => (String::new(), 0, 0, 0, 0, 0),
            };
            let target_name = sections
                .get(target_sec)
                .map(|s| s.name.clone())
                .unwrap_or_default();
            relocs.push(Reloc {
                offset,
                r_type: info & 0xff,
                sym_idx,
                addend,
                sym_name,
                sym_value,
                sym_type,
                sym_shndx,
                sym_bind,
                sym_size,
                target_sec,
                target_name,
            });
        }

        let tls = raw_tls.map(|(vaddr, offset, filesz, memsz, align)| {
            let mut tdata = Vec::new();
            if filesz > 0 {
                if let Some(s) = bytes.get(offset as usize..offset as usize + filesz as usize) {
                    tdata.extend_from_slice(s);
                } else if let Some(s) = image.get(vaddr as usize..(vaddr + filesz) as usize) {
                    tdata.extend_from_slice(s);
                }
            }
            TlsInfo {
                vaddr,
                offset,
                filesz,
                memsz,
                align: align.max(1),
                tdata,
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
        let all = self
            .symbols
            .iter()
            .filter(|s| s.from_symtab && s.is_func())
            .count();
        let sized = self
            .symbols
            .iter()
            .filter(|s| s.from_symtab && s.is_func() && s.size > 0)
            .count();
        (all, sized)
    }
}
