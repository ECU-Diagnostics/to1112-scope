//! scoped (Rust): drop-in replacement for server/scoped.py.
mod acq;
#[macro_use]
mod log;
mod cali_dat;
mod ch1x2;
mod device;
mod fmt;
mod frame;
mod hub;
mod hwmap;
mod maxrate;
mod mock;
mod probe;
mod rawguard;
mod rec;
mod record;
mod state;
mod stream;
mod trigger;
mod web;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

#[derive(Debug, Clone)]
pub struct Args {
    pub port: u16,
    pub host: String,
    pub mock: bool,
    pub tmc_module: String,
    pub cali: Option<String>,
    pub web: String,
    pub calib: String,
    pub record: Option<String>,
    /// directory of the server-side start recordings (default: `recordings/` next to the calib file)
    pub rec_dir: Option<String>,
    pub verbose: bool,
    /// --allow-shell: ws `raw` may send X / Q and W/A/S outside the server's own register set (service tools)
    pub allow_shell: bool,
    /// --no-mirror: nothing for the scope's own screen (no HV/UR/MV): a daemon run with --no-ui has no screen to feed,
    /// and the UR poll alone took ~2% of a USB link with no headroom at 1.25 MS/s x2
    pub no_mirror: bool,
    /// --allow-host: extra Host names accepted on /ws (besides IP literals, localhost, one-label and *.local names)
    pub allow_hosts: Vec<String>,
    /// --stop-file: a clean exit as soon as this file appears (START.bat, Windows has no SIGTERM for a console program)
    pub stop_file: Option<String>,
}

fn find_root() -> Option<PathBuf> {
    let mut starts: Vec<PathBuf> = vec![];
    if let Ok(e) = std::env::current_exe() {
        if let Some(p) = e.parent() {
            starts.push(p.to_path_buf());
        }
    }
    if let Ok(c) = std::env::current_dir() {
        starts.push(c);
    }
    for s in starts {
        let mut d: Option<&Path> = Some(&s);
        while let Some(p) = d {
            if p.join("web").is_dir() && p.join("server").is_dir() {
                return Some(p.to_path_buf());
            }
            d = p.parent();
        }
    }
    None
}

fn usage() -> ! {
    eprintln!("usage: scoped [--port N] [--host H] [--mock] [--cali FILE] [--web DIR] [--calib FILE] [--record FILE] [--rec-dir DIR] [--allow-shell] [--allow-host NAME] [--stop-file FILE] [--stream-push] [--stream-single] [--stream-peak] [-v]");
    std::process::exit(2)
}

fn parse_args() -> Args {
    for (var, flag) in [("SCOPED_STREAM_PUSH", &stream::PUSH), ("SCOPED_STREAM_SINGLE", &stream::SINGLE), ("SCOPED_STREAM_PEAK", &stream::PEAK)] {
        // set = on, "0" = off (SINGLE defaults to on), unset = keep the default
        if let Ok(v) = std::env::var(var) {
            flag.store(!v.is_empty() && v != "0", Ordering::Relaxed);
        }
    }
    let root = find_root();
    let mut a = Args {
        port: 8090,
        host: "0.0.0.0".into(),
        mock: false,
        tmc_module: "tmc".into(),
        cali: None,
        web: root.as_ref().map_or("web".into(), |r| r.join("web").to_string_lossy().into_owned()),
        calib: root.as_ref().map_or("calib.json".into(), |r| r.join("server/calib.json").to_string_lossy().into_owned()),
        record: None,
        rec_dir: None,
        verbose: false,
        allow_shell: false,
        no_mirror: false,
        allow_hosts: vec![],
        stop_file: None,
    };
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < argv.len() {
        let (k, mut v) = match argv[i].split_once('=') {
            Some((k, v)) if k.starts_with("--") => (k.to_string(), Some(v.to_string())),
            _ => (argv[i].clone(), None),
        };
        let mut val = |i: &mut usize| -> String {
            if let Some(v) = v.take() {
                return v;
            }
            *i += 1;
            argv.get(*i).cloned().unwrap_or_else(|| usage())
        };
        match k.as_str() {
            "--port" => a.port = val(&mut i).parse().unwrap_or_else(|_| usage()),
            "--host" => a.host = val(&mut i),
            "--mock" => a.mock = true,
            "--stream-push" => stream::PUSH.store(true, Ordering::Relaxed),
            "--stream-peak" => stream::PEAK.store(true, Ordering::Relaxed),
            "--stream-single" => stream::SINGLE.store(true, Ordering::Relaxed),
            "--tmc-module" => a.tmc_module = val(&mut i),
            "--cali" => a.cali = Some(val(&mut i)),
            "--web" => a.web = val(&mut i),
            "--calib" => a.calib = val(&mut i),
            "--record" => a.record = Some(val(&mut i)),
            "--rec-dir" => a.rec_dir = Some(val(&mut i)),
            "--allow-shell" => a.allow_shell = true,
            "--no-mirror" => a.no_mirror = true,
            "--allow-host" => a.allow_hosts.push(val(&mut i).to_ascii_lowercase()),
            "--stop-file" => a.stop_file = Some(val(&mut i)),
            "-v" | "--verbose" => a.verbose = true,
            _ => usage(),
        }
        i += 1;
    }
    a
}

fn main() {
    let args = parse_args();
    log::VERBOSE.store(args.verbose, Ordering::Relaxed);
    let cali = match &args.cali {
        Some(p) => match cali_dat::load(p) {
            Ok(c) => Some(c),
            Err(e) => {
                error_!("cali: {}", e);
                std::process::exit(1)
            }
        },
        None => None,
    };
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    rt.block_on(amain(args, cali));
}

async fn amain(args: Args, cali: Option<cali_dat::Cali>) {
    let sh = hub::Shared::new(args.clone(), cali);
    let dev = {
        let sh = sh.clone();
        std::thread::Builder::new().name("device".into()).spawn(move || {
            if sh.args.mock {
                device::MockReader::new(sh).run()
            } else {
                device::UsbReader::new(sh).run()
            }
        }).unwrap()
    };
    let addr: SocketAddr = match format!("{}:{}", if args.host.contains(':') { format!("[{}]", args.host) } else { args.host.clone() }, args.port).parse() {
        Ok(a) => a,
        Err(_) => match tokio::net::lookup_host((args.host.as_str(), args.port)).await.ok().and_then(|mut i| i.next()) {
            Some(a) => a,
            None => {
                error_!("bad --host {}", args.host);
                std::process::exit(1)
            }
        },
    };
    let sock = socket2::Socket::new(socket2::Domain::for_address(addr), socket2::Type::STREAM, None).unwrap();
    let _ = sock.set_reuse_address(true);
    // no SO_SNDBUF cap (autotuning): a 64 KiB buffer stalled the 16 MB client queue at wireless latencies.
    // Dead peers are found by keepalive + TCP_USER_TIMEOUT (unacked data), the app also times its sends out.
    let _ = sock.set_tcp_keepalive(&socket2::TcpKeepalive::new().with_time(std::time::Duration::from_secs(30))
        .with_interval(std::time::Duration::from_secs(10)));
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let ms: libc::c_uint = 60_000;
        unsafe {
            libc::setsockopt(sock.as_raw_fd(), libc::IPPROTO_TCP, libc::TCP_USER_TIMEOUT, &ms as *const _ as *const libc::c_void,
                std::mem::size_of::<libc::c_uint>() as libc::socklen_t);
        }
    }
    let _ = sock.set_nodelay(true);
    sock.set_nonblocking(true).unwrap();
    if let Err(e) = sock.bind(&addr.into()).and_then(|_| sock.listen(128)) {
        error_!("bind {}: {}", addr, e);
        std::process::exit(1)
    }
    let listener = tokio::net::TcpListener::from_std(sock.into()).unwrap();
    if args.allow_shell {
        warn_!("--allow-shell: ws raw may run X (root shell on the scope) and Q; use for service tools only");
    }
    info!("serving http://{}:{}/ (ws /ws, web={}){}", args.host, args.port, args.web, if args.mock { " [MOCK]" } else { "" });
    let tick = tokio::spawn(hub::ticker(sh.clone()));
    let probe = (args.port != 0).then(|| tokio::spawn(probe::serve(sh.clone(), args.port + 1)));
    let app = web::router(sh.clone()).into_make_service_with_connect_info::<SocketAddr>();
    #[cfg(unix)]
    let shutdown = async {
        use tokio::signal::unix::{signal, SignalKind};
        let mut i = signal(SignalKind::interrupt()).unwrap();
        let mut t = signal(SignalKind::terminate()).unwrap();
        tokio::select! { _ = i.recv() => {}, _ = t.recv() => {} }
    };
    // ctrl_close: the START.bat window was closed
    #[cfg(windows)]
    let shutdown = async {
        use tokio::signal::windows::{ctrl_c, ctrl_close};
        let mut i = ctrl_c().unwrap();
        let mut t = ctrl_close().unwrap();
        tokio::select! { _ = i.recv() => {}, _ = t.recv() => {} }
    };
    let stop_file = args.stop_file.clone();
    let stopped = async move {
        match stop_file {
            Some(f) => while !Path::new(&f).exists() {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            },
            None => std::future::pending().await,
        }
    };
    let srv = axum::serve(listener, app);
    tokio::select! {
        r = srv => { if let Err(e) = r { error_!("serve: {}", e); } }
        _ = shutdown => {}
        _ = stopped => {}
    }
    info!("shutting down");
    tick.abort();
    if let Some(p) = probe { p.abort(); }
    sh.stopping.set();
    sh.wake.set();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || { let _ = dev.join(); let _ = tx.send(()); });
    let _ = rx.recv_timeout(std::time::Duration::from_secs(5));
    sh.hub().close_recorder();
    for _ in 0..300 {
        if sh.hub().rec_pending() == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    info!("bye");
    std::process::exit(0);
}
