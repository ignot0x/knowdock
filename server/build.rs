//! Stellt sicher, dass `../web/dist` existiert, damit `rust-embed` auch ohne
//! gebautes Frontend kompiliert (dann wird eben nichts eingebettet).
fn main() {
    let dist = std::path::Path::new("../web/dist");
    if !dist.exists() {
        let _ = std::fs::create_dir_all(dist);
    }
    println!("cargo:rerun-if-changed=../web/dist");
    println!("cargo:rerun-if-changed=build.rs");
}
