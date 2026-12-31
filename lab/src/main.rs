fn main() {
    let root = std::env::var_os("LAB_ROOT").map(std::path::PathBuf::from).unwrap_or_else(|| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf());
    let port = std::env::args().nth(1).and_then(|p| p.parse().ok()).unwrap_or(8032);
    if let Err(e) = lab::server::serve(root, port) { eprintln!("The lab could not start: {e}"); std::process::exit(1); }
}
