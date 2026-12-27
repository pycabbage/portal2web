use std::fmt;
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VcsError(pub String);
impl VcsError { pub fn new(m: impl Into<String>) -> Self { Self(m.into()) } }
impl fmt::Display for VcsError {
    fn fmt(&self,f:&mut fmt::Formatter<'_>)->fmt::Result{f.write_str(&self.0)}
}
impl std::error::Error for VcsError {}
impl From<std::io::Error> for VcsError {
    fn from(e: std::io::Error) -> Self { Self(format!("io error: {e}")) }
}
pub type Result<T> = std::result::Result<T, VcsError>;
