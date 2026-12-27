#[rustfmt::skip]
pub mod bytecode;
#[rustfmt::skip]
pub mod container;
#[rustfmt::skip]
pub mod ctab;
#[rustfmt::skip]
pub mod error;
#[rustfmt::skip]
pub mod pack;
#[rustfmt::skip]
pub mod sha256;
#[rustfmt::skip]
pub mod wgsl;
pub use bytecode::{
    Instruction, Operand, Profile, Shader, Stage, decode_bytecode,
};
pub use container::{Remap, Stream, SubBlob, VcsFile, VcsHeader, parse_vcs};
pub use ctab::{Ctab, CtabConstant};
pub use error::{Result, VcsError};
pub use pack::{
    AddStats, DEFAULT_LOGICAL_PREFIX, DEFAULT_MAX_PACK_BYTES,
    FLAG_UNSUPPORTED_OPCODES, FLAG_WARNINGS, IndexEntry,
    PACK_INDEX_ENTRY_BYTES, PACK_INDEX_FILENAME, PACK_INDEX_HEADER_BYTES,
    PACK_INDEX_MAGIC, PACK_INDEX_VERSION, PackBuilder, PackRef, PackStats,
    ParsedIndex, WrittenPack, decode_wgsl_blob, parse_index,
};
pub use sha256::{sha256, sha256_hex};
pub use wgsl::{
    ConvertedShader, convert_shader, opcode_supported, unsupported_opcode_list,
};
