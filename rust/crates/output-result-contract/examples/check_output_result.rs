use std::io::{self, BufRead, BufWriter, Write};

fn main() -> io::Result<()> {
    let mut output = BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let result = output_result_contract::check_json(&line?)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.message()))?;
        writeln!(output, "{result}")?;
    }
    output.flush()
}
