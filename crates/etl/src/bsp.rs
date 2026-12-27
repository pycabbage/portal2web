use crate::{f32_at, le16, le_i32};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const LUMPS: usize = 64;
const HEADER_BYTES: usize = 8 + LUMPS * 16;

fn chunked<T>(
    raw: &[u8],
    n: usize,
    name: &str,
    mut f: impl FnMut(&[u8]) -> Result<T, String>,
) -> Result<Vec<T>, String> {
    if raw.len() % n != 0 {
        return Err(format!("{name} lump not multiple of {n}"));
    }
    raw.chunks_exact(n).map(|c| f(c)).collect()
}

fn material_path(raw: &str) -> String {
    let s = raw.trim().replace('\\', "/").to_ascii_lowercase();
    let s = s.strip_prefix("materials/").unwrap_or(&s);
    let s = s.strip_suffix(".vmt").unwrap_or(s);
    format!("materials/{s}.vmt")
}

pub fn parse_bsp(data: &[u8]) -> Result<Value, String> {
    if data.len() < HEADER_BYTES || &data[0..4] != b"VBSP" {
        return Err("not a VBSP file".into());
    }
    let version = le_i32(data, 4)?;
    if version != 21 {
        return Err(format!("unsupported BSP version {version}"));
    }
    let mut lumps = Vec::with_capacity(LUMPS);
    for i in 0..LUMPS {
        let p = 8 + i * 16;
        let (ofs, len) = (le_i32(data, p)?, le_i32(data, p + 4)?);
        let fourcc = le_i32(data, p + 12)?;
        if fourcc != 0 || ofs < 0 || len < 0 {
            return Err(format!("bad lump {i}"));
        }
        let end = (ofs as usize).checked_add(len as usize);
        let slice = end.and_then(|e| data.get(ofs as usize..e));
        lumps.push(slice.ok_or_else(|| format!("lump {i} OOB"))?);
    }
    let planes = chunked(lumps[1], 20, "PLANES", |c| {
        let normal = [f32_at(c, 0)?, f32_at(c, 4)?, f32_at(c, 8)?];
        Ok(json!([normal, f32_at(c, 12)?, le_i32(c, 16)?]))
    })?;
    let vertices = chunked(lumps[3], 12, "VERTEXES", |c| {
        Ok(json!([f32_at(c, 0)?, f32_at(c, 4)?, f32_at(c, 8)?]))
    })?;
    let edges = chunked(lumps[12], 4, "EDGES", |c| {
        Ok(json!([le16(c, 0)?, le16(c, 2)?]))
    })?;
    let surf_edges = chunked(lumps[13], 4, "SURFEDGES", |c| le_i32(c, 0))?;
    let ids = chunked(lumps[2], 32, "TEXDATA", |c| le_i32(c, 12))?;
    let strtab =
        chunked(lumps[44], 4, "TEXDATA_STRING_TABLE", |c| le_i32(c, 0))?;
    let strdata = lumps[43];
    let mut paths: Vec<Option<String>> = Vec::with_capacity(ids.len());
    for id in ids {
        let off = if id >= 0 && (id as usize) < strtab.len() {
            strtab[id as usize]
        } else {
            -1
        };
        if off < 0 || off as usize >= strdata.len() {
            paths.push(None);
            continue;
        }
        let tail = &strdata[off as usize..];
        let end = tail.iter().position(|&b| b == 0).unwrap_or(tail.len());
        paths.push(Some(material_path(&String::from_utf8_lossy(&tail[..end]))));
    }
    let tex_infos = chunked(lumps[6], 72, "TEXINFO", |c| {
        let td = le_i32(c, 68)?;
        let mat = if td >= 0 {
            paths.get(td as usize).cloned().flatten()
        } else {
            None
        };
        Ok(json!({"texData": td, "flags": le_i32(c, 64)?, "material": mat}))
    })?;
    let mut counts: BTreeMap<String, u32> = BTreeMap::new();
    let faces = chunked(lumps[7], 56, "FACES", |c| {
        let ti = le16(c, 10)?;
        if let Some(m) =
            tex_infos.get(ti as usize).and_then(|t| t["material"].as_str())
        {
            *counts.entry(m.to_string()).or_insert(0) += 1;
        }
        Ok(json!([
            le16(c, 0)?,
            c[2],
            le_i32(c, 4)?,
            le16(c, 8)?,
            ti,
            le16(c, 12)? as i16
        ]))
    })?;
    let material_paths: Vec<String> = counts.keys().cloned().collect();
    Ok(json!({
        "version": version,
        "planes": planes,
        "vertices": vertices,
        "edges": edges,
        "surfEdges": surf_edges,
        "faces": faces,
        "texInfos": tex_infos,
        "materialPaths": material_paths,
        "materialFaceCounts": counts,
    }))
}
