//! The `<plugin>.toggle` action of a herdr side panel, native. The same steps as `toggle()` in each plugin's
//! `herdr.ts`, which stays the reference and the fallback (each plugin's `toggle.sh` runs this binary when it
//! has been built, else Node). Node needs about 0.1 s to start before it can ask herdr anything; this doesn't.
//!
//!   panel-toggle --plugin ID --width N --width-range MIN:MAX --env-prev NAME [--env-cwd NAME]
//!
//!   --plugin        plugin id: owner of the pane, name in the shared registry, prefix of request ids
//!   --width         panel width in columns when config.toml has none
//!   --width-range   the widths the plugin accepts from `width = N` in <HERDR_PLUGIN_CONFIG_DIR>/config.toml
//!                   (`width = "N%"`, a share of the tab, is always accepted)
//!   --env-prev      env var that tells the panel which pane to go back to
//!   --env-cwd       env var that tells the panel the workspace folder (left out: not passed)
//!
//! From herdr: HERDR_SOCKET_PATH, HERDR_PLUGIN_CONTEXT_JSON, HERDR_PLUGIN_STATE_DIR, HERDR_PLUGIN_CONFIG_DIR,
//! HERDR_TAB_ID. Files, in the formats at the top of `herdr.ts`: <state>/panels.json, <state>/panel.log and
//! ~/.local/state/herdr-panels/<tab id>.json.
mod json;
mod layout;

use json::Json;
use layout::Layout;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

struct Opts { plugin: String, width: u32, range: (u32, u32), env_prev: String, env_cwd: Option<String> }

fn parse_args(args: &[String]) -> Result<Opts, String> {
    let (mut plugin, mut width, mut range, mut env_prev, mut env_cwd) = (None, None, (1u32, 1000u32), None, None);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = || it.next().cloned().ok_or(format!("{a} needs a value"));
        match a.as_str() {
            "--plugin" => plugin = Some(val()?),
            "--width" => width = Some(val()?.parse::<u32>().map_err(|_| "--width must be a number".to_string())?),
            "--width-range" => {
                let v = val()?;
                let parsed = v.split_once(':').and_then(|(a, b)| Some((a.parse().ok()?, b.parse().ok()?)));
                range = parsed.ok_or("--width-range must be MIN:MAX".to_string())?;
            }
            "--env-prev" => env_prev = Some(val()?),
            "--env-cwd" => env_cwd = Some(val()?),
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(Opts {
        plugin: plugin.ok_or("--plugin is required")?,
        width: width.ok_or("--width is required")?,
        range,
        env_prev: env_prev.ok_or("--env-prev is required")?,
        env_cwd,
    })
}

// ── socket: one newline-delimited JSON request per connection ───────────────────────────────────
static SEQ: AtomicU32 = AtomicU32::new(0);

fn call(plugin: &str, method: &str, params: Json) -> Result<Json, String> {
    let socket = std::env::var("HERDR_SOCKET_PATH").ok().filter(|s| !s.is_empty()).ok_or("not running inside herdr")?;
    let mut c = UnixStream::connect(&socket).map_err(|e| format!("{method}: {e}"))?;
    let timeout = Some(Duration::from_millis(4000));
    let _ = c.set_read_timeout(timeout);
    let _ = c.set_write_timeout(timeout);
    let mut req = Json::obj();
    req.set("id", Json::Str(format!("{plugin}:{}:{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed) + 1)));
    req.set("method", Json::str(method));
    req.set("params", params);
    c.write_all(format!("{}\n", req.compact()).as_bytes()).map_err(|e| format!("{method}: {e}"))?;
    let mut line = String::new();
    match BufReader::new(c).read_line(&mut line) {
        Ok(n) if n > 0 => {}
        Ok(_) => return Err(format!("{method}: herdr closed the connection")),
        Err(_) => return Err(format!("{method} timed out")),
    }
    let reply = Json::parse(line.trim()).map_err(|e| format!("{method}: {e}"))?;
    let err = reply.get("error");
    if !err.is_null() {
        return Err(err.get("message").as_str().map(str::to_string).unwrap_or_else(|| err.compact()));
    }
    Ok(reply.get("result").clone())
}

fn pane_param(pane: &str) -> Json { let mut p = Json::obj(); p.set("pane_id", Json::str(pane)); p }

// ── files ───────────────────────────────────────────────────────────────────────────────────────
/// ISO 8601 in UTC with milliseconds, as `new Date().toISOString()`.
fn iso_now() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    iso(d.as_secs(), d.subsec_millis())
}
fn iso(secs: u64, millis: u32) -> String {
    let (days, rem) = ((secs / 86400) as i64, secs % 86400);
    // civil date from days since 1970-01-01 (Howard Hinnant's algorithm)
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (day, month) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn read_json(path: &Path) -> Option<Json> { Json::parse(&fs::read_to_string(path).ok()?).ok() }

/// Through a temp file and a rename, so a reader never sees half a file.
fn write_json(path: &Path, v: &Json) {
    if let Some(dir) = path.parent() { let _ = fs::create_dir_all(dir); }
    let tmp = PathBuf::from(format!("{}.{}.tmp", path.display(), std::process::id()));
    if fs::write(&tmp, v.pretty()).is_ok() { let _ = fs::rename(&tmp, path); }
}

/// <state>/panels.json, { [tab id]: { pane, prev?, pid? } }
fn update_registry(path: &Path, f: impl FnOnce(&mut Json)) {
    let mut r = read_json(path).filter(|v| matches!(v, Json::Obj(_))).unwrap_or_else(Json::obj);
    f(&mut r);
    write_json(path, &r);
}

/// ~/.local/state/herdr-panels/<tab id>.json, { panels: [ { plugin, pane, opened } ] }
fn shared_path(tab: &str) -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".local/state/herdr-panels").join(format!("{tab}.json"))
}
fn read_shared(path: &Path) -> Vec<Json> { read_json(path).map(|v| v.get("panels").items().to_vec()).unwrap_or_default() }
fn write_shared(path: &Path, f: impl FnOnce(Vec<Json>) -> Vec<Json>) {
    let mut v = Json::obj();
    v.set("panels", Json::Arr(f(read_shared(path))));
    write_json(path, &v);
}

// ── toggle ──────────────────────────────────────────────────────────────────────────────────────
struct Ctx<'a> { o: &'a Opts, state_dir: PathBuf, width: layout::Width }

impl Ctx<'_> {
    fn log(&self, msg: &str) {
        let _ = fs::create_dir_all(&self.state_dir);
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(self.state_dir.join("panel.log")) {
            let _ = writeln!(f, "{} {msg}", iso_now());
        }
    }
    fn call(&self, method: &str, params: Json) -> Result<Json, String> { call(&self.o.plugin, method, params) }
    fn layout(&self, pane: Option<&str>) -> Result<Layout, String> {
        let params = pane.map(pane_param).unwrap_or_else(Json::obj);
        Ok(Layout::from_json(self.call("pane.layout", params)?.get("layout")))
    }
    fn zoom(&self, pane: &str, on: bool) {
        let mut p = pane_param(pane);
        p.set("mode", Json::str(if on { "on" } else { "off" }));
        if let Err(e) = self.call("pane.zoom", p) { self.log(&format!("zoom {on}: {e}")); }
    }
    fn pane_in_tab(&self, pane: &str, tab: &str) -> bool {
        self.call("pane.get", pane_param(pane)).map(|r| r.get("pane").get("tab_id").as_str() == Some(tab)).unwrap_or(false)
    }

    /// Gives a freshly opened panel its size: `width` columns on the right, or the whole tab when that doesn't fit.
    fn place(&self, pane: &str, stacked: bool) -> Result<(), String> {
        let l = self.layout(Some(pane))?;
        let width = self.width.cols(&l);
        if !layout::fits_beside(&l, width) {
            self.zoom(pane, true);
            self.log(&format!("zoomed {pane}: tab is {} columns", layout::tab_width(&l)));
        } else if !stacked {
            self.resize(pane, l, width)?;
        }
        Ok(())
    }

    /// Sets the panel's split so the panel is `width` columns wide; one correction pass for borders.
    fn resize(&self, pane: &str, first: Layout, width: f64) -> Result<(), String> {
        let mut known = Some(first);
        for _ in 0..2 {
            let l = match known.take() { Some(l) => l, None => self.layout(Some(pane))? };
            let me = l.panes.iter().find(|p| p.id == pane).map(|p| p.rect);
            let (Some(me), Some(split)) = (me, layout::panel_split(&l, pane)) else {
                self.log(&format!("resize: no split found for {pane}"));
                return Ok(());
            };
            if (me.width - width).abs() <= 1.0 { return Ok(()); }
            let mut p = pane_param(pane);
            p.set("path", Json::Arr(layout::split_path(&split.id).into_iter().map(Json::Bool).collect()));
            p.set("ratio", Json::Num(layout::ratio_for(split, me.width, width)));
            self.call("layout.set_split_ratio", p)?;
        }
        Ok(())
    }

    fn toggle(&self) -> Result<(), String> {
        let ctx = std::env::var("HERDR_PLUGIN_CONTEXT_JSON").ok().and_then(|s| Json::parse(&s).ok()).unwrap_or_else(Json::obj);
        let tab = ctx.get("tab_id").as_str().map(str::to_string).or_else(|| std::env::var("HERDR_TAB_ID").ok().filter(|s| !s.is_empty()))
            .ok_or("no tab in the plugin context")?;
        let focused = ctx.get("focused_pane_id").as_str().map(str::to_string);
        let reg_path = self.state_dir.join("panels.json");
        let known = read_json(&reg_path).map(|r| r.get(&tab).clone()).unwrap_or(Json::Null);
        let known_pane = known.get("pane").as_str().map(str::to_string);
        let prev = known.get("prev").as_str().map(str::to_string);
        let alive = known_pane.as_deref().map(|p| self.pane_in_tab(p, &tab)).unwrap_or(false);
        let shared = shared_path(&tab);
        let shown = focused.as_deref().unwrap_or("undefined");

        // panel focused: close it and go back to the pane the user came from
        if let (Some(pane), true) = (known_pane.as_deref(), alive) {
            if focused.as_deref() == Some(pane) {
                let prev_part = prev.as_deref().map(|p| format!(",\"prev\":\"{p}\"")).unwrap_or_default();
                self.log(&format!("toggle tab={tab} focused={shown} step={{\"do\":\"close\",\"pane\":\"{pane}\"{prev_part}}}"));
                if let Some(p) = prev.as_deref() { let _ = self.call("pane.focus", pane_param(p)); }
                if let Err(e) = self.call("plugin.pane.close", pane_param(pane)) { self.log(&format!("close: {e}")); }
                update_registry(&reg_path, |r| r.remove(&tab));
                write_shared(&shared, |p| p.into_iter().filter(|x| x.get("pane").as_str() != Some(pane)).collect());
                return Ok(());
            }
            // panel open, focus elsewhere: focus it and remember where the user was
            self.log(&format!("toggle tab={tab} focused={shown} step={{\"do\":\"focus\",\"pane\":\"{pane}\"}}"));
            update_registry(&reg_path, |r| {
                let mut entry = r.get(&tab).clone();
                match focused.as_deref() { Some(f) => entry.set("prev", Json::str(f)), None => entry.remove("prev") }
                r.set(&tab, entry);
            });
            self.call("plugin.pane.focus", pane_param(pane))?;
            // the tab got too narrow for a side panel since it opened (phone attached, window shrunk): take the tab
            match self.layout(Some(pane)) {
                Ok(l) => if !l.zoomed && !layout::fits_beside(&l, self.width.cols(&l)) { self.zoom(pane, true) },
                Err(e) => self.log(&format!("layout: {e}")),
            }
            // the panel registered its pid: tell it it was focused
            let pid = read_json(&reg_path).and_then(|r| r.get(&tab).get("pid").as_f64());
            if let Some(pid) = pid { signal_usr1(pid as i32); }
            return Ok(());
        }

        // no panel in this tab: below another plugin's panel if one is open here, else on the right edge
        self.log(&format!("toggle tab={tab} focused={shown} step={{\"do\":\"open\"}}"));
        let peer_panes: Vec<String> = read_shared(&shared).iter()
            .filter(|p| p.get("plugin").as_str() != Some(self.o.plugin.as_str()))
            .filter_map(|p| p.get("pane").as_str().map(str::to_string))
            .collect();
        // asked at once: a herdr call can take a 100 ms server tick, and these don't depend on each other
        let (l, live) = std::thread::scope(|s| {
            let checks: Vec<_> = peer_panes.iter().map(|p| { let tab = tab.as_str(); s.spawn(move || self.pane_in_tab(p, tab)) }).collect();
            let l = self.layout(focused.as_deref());
            (l, checks.into_iter().map(|h| h.join().unwrap_or(false)).collect::<Vec<bool>>())
        });
        let l = l?;
        let peers: Vec<String> = peer_panes.into_iter().zip(live).filter(|(_, ok)| *ok).map(|(p, _)| p).collect();
        let below = layout::peer_target(&l, &peers).map(str::to_string);
        let target = below.clone().or_else(|| layout::pick_target(&l).map(str::to_string)).or_else(|| focused.clone());

        let mut env = Json::obj();
        if let (Some(name), Some(cwd)) = (self.o.env_cwd.as_deref(), ctx.get("workspace_cwd").as_str()) {
            if !cwd.is_empty() { env.set(name, Json::str(cwd)); }
        }
        if let Some(f) = focused.as_deref() { env.set(&self.o.env_prev, Json::str(f)); }
        let mut p = Json::obj();
        p.set("plugin_id", Json::str(&self.o.plugin));
        p.set("entrypoint", Json::str("panel"));
        p.set("placement", Json::str("split"));
        p.set("direction", Json::str(if below.is_some() { "down" } else { "right" }));
        if let Some(t) = target.as_deref() { p.set("target_pane_id", Json::str(t)); }
        p.set("focus", Json::Bool(true));
        p.set("env", env);
        let opened = self.call("plugin.pane.open", p)?;
        let pane = opened.get("plugin_pane").get("pane").get("pane_id").as_str().ok_or("plugin.pane.open returned no pane")?.to_string();

        update_registry(&reg_path, |r| {
            let mut entry = match r.get(&tab) { Json::Obj(m) => Json::Obj(m.clone()), _ => Json::obj() };
            entry.set("pane", Json::str(&pane));
            match focused.as_deref() { Some(f) => entry.set("prev", Json::str(f)), None => entry.remove("prev") }
            r.set(&tab, entry);
        });
        write_shared(&shared, |panels| {
            let mut out: Vec<Json> = panels.into_iter().filter(|x| x.get("plugin").as_str() != Some(self.o.plugin.as_str())).collect();
            let mut me = Json::obj();
            me.set("plugin", Json::str(&self.o.plugin));
            me.set("pane", Json::str(&pane));
            me.set("opened", Json::Str(iso_now()));
            out.push(me);
            out
        });
        let place = match below.as_deref() { Some(b) => format!("below {b}"), None => format!("right of {}", target.as_deref().unwrap_or("undefined")) };
        self.log(&format!("opened {pane} {place}"));
        self.place(&pane, below.is_some())
    }
}

/// SIGUSR1 to the panel process. libc is linked anyway; this saves a dependency for one call.
fn signal_usr1(pid: i32) {
    extern "C" { fn kill(pid: i32, sig: i32) -> i32; }
    const SIGUSR1: i32 = if cfg!(target_os = "macos") { 30 } else { 10 };
    if pid > 1 { unsafe { kill(pid, SIGUSR1); } }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let o = match parse_args(&args) {
        Ok(o) => o,
        Err(e) => { eprintln!("panel-toggle: {e}"); std::process::exit(2); }
    };
    let Some(state_dir) = std::env::var("HERDR_PLUGIN_STATE_DIR").ok().filter(|s| !s.is_empty()).map(PathBuf::from) else {
        eprintln!("{}.toggle: HERDR_PLUGIN_STATE_DIR is not set (herdr sets it for plugin actions)", o.plugin);
        std::process::exit(2);
    };
    let configured = std::env::var("HERDR_PLUGIN_CONFIG_DIR").ok()
        .and_then(|d| fs::read_to_string(Path::new(&d).join("config.toml")).ok())
        .and_then(|src| layout::config_width(&src, o.range.0, o.range.1));
    let ctx = Ctx { width: configured.unwrap_or(layout::Width::Cols(o.width)), state_dir, o: &o };
    if let Err(e) = ctx.toggle() {
        ctx.log(&format!("toggle failed: {e}"));
        eprintln!("{}.toggle: {e}", o.plugin);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_matches_to_iso_string() {
        assert_eq!(iso(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_797_836_039, 931), "2026-12-21T06:53:59.931Z");
        assert_eq!(iso(951_782_400, 5), "2000-02-29T00:00:00.005Z");
    }

    #[test]
    fn args() {
        let a = |s: &str| s.split(' ').map(str::to_string).collect::<Vec<_>>();
        let o = parse_args(&a("--plugin journal --width 42 --width-range 30:120 --env-prev P --env-cwd C")).unwrap();
        assert_eq!((o.plugin.as_str(), o.width, o.range, o.env_prev.as_str(), o.env_cwd.as_deref()), ("journal", 42, (30, 120), "P", Some("C")));
        assert!(parse_args(&a("--plugin journal --width 42")).is_err());
        assert!(parse_args(&a("--plugin journal --width x --env-prev P")).is_err());
        assert!(parse_args(&a("--bogus")).is_err());
    }
}
