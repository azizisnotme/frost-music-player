const COMMANDS: &[&str] = &[
    "set_queue",
    "update_queue",
    "play",
    "pause",
    "stop",
    "seek",
    "set_options",
    "sleep",
    "state",
    "pick_audio",
    "device_music",
    "minimize",
    "bars",
    "install_update",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}
