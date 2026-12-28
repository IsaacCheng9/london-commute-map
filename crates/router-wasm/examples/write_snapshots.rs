//! Write the London fixture for the compiled JavaScript bindings test.

#![forbid(unsafe_code)]

use std::{env, error::Error, fs, path::PathBuf};

use router_core::fixtures::build_london_validation_fixture;

fn main() -> Result<(), Box<dyn Error>> {
    let dir = PathBuf::from(env::args_os().nth(1).ok_or("expected output directory")?);
    fs::create_dir_all(&dir)?;
    let fx = build_london_validation_fixture();
    fs::write(dir.join("timetable.bin"), fx.timetable.to_bytes()?)?;
    fs::write(dir.join("delays.bin"), fx.delays.to_bytes()?)?;
    fs::write(dir.join("h3_walks.bin"), fx.walks.to_bytes()?)?;
    fs::write(dir.join("rents.bin"), fx.rents.to_bytes()?)?;
    Ok(())
}
