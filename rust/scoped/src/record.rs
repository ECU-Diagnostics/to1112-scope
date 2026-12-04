//! --record FILE: *.csv -> volts (long format), else raw WS packet stream.
use crate::fmt::fmt_g;
use crate::frame::{now_unix, volt_lut, Packet};
use crate::stream::StreamChunk;
use std::fs::OpenOptions;
use std::io::Write;

pub struct Recorder {
    f: std::fs::File,
    csv: bool,
    warned: bool,
    lut_key: Option<String>,
    lut: Option<(Vec<String>, Vec<String>, Vec<String>)>,
}

impl Recorder {
    pub fn new(path: &str) -> std::io::Result<Recorder> {
        let csv = path.to_lowercase().ends_with(".csv");
        let mut f = OpenOptions::new().create(true).append(true).open(path)?;
        if csv && f.metadata()?.len() == 0 {
            f.write_all(b"seq,t_unix,time_s,ch1_V,ch2_V\n")?;
        }
        crate::info!("recording to {} ({})", path, if csv { "csv" } else { "binary packets" });
        Ok(Recorder { f, csv, warned: false, lut_key: None, lut: None })
    }

    pub fn write(&mut self, pkt: &Packet) -> std::io::Result<()> {
        if !self.csv {
            return self.f.write_all(&pkt.encode(now_unix()));
        }
        let h = &pkt.hdr;
        let key = format!("{}|{:?}|{:?}|{:?}", h.npts, h.sr, h.trig_pos, h.ch);
        if self.lut_key.as_deref() != Some(key.as_str()) {
            let off = h.trig_pos * h.npts as f64;
            let ts = (0..h.npts).map(|i| fmt_g((i as f64 - off) / h.sr, 9)).collect();
            self.lut = Some((volt_lut(&h.ch[0]), volt_lut(&h.ch[1]), ts));
            self.lut_key = Some(key);
        }
        let (l1, l2, ts) = self.lut.as_ref().unwrap();
        let n = h.npts;
        let pre = format!("{},{:.4},", h.seq, pkt.t_acq);
        let mut out = String::with_capacity(n * 28);
        for i in 0..n {
            out.push_str(&pre);
            out.push_str(&ts[i]);
            out.push(',');
            out.push_str(&pkt.volt(l1, &h.ch[0], i));
            out.push(',');
            out.push_str(&pkt.volt(l2, &h.ch[1], n + i));
            out.push('\n');
        }
        self.f.write_all(out.as_bytes())
    }

    pub fn write_chunk(&mut self, ch: &StreamChunk) -> std::io::Result<()> {
        if self.csv {
            if !self.warned {
                self.warned = true;
                crate::warn_!("record: stream chunks are not written to a .csv (use a binary file)");
            }
            return Ok(());
        }
        self.f.write_all(&ch.encode())
    }
}

// ---------------------------------------------------------------- off-mutex writer (--record)
use crate::frame::Packet as Pkt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::Arc;

enum Msg {
    Pkt(Arc<Pkt>),
    Chunk(Arc<StreamChunk>),
    Close(std::sync::mpsc::Sender<()>),
}

/// `--record` writer on its own thread: the device thread only does a non-blocking `try_send` under the hub
/// mutex (a full queue drops the item and counts it), disk latency never reaches the stream. A write error is
/// reported once through `on_err` and stops the writer.
pub struct RecWriter {
    tx: SyncSender<Msg>,
    pub dropped: Arc<AtomicU64>,
}

impl RecWriter {
    pub fn spawn(mut rec: Recorder, queue: usize, on_err: impl Fn(String) + Send + 'static) -> RecWriter {
        let (tx, rx) = sync_channel::<Msg>(queue);
        std::thread::Builder::new().name("record".into()).spawn(move || {
            while let Ok(m) = rx.recv() {
                let r = match m {
                    Msg::Pkt(p) => rec.write(&p),
                    Msg::Chunk(c) => rec.write_chunk(&c),
                    Msg::Close(ack) => {
                        let _ = ack.send(());
                        return;
                    }
                };
                if let Err(e) = r {
                    on_err(e.to_string());
                    return; // rx dropped: further try_send fail fast
                }
            }
        }).expect("record thread");
        RecWriter { tx, dropped: Arc::new(AtomicU64::new(0)) }
    }
    fn put(&self, m: Msg) {
        if let Err(TrySendError::Full(_)) = self.tx.try_send(m) {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
    pub fn packet(&self, p: &Arc<Pkt>) {
        self.put(Msg::Pkt(p.clone()));
    }
    pub fn chunk(&self, c: &Arc<StreamChunk>) {
        self.put(Msg::Chunk(c.clone()));
    }
    /// flush what is queued and stop the thread (waits at most `secs`)
    pub fn close(&self, secs: f64) {
        let (a, b) = std::sync::mpsc::channel();
        if self.tx.send(Msg::Close(a)).is_ok() {
            let _ = b.recv_timeout(std::time::Duration::from_secs_f64(secs));
        }
    }
}
