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
    // The bench's Hermes home lies beside this folder. Files carry the real time, not the bench's.
    let room = crate::avatar_free_time::folder(&folder.with_file_name("home"));
    let started = folder.join("started");
    let changed = |mind: &Mind| {
        let since = fs::metadata(&started).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
        if mind.doing.is_some() { crate::avatar_free_time::changed_since(&room, since) } else { Vec::new() }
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
            // Never empty: Windows keeps the old time of an empty file that is emptied again.
            fs::write(&started, &run_id).map_err(|e| e.to_string())?;
            Ok(json!({ "admitted": true, "runId": run_id, "seconds": max_seconds(profile) }))
        }
        ["activity", "release", profile, run_id] => {
            let released = held(profile, &json!(run_id)).is_ok();
            if released {
                activity.claim = None;
                keep(folder, &activity)?;
                change(&mut |mind| { let files = changed(mind); Ok(json!(mind.end_doing("unfinished", &files, now))) })?;
            }
            Ok(json!({ "released": released }))
        }
        ["activity", "doing", profile, run_id, word] => {
            held(profile, &json!(run_id))?;
            if !crate::avatar_motion::OWN_TIME.contains(word) { return Err("That is no word for the body.".into()); }
            Ok(json!({ "shown": true }))
        }
        // The person touched Avatar's own window. Returns the run to cancel.
        ["person", "input"] => {
            let claim = activity.interact("bench", now);
            keep(folder, &activity)?;
            if claim.is_some() {
                change(&mut |mind| { let files = changed(mind); Ok(json!(mind.end_doing("interrupted", &files, now))) })?;
            }
            Ok(json!({ "cancel": claim.map(|c| c.profile) }))
        }
        // The person used another app, which only the operating system sees.
        ["person", "elsewhere"] => {
            activity.computer.last_input_ms = now;
            keep(folder, &activity)?;
            Ok(json!({ "cancel": activity.claim.map(|c| c.profile) }))
        }
        ["mind"] => {
            let mut mind = load_from(&folder.join(FILE)).public(now);
            mind["files"] = crate::avatar_free_time::files(&room).into_iter().map(|(name, bytes, _)| json!({ "name": name, "bytes": bytes })).collect();
            Ok(mind)
        }
        ["mind", "context"] => Ok(json!({ "context": load_from(&folder.join(FILE)).context(now, true) })),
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
        ["mind", "offer", run_id] => {
            held("curiosity", &json!(run_id))?;
            let hour = (now / 3_600_000 % 24) as u32;
            change(&mut |mind| Ok(mind.offer(run_id, hour, now)))
        }
        ["mind", "choose", raw] => {
            let input = parse(raw)?;
            held("curiosity", &input["runId"])?;
            let until = activity.claim.as_ref().map_or(now, |c| c.until_ms);
            change(&mut |mind| mind.choose(&input, now, until))
        }
        ["mind", "finish", raw] => {
            let input = parse(raw)?;
            held("curiosity", &input["runId"])?;
            change(&mut |mind| { let files = changed(mind); mind.finish(&input, &files, now) })
        }
        ["mind", "mood", name] => change(&mut |mind| mind.set_mood(&json!({ "name": name, "intensity": 0.8, "minutes": 180, "reason": "" }), now).map(|()| json!({ "mood": name }))),
        ["mind", "interest", label] => change(&mut |mind| mind.add_interests(&[json!({ "label": label, "weight": 0.8 })], now).map(|added| json!({ "added": added }))),
        ["mind", verdict @ ("accept" | "reject"), id] => change(&mut |mind| mind.review(id, *verdict == "accept", now)),
        ["mind", "forget", id] => change(&mut |mind| mind.forget(id).map(|_| json!({ "forgot": id }))),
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
        let pick = |run_id: &Value, now: u64| {
            let offer = ask(&["mind", "offer", run_id.as_str().unwrap()], now)?;
            let kind = offer["kinds"].as_array().unwrap().iter().map(|k| &k["kind"]).find(|k| !["make", "rest"].contains(&k.as_str().unwrap())).unwrap().clone();
            ask(&["mind", "choose", &json!({ "runId": run_id, "kind": kind, "about": "Tides" }).to_string()], now)
        };
        let find = |run_id: &Value| json!({ "runId": run_id, "summary": "Why the sea rises twice a day.", "state": "done" }).to_string();
        let first = admit(NOW);
        assert_eq!(first["admitted"], true);
        assert_eq!(admit(NOW + 1)["admitted"], false, "one run at a time");
        assert!(ask(&["mind", "offer", "other"], NOW).is_err());
        pick(&first["runId"], NOW).unwrap();
        assert!(ask(&["mind", "finish", &find(&json!("other"))], NOW).is_err());
        assert_eq!(ask(&["person", "input"], NOW + MIN).unwrap()["cancel"], "curiosity");
        assert!(ask(&["mind", "finish", &find(&first["runId"])], NOW + MIN).is_err(), "a cancelled run saves nothing");
        assert_eq!(ask(&["mind"], NOW + MIN).unwrap()["activities"][0]["outcome"], "interrupted");
        assert_eq!(admit(NOW + 2 * MIN)["admitted"], false, "the person was just here");
        let second = admit(NOW + 7 * MIN);
        let open = ask(&["mind", "offer", second["runId"].as_str().unwrap()], NOW + 7 * MIN).unwrap();
        assert_eq!(open["notebook"][0]["interrupted"], true);
        let kind = open["kinds"].as_array().unwrap().iter().map(|k| &k["kind"]).find(|k| !["make", "rest"].contains(&k.as_str().unwrap())).unwrap();
        ask(&["mind", "choose", &json!({ "runId": second["runId"], "kind": kind, "continues": open["notebook"][0]["id"] }).to_string()], NOW + 7 * MIN).unwrap();
        assert!(ask(&["mind", "finish", &find(&second["runId"])], NOW + 8 * MIN).is_ok());
        assert!(ask(&["devices", "list"], NOW).is_err());
        fs::remove_dir_all(folder).unwrap();
    }
}
