#![forbid(unsafe_code)]

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn check_input_answer(input: &str) -> Result<String, JsError> {
    input_answer_contract::check_json(input).map_err(|error| JsError::new(error.message()))
}
