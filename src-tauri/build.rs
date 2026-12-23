const COMMANDS: &[&str] = &[
    "music_search",
    "music_lyrics",
    "audio_base",
    "audio_resolve",
    "win_minimize",
    "win_toggle_max",
    "win_close",
    "win_drag",
    "library_all",
    "library_scan",
    "library_import_files",
    "library_remove",
    "offline_status",
    "cache_orphans",
    "net_check",
    "offline_playlist",
    "offline_keep",
    "offline_retry",
    "offline_lists",
    "thumbs_cached",
    "library_duplicates",
    "track_fav",
    "track_played",
    "track_remote",
    "playlist_list",
    "playlist_create",
    "playlist_rename",
    "playlist_delete",
    "playlist_set",
    "playlist_export",
    "state_get",
    "state_set",
    "pick_folder",
    "pick_files",
    "pick_save",
    "reveal",
    "dl_search",
    "dl_item",
    "dl_list",
    "dl_check",
    "dl_enqueue",
    "dl_pause",
    "dl_resume",
    "dl_cancel",
    "dl_clear",
    "dl_limit",
    "app_info",
    "cache_clear",
    "import_analyze",
    "import_match",
    "import_cancel",
    "spotify_connect",
    "spotify_status",
    "spotify_disconnect",
    "account_status",
    "account_set_server",
    "account_register",
    "account_login",
    "account_recover",
    "account_logout",
    "account_sessions",
    "account_revoke",
    "account_revoke_others",
    "account_admin_users",
    "account_admin_act",
    "account_change_password",
    "account_new_recovery",
    "account_delete",
    "sync_status",
    "sync_set_enabled",
    "sync_now",
    "catalog_get",
    "catalog_resolve",
    "lyrics_local",
    "library_clear_history",
    "mini_open",
    "mini_config",
    "engine_status",
    "engine_repair",
    "media_check",
    "update_check",
    "update_download",
    "update_install",
    "update_on_quit",
    "audio_play",
    "playback_report",
    "import_report",
];

/// Changes Android would otherwise rebuild the window for. A rebuilt window loses the page, and Tauri's plugins keep
/// pointing at the old one: Back closes the app and the system bars cover the page.
fn keep_window(manifest: &str) -> String {
    let (key, all) = ("android:configChanges=\"", "orientation|keyboardHidden|keyboard|navigation|touchscreen|screenSize|smallestScreenSize|screenLayout|density|fontScale|fontWeightAdjustment|locale|layoutDirection|uiMode|colorMode|mcc|mnc");
    let start = manifest
        .find(key)
        .expect("no configChanges in the Android manifest")
        + key.len();
    let end = start + manifest[start..].find('"').expect("unclosed configChanges");
    format!("{}{all}{}", &manifest[..start], &manifest[end..])
}

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        let path = "gen/android/app/src/main/AndroidManifest.xml";
        println!("cargo:rerun-if-changed={path}");
        let old = std::fs::read_to_string(path).expect("run `cargo tauri android init` first");
        let new = keep_window(&old);
        if new != old {
            std::fs::write(path, new).expect("couldn't write the Android manifest");
        }
    }
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("tauri-build failed");
}
