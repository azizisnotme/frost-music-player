//! frost-account-server: the Frost account service.
//!
//!   frost-account-server --db /var/lib/frost/accounts.db --listen 127.0.0.1:8787 [--trust-proxy]
//!
//! Listen on a local address and put a TLS reverse proxy (Caddy) in front of it. `--trust-proxy` makes
//! the rate limits use the address the proxy reports (Cloudflare's CF-Connecting-IP, else the last
//! X-Forwarded-For entry); never pass it when the port is reachable directly.
//!
//!   frost-account-server --db <file> --make-admin <username>    (or --remove-admin <username>)
//!
//! gives or takes away admin, then exits. It's the only way to make an admin: no request can.

use frost_account::server::{serve, App, Config};
use std::path::PathBuf;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("frost-account-server --db <file> [--listen 127.0.0.1:8787] [--trust-proxy]");
        println!(
            "frost-account-server --db <file> --make-admin <username> | --remove-admin <username>"
        );
        return;
    }
    let Some(db) = arg(&args, "--db") else {
        eprintln!("--db <file> is required");
        std::process::exit(2);
    };
    let listen = arg(&args, "--listen").unwrap_or_else(|| "127.0.0.1:8787".into());
    let mut cfg = Config::new(PathBuf::from(db));
    cfg.trust_proxy = args.iter().any(|a| a == "--trust-proxy");
    let app = match App::open(cfg) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("can't open the database: {e}");
            std::process::exit(1);
        }
    };
    for (flag, on) in [("--make-admin", true), ("--remove-admin", false)] {
        if let Some(name) = arg(&args, flag) {
            match app.set_admin(&name, on) {
                Ok(()) => println!(
                    "{name} is {}an admin now",
                    if on { "" } else { "no longer " }
                ),
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
            }
            return;
        }
    }
    let listener = match tokio::net::TcpListener::bind(&listen).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("can't listen on {listen}: {e}");
            std::process::exit(1);
        }
    };
    eprintln!("frost-account-server listening on {listen}");
    if let Err(e) = serve(app, listener, async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
    {
        eprintln!("server error: {e}");
        std::process::exit(1);
    }
}
