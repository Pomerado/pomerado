#![forbid(unsafe_code)]

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn check_output_result(input: &str) -> Result<String, JsError> {
    output_result_contract::check_json(input).map_err(|error| JsError::new(error.message()))
}
