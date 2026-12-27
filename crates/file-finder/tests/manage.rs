//! Copy, move, rename and delete on real files in a temporary folder.
use assistant_file_finder::{manage::{carry_out, Change, Outcome}, Finder};
use std::{cell::RefCell, fs, path::{Path, PathBuf}};

/// A finder over a new "Documents" folder that holds these files.
fn ready(files: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf, RefCell<Finder>) {
    let guard = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(guard.path()).unwrap().join("home");
    let documents = home.join("Documents");
    for (name, text) in files {
        let path = documents.join(name.replace('/', std::path::MAIN_SEPARATOR_STR));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    let mut finder = Finder::open(home.join("AvatarData"), vec![], home).unwrap();
    finder.configure(true, &[documents.clone()]).unwrap();
    assert!(finder.list(&|| true).unwrap());
    (guard, documents, RefCell::new(finder))
}

fn id(finder: &Finder, name: &str) -> String {
    finder.search(name, 20).unwrap().files.into_iter().find(|file| file.name == name).unwrap_or_else(|| panic!("{name} was not found")).id
}

fn run(finder: &RefCell<Finder>, change: Change) -> Vec<Outcome> {
    let plan = finder.borrow().plan(change).unwrap();
    carry_out(&plan, || Ok(finder.borrow_mut()))
}

fn read(path: &Path) -> String { fs::read_to_string(path).unwrap() }

#[test]
fn copying_and_moving_never_replace_a_file() {
    let (_guard, documents, finder) = ready(&[("lease.txt", "the lease"), ("Taxes/lease.txt", "another lease"), ("bill.txt", "a bill"), ("Old/bill.txt", "an old bill")]);
    let lease = finder.borrow().search("lease", 20).unwrap().files.into_iter().find(|file| file.folder == "Documents").unwrap().id;
    let done = run(&finder, Change::Copy { files: vec![lease.clone()], folder: "Documents/Taxes".into() });
    assert_eq!(done, [Outcome { name: "lease (2).txt".into(), folder: Some("Documents/Taxes".into()), error: None }]);
    assert_eq!((read(&documents.join("lease.txt")), read(&documents.join("Taxes/lease.txt")), read(&documents.join("Taxes/lease (2).txt"))), ("the lease".into(), "another lease".into(), "the lease".into()));

    let bill = finder.borrow().search("bill", 20).unwrap().files.into_iter().find(|file| file.folder == "Documents").unwrap().id;
    // Linux folder names are case-sensitive.
    let folder = if cfg!(target_os = "linux") { "Old" } else { "old" };
    let plan = finder.borrow().plan(Change::Move { files: vec![bill], folder: folder.into() }).unwrap();
    // Someone else takes the name between the approval and the move.
    fs::write(documents.join("Old/bill (2).txt"), "newer").unwrap();
    let done = carry_out(&plan, || Ok(finder.borrow_mut()));
    assert!(done[0].error.as_deref().unwrap().contains("nothing was replaced"), "{done:?}");
    assert_eq!((read(&documents.join("bill.txt")), read(&documents.join("Old/bill (2).txt"))), ("a bill".into(), "newer".into()));
    let left: Vec<_> = fs::read_dir(documents.join("Taxes")).unwrap().flatten().map(|entry| entry.file_name().into_string().unwrap()).filter(|name| name.contains("part")).collect();
    assert!(left.is_empty(), "{left:?}");
}

#[test]
fn a_moved_or_renamed_file_can_be_found_and_changed_again() {
    let (_guard, documents, finder) = ready(&[("report.txt", "the garden report"), ("Work/other.txt", "x")]);
    let report = id(&finder.borrow(), "report.txt");
    assert_eq!(run(&finder, Change::Rename { file: report, name: "garden plan".into() })[0].name, "garden plan.txt");
    let plan = id(&finder.borrow(), "garden plan.txt");
    assert_eq!(run(&finder, Change::Move { files: vec![plan], folder: "Work".into() })[0].error, None);
    assert_eq!(finder.borrow().search("garden plan", 5).unwrap().files[0].folder, "Documents/Work");
    assert!(documents.join("Work/garden plan.txt").is_file() && !documents.join("garden plan.txt").exists() && !documents.join("report.txt").exists());
}

#[test]
fn a_file_can_be_named_as_search_shows_it() {
    let (_guard, documents, finder) = ready(&[("a 100%_b.txt", "1"), ("a 100 xb.txt", "2"), ("Work/plan.txt", "3"), ("Home/plan.txt", "4"), ("plan.txt.txt", "5")]);
    let planned = |file: &str| finder.borrow().plan(Change::Delete { files: vec![file.into()] }).map(|plan| plan.steps[0].from.clone());
    assert_eq!(planned("A 100%_b.txt").unwrap(), documents.join("a 100%_b.txt"));
    assert_eq!(planned("documents\\home/plan.txt").unwrap(), documents.join("Home").join("plan.txt"));
    let error = planned("plan.txt").unwrap_err();
    assert!(error.contains("Documents/Work") && error.contains("Documents/Home"), "{error}");
    for wrong in ["", "%", "lan.txt", "Other/plan.txt", "../plan.txt"] { assert!(planned(wrong).is_err(), "{wrong:?}"); }
    let twice = finder.borrow().plan(Change::Delete { files: vec!["Home/plan.txt".into(), "Documents/Home/plan.txt".into(), "Documents/home/plan.txt".into()] });
    assert!(twice.is_err());
}

#[test]
fn a_file_that_changed_after_the_approval_is_left_alone() {
    let (_guard, documents, finder) = ready(&[("draft.txt", "one"), ("notes.txt", "two")]);
    let ids = vec![id(&finder.borrow(), "draft.txt"), id(&finder.borrow(), "notes.txt")];
    let plan = finder.borrow().plan(Change::Delete { files: ids }).unwrap();
    assert_eq!(plan.steps.iter().map(|step| step.from.file_name().unwrap().to_str().unwrap()).collect::<Vec<_>>(), ["draft.txt", "notes.txt"]);
    fs::write(documents.join("draft.txt"), "one, and a lot more").unwrap();
    fs::remove_file(documents.join("notes.txt")).unwrap();
    let done = carry_out(&plan, || Ok(finder.borrow_mut()));
    assert!(done.iter().all(|one| one.error.is_some()), "{done:?}");
    assert_eq!(read(&documents.join("draft.txt")), "one, and a lot more");
}

#[test]
fn only_plain_names_and_covered_folders_are_accepted() {
    let (_guard, documents, finder) = ready(&[("a.txt", "a"), ("b.txt", "b"), ("One/Same/x.txt", "x"), ("Two/Same/y.txt", "y")]);
    fs::create_dir_all(documents.join(".ssh")).unwrap();
    let a = id(&finder.borrow(), "a.txt");
    for name in ["", "../b", "c:\\b", "b", "b.txt", "CON", "a\nb", ".hidden", "passwords", "x`y"] {
        assert!(finder.borrow().plan(Change::Rename { file: a.clone(), name: name.into() }).is_err(), "{name:?}");
    }
    for folder in ["", "..", "Documents/..", "Documents/../..", ".ssh", "Documents/.ssh", "C:/", "Missing", "/"] {
        assert!(finder.borrow().plan(Change::Copy { files: vec![a.clone()], folder: folder.into() }).is_err(), "{folder:?}");
    }
    assert!(finder.borrow().plan(Change::Move { files: vec![a.clone()], folder: "Documents".into() }).unwrap_err().contains("already in that folder"));
    assert!(finder.borrow().plan(Change::Delete { files: vec![a.clone(), a.clone()] }).is_err());
    assert!(finder.borrow().plan(Change::Delete { files: vec![] }).is_err());
    assert!(finder.borrow().plan(Change::Delete { files: vec!["../a.txt".into()] }).is_err());
    assert!(finder.borrow().plan(Change::Rename { file: a, name: "A.txt".into() }).is_ok() || cfg!(target_os = "linux"));
}

/// Puts a file it made in the real trash of this computer and takes it out again, so it only runs when asked.
#[test]
#[ignore = "uses the system trash"]
fn a_deleted_file_goes_to_the_system_trash() {
    let (_guard, documents, finder) = ready(&[("avatar trash test.txt", "bye")]);
    let file = id(&finder.borrow(), "avatar trash test.txt");
    assert_eq!(run(&finder, Change::Delete { files: vec![file] })[0].error, None);
    assert!(!documents.join("avatar trash test.txt").exists());
    assert!(finder.borrow().search("avatar trash test", 5).unwrap().files.is_empty());
    #[cfg(not(target_os = "macos"))]
    {
        // Only the file this test made is found in the trash and removed again.
        let ours_parent: PathBuf = documents.components().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect();
        let ours: Vec<_> = trash::os_limited::list().unwrap().into_iter()
            .filter(|item| item.name == "avatar trash test.txt" && item.original_parent.ends_with(&ours_parent)).collect();
        assert_eq!(ours.len(), 1, "{ours:?}");
        trash::os_limited::purge_all(ours).unwrap();
    }
}
