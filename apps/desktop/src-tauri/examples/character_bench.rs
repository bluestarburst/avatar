//! `avatar` for `scripts/character-bench.py`: Avatar's own background rules on a clock the bench sets.

fn main() {
    if let Err(error) = assistant_desktop::character_bench::main() {
        eprintln!("avatar: {error}");
        std::process::exit(1);
    }
}
