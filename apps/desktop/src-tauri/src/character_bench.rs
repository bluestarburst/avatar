//! The `avatar` command for the character bench (`scripts/character-bench.py`).
//!
//! It answers the subcommands Hermes' background jobs call with Avatar's own admission
//! and mind rules, but its clock, its person and its store are files in a throwaway
//! folder. Debug builds only: the shipped app never contains it.
use crate::{avatar_activity::{max_seconds, Activity, Claim, WindowSnapshot}, avatar_mind::{load_from, save_to, Mind, FILE}};
use serde_json::{json, Value};
use std::{fs, path::Path};

fn read(folder: &Path, name: &str) -> Value {
    fs::read_to_string(folder.join(name)).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
}

fn activity(folder: &Path) -> Activity {
    let stored = read(folder, "activity.json");
    let time = |key: &str| stored[key].as_u64().unwrap_or(0);
    Activity {
        started_ms: time("startedMs"),
        last_interaction_ms: time("lastInteractionMs"),
        priority_until_ms: time("priorityUntilMs"),
        computer: crate::avatar_activity::Computer { last_input_ms: time("computerInputMs"), full_screen: false },
        claim: stored["claim"].as_object().map(|claim| Claim {
            run_id: claim["runId"].as_str().unwrap_or_default().into(),
            profile: claim["profile"].as_str().unwrap_or_default().into(),
            until_ms: claim["untilMs"].as_u64().unwrap_or(0),
        }),
        ..Activity::default()
    }
}

fn keep(folder: &Path, activity: &Activity) -> Result<(), String> {
    let claim = activity.claim.as_ref().map(|c| json!({ "runId": c.run_id, "profile": c.profile, "untilMs": c.until_ms }));
    let stored = json!({ "startedMs": activity.started_ms, "lastInteractionMs": activity.last_interaction_ms,
        "priorityUntilMs": activity.priority_until_ms, "computerInputMs": activity.computer.last_input_ms, "claim": claim });
    fs::write(folder.join("activity.json"), stored.to_string()).map_err(|e| e.to_string())
}

/// Runs one command. `now` is the bench's clock.
pub fn run(folder: &Path, args: &[&str], now: u64) -> Result<Value, String> {
    let mut activity = activity(folder);
    let window = WindowSnapshot::parse(&read(folder, "window.json")).unwrap_or_default();
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).map_err(|e| e.to_string());
    let change = |edit: &mut dyn FnMut(&mut Mind) -> Result<Value, String>| -> Result<Value, String> {
        let mut mind = load_from(&folder.join(FILE));
        mind.tidy(now);
        let result = edit(&mut mind)?;
        save_to(&folder.join(FILE), &mind)?;
        Ok(result)
    };
    // The desktop saves a run's result only while that run still holds its claim.
    let held = |profile: &str, run: &Value| {
        if activity.claim.as_ref().is_some_and(|c| c.until_ms > now && c.profile == profile && Some(c.run_id.as_str()) == run.as_str()) { Ok(()) }
        else { Err("Background work is no longer active.".to_string()) }
    };
    match args {
        ["activity", "admit", profile, "--idle", idle] => {
            let idle = idle.parse::<u64>().map_err(|e| e.to_string())?.clamp(60, 3600);
            let reasons = activity.refusals(profile, idle, Some(&window), now);
            if !reasons.is_empty() {
                return Ok(json!({ "admitted": false, "reasons": reasons }));
            }
            let run_id = uuid::Uuid::new_v4().to_string();
            activity.claim = Some(Claim { run_id: run_id.clone(), profile: (*profile).into(), until_ms: now + max_seconds(profile) * 1000 });
            keep(folder, &activity)?;
            Ok(json!({ "admitted": true, "runId": run_id, "seconds": max_seconds(profile) }))
        }
        ["activity", "release", profile, run_id] => {
            let released = held(profile, &json!(run_id)).is_ok();
            if released {
                activity.claim = None;
                keep(folder, &activity)?;
            }
            Ok(json!({ "released": released }))
        }
        // The person touched Avatar's own window. Returns the run to cancel.
        ["person", "input"] => {
            let claim = activity.interact("bench", now);
            keep(folder, &activity)?;
            Ok(json!({ "cancel": claim.map(|c| c.profile) }))
        }
        // The person used another app, which only the operating system sees.
        ["person", "elsewhere"] => {
            activity.computer.last_input_ms = now;
            keep(folder, &activity)?;
            Ok(json!({ "cancel": activity.claim.map(|c| c.profile) }))
        }
        ["mind"] => Ok(load_from(&folder.join(FILE)).public(now)),
        ["mind", "context"] => Ok(json!({ "context": load_from(&folder.join(FILE)).context(now, true) })),
        ["mind", "interests"] => Ok(load_from(&folder.join(FILE)).interests_packet()),
        ["mind", "conversation", run_id] => {
            held("personality", &json!(run_id))?;
            let transcript = read(folder, "transcript.json");
            change(&mut |mind| Ok(mind.review_packet(&transcript, now)))
        }
        ["mind", "propose", raw] => {
            let input = parse(raw)?;
            held("personality", &input["runId"])?;
            let motions: Vec<String> = crate::avatar_motion::BUILTIN_MOTIONS.iter().map(|s| s.to_string()).collect();
            change(&mut |mind| mind.propose(&input, &motions, now))
        }
        ["mind", "discovery", raw] => {
            let input = parse(raw)?;
            held("curiosity", &input["runId"])?;
            change(&mut |mind| mind.record_discovery(&input, now))
        }
        ["mind", "interest", label] => change(&mut |mind| mind.add_interests(&[json!({ "label": label, "weight": 0.8 })], now).map(|added| json!({ "added": added }))),
        ["mind", verdict @ ("accept" | "reject"), id] => change(&mut |mind| mind.review(id, *verdict == "accept", now)),
        ["mind", "forget", id] => change(&mut |mind| mind.forget(id)),
        ["mind", "memory-saved", text] => change(&mut |mind| Ok(json!({ "changed": mind.memory_receipt(text, false) }))),
        ["mind", "memory-saved", text, "--removed"] => change(&mut |mind| Ok(json!({ "changed": mind.memory_receipt(text, true) }))),
        ["profiles", "status"] => Ok(json!({ "profiles": [], "conversations": [], "next": "Answer from this snapshot only." })),
        _ => Err(format!("The bench's avatar does not answer: {}", args.first().unwrap_or(&""))),
    }
}

/// Entry point of `examples/character_bench.rs`. Its folder is named in `bench-folder` beside it.
pub fn main() -> Result<(), String> {
    let folder = std::env::current_exe().ok().and_then(|exe| fs::read_to_string(exe.with_file_name("bench-folder")).ok())
        .ok_or("This is the character bench's avatar. scripts/character-bench.py starts it.")?;
    let folder = Path::new(folder.trim());
    let now = fs::read_to_string(folder.join("clock")).map_err(|e| e.to_string())?.trim().parse::<u64>().map_err(|e| e.to_string())?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let answer = run(folder, &args.iter().map(String::as_str).collect::<Vec<_>>(), now);
    // What was asked and answered, for the account-of-the-day check.
    let entry = json!({ "atMs": now, "args": args, "answer": answer.as_ref().ok(), "error": answer.as_ref().err() });
    use std::io::Write;
    fs::OpenOptions::new().create(true).append(true).open(folder.join("calls.jsonl")).and_then(|mut log| writeln!(log, "{entry}")).map_err(|e| e.to_string())?;
    println!("{}", answer?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bench_enforces_the_same_limits_as_the_desktop() {
        const NOW: u64 = 1_800_000_000_000;
        const MIN: u64 = 60_000;
        let folder = std::env::temp_dir().join(format!("avatar-bench-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&folder).unwrap();
        let ask = |args: &[&str], now: u64| run(&folder, args, now);
        let admit = |now: u64| ask(&["activity", "admit", "curiosity", "--idle", "300"], now).unwrap();
        let find = |run_id: &Value| json!({ "runId": run_id, "topic": "Tides", "summary": "Why the sea rises twice a day.", "links": [] }).to_string();
        let first = admit(NOW);
        assert_eq!(first["admitted"], true);
        assert_eq!(admit(NOW + 1)["admitted"], false, "one run at a time");
        assert!(ask(&["mind", "discovery", &find(&json!("other"))], NOW).is_err());
        assert_eq!(ask(&["person", "input"], NOW + MIN).unwrap()["cancel"], "curiosity");
        assert!(ask(&["mind", "discovery", &find(&first["runId"])], NOW + MIN).is_err(), "a cancelled run saves nothing");
        assert_eq!(admit(NOW + 2 * MIN)["admitted"], false, "the person was just here");
        let second = admit(NOW + 7 * MIN);
        assert!(ask(&["mind", "discovery", &find(&second["runId"])], NOW + 8 * MIN).is_ok());
        assert_eq!(ask(&["mind", "interests"], NOW + 8 * MIN).unwrap()["recent"][0]["topic"], "Tides");
        assert!(ask(&["devices", "list"], NOW).is_err());
        fs::remove_dir_all(folder).unwrap();
    }
}
