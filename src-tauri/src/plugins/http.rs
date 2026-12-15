//! One HTTP client for every plugin (LRCLib, SponsorBlock, scrobblers, update check): a shared connection pool and
//! bounded timeouts, so a stalled server can never hang a worker.

use std::sync::OnceLock;
use std::time::Duration;

pub fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("YTMDesktop-Tauri/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(1)
            .build()
            .unwrap_or_default()
    })
}
