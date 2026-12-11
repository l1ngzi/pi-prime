use super::super::tests::Temp;
use super::*;

#[test]
fn enumerates_unicode_links_sizes_timestamps_and_identity() {
    let root = Temp::new();
    let file = root.write("子😀.txt", vec![b'x'; 12_345]);
    fs::hard_link(&file, root.0.join("hard")).unwrap();
    let sub = root.0.join("sub");
    fs::create_dir(&sub).unwrap();
    root.dir_link(&sub, "link");
    let entries = scan_dir_entries(&root.0, true).unwrap();
    assert_eq!(entries.len(), 4);
    let get = |name: &str| entries.iter().find(|e| e.name == name).unwrap();
    assert!(get("sub").traversable());
    assert!(get("link").is_symlink || get("link").is_reparse_point);
    assert!(!get("link").traversable());
    let item = get("子😀.txt");
    assert!(item.searchable());
    assert_eq!(item.logical_size, 12_345);
    assert_eq!(item.mtime_ns, mtime_ns(&fs::metadata(&file).unwrap()));
    assert!(item.file_id.is_some());
    assert_eq!(item.file_id, get("hard").file_id);
    let exact = entry_info(&file).unwrap();
    assert_eq!(item.file_id, exact.file_id);
    assert_eq!(item.allocated_size, exact.allocated_size);
    #[cfg(unix)]
    assert_eq!(item.nlink, Some(2));
    let quick = scan_dir_entries(&root.0, false).unwrap();
    assert!(quick.iter().any(|e| e.name == "sub" && e.is_dir));
    assert!(quick.iter().any(|e| e.name == "子😀.txt" && e.is_file));
}

#[cfg(unix)]
#[test]
fn sparse_sizes_are_taken_from_blocks_even_when_zero() {
    use std::os::unix::fs::MetadataExt;
    let root = Temp::new();
    let path = root.write("sparse", []);
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(8 << 20)
        .unwrap();
    let info = scan_dir_entries(&root.0, true).unwrap().pop().unwrap();
    assert_eq!(info.logical_size, 8 << 20);
    assert_eq!(
        info.allocated_size,
        fs::metadata(&path).unwrap().blocks() * 512
    );
}

#[test]
fn storage_kind_detects_local_and_network_paths() {
    let root = Temp::new();
    let first = storage_kind(&root.0);
    assert_eq!(storage_kind(&root.0), first);
    #[cfg(windows)]
    {
        assert_eq!(
            storage_kind(Path::new(r"\\localhost\share")),
            StorageKind::Network
        );
        assert_eq!(
            storage_kind(Path::new(r"\\?\UNC\localhost\share")),
            StorageKind::Network
        );
        // Must never panic when byte offset 8 falls inside a multi-byte UTF-8 character.
        let _ = storage_kind(Path::new(r"C:\中文目录"));
    }
}

#[cfg(windows)]
#[test]
fn enumerates_long_directory_names_and_multiple_nt_buffers() {
    let root = Temp::new();
    let deep = format!("{}/{}/{}", "a".repeat(95), "b".repeat(95), "c".repeat(95));
    let file = root.write(&format!("{deep}/long.txt"), "long");
    let dir = file.parent().unwrap();
    for n in 0..410 {
        fs::write(dir.join(format!("{}-{n}", "x".repeat(80))), []).unwrap();
    }
    assert_eq!(scan_dir_entries(dir, true).unwrap().len(), 411);
}

#[cfg(windows)]
#[test]
fn relative_nt_open_preserves_trailing_dots_reparse_boundaries_and_id_full() {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::winnt::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, SYNCHRONIZE,
    };
    let root = Temp::new();
    let plain = root.0.join("sib");
    let dotted_verbatim = fs::canonicalize(&root.0).unwrap().join("sib.");
    fs::create_dir(&plain).unwrap();
    fs::create_dir(&dotted_verbatim).unwrap();
    fs::write(dotted_verbatim.join("inside.txt"), b"hello").unwrap();
    root.dir_link(&plain, "junc");
    let parent = open_dir_root(&root.0).unwrap();

    let mut seen = Vec::new();
    let flow = scan_dir_handle_streaming::<()>(&parent, true, |raw| {
        seen.push((
            String::from_utf16_lossy(raw.name_utf16),
            raw.file_id,
            raw.is_reparse_point(),
        ));
        std::ops::ControlFlow::Continue(())
    })
    .unwrap();
    assert_eq!(flow, std::ops::ControlFlow::Continue(()));
    assert!(seen.iter().any(|(n, id, _)| n == "sib" && *id != 0));
    assert!(seen.iter().any(|(n, id, _)| n == "sib." && *id != 0));
    assert!(seen.iter().any(|(n, _, rp)| n == "junc" && *rp));

    let plain_u16: Vec<u16> = std::ffi::OsStr::new("sib").encode_wide().collect();
    let dot_u16: Vec<u16> = std::ffi::OsStr::new("sib.").encode_wide().collect();
    let junc_u16: Vec<u16> = std::ffi::OsStr::new("junc").encode_wide().collect();

    let access = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
    let h_plain = open_dir_child_access(&parent.0, &plain_u16, access, true).unwrap();
    let h_dot = open_dir_child_access(&parent.0, &dot_u16, access, true).unwrap();
    let h_junc = open_dir_child_access(&parent.0, &junc_u16, access, true).unwrap();

    let id_plain = windows::handle_identity(&h_plain).unwrap();
    let id_dot = windows::handle_identity(&h_dot).unwrap();
    let id_junc = windows::handle_identity(&h_junc).unwrap();
    assert_eq!(id_plain.0, id_dot.0);
    assert_ne!(id_plain.1, id_dot.1);
    assert_eq!(id_plain.2 & FILE_ATTRIBUTE_REPARSE_POINT, 0);
    assert_eq!(id_dot.2 & FILE_ATTRIBUTE_REPARSE_POINT, 0);
    assert_ne!(id_junc.2 & FILE_ATTRIBUTE_REPARSE_POINT, 0);

    assert!(dir_handle_is_empty(&parent, &plain_u16).unwrap());
    assert!(!dir_handle_is_empty(&parent, &dot_u16).unwrap());
    // Opening a junction with FILE_OPEN_REPARSE_POINT never exposes its target's entries.
    fs::write(plain.join("secret.txt"), b"x").unwrap();
    assert!(!dir_handle_is_empty(&parent, &plain_u16).unwrap());
    assert!(dir_handle_is_empty(&parent, &junc_u16).unwrap());

    let exact_dot = wide_exact(&root.0.join("sib.")).unwrap();
    assert!(String::from_utf16_lossy(&exact_dot).starts_with(r"\\?\"));
    assert!(String::from_utf16_lossy(&exact_dot).ends_with("sib.\0"));
    let drive_root = wide_exact(Path::new(r"C:\")).unwrap();
    assert_eq!(String::from_utf16_lossy(&drive_root), "\\\\?\\C:\\\0");
    let vol_guid = wide_exact(Path::new(
        r"\\?\Volume{12345678-1234-1234-1234-1234567890ab}\",
    ))
    .unwrap();
    assert_eq!(
        String::from_utf16_lossy(&vol_guid),
        "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\\0"
    );
    let unc_root = wide_exact(Path::new(r"\\server\share\")).unwrap();
    assert_eq!(
        String::from_utf16_lossy(&unc_root),
        "\\\\?\\UNC\\server\\share\\\0"
    );
    let trimmed_sub = wide_exact(Path::new(r"C:\dir\sub\\")).unwrap();
    assert_eq!(
        String::from_utf16_lossy(&trimmed_sub),
        "\\\\?\\C:\\dir\\sub\0"
    );

    let _ = fs::remove_file(dotted_verbatim.join("inside.txt"));
    let _ = fs::remove_dir(&dotted_verbatim);
}
