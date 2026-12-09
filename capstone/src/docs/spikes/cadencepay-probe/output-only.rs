#![no_std]
#![no_main]
// Griefing probe: accepts the cell when it is created, rejects every spend.
use ckb_std::{ckb_constants::Source, default_alloc, entry, high_level::load_cell_capacity};
entry!(program_entry);
default_alloc!();
fn program_entry() -> i8 {
    if load_cell_capacity(0, Source::GroupInput).is_ok() { 66 } else { 0 }
}
