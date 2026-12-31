const maximumCodeUnits = 512 * 1024;
const maximumLines = 16 * 1024;

export function boundedContractWasm(load) {
  let decide;
  return (input) => {
    if (input.length > maximumCodeUnits) throw new RangeError("Contract input exceeds the WebAssembly budget");
    let remaining = maximumLines;
    for (let start = 0; start < input.length;) {
      if (remaining-- === 0) throw new RangeError("Contract input exceeds the WebAssembly budget");
      const next = input.indexOf("\n", start);
      if (next === -1) break;
      start = next + 1;
    }
    decide ??= load();
    return decide(input);
  };
}
