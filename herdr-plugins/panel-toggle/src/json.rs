//! A small JSON value: enough for herdr's socket replies and the panel registries. Objects keep their
//! key order, so a file rewritten here reads the same as the one Node wrote.
use std::fmt::Write;

#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

static NULL: Json = Json::Null;

impl Json {
    pub fn obj() -> Json { Json::Obj(Vec::new()) }
    pub fn str(s: &str) -> Json { Json::Str(s.to_string()) }

    /// Member of an object; Null for anything else, so lookups chain without checks.
    pub fn get(&self, key: &str) -> &Json {
        match self {
            Json::Obj(m) => m.iter().find(|(k, _)| k == key).map(|(_, v)| v).unwrap_or(&NULL),
            _ => &NULL,
        }
    }
    pub fn as_str(&self) -> Option<&str> { if let Json::Str(s) = self { Some(s) } else { None } }
    pub fn as_f64(&self) -> Option<f64> { if let Json::Num(n) = self { Some(*n) } else { None } }
    pub fn as_bool(&self) -> Option<bool> { if let Json::Bool(b) = self { Some(*b) } else { None } }
    pub fn items(&self) -> &[Json] { if let Json::Arr(a) = self { a } else { &[] } }
    pub fn is_null(&self) -> bool { matches!(self, Json::Null) }

    /// Sets a member (replacing it in place if present). Does nothing on a non-object.
    pub fn set(&mut self, key: &str, value: Json) {
        if let Json::Obj(m) = self {
            match m.iter_mut().find(|(k, _)| k == key) {
                Some(e) => e.1 = value,
                None => m.push((key.to_string(), value)),
            }
        }
    }
    pub fn remove(&mut self, key: &str) {
        if let Json::Obj(m) = self { m.retain(|(k, _)| k != key); }
    }

    pub fn parse(src: &str) -> Result<Json, String> {
        let mut p = Parser { s: src.as_bytes(), i: 0 };
        let v = p.value()?;
        p.ws();
        if p.i != p.s.len() { return Err(format!("unexpected text at {}", p.i)); }
        Ok(v)
    }

    /// One line, as `JSON.stringify(v)`.
    pub fn compact(&self) -> String { let mut o = String::new(); self.write(&mut o, None, 0); o }
    /// Two-space indent, as `JSON.stringify(v, null, 2)`.
    pub fn pretty(&self) -> String { let mut o = String::new(); self.write(&mut o, Some(2), 0); o }

    fn write(&self, o: &mut String, indent: Option<usize>, depth: usize) {
        let nl = |o: &mut String, d: usize| if let Some(n) = indent { o.push('\n'); o.push_str(&" ".repeat(n * d)); };
        match self {
            Json::Null => o.push_str("null"),
            Json::Bool(b) => o.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => {
                if !n.is_finite() { o.push_str("null") }
                else if n.fract() == 0.0 && n.abs() < 9e15 { let _ = write!(o, "{}", *n as i64); }
                else { let _ = write!(o, "{}", n); }
            }
            Json::Str(s) => quote(o, s),
            Json::Arr(a) => {
                if a.is_empty() { o.push_str("[]"); return; }
                o.push('[');
                for (k, v) in a.iter().enumerate() {
                    if k > 0 { o.push(','); }
                    nl(o, depth + 1);
                    v.write(o, indent, depth + 1);
                }
                nl(o, depth);
                o.push(']');
            }
            Json::Obj(m) => {
                if m.is_empty() { o.push_str("{}"); return; }
                o.push('{');
                for (k, (key, v)) in m.iter().enumerate() {
                    if k > 0 { o.push(','); }
                    nl(o, depth + 1);
                    quote(o, key);
                    o.push(':');
                    if indent.is_some() { o.push(' '); }
                    v.write(o, indent, depth + 1);
                }
                nl(o, depth);
                o.push('}');
            }
        }
    }
}

fn quote(o: &mut String, s: &str) {
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => { let _ = write!(o, "\\u{:04x}", c as u32); }
            c => o.push(c),
        }
    }
    o.push('"');
}

struct Parser<'a> { s: &'a [u8], i: usize }

impl Parser<'_> {
    fn ws(&mut self) { while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\n' | b'\r' | b'\t') { self.i += 1; } }
    fn eat(&mut self, lit: &str) -> bool {
        if self.s[self.i..].starts_with(lit.as_bytes()) { self.i += lit.len(); true } else { false }
    }
    fn value(&mut self) -> Result<Json, String> {
        self.ws();
        let Some(&c) = self.s.get(self.i) else { return Err("unexpected end".into()) };
        match c {
            b'{' => {
                self.i += 1;
                let mut m = Vec::new();
                self.ws();
                if self.eat("}") { return Ok(Json::Obj(m)); }
                loop {
                    self.ws();
                    let k = self.string()?;
                    self.ws();
                    if !self.eat(":") { return Err(format!("expected ':' at {}", self.i)); }
                    let v = self.value()?;
                    m.push((k, v));
                    self.ws();
                    if self.eat(",") { continue; }
                    if self.eat("}") { return Ok(Json::Obj(m)); }
                    return Err(format!("expected ',' or '}}' at {}", self.i));
                }
            }
            b'[' => {
                self.i += 1;
                let mut a = Vec::new();
                self.ws();
                if self.eat("]") { return Ok(Json::Arr(a)); }
                loop {
                    a.push(self.value()?);
                    self.ws();
                    if self.eat(",") { continue; }
                    if self.eat("]") { return Ok(Json::Arr(a)); }
                    return Err(format!("expected ',' or ']' at {}", self.i));
                }
            }
            b'"' => Ok(Json::Str(self.string()?)),
            b't' if self.eat("true") => Ok(Json::Bool(true)),
            b'f' if self.eat("false") => Ok(Json::Bool(false)),
            b'n' if self.eat("null") => Ok(Json::Null),
            _ => {
                let start = self.i;
                while self.i < self.s.len() && matches!(self.s[self.i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9') { self.i += 1; }
                std::str::from_utf8(&self.s[start..self.i]).ok().and_then(|t| t.parse::<f64>().ok()).map(Json::Num)
                    .ok_or_else(|| format!("unexpected character at {start}"))
            }
        }
    }
    fn hex4(&mut self) -> Result<u32, String> {
        let h = self.s.get(self.i..self.i + 4).and_then(|b| std::str::from_utf8(b).ok()).ok_or("bad \\u escape")?;
        self.i += 4;
        u32::from_str_radix(h, 16).map_err(|_| "bad \\u escape".to_string())
    }
    fn string(&mut self) -> Result<String, String> {
        if self.s.get(self.i) != Some(&b'"') { return Err(format!("expected a string at {}", self.i)); }
        self.i += 1;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let Some(&c) = self.s.get(self.i) else { return Err("unterminated string".into()) };
            self.i += 1;
            match c {
                b'"' => return String::from_utf8(out).map_err(|_| "invalid utf-8".to_string()),
                b'\\' => {
                    let Some(&e) = self.s.get(self.i) else { return Err("unterminated string".into()) };
                    self.i += 1;
                    let ch = match e {
                        b'n' => '\n', b't' => '\t', b'r' => '\r', b'b' => '\u{8}', b'f' => '\u{c}',
                        b'u' => {
                            let mut cp = self.hex4()?;
                            // a surrogate pair is two \u escapes
                            if (0xD800..0xDC00).contains(&cp) && self.s[self.i..].starts_with(b"\\u") {
                                self.i += 2;
                                let lo = self.hex4()?;
                                if (0xDC00..0xE000).contains(&lo) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); }
                            }
                            char::from_u32(cp).unwrap_or('\u{fffd}')
                        }
                        other => other as char, // " \ /
                    };
                    let mut buf = [0u8; 4];
                    out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                }
                c => out.push(c),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_keeps_key_order() {
        let src = r#"{"w1:t1":{"pane":"w1:p3","prev":"w1:p1","pid":42},"b":[1,2.5,true,null,"x\n\"y\" \u00e9 \ud83d\ude00"],"a":{}}"#;
        let v = Json::parse(src).unwrap();
        assert_eq!(v.get("w1:t1").get("pane").as_str(), Some("w1:p3"));
        assert_eq!(v.get("w1:t1").get("pid").as_f64(), Some(42.0));
        assert_eq!(v.get("b").items()[4].as_str(), Some("x\n\"y\" é 😀"));
        assert!(v.get("nope").get("deeper").is_null());
        assert_eq!(Json::parse(&v.compact()).unwrap(), v);
        assert_eq!(Json::parse(&v.pretty()).unwrap(), v);
        assert!(v.compact().starts_with(r#"{"w1:t1":{"pane":"w1:p3","prev":"w1:p1","pid":42},"b":[1,2.5,true,null,"#));
    }

    #[test]
    fn pretty_matches_json_stringify_with_two_spaces() {
        let v = Json::parse(r#"{"panels":[{"plugin":"journal","pane":"w1:p3"}],"e":[],"o":{}}"#).unwrap();
        assert_eq!(v.pretty(), "{\n  \"panels\": [\n    {\n      \"plugin\": \"journal\",\n      \"pane\": \"w1:p3\"\n    }\n  ],\n  \"e\": [],\n  \"o\": {}\n}");
    }

    #[test]
    fn set_replaces_in_place_and_remove_drops() {
        let mut v = Json::parse(r#"{"a":1,"b":2}"#).unwrap();
        v.set("a", Json::str("x"));
        v.set("c", Json::Bool(true));
        v.remove("b");
        assert_eq!(v.compact(), r#"{"a":"x","c":true}"#);
    }

    #[test]
    fn rejects_garbage() {
        assert!(Json::parse("{").is_err());
        assert!(Json::parse(r#"{"a":1} x"#).is_err());
        assert!(Json::parse("").is_err());
    }
}
