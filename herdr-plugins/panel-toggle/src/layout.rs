//! Where the panel goes and how wide it gets. Pure; the same rules as `herdr.ts` (its tests are mirrored here).
use crate::json::Json;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect { pub x: f64, pub y: f64, pub width: f64, pub height: f64 }

#[derive(Clone, Debug)]
pub struct Pane { pub id: String, pub rect: Rect }

#[derive(Clone, Debug)]
pub struct Split { pub id: String, pub direction: String, pub ratio: f64, pub rect: Rect }

#[derive(Clone, Debug, Default)]
pub struct Layout { pub zoomed: bool, pub area: Option<Rect>, pub panes: Vec<Pane>, pub splits: Vec<Split> }

fn rect(v: &Json) -> Option<Rect> {
    Some(Rect { x: v.get("x").as_f64()?, y: v.get("y").as_f64()?, width: v.get("width").as_f64()?, height: v.get("height").as_f64()? })
}

impl Layout {
    /// From the `layout` member of a `pane.layout` reply. Entries without an id or a rect are skipped.
    pub fn from_json(v: &Json) -> Layout {
        Layout {
            zoomed: v.get("zoomed").as_bool().unwrap_or(false),
            area: rect(v.get("area")),
            panes: v.get("panes").items().iter()
                .filter_map(|p| Some(Pane { id: p.get("pane_id").as_str()?.to_string(), rect: rect(p.get("rect"))? })).collect(),
            splits: v.get("splits").items().iter()
                .filter_map(|s| Some(Split {
                    id: s.get("id").as_str()?.to_string(),
                    direction: s.get("direction").as_str().unwrap_or("").to_string(),
                    ratio: s.get("ratio").as_f64()?,
                    rect: rect(s.get("rect"))?,
                })).collect(),
        }
    }
}

/// The pane to split so the panel lands on the right edge of the tab: the rightmost pane, the tallest one
/// when several touch the right edge (the topmost of equally tall ones).
pub fn pick_target(l: &Layout) -> Option<&str> {
    let right = l.panes.iter().map(|p| p.rect.x + p.rect.width).fold(f64::NEG_INFINITY, f64::max);
    let mut edge: Vec<&Pane> = l.panes.iter().filter(|p| p.rect.x + p.rect.width == right).collect();
    edge.sort_by(|a, b| b.rect.height.total_cmp(&a.rect.height).then(a.rect.y.total_cmp(&b.rect.y)));
    edge.first().map(|p| p.id.as_str())
}

/// Below the other panels: the bottom-most peer pane.
pub fn peer_target<'a>(l: &'a Layout, peers: &[String]) -> Option<&'a str> {
    let mut found: Vec<&Pane> = l.panes.iter().filter(|p| peers.contains(&p.id)).collect();
    found.sort_by(|a, b| b.rect.y.total_cmp(&a.rect.y));
    found.first().map(|p| p.id.as_str())
}

/// Columns the other panes need next to a panel. A tab narrower than panel + this gets the panel zoomed.
pub const MIN_MAIN_COLS: f64 = 40.0;

/// Width of the tab: its area, else the extent of its panes.
pub fn tab_width(l: &Layout) -> f64 {
    if let Some(a) = l.area { if a.width != 0.0 { return a.width; } }
    if l.panes.is_empty() { return 0.0; }
    let right = l.panes.iter().map(|p| p.rect.x + p.rect.width).fold(f64::NEG_INFINITY, f64::max);
    let left = l.panes.iter().map(|p| p.rect.x).fold(f64::INFINITY, f64::min);
    right - left
}

pub fn fits_beside(l: &Layout, width: f64) -> bool { tab_width(l) >= width + MIN_MAIN_COLS }

/// `split_3_10` → [true, false]; `split_0_root` → [].
pub fn split_path(id: &str) -> Vec<bool> {
    let tail = id.rsplit('_').next().unwrap_or("");
    if tail == "root" { Vec::new() } else { tail.chars().map(|c| c == '1').collect() }
}

/// The split that put the panel on its right: horizontal, same right edge, same rows, smallest.
pub fn panel_split<'a>(l: &'a Layout, pane: &str) -> Option<&'a Split> {
    let p = l.panes.iter().find(|x| x.id == pane)?.rect;
    let mut found: Vec<&Split> = l.splits.iter()
        .filter(|s| s.direction == "right" && s.rect.x + s.rect.width == p.x + p.width && s.rect.x < p.x
            && s.rect.y == p.y && s.rect.height == p.height)
        .collect();
    found.sort_by(|a, b| a.rect.width.total_cmp(&b.rect.width));
    found.first().copied()
}

/// Ratio for the split so its second child is `width` columns, given the panel's current width.
pub fn ratio_for(split: &Split, current: f64, width: f64) -> f64 {
    (split.ratio + (current - width) / split.rect.width).clamp(0.1, 0.9)
}

/// A panel width: columns, or a share of the tab.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Width { Cols(u32), Percent(u32) }

impl Width {
    pub fn cols(self, l: &Layout) -> f64 {
        match self {
            Width::Cols(n) => n as f64,
            Width::Percent(p) => (tab_width(l) * p as f64 / 100.0).round(),
        }
    }
}

/// `width = N` (columns inside the plugin's range) or `width = "N%"` (10 to 89, a share of the tab) from a
/// plugin's config.toml. The last valid line wins.
pub fn config_width(src: &str, min: u32, max: u32) -> Option<Width> {
    let mut found = None;
    for raw in src.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        let Some((k, v)) = line.split_once('=') else { continue };
        if k.trim() != "width" { continue; }
        let v = v.trim();
        let v = v.strip_prefix('"').and_then(|x| x.strip_suffix('"')).unwrap_or(v);
        let (digits, percent) = match v.strip_suffix('%') { Some(d) => (d, true), None => (v, false) };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) { continue; }
        let Ok(n) = digits.parse::<u32>() else { continue };
        if percent { if digits.len() == 2 && (10..=89).contains(&n) { found = Some(Width::Percent(n)); } }
        else if n >= min && n <= max { found = Some(Width::Cols(n)); }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(x: f64, y: f64, width: f64, height: f64) -> Rect { Rect { x, y, width, height } }
    fn pane(id: &str, rect: Rect) -> Pane { Pane { id: id.to_string(), rect } }
    fn layout(panes: Vec<Pane>, splits: Vec<Split>) -> Layout { Layout { panes, splits, ..Default::default() } }

    #[test]
    fn pick_target_rightmost_pane_tallest_when_stacked() {
        let l = layout(vec![pane("w:p1", r(0., 0., 80., 40.)), pane("w:p2", r(80., 0., 80., 15.)), pane("w:p3", r(80., 15., 80., 25.))], vec![]);
        assert_eq!(pick_target(&l), Some("w:p3"));
        assert_eq!(pick_target(&layout(vec![pane("a", r(0., 0., 100., 40.))], vec![])), Some("a"));
        assert_eq!(pick_target(&layout(vec![], vec![])), None);
    }

    #[test]
    fn panel_split_split_path_and_ratio_for_size_the_panel() {
        let split = |id: &str, rect: Rect| Split { id: id.to_string(), direction: "right".to_string(), ratio: 0.5, rect };
        let l = layout(
            vec![pane("w:p1", r(0., 0., 80., 40.)), pane("w:p2", r(80., 0., 40., 40.)), pane("w:p9", r(120., 0., 40., 40.))],
            vec![split("split_0_root", r(0., 0., 160., 40.)), split("split_1_1", r(80., 0., 80., 40.))],
        );
        let s = panel_split(&l, "w:p9").unwrap();
        assert_eq!(s.id, "split_1_1");
        assert_eq!(split_path(&s.id), vec![true]);
        assert_eq!(split_path("split_0_root"), Vec::<bool>::new());
        assert_eq!(split_path("split_4_101"), vec![true, false, true]);
        assert!((ratio_for(s, 40., 30.) - 0.625).abs() < 1e-9);
        assert!(panel_split(&l, "w:p1").is_none());
    }

    #[test]
    fn peers_split_down_from_the_bottom_one() {
        let l = layout(vec![pane("w1:p1", r(0., 0., 100., 40.)), pane("w1:p4", r(100., 0., 42., 20.)), pane("w1:p7", r(100., 20., 42., 20.))], vec![]);
        assert_eq!(peer_target(&l, &["w1:p4".to_string(), "w1:p7".to_string()]), Some("w1:p7"));
        assert_eq!(peer_target(&l, &[]), None);
    }

    #[test]
    fn fits_beside_needs_the_width_plus_40_columns() {
        let p = |x: f64, width: f64| pane(&format!("p{x}"), r(x, 0., width, 20.));
        let phone = layout(vec![p(0., 48.)], vec![]);
        assert_eq!(tab_width(&phone), 48.);
        assert!(!fits_beside(&phone, 42.));
        assert!(fits_beside(&layout(vec![p(0., 60.), p(60., 60.)], vec![]), 42.));
        assert!(!fits_beside(&layout(vec![p(0., 41.), p(41., 40.)], vec![]), 42.));
        // the tab's area wins over the pane extents when herdr reports it
        let mut wide = layout(vec![p(0., 48.)], vec![]);
        wide.area = Some(r(0., 0., 200., 50.));
        assert!(fits_beside(&wide, 42.));
    }

    #[test]
    fn layout_from_a_herdr_reply() {
        let v = Json::parse(r#"{"zoomed":false,"area":{"x":0,"y":0,"width":130,"height":46},
            "panes":[{"pane_id":"w1:p1","rect":{"x":0,"y":0,"width":65,"height":46},"focused":true},{"pane_id":"w1:p2","rect":{"x":65,"y":0,"width":65,"height":46}}],
            "splits":[{"id":"split_0_root","direction":"right","ratio":0.5,"rect":{"x":0,"y":0,"width":130,"height":46}}]}"#).unwrap();
        let l = Layout::from_json(&v);
        assert_eq!((l.panes.len(), l.splits.len(), l.zoomed), (2, 1, false));
        assert_eq!(tab_width(&l), 130.);
        assert_eq!(panel_split(&l, "w1:p2").unwrap().id, "split_0_root");
        assert!((ratio_for(&l.splits[0], 65., 60.) - (0.5 + 5. / 130.)).abs() < 1e-9);
    }

    #[test]
    fn config_width_reads_whole_numbers_in_range() {
        assert_eq!(config_width("icons = \"ascii\"\nwidth = 60  # wider\n", 30, 120), Some(Width::Cols(60)));
        assert_eq!(config_width("width = \"48\"", 30, 120), Some(Width::Cols(48)));
        assert_eq!(config_width("width = \"33%\"", 30, 120), Some(Width::Percent(33)));
        assert_eq!(config_width("width = 50%\nwidth = 5%\nwidth = 95%", 34, 60), Some(Width::Percent(50)));
        assert_eq!(config_width("width = 33%\nwidth = 48", 30, 120), Some(Width::Cols(48)));
        let l = Layout { panes: vec![pane("a", r(0., 0., 200., 40.))], ..Default::default() };
        assert_eq!(Width::Percent(33).cols(&l), 66.);
        assert_eq!(Width::Cols(42).cols(&l), 42.);
        assert_eq!(config_width("width = 200", 30, 120), None);
        assert_eq!(config_width("width = 61", 34, 60), None);
        assert_eq!(config_width("# width = 50\nwidth = 4x", 30, 120), None);
        assert_eq!(config_width("", 30, 120), None);
    }
}
