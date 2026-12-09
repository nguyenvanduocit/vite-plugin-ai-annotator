//! Generates the Rust types and service traits from `../proto` with `buf`,
//! so the build needs only `buf` on PATH (no `protoc`).

use std::{env, path::PathBuf, process::Command};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let out_dir = PathBuf::from(env::var("OUT_DIR")?);
    let descriptor = out_dir.join("bridge.binpb");

    let status = Command::new("buf")
        .current_dir("../proto")
        .args(["build", "--as-file-descriptor-set", "-o"])
        .arg(&descriptor)
        .status()?;
    if !status.success() {
        return Err(format!("buf build failed: {status}").into());
    }

    println!("cargo:rerun-if-changed=../proto");
    connectrpc_build::Config::new()
        .descriptor_set(&descriptor)
        .files(&["annotator/v1/bridge.proto"])
        .include_file("_connectrpc.rs")
        .compile()?;
    Ok(())
}
