//! Playback on phones. The page (dist/native-audio.js) hands the native side a window of the queue;
//! the native player owns it from there, so songs keep changing while the page is suspended.
//! The commands are implemented in Kotlin (android/) and Swift (ios/). Desktop doesn't use this crate.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Runtime;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_frost_player);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("frost-player")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("app.frost.player", "PlayerPlugin")?;
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_frost_player)?;
            Ok(())
        })
        .build()
}
