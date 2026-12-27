#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CtabConstant {
    pub name: String,
    pub register_set: u16, pub register_index: u16, pub register_count: u16,
    pub type_info: u32, pub default_value: u32,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ctab {
    pub size: u32, pub creator: String, pub version: u32, pub flags: u32,
    pub target: String, pub constants: Vec<CtabConstant>,
}
