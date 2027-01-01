#![forbid(unsafe_code)]

use source_diff::unified_diff;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn diff_source(path: &[u16], before: &[u16], after: &[u16]) -> Option<Vec<u16>> {
    unified_diff(path, before, after)
}
