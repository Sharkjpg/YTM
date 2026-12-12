fn main() {
    tauri_build::build();
    if std::env::var("TARGET").as_deref() == Ok("x86_64-pc-windows-gnu") {
        let out = std::env::var("OUT_DIR").unwrap();
        println!("cargo:rustc-link-search=native={out}");
        // Recent MinGW GCC adds its own default manifest alongside Tauri's.
        std::fs::write(format!("{out}/default-manifest.o"), "/* manifest supplied by Tauri */").unwrap();
        println!("cargo:rustc-link-arg=-B{out}/");
    }
}
