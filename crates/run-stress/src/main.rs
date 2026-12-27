use std::process::{exit, Command};
use std::time::Duration;

fn main() {
    let root = std::env::var("P2W_ROOT")
        .unwrap_or_else(|_| "/home/ubuntu/portal2web".to_string());
    let node = "/home/ubuntu/.local/share/pnpm/bin/node";
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let script = if args.is_empty() {
        format!("{root}/runtime/threads/test/stress.mts")
    } else {
        args.remove(0)
    };
    let mut child = Command::new(node)
        .arg(script)
        .args(args)
        .current_dir(&root)
        .spawn()
        .expect("spawn node");
    for _ in 0..200 {
        if let Some(status) = child.try_wait().expect("wait") {
            exit(status.code().unwrap_or(1));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    eprintln!("run timeout");
    exit(124);
}
