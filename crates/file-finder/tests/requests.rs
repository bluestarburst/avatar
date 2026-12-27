//! Forty requests a person might make over invented folders. The right file has
//! to be in the first five for at least thirty-six.
mod common;
use assistant_file_finder::{read_document, Finder};
use chrono::{Datelike, NaiveDate};
use common::{ago, today, write};

#[test]
fn the_right_file_is_in_the_first_five() {
    let folder = tempfile::tempdir().unwrap();
    let home = folder.path().join("Test home");
    let (documents, downloads, pictures, desktop) = (home.join("Documents"), home.join("Downloads"), home.join("Pictures"), home.join("Desktop"));
    for root in [&documents, &downloads, &pictures, &desktop] { std::fs::create_dir_all(root).unwrap(); }
    let y = today().year() - 1;
    let day = |year, month, day| NaiveDate::from_ymd_opt(year, month, day).unwrap();
    let old = |n: u64| ago(400 + n * 17);

    // The files the requests are about.
    write(&documents, "Housing/Lease Agreement 14 Alder Street.pdf", "Residential lease between the landlord Greta Holm and the tenant. Monthly rent 1450. Pets are allowed with a deposit.", day(y, 3, 12));
    write(&documents, "Housing/inspection_notes.docx", "Move-in inspection: scratch on the kitchen counter, slow drain in the upstairs bathroom.", day(y, 3, 28));
    write(&documents, "Taxes/2024/W2_Brightline.pdf", "Wage and tax statement. Employer Brightline Logistics.", day(y, 2, 2));
    write(&documents, "Taxes/2024/return-final.pdf", "Federal income tax return. Adjusted gross income. Standard deduction.", day(y, 4, 9));
    write(&documents, "Taxes/deductions.xlsx", "Charity donations, home office, mileage", day(y, 4, 1));
    write(&documents, "Work/Q3 budget v2.xlsx", "Marketing spend, travel, contractor fees by quarter", ago(20));
    write(&documents, "Work/Harbor project kickoff.pptx", "Harbor redevelopment. Timeline, stakeholders, risk register.", ago(45));
    write(&documents, "Work/meeting minutes 0611.docx", "Attendees agreed to move the warehouse launch to September. Priya owns the vendor shortlist.", old(1));
    write(&documents, "Work/OfferLetter_Northwind.pdf", "We are pleased to offer you the position of operations analyst. Annual salary and start date.", old(2));
    write(&documents, "Career/resume_2025.docx", "Operations analyst with eight years of experience in logistics and forecasting.", old(3));
    write(&documents, "Career/cover letter draft.docx", "Dear hiring manager, I am excited to apply for the role at the museum.", old(4));
    write(&documents, "Recipes/grandma dumplings.txt", "Flour, cabbage, ginger, pork. Fold with eighteen pleats and steam for nine minutes.", old(5));
    write(&documents, "Recipes/sourdough starter.md", "Feed twice a day with equal parts rye flour and water.", old(6));
    write(&documents, "Health/vaccination record.pdf", "Immunization history: tetanus, influenza, hepatitis B.", old(7));
    write(&documents, "Health/knee MRI report.pdf", "Findings: small tear of the medial meniscus. No ligament damage.", old(8));
    write(&documents, "Garden/planting calendar.xlsx", "Tomatoes, basil, garlic, frost dates", old(9));
    write(&documents, "Travel/Lisbon itinerary.docx", "Day one: tram 28 and the castle. Day three: train to Sintra.", ago(200));
    write(&documents, "Travel/packing list.txt", "Rain jacket, adapter, sunscreen, hiking socks", ago(205));
    write(&documents, "Writing/short story lighthouse.odt", "The keeper counted the ships until the fog swallowed the last lantern.", old(10));
    write(&documents, "Writing/poems.md", "Autumn poem about the river and the heron.", old(11));
    write(&documents, "School/biology essay mitochondria.docx", "Cellular respiration and the evolutionary origin of mitochondria.", old(12));
    write(&documents, "School/thesis_chapter3.docx", "Survey methodology, sampling bias and response rates among rural libraries.", old(13));
    write(&documents, "Car/insurance policy.pdf", "Automobile policy number. Collision and comprehensive coverage for the blue hatchback.", old(14));
    write(&documents, "Car/brake service invoice.pdf", "Replaced front brake pads and rotors. Total 412.", ago(9));
    write(&documents, "Manuals/dishwasher.pdf", "Error code E24 means the drain hose is blocked. Clean the filter monthly.", old(15));
    write(&documents, "Manuals/espresso machine guide.pdf", "Descale the boiler every three months. Grind finer if the shot runs fast.", old(16));
    write(&downloads, "boarding-pass-LIS.pdf", "Passenger boarding pass. Gate B12. Seat 22A.", ago(198));
    write(&downloads, "invoice_8841.pdf", "Invoice from Copperleaf Plumbing for replacing the water heater.", ago(3));
    write(&downloads, "statement.pdf", "Account summary for the credit union. Opening balance and closing balance.", ago(6));
    write(&downloads, "concert tickets.pdf", "Admit two. The Velvet Hours at Meridian Hall.", ago(30));
    write(&downloads, "driver_setup.zip", "", ago(2));
    write(&downloads, "Q3 budget.xlsx", "Old copy", ago(80));
    write(&desktop, "todo.txt", "Call the roofer, renew the library card, buy candles", ago(1));
    write(&desktop, "wifi guest info.txt", "Guest network name is Maplehouse", old(17));
    write(&desktop, "seating chart.xlsx", "Table one: Aunt Rosa, Uncle Dev. Table two: the cousins.", ago(60));
    write(&desktop, "wedding toast.docx", "To Elena and Marcus: may your kitchen always smell of garlic.", ago(61));
    write(&pictures, "2024 Iceland/waterfall.jpg", "", old(18));
    write(&pictures, "2024 Iceland/black sand beach.jpg", "", old(18));
    write(&pictures, "Screenshots/Screenshot parking confirmation.png", "", ago(4));
    write(&pictures, "Rufus/rufus first day home.jpg", "", old(19));
    write(&pictures, "Rufus/rufus vet visit.jpg", "", old(20));
    // Ordinary clutter around them.
    let subjects = ["notes", "report", "draft", "summary", "plan", "list", "copy", "review", "update", "agenda", "memo", "letter"];
    let topics = ["warehouse", "museum", "garden", "travel", "project", "kitchen", "school", "library", "insurance", "budget", "vendor", "harbor"];
    let types = ["docx", "pdf", "txt", "xlsx", "md"];
    for i in 0..240usize {
        let (subject, topic, other) = (subjects[i % 12], topics[(i / 12) % 12], topics[(i * 7 + 3) % 12]);
        let root = [&documents, &downloads, &desktop][i % 3];
        write(root, &format!("Misc {}/{topic} {subject} {i}.{}", i % 9, types[i % 5]), &format!("General {subject} on the {topic} and the {other}. Item {i}. Follow up later."), old(i as u64 % 90));
    }
    for i in 0..80 { write(&pictures, &format!("Camera/IMG_{}.jpg", 4000 + i), "", old(i % 90)); }

    let requests: [(&str, &str); 40] = [
        ("find my lease", "Lease Agreement 14 Alder Street.pdf"),
        ("the rental agreement that mentions pets", "Lease Agreement 14 Alder Street.pdf"),
        ("that document with Greta Holm in it", "Lease Agreement 14 Alder Street.pdf"),
        ("the notes about the scratch on the kitchen counter", "inspection_notes.docx"),
        ("my W2 from Brightline", "W2_Brightline.pdf"),
        ("the tax return I saved last April", "return-final.pdf"),
        ("spreadsheet of my deductions", "deductions.xlsx"),
        ("the latest Q3 budget spreadsheet", "Q3 budget v2.xlsx"),
        ("budget with contractor fees", "Q3 budget v2.xlsx"),
        ("the powerpoint for the harbor kickoff", "Harbor project kickoff.pptx"),
        ("who owns the vendor shortlist? find those meeting notes", "meeting minutes 0611.docx"),
        ("my job offer from Northwind", "OfferLetter_Northwind.pdf"),
        ("find my CV", "resume_2025.docx"),
        ("the cover letter for the museum", "cover letter draft.docx"),
        ("grandma's dumpling recipe", "grandma dumplings.txt"),
        ("how often do I feed the sourdough", "sourdough starter.md"),
        ("my immunization history", "vaccination record.pdf"),
        ("the MRI of my knee", "knee MRI report.pdf"),
        ("when do I plant tomatoes, there was a spreadsheet", "planting calendar.xlsx"),
        ("our Lisbon plans", "Lisbon itinerary.docx"),
        ("the trip where we took the train to Sintra", "Lisbon itinerary.docx"),
        ("the story I wrote about a lighthouse keeper", "short story lighthouse.odt"),
        ("biology essay", "biology essay mitochondria.docx"),
        ("thesis chapter about sampling bias", "thesis_chapter3.docx"),
        ("car insurance policy", "insurance policy.pdf"),
        ("what I paid for the brakes", "brake service invoice.pdf"),
        ("dishwasher error E24", "dishwasher.pdf"),
        ("the espreso machine guide", "espresso machine guide.pdf"),
        ("the boarding pass in my downloads", "boarding-pass-LIS.pdf"),
        ("plumber invoice for the water heater", "invoice_8841.pdf"),
        ("the pdf I downloaded 3 days ago", "invoice_8841.pdf"),
        ("bank statement from last week", "statement.pdf"),
        ("concert tickets", "concert tickets.pdf"),
        ("what I need to do, the list from yesterday on my desktop", "todo.txt"),
        ("the seating chart for the wedding", "seating chart.xlsx"),
        ("my toast for Elena and Marcus", "wedding toast.docx"),
        ("pictures from Iceland", "waterfall.jpg"),
        ("screenshot of the parking confirmation", "Screenshot parking confirmation.png"),
        ("photo of Rufus at the vet", "rufus vet visit.jpg"),
        ("zip file from this week in downloads", "driver_setup.zip"),
    ];

    let mut finder = Finder::open(folder.path().join("data"), vec![], home).unwrap();
    finder.configure(true, &[documents, downloads, pictures, desktop]).unwrap();
    assert!(finder.list(&|| true).unwrap());
    while let Some(file) = finder.next_unread().unwrap() { finder.keep(&file, file.read(&|path| Ok(read_document(path).ok())).unwrap()).unwrap(); }
    let mut right = 0;
    for (request, wanted) in requests {
        let answer = finder.search(request, 5).unwrap();
        let place = answer.files.iter().position(|file| file.name == wanted);
        if place.is_some() { right += 1; }
        println!("{} {request:?} -> {:?} ignored {:?}{}", place.map_or("MISS".into(), |place| format!("#{}  ", place + 1)), wanted, answer.ignored,
            if place.is_none() { format!(" got {:?}", answer.files.iter().map(|file| &file.name).collect::<Vec<_>>()) } else { String::new() });
    }
    println!("RESULT {right} of 40 in the first five");
    assert!(right >= 36);
}
