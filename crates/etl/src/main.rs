use clap::{Parser, Subcommand};
use etl::bsp::parse_bsp;
use etl::vpk::{extract_vpk, write_manifest, ExtractOptions, VpkDir};
use etl::vtf::{convert_vtf, format_name};
use regex::Regex;
use std::fs;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};

#[derive(Parser)]
#[command(name = "etl", version, about = "Portal 2 asset ETL (VPK/VTF/BSP)")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Unpack VPK entries and emit an app manifest fragment JSON.
    ExtractVpk {
        input: PathBuf,
        #[arg(long)]
        out: PathBuf,
        #[arg(long = "filter")]
        filters: Vec<String>,
        #[arg(long = "critical")]
        critical: Vec<String>,
        #[arg(long, default_value = "etl")]
        release: String,
    },
    /// Convert the largest VTF mip to raw RGBA8/rgba16float + metadata.
    ConvertVtf {
        input: PathBuf,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        meta: Option<PathBuf>,
    },
    /// Extract BSP geometry lumps and material path inventory as JSON.
    BspInventory {
        input: PathBuf,
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

fn compile(patterns: &[String], flag: &str) -> Result<Vec<Regex>, String> {
    patterns
        .iter()
        .map(|p| Regex::new(p).map_err(|e| format!("bad {flag} {p:?}: {e}")))
        .collect()
}

fn ensure_parent(path: &Path) -> Result<(), String> {
    if let Some(p) = path.parent() {
        if !p.as_os_str().is_empty() {
            fs::create_dir_all(p).map_err(|e| format!("mkdir: {e}"))?;
        }
    }
    Ok(())
}

fn run_extract(
    input: &Path,
    out: &Path,
    filters: &[String],
    critical: &[String],
    release: &str,
) -> Result<(), String> {
    let dir = VpkDir::open(input)?;
    let opts = ExtractOptions {
        out_dir: out.to_path_buf(),
        filters: compile(filters, "filter")?,
        critical: compile(critical, "critical")?,
    };
    let assets = extract_vpk(&dir, &opts)?;
    let mut w = BufWriter::new(io::stdout().lock());
    let mut total = 0u64;
    for a in &assets {
        total += a.size;
        writeln!(w, "{}\t{}\t{}", a.sha256, a.size, a.logical_path)
            .map_err(|e| e.to_string())?;
    }
    w.flush().map_err(|e| e.to_string())?;
    let count = assets.len();
    let manifest = write_manifest(out, release, assets)?;
    eprintln!(
        "vpk version={} entries={} extracted={count} bytes={total} manifest={}",
        dir.version,
        dir.entries.len(),
        manifest.display()
    );
    Ok(())
}

fn run_convert_vtf(
    input: &Path,
    out: &Path,
    meta: Option<&Path>,
) -> Result<(), String> {
    let data = fs::read(input).map_err(|e| format!("read: {e}"))?;
    let source_sha256 = etl::sha256_hex(&data);
    let c = convert_vtf(&data)?;
    ensure_parent(out)?;
    let h = &c.header;
    fs::write(out, &c.pixels).map_err(|e| format!("write: {e}"))?;
    let output_sha256 = etl::sha256_hex(&c.pixels);
    let metadata = serde_json::json!({
        "sourceSha256": source_sha256,
        "sourceVersion": format!("{}.{}", h.major, h.minor),
        "sourceFormat": format_name(h.high_res_format),
        "sourceFormatId": h.high_res_format,
        "sourceMipCount": h.mip_count,
        "width": h.width,
        "height": h.height,
        "format": c.format,
        "mipLevel": 0,
        "rowPitch": c.row_pitch,
        "byteLength": c.pixels.len() as u64,
        "outputSha256": output_sha256,
    });
    let meta_path = meta
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(format!("{}.json", out.display())));
    ensure_parent(&meta_path)?;
    let mut json =
        serde_json::to_string_pretty(&metadata).map_err(|e| e.to_string())?;
    json.push('\n');
    fs::write(&meta_path, json).map_err(|e| e.to_string())?;
    println!(
        "{}\t{}\t{}\t{}x{}\tmip=0\t{}",
        output_sha256,
        c.pixels.len(),
        c.format,
        h.width,
        h.height,
        meta_path.display()
    );
    Ok(())
}

fn run_bsp(input: &Path, out: Option<&Path>) -> Result<(), String> {
    let data = fs::read(input).map_err(|e| format!("read: {e}"))?;
    let inv = parse_bsp(&data)?;
    let json = serde_json::to_string_pretty(&inv).map_err(|e| e.to_string())?;
    match out {
        Some(path) => {
            ensure_parent(path)?;
            let mut f = fs::File::create(path).map_err(|e| e.to_string())?;
            f.write_all(json.as_bytes()).map_err(|e| e.to_string())?;
            f.write_all(b"\n").map_err(|e| e.to_string())?;
            let n = |k: &str| inv[k].as_array().map_or(0, Vec::len);
            let counts = (n("planes"), n("vertices"), n("edges"), n("faces"));
            println!(
                "version={} counts={counts:?} texinfos={} materials={} out={}",
                inv["version"],
                n("texInfos"),
                n("materialPaths"),
                path.display()
            );
        }
        None => println!("{json}"),
    }
    Ok(())
}

fn main() {
    let cli = Cli::parse();
    let result = match &cli.cmd {
        Cmd::ExtractVpk { input, out, filters, critical, release } => {
            run_extract(input, out, filters, critical, release)
        }
        Cmd::ConvertVtf { input, out, meta } => {
            run_convert_vtf(input, out, meta.as_deref())
        }
        Cmd::BspInventory { input, out } => run_bsp(input, out.as_deref()),
    };
    if let Err(err) = result {
        eprintln!("error: {err}");
        std::process::exit(1);
    }
}
