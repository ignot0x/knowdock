//! Ensures that `../web/dist` exists so that `rust-embed` compiles even without
//! a built frontend (nothing gets embedded then).
fn main() {
    let dist = std::path::Path::new("../web/dist");
    if !dist.exists() {
        let _ = std::fs::create_dir_all(dist);
    }
    println!("cargo:rerun-if-changed=../web/dist");
    println!("cargo:rerun-if-changed=build.rs");
}
