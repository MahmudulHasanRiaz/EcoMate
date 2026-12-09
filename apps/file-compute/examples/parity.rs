//! Parity harness for the slice REPORT: reads a file and prints
//! either CSV parse JSON (`parity csv <file>`) or feed XML
//! (`parity feed <file.json>`) for diffing against PapaParse /
//! FeedService.mapToItemXml in Node.
use std::io::Read;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut input = Vec::new();
    std::fs::File::open(&args[2])
        .unwrap()
        .read_to_end(&mut input)
        .unwrap();
    match args[1].as_str() {
        "csv" => println!(
            "{}",
            file_compute::boundary::parse_csv_json(&input).unwrap()
        ),
        "feed" => print!(
            "{}",
            file_compute::boundary::render_feed_batch_json(
                std::str::from_utf8(&input).unwrap()
            )
            .unwrap()
        ),
        other => panic!("unknown mode {other}"),
    }
}
