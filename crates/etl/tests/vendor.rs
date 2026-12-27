use etl::bsp::parse_bsp;
use etl::vpk::{
    copy_entry, extract_vpk, write_manifest, ExtractOptions, VpkDir,
};
use etl::vtf::{convert_vtf, decode_rgba8, parse_vtf};
use regex::Regex;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};

static NEXT_TMP: AtomicU32 = AtomicU32::new(0);

fn vendor(rel: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vendor/Portal 2").join(rel)
}

fn read_entry(dir: &VpkDir, e: &etl::vpk::VpkEntry) -> Vec<u8> {
    let mut out = Vec::new();
    copy_entry(dir, e, |b| {
        out.extend_from_slice(b);
        Ok(())
    })
    .unwrap();
    out
}

fn temp_dir(tag: &str) -> PathBuf {
    let n = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
    let name = format!("etl-test-{}-{tag}-{n}", std::process::id());
    let p = Path::new("/tmp/opencode").join(name);
    fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn vpk_v1_real_vendor_entries_crc_and_extract() {
    let dir = VpkDir::open(&vendor("portal2")).unwrap();
    assert_eq!(dir.version, 1);
    assert_eq!(dir.tree_size, 3_817_833);
    assert_eq!(dir.entries.len(), 29_657);
    assert_eq!(dir.archive_prefix, "pak01");
    let vcd = dir.entry("scenes/npc/announcer/a4_recapture01.vcd").unwrap();
    assert_eq!(
        (vcd.archive_index, vcd.offset, vcd.length),
        (42, 0x145a287, 604)
    );
    let vcd_bytes = read_entry(&dir, vcd);
    assert!(vcd_bytes.starts_with(b"// Choreo version 1"));
    let hit = |f: &dyn Fn(&etl::vpk::VpkEntry) -> bool| {
        dir.entries.iter().find(|e| f(e)).unwrap()
    };
    let pre = hit(&|e| {
        e.length == 0 && !e.preload.is_empty() && e.path.ends_with("vmt")
    });
    assert_eq!(read_entry(&dir, pre), pre.preload);
    let both = hit(&|e| !e.preload.is_empty() && e.length > 0);
    let both_bytes = read_entry(&dir, both);
    assert_eq!(both_bytes.len(), both.preload.len() + both.length as usize);
    assert_eq!(&both_bytes[..both.preload.len()], &both.preload[..]);
    let mut bad = vcd.clone();
    bad.crc32 ^= 1;
    assert!(copy_entry(&dir, &bad, |_| Ok(())).unwrap_err().contains("CRC "));
    let (out_a, out_b) = (temp_dir("vpk-a"), temp_dir("vpk-b"));
    let mk = |out: &Path| ExtractOptions {
        out_dir: out.to_path_buf(),
        filters: vec![Regex::new(r"a4_recapture01\.vcd$").unwrap()],
        critical: vec![],
    };
    let assets = extract_vpk(&dir, &mk(&out_a)).unwrap();
    assert_eq!(assets.len(), 1);
    assert_eq!(assets[0].logical_path, vcd.path);
    assert_eq!(assets[0].key, format!("assets/{}", assets[0].sha256));
    assert_eq!(assets[0].sha256, etl::sha256_hex(&vcd_bytes));
    assert_eq!(assets[0].priority, "background");
    assert_eq!(fs::read(out_a.join(&vcd.path)).unwrap(), vcd_bytes);
    let assets_b = extract_vpk(&dir, &mk(&out_b)).unwrap();
    assert_eq!(assets, assets_b);
    let ma = write_manifest(&out_a, "etl", assets).unwrap();
    let mb = write_manifest(&out_b, "etl", assets_b).unwrap();
    assert_eq!(fs::read(&ma).unwrap(), fs::read(&mb).unwrap());
    let m: serde_json::Value =
        serde_json::from_slice(&fs::read(&ma).unwrap()).unwrap();
    assert_eq!(m["schemaVersion"], 1);
    assert_eq!(m["assets"][0]["logicalPath"], vcd.path);
    fs::remove_dir_all(out_a).unwrap();
    fs::remove_dir_all(out_b).unwrap();
}

#[test]
fn vpk_v2_header_and_internal_data_synthetic() {
    let payload = [1u8, 2, 3];
    let mut h = crc32fast::Hasher::new();
    h.update(&payload);
    let mut tree = Vec::new();
    tree.extend_from_slice(b"txt\0a\0b\0");
    tree.extend_from_slice(&h.finalize().to_le_bytes());
    tree.extend_from_slice(&[0, 0, 0xff, 0x7f]);
    tree.extend_from_slice(&0u32.to_le_bytes());
    tree.extend_from_slice(&3u32.to_le_bytes());
    tree.extend_from_slice(&[0xff, 0xff, 0, 0, 0]);
    let mut bytes = Vec::new();
    for v in [0x55aa1234u32, 2, tree.len() as u32, 3, 0, 0, 0] {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    bytes.extend_from_slice(&tree);
    bytes.extend_from_slice(&payload);
    let tmp = temp_dir("vpk-v2");
    let path = tmp.join("syn_dir.vpk");
    fs::write(&path, &bytes).unwrap();
    let dir = VpkDir::open(&path).unwrap();
    assert_eq!((dir.version, dir.entries.len()), (2, 1));
    assert_eq!(dir.entries[0].path, "a/b.txt");
    assert_eq!(read_entry(&dir, &dir.entries[0]), payload);
    fs::remove_dir_all(&tmp).unwrap();
}

#[test]
fn vtf_real_vendor_cases_and_determinism() {
    // rel|minor|w|h|fmt|mips|mip0 offset|out format; source major is 7.
    let rows = "\
platform/materials/editor/flat.vtf|1|64|64|13|7|192|rgba8unorm;\
portal2/materials/metal/underground_metal_corrugated001..vtf|5|512|\
512|13|10|232|rgba8unorm;\
platform/materials/debug/defaultlightmap.vtf|2|128|32|12|8|112|rgba8unorm;\
platform/materials/vgui/white.vtf|1|1|1|3|1|72|rgba8unorm;\
platform/materials/engine/box.vtf|3|64|64|15|7|232|rgba8unorm;\
platform/materials/editor/cubemap.hdr.vtf|2|32|32|24|6|80|rgba16float;\
platform/materials/editor/cubemap.vtf|1|256|256|13|9|64|rgba8unorm";
    for row in rows.split(';') {
        let f: Vec<&str> = row.split('|').collect();
        let n = |i: usize| f[i].parse::<u32>().unwrap();
        let (rel, ofmt) = (f[0], f[7]);
        let (w, h, fmt, mips, off) =
            (n(2), n(3), n(4) as i32, n(5), n(6) as usize);
        let data = fs::read(vendor(rel)).unwrap();
        let vh = parse_vtf(&data).unwrap();
        let got = (vh.major, vh.minor, vh.width, vh.height, vh.high_res_format);
        assert_eq!(got, (7, n(1), w, h, fmt), "{rel}");
        assert_eq!((vh.mip_count, vh.high_res_offset), (mips, off), "{rel}");
        let c1 = convert_vtf(&data).unwrap();
        let c2 = convert_vtf(&data).unwrap();
        assert_eq!(c1.pixels, c2.pixels, "{rel}");
        let mul = if ofmt == "rgba16float" { 8 } else { 4 };
        let len = (w * h * mul) as usize;
        assert_eq!((c1.format, c1.pixels.len()), (ofmt, len), "{rel}");
        assert_eq!(c1.row_pitch as usize, (w * mul) as usize, "{rel}");
    }
    let lm = fs::read(vendor("platform/materials/debug/defaultlightmap.vtf"))
        .unwrap();
    let h = parse_vtf(&lm).unwrap();
    let c = convert_vtf(&lm).unwrap();
    let s = &lm[h.high_res_offset..];
    assert_eq!(&c.pixels[..4], &[s[2], s[1], s[0], s[3]]);
    assert_eq!(&c.pixels[4..8], &[s[6], s[5], s[4], s[7]]);
    let white = fs::read(vendor("platform/materials/vgui/white.vtf")).unwrap();
    assert_eq!(convert_vtf(&white).unwrap().pixels, vec![255, 255, 255, 255]);
    let cube =
        fs::read(vendor("platform/materials/editor/cubemap.hdr.vtf")).unwrap();
    assert_eq!(&convert_vtf(&cube).unwrap().pixels[..8], &cube[80..88]);
}

#[test]
fn vtf_raw_and_dxt3_decoding_synthetic() {
    for (fmt, src, w, h, exp) in [
        (5, &[7u8][..], 1, 1, vec![7, 7, 7, 255]),
        (6, &[7, 8][..], 1, 1, vec![7, 7, 7, 8]),
        (8, &[9][..], 1, 1, vec![255, 255, 255, 9]),
        (12, &[1, 2, 3, 4][..], 1, 1, vec![3, 2, 1, 4]),
        (0, &[1, 2, 3, 4][..], 1, 1, vec![1, 2, 3, 4]),
        (3, &[1, 2, 3][..], 1, 1, vec![3, 2, 1, 255]),
    ] {
        assert_eq!(decode_rgba8(fmt, src, w, h).unwrap(), exp);
    }
    let mut block = [0u8; 16];
    block[0..8].fill(0x11);
    block[8..10].copy_from_slice(&0xf800u16.to_le_bytes());
    block[10..12].copy_from_slice(&0x001fu16.to_le_bytes());
    let px = decode_rgba8(14, &block, 4, 4).unwrap();
    assert_eq!(&px[..4], &[255, 0, 0, 17]);
}

#[test]
fn bsp_sp_a1_intro1_inventory_real_vendor() {
    let data = fs::read(vendor("portal2/maps/sp_a1_intro1.bsp")).unwrap();
    let inv = parse_bsp(&data).unwrap();
    let n = |k: &str| inv[k].as_array().map_or(0, Vec::len);
    assert_eq!(inv["version"], 21);
    assert_eq!(n("planes"), 11_324);
    assert_eq!(n("vertices"), 11_864);
    assert_eq!(n("edges"), 26_197);
    assert_eq!(n("faces"), 5_988);
    assert_eq!(n("texInfos"), 1_814);
    let mats = inv["materialPaths"].as_array().unwrap();
    assert!(!mats.is_empty());
    assert!(mats.windows(2).all(|w| w[0].as_str() < w[1].as_str()));
    assert!(mats.iter().all(|p| p.as_str().unwrap().starts_with("materials/")));
}

#[test]
fn cli_extract_and_convert() {
    let bin = env!("CARGO_BIN_EXE_etl");
    let run = |args: &[&str]| Command::new(bin).args(args).output().unwrap();
    let out = temp_dir("cli-extract");
    let vpk = vendor("portal2/pak01_dir.vpk");
    let pat = r"a4_recapture01\.vcd$";
    let (vpks, outs) = (vpk.to_str().unwrap(), out.to_str().unwrap());
    let res = run(&["extract-vpk", vpks, "--out", outs, "--filter", pat]);
    assert!(res.status.success(), "{}", String::from_utf8_lossy(&res.stderr));
    assert!(String::from_utf8_lossy(&res.stdout).contains("\t604\tscenes/"));
    let vcd_file = out.join("scenes/npc/announcer/a4_recapture01.vcd");
    assert!(vcd_file.is_file() && out.join("etl-manifest.json").is_file());
    fs::remove_dir_all(&out).unwrap();
    let out = temp_dir("cli-vtf");
    let rgba = out.join("flat.rgba");
    let flat = vendor("platform/materials/editor/flat.vtf");
    let (fs_, rs_) = (flat.to_str().unwrap(), rgba.to_str().unwrap());
    let res = run(&["convert-vtf", fs_, "--out", rs_]);
    assert!(res.status.success(), "{}", String::from_utf8_lossy(&res.stderr));
    assert_eq!(fs::metadata(&rgba).unwrap().len(), 64 * 64 * 4);
    let raw = fs::read(out.join("flat.rgba.json")).unwrap();
    let meta: serde_json::Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(meta["width"], 64);
    assert_eq!(meta["height"], 64);
    assert_eq!(meta["format"], "rgba8unorm");
    assert_eq!(meta["mipLevel"], 0);
    assert_eq!(meta["sourceFormatId"], 13);
    fs::remove_dir_all(&out).unwrap();
}
