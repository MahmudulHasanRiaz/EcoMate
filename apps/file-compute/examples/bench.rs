//! Bench harness matching the JS measurements in the slice REPORT:
//! 50k-row Woo-like CSV parse; 50k feed items strip+escape+render.
//! Run: cargo run --release --example bench
use file_compute::csv_parse::parse_csv;
use file_compute::feed_xml::{render_feed_batch, FeedBatch, FeedItem};
use std::time::Instant;

fn main() {
    let mut csv = String::from(
        "ID,Type,SKU,Name,Regular price,Sale price,Stock,Description,Categories,Images\n",
    );
    for i in 0..50_000 {
        csv.push_str(&format!(
            "{i},simple,SKU-{i},\"Product, name {i}\",{},,10,\"<p>{}{i}</p>\",Cat{},https://x/{i}.jpg\n",
            100 + i % 900,
            "Lorem ipsum dolor sit amet ".repeat(8),
            i % 50
        ));
    }
    println!("csv MB {:.1}", csv.len() as f64 / 1_048_576.0);
    let t = Instant::now();
    let r = parse_csv(csv.as_bytes()).unwrap();
    println!(
        "rust parse_csv ms {} rows {}",
        t.elapsed().as_millis(),
        r.data.len()
    );
    let t = Instant::now();
    let json = file_compute::boundary::parse_csv_json(csv.as_bytes()).unwrap();
    println!(
        "rust parse+JSON total ms {} MB {:.1}",
        t.elapsed().as_millis(),
        json.len() as f64 / 1_048_576.0
    );

    let desc = format!(
        "<p>{}</p>",
        "Lorem & ipsum <b>dolor</b> sit amet ".repeat(30)
    );
    let items: Vec<FeedItem> = (0..50_000)
        .map(|i| FeedItem {
            id: format!("SKU-{i}"),
            title_raw: format!("Product name {i}"),
            desc_idx: 0,
            link: format!("https://shop.example/products/p{i}"),
            image_link: "https://cdn.example/1.jpg".into(),
            additional_image_links: vec![],
            availability: "in stock".into(),
            price: "1200".into(),
            sale_price: None,
            google_product_category: None,
            product_type: Some("Gadgets".into()),
            brand: "Acme".into(),
            color: None,
            size: None,
            gender: None,
            material: None,
            pattern: None,
            custom_labels: vec!["Gadgets".into()],
            item_group_id: None,
        })
        .collect();
    let batch = FeedBatch {
        descriptions: vec![desc],
        items,
    };
    let t = Instant::now();
    let xml = render_feed_batch(&batch);
    println!(
        "rust feed render 50k items ms {} MB {:.1}",
        t.elapsed().as_millis(),
        xml.len() as f64 / 1_048_576.0
    );
}
