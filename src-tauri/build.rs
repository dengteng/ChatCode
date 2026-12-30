fn main() {
    // Native dependencies can leave local object paths in the Mach-O debug map.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
        && std::env::var("PROFILE").as_deref() == Ok("release")
    {
        println!("cargo:rustc-link-arg=-Wl,-S");
    }
    tauri_build::build()
}
