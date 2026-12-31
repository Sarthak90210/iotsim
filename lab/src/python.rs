//! Puts a Python program on a board that runs MicroPython, over its serial port, the way mpremote
//! does: stop what runs, enter the raw prompt, write `main.py`, leave, and restart softly.
use std::collections::VecDeque;

/// The serial line carries about 11 bytes a millisecond at 115200 baud, and the board's receive
/// buffer is small.
const CHUNK: usize = 64;
const CHUNK_MS: u64 = 6;
const RAW_RETRY_MS: u64 = 500;
const PROMPT: &str = ">>> ";
const RAW_PROMPT: &str = "raw REPL; CTRL-B to exit\r\n>";

pub struct Upload { steps: VecDeque<(Vec<u8>, &'static str)>, sending: VecDeque<u8>, heard: String, waiting: &'static str, next: u64, started: Option<u64> }

pub enum Progress { Busy, Done, Failed(String) }

impl Upload {
    pub fn new(source: &str) -> Upload {
        let mut steps = VecDeque::from([(b"\x01".to_vec(), RAW_PROMPT)]);
        let mut run = |code: String| steps.push_back(([code.as_bytes(), b"\x04"].concat(), "\x04>"));
        run("f=open('main.py','wb')".into());
        for part in source.as_bytes().chunks(256) {
            let text: String = part.iter().map(|b| format!("\\x{b:02x}")).collect();
            run(format!("f.write(b'{text}')"));
        }
        run("f.close()".into());
        steps.push_back((b"\x02".to_vec(), PROMPT));
        Upload { steps, sending: VecDeque::new(), heard: String::new(), waiting: PROMPT, next: 0, started: None }
    }

    /// Moves on at bench time `ms` with what the board said since the last call. Returns what to
    /// send it now.
    pub fn step(&mut self, ms: u64, said: &[u8]) -> (Vec<u8>, Progress) {
        let started = *self.started.get_or_insert(ms);
        self.heard.push_str(&String::from_utf8_lossy(said));
        if ms - started > 60_000 { return (Vec::new(), Progress::Failed("MicroPython did not answer on the serial port.".into())); }
        if let Some(at) = self.heard.find(self.waiting).filter(|_| self.sending.is_empty()) {
            // the answer to a command is OK, its output, \x04, its error, \x04
            let answer = self.heard[..at].to_string();
            if let Some(error) = answer.strip_prefix("OK").and_then(|a| a.split('\x04').nth(1)).filter(|e| !e.is_empty()) { return (Vec::new(), Progress::Failed(error.trim().into())); }
            self.heard.clear();
            let Some((send, expect)) = self.steps.pop_front() else { return (b"\x04".to_vec(), Progress::Done) };
            self.sending = send.into();
            self.waiting = expect;
            self.next = ms;
        }
        if ms < self.next { return (Vec::new(), Progress::Busy); }
        if self.sending.is_empty() {
            // nobody at the first prompt yet: the board is still starting, or a program is running
            if self.waiting == PROMPT && self.steps.front().is_some_and(|s| s.0 == b"\x01") { self.next = ms + 250; return (b"\x03".to_vec(), Progress::Busy); }
            // a running program can print text resembling `>>> ` before Ctrl-C stops it, or ignore
            // an early Ctrl-A; retry Ctrl-C + Ctrl-A so we still enter raw REPL cleanly
            if self.waiting == RAW_PROMPT {
                if self.heard.len() > 4096 {
                    let mut keep = self.heard.len() - RAW_PROMPT.len();
                    while !self.heard.is_char_boundary(keep) { keep -= 1; }
                    self.heard.drain(..keep);
                }
                self.next = ms + RAW_RETRY_MS;
                return (b"\x03\x01".to_vec(), Progress::Busy);
            }
            return (Vec::new(), Progress::Busy);
        }
        let n = self.sending.len().min(CHUNK);
        let out: Vec<u8> = self.sending.drain(..n).collect();
        self.next = ms + if self.waiting == RAW_PROMPT && self.sending.is_empty() { RAW_RETRY_MS } else { CHUNK_MS };
        (out, Progress::Busy)
    }
}
