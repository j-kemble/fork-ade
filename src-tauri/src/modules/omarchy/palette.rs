use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OmarchyMode {
    Dark,
    Light,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmarchyPalette {
    pub background: String,
    pub dark_background: String,
    pub darker_background: String,
    pub lighter_background: String,
    pub foreground: String,
    pub dark_foreground: String,
    pub light_foreground: String,
    pub bright_foreground: String,
    pub accent: String,
    pub selection: String,
    pub selection_foreground: String,
    pub muted: String,
    pub cursor: String,
    pub red: String,
    pub green: String,
    pub yellow: String,
    pub blue: String,
    pub magenta: String,
    pub cyan: String,
    pub orange: String,
    pub brown: String,
    pub bright_red: String,
    pub bright_green: String,
    pub bright_yellow: String,
    pub bright_blue: String,
    pub bright_magenta: String,
    pub bright_cyan: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ansi_black: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ansi_white: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmarchyChrome {
    pub radius: u32,
    pub border_size: u32,
    pub active_border: Option<String>,
    pub control_border: Option<String>,
    pub focus_border: Option<String>,
    pub popup_border: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmarchyThemeSnapshot {
    pub available: bool,
    pub theme_name: Option<String>,
    pub mode: OmarchyMode,
    pub palette: Option<OmarchyPalette>,
    pub chrome: OmarchyChrome,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShellBorders {
    pub active_border: Option<String>,
    pub control_border: Option<String>,
    pub focus_border: Option<String>,
    pub popup_border: Option<String>,
}

const DEFAULT_BACKGROUND: &str = "#101315";
const DEFAULT_FOREGROUND: &str = "#cacccc";
const FALLBACK_RED: &str = "#f7768e";
const FALLBACK_GREEN: &str = "#9ece6a";
const FALLBACK_YELLOW: &str = "#e0af68";
const FALLBACK_BLUE: &str = "#7aa2f7";
const FALLBACK_MAGENTA: &str = "#bb9af7";
const FALLBACK_CYAN: &str = "#7dcfff";

fn is_valid_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn parse_toml_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(quote) = trimmed
        .as_bytes()
        .first()
        .copied()
        .filter(|&b| b == b'"' || b == b'\'')
    {
        let rest = &trimmed[1..];
        let end = rest.find(quote as char)?;
        return Some(rest[..end].trim().to_string());
    }

    // Preserve a leading `#` for unquoted hex literals while stripping trailing comments.
    let without_comment = if let Some(rest) = trimmed.strip_prefix('#') {
        match rest.find('#') {
            Some(idx) => &trimmed[..idx + 1],
            None => trimmed,
        }
    } else {
        match trimmed.find('#') {
            Some(idx) => &trimmed[..idx],
            None => trimmed,
        }
    };

    let value = without_comment.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn parse_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let stripped = hex.strip_prefix('#')?;
    if !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    if stripped.len() == 6 {
        let r = u8::from_str_radix(&stripped[0..2], 16).ok()?;
        let g = u8::from_str_radix(&stripped[2..4], 16).ok()?;
        let b = u8::from_str_radix(&stripped[4..6], 16).ok()?;
        return Some((r, g, b));
    }
    if stripped.len() == 3 {
        let r = u8::from_str_radix(&stripped[0..1], 16).ok()? * 17;
        let g = u8::from_str_radix(&stripped[1..2], 16).ok()? * 17;
        let b = u8::from_str_radix(&stripped[2..3], 16).ok()? * 17;
        return Some((r, g, b));
    }
    None
}

fn normalize_hex(raw: &str) -> Option<String> {
    let (r, g, b) = parse_rgb(raw.trim())?;
    Some(format!("#{r:02x}{g:02x}{b:02x}"))
}

fn mix_hex(start_hex: &str, end_hex: &str, pct: u32) -> String {
    let (sr, sg, sb) = parse_rgb(start_hex).unwrap_or((0, 0, 0));
    let (er, eg, eb) = parse_rgb(end_hex).unwrap_or((0, 0, 0));
    let scaled = pct.min(100) * 100;
    let inv = 10_000 - scaled;
    let r = (u32::from(sr) * inv + u32::from(er) * scaled + 5_000) / 10_000;
    let g = (u32::from(sg) * inv + u32::from(eg) * scaled + 5_000) / 10_000;
    let b = (u32::from(sb) * inv + u32::from(eb) * scaled + 5_000) / 10_000;
    format!("#{r:02x}{g:02x}{b:02x}")
}

fn first_hex(raw: &HashMap<String, String>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| raw.get(*k).and_then(|v| normalize_hex(v)))
}

fn parse_mode_word(raw: &str) -> Option<OmarchyMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "light" => Some(OmarchyMode::Light),
        "dark" => Some(OmarchyMode::Dark),
        _ => None,
    }
}

pub fn parse_colors_toml(
    raw: &str,
    has_light_mode_file: bool,
) -> Option<(OmarchyMode, OmarchyPalette)> {
    let mut entries: HashMap<String, String> = HashMap::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('[') {
            continue;
        }
        let Some((raw_key, raw_val)) = trimmed.split_once('=') else {
            continue;
        };
        let key: String = raw_key
            .chars()
            .filter(|c| !matches!(c, '"' | '\'' | ' ' | '\t'))
            .collect();
        if !is_valid_key(&key) {
            continue;
        }
        if let Some(value) = parse_toml_value(raw_val) {
            entries.insert(key, value);
        }
    }

    let bg_found = first_hex(&entries, &["background", "bg", "color0"]);
    let fg_found = first_hex(&entries, &["foreground", "fg", "color7"]);
    if bg_found.is_none() && fg_found.is_none() {
        return None;
    }

    let background = bg_found.unwrap_or_else(|| DEFAULT_BACKGROUND.to_string());
    let foreground = fg_found.unwrap_or_else(|| DEFAULT_FOREGROUND.to_string());

    let light_foreground = first_hex(&entries, &["light_foreground", "light_fg", "color7"])
        .unwrap_or_else(|| foreground.clone());
    let bright_foreground = first_hex(&entries, &["bright_foreground", "bright_fg", "color15"])
        .unwrap_or_else(|| foreground.clone());
    let cursor = bright_foreground.clone();
    let lighter_background = first_hex(&entries, &["lighter_background", "lighter_bg", "color0"])
        .unwrap_or_else(|| background.clone());
    let dark_foreground = first_hex(&entries, &["dark_foreground", "dark_fg", "color8"])
        .unwrap_or_else(|| foreground.clone());
    let muted =
        first_hex(&entries, &["muted", "color8"]).unwrap_or_else(|| dark_foreground.clone());
    let selection = first_hex(
        &entries,
        &["selection", "selection_background", "color8", "color0"],
    )
    .unwrap_or_else(|| background.clone());
    let selection_foreground =
        first_hex(&entries, &["selection_foreground"]).unwrap_or_else(|| bright_foreground.clone());

    let dark_background = first_hex(&entries, &["dark_background", "dark_bg"])
        .unwrap_or_else(|| mix_hex(&background, "#000000", 25));
    let darker_background = first_hex(&entries, &["darker_background", "darker_bg"])
        .unwrap_or_else(|| mix_hex(&background, "#000000", 50));

    let red = first_hex(&entries, &["red", "color1"]).unwrap_or_else(|| FALLBACK_RED.to_string());
    let green =
        first_hex(&entries, &["green", "color2"]).unwrap_or_else(|| FALLBACK_GREEN.to_string());
    let yellow =
        first_hex(&entries, &["yellow", "color3"]).unwrap_or_else(|| FALLBACK_YELLOW.to_string());
    let blue =
        first_hex(&entries, &["blue", "color4"]).unwrap_or_else(|| FALLBACK_BLUE.to_string());
    let magenta = first_hex(&entries, &["magenta", "color5", "purple"])
        .unwrap_or_else(|| FALLBACK_MAGENTA.to_string());
    let cyan =
        first_hex(&entries, &["cyan", "color6"]).unwrap_or_else(|| FALLBACK_CYAN.to_string());

    let orange = first_hex(&entries, &["orange"]).unwrap_or_else(|| yellow.clone());
    let brown = first_hex(&entries, &["brown"]).unwrap_or_else(|| mix_hex(&orange, "#000000", 50));

    let bright_red = first_hex(&entries, &["bright_red", "color9"])
        .unwrap_or_else(|| mix_hex(&red, "#ffffff", 20));
    let bright_green = first_hex(&entries, &["bright_green", "color10"])
        .unwrap_or_else(|| mix_hex(&green, "#ffffff", 20));
    let bright_yellow = first_hex(&entries, &["bright_yellow", "color11"])
        .unwrap_or_else(|| mix_hex(&yellow, "#ffffff", 20));
    let bright_blue = first_hex(&entries, &["bright_blue", "color12"])
        .unwrap_or_else(|| mix_hex(&blue, "#ffffff", 20));
    let bright_magenta = first_hex(&entries, &["bright_magenta", "color13", "bright_purple"])
        .unwrap_or_else(|| mix_hex(&magenta, "#ffffff", 20));
    let bright_cyan = first_hex(&entries, &["bright_cyan", "color14"])
        .unwrap_or_else(|| mix_hex(&cyan, "#ffffff", 20));

    let accent =
        first_hex(&entries, &["accent", "color4", "blue"]).unwrap_or_else(|| foreground.clone());
    let ansi_black = first_hex(&entries, &["color0"]);
    let ansi_white = first_hex(&entries, &["color7"]);

    let mode = entries
        .get("mode")
        .and_then(|v| parse_mode_word(v))
        .or_else(|| entries.get("theme_type").and_then(|v| parse_mode_word(v)))
        .or(if has_light_mode_file {
            Some(OmarchyMode::Light)
        } else {
            None
        })
        .unwrap_or_else(|| {
            let (r, g, b) = parse_rgb(&background).unwrap_or((0, 0, 0));
            if u32::from(r) + u32::from(g) + u32::from(b) > 382 {
                OmarchyMode::Light
            } else {
                OmarchyMode::Dark
            }
        });

    Some((
        mode,
        OmarchyPalette {
            background,
            dark_background,
            darker_background,
            lighter_background,
            foreground,
            dark_foreground,
            light_foreground,
            bright_foreground,
            accent,
            selection,
            selection_foreground,
            muted,
            cursor,
            red,
            green,
            yellow,
            blue,
            magenta,
            cyan,
            orange,
            brown,
            bright_red,
            bright_green,
            bright_yellow,
            bright_blue,
            bright_magenta,
            bright_cyan,
            ansi_black,
            ansi_white,
        },
    ))
}

fn parse_shell_toml(raw: &str, out: &mut HashMap<String, String>) {
    let mut section = String::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix('[') {
            if let Some(close) = rest.find(']') {
                let candidate = rest[..close].trim();
                let trailing = rest[close + 1..].trim();
                if is_valid_key(candidate) && (trailing.is_empty() || trailing.starts_with('#')) {
                    section = candidate.to_ascii_lowercase();
                }
            }
            continue;
        }
        if section.is_empty() {
            continue;
        }
        let Some((raw_key, raw_val)) = trimmed.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        if !is_valid_key(key) {
            continue;
        }
        if let Some(value) = parse_toml_value(raw_val) {
            out.insert(format!("{section}.{}", key.to_ascii_lowercase()), value);
        }
    }
}

fn split_gradient_tokens(value: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut depth = 0usize;
    let mut start: Option<usize> = None;

    for (idx, ch) in value.char_indices() {
        match ch {
            '(' => {
                if start.is_none() {
                    start = Some(idx);
                }
                depth += 1;
            }
            ')' => {
                depth = depth.saturating_sub(1);
            }
            c if c.is_whitespace() && depth == 0 => {
                if let Some(s) = start.take() {
                    tokens.push(&value[s..idx]);
                }
            }
            _ => {
                if start.is_none() {
                    start = Some(idx);
                }
            }
        }
    }
    if let Some(s) = start {
        tokens.push(&value[s..]);
    }
    tokens
}

fn is_angle_token(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    let Some(num) = lower.strip_suffix("deg") else {
        return false;
    };
    let num = num.strip_prefix('-').unwrap_or(num);
    if num.is_empty() {
        return false;
    }
    let mut parts = num.split('.');
    let int_part = parts.next().unwrap_or("");
    let frac_part = parts.next();
    if parts.next().is_some()
        || int_part.is_empty()
        || !int_part.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    match frac_part {
        None => true,
        Some(f) => !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()),
    }
}

fn first_color_token(value: &str) -> Option<&str> {
    split_gradient_tokens(value.trim())
        .into_iter()
        .find(|token| !is_angle_token(token))
}

fn parse_color_literal(token: &str) -> Option<(u8, u8, u8, f64)> {
    let s = token.trim();

    if let Some(hex) = s.strip_prefix('#') {
        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        return match hex.len() {
            3 => {
                let (r, g, b) = parse_rgb(s)?;
                Some((r, g, b, 1.0))
            }
            6 => {
                let (r, g, b) = parse_rgb(s)?;
                Some((r, g, b, 1.0))
            }
            8 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
                Some((r, g, b, f64::from(a) / 255.0))
            }
            _ => None,
        };
    }

    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        if hex.len() == 8 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            let a = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let r = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let g = u8::from_str_radix(&hex[4..6], 16).ok()?;
            let b = u8::from_str_radix(&hex[6..8], 16).ok()?;
            return Some((r, g, b, f64::from(a) / 255.0));
        }
        return None;
    }

    let lower = s.to_ascii_lowercase();
    if let Some(inner) = lower
        .strip_prefix("rgba(")
        .and_then(|r| r.strip_suffix(')'))
    {
        let inner = inner.trim();
        if inner.len() == 8 && inner.bytes().all(|b| b.is_ascii_hexdigit()) {
            let r = u8::from_str_radix(&inner[0..2], 16).ok()?;
            let g = u8::from_str_radix(&inner[2..4], 16).ok()?;
            let b = u8::from_str_radix(&inner[4..6], 16).ok()?;
            let a = u8::from_str_radix(&inner[6..8], 16).ok()?;
            return Some((r, g, b, f64::from(a) / 255.0));
        }
        let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
        if parts.len() == 4 {
            let r = parts[0].parse::<u8>().ok()?;
            let g = parts[1].parse::<u8>().ok()?;
            let b = parts[2].parse::<u8>().ok()?;
            let a = parts[3].parse::<f64>().ok()?;
            if a.is_finite() {
                return Some((r, g, b, a.clamp(0.0, 1.0)));
            }
        }
        return None;
    }

    if let Some(inner) = lower.strip_prefix("rgb(").and_then(|r| r.strip_suffix(')')) {
        let inner = inner.trim();
        if inner.len() == 6 && inner.bytes().all(|b| b.is_ascii_hexdigit()) {
            let r = u8::from_str_radix(&inner[0..2], 16).ok()?;
            let g = u8::from_str_radix(&inner[2..4], 16).ok()?;
            let b = u8::from_str_radix(&inner[4..6], 16).ok()?;
            return Some((r, g, b, 1.0));
        }
        let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
        if parts.len() == 3 {
            let r = parts[0].parse::<u8>().ok()?;
            let g = parts[1].parse::<u8>().ok()?;
            let b = parts[2].parse::<u8>().ok()?;
            return Some((r, g, b, 1.0));
        }
    }

    None
}

fn format_css_color(r: u8, g: u8, b: u8, alpha: f64) -> String {
    let clamped = alpha.clamp(0.0, 1.0);
    let rounded = (clamped * 1000.0).round() / 1000.0;
    if rounded >= 1.0 {
        return format!("#{r:02x}{g:02x}{b:02x}");
    }
    if rounded <= 0.0 {
        return format!("rgba({r}, {g}, {b}, 0)");
    }
    let formatted = format!("{rounded:.3}");
    let trimmed = formatted.trim_end_matches('0').trim_end_matches('.');
    format!("rgba({r}, {g}, {b}, {trimmed})")
}

fn resolve_shell_color(
    color_key: &str,
    alpha_key: Option<&str>,
    shell_values: &HashMap<String, String>,
    palette: &OmarchyPalette,
) -> Option<String> {
    let raw = shell_values.get(color_key)?;
    let mut seen = HashSet::new();
    let mut token = first_color_token(raw)?;
    let mut role = token.to_ascii_lowercase();

    while let Some(next) = shell_values.get(&role) {
        if !seen.insert(role.clone()) {
            return None;
        }
        let next_tok = first_color_token(next)?;
        if next_tok.eq_ignore_ascii_case(token) {
            break;
        }
        token = next_tok;
        role = token.to_ascii_lowercase();
    }

    let (r, g, b, base_alpha) = match role.as_str() {
        "foreground" | "text" => {
            let (r, g, b) = parse_rgb(&palette.foreground)?;
            (r, g, b, 1.0)
        }
        "background" => {
            let (r, g, b) = parse_rgb(&palette.background)?;
            (r, g, b, 1.0)
        }
        "accent" => {
            let (r, g, b) = parse_rgb(&palette.accent)?;
            (r, g, b, 1.0)
        }
        "muted" => {
            let (r, g, b) = parse_rgb(&palette.muted)?;
            (r, g, b, 1.0)
        }
        "urgent" => {
            let (r, g, b) = parse_rgb(&palette.red)?;
            (r, g, b, 1.0)
        }
        "transparent" => (0, 0, 0, 0.0),
        _ => parse_color_literal(token)?,
    };

    let companion_alpha = alpha_key
        .and_then(|k| shell_values.get(k))
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|a| a.is_finite())
        .map(|a| a.clamp(0.0, 1.0))
        .unwrap_or(1.0);

    Some(format_css_color(r, g, b, base_alpha * companion_alpha))
}

pub fn parse_shell_toml_borders(
    theme_shell_raw: Option<&str>,
    user_shell_raw: Option<&str>,
    palette: &OmarchyPalette,
) -> ShellBorders {
    let mut merged = HashMap::new();
    if let Some(raw) = theme_shell_raw {
        parse_shell_toml(raw, &mut merged);
    }
    if let Some(raw) = user_shell_raw {
        parse_shell_toml(raw, &mut merged);
    }
    if merged.is_empty() {
        return ShellBorders::default();
    }

    ShellBorders {
        active_border: resolve_shell_color("hyprland.active-border", None, &merged, palette),
        control_border: resolve_shell_color(
            "controls.normal-border",
            Some("controls.normal-border-alpha"),
            &merged,
            palette,
        ),
        focus_border: resolve_shell_color(
            "controls.focus-border",
            Some("controls.focus-border-alpha"),
            &merged,
            palette,
        ),
        popup_border: resolve_shell_color(
            "popups.border",
            Some("popups.border-alpha"),
            &merged,
            palette,
        ),
    }
}

pub fn format_theme_display_name(raw: &str) -> Option<String> {
    let words: Vec<String> = raw
        .trim()
        .split(|c: char| c == '-' || c == '_' || c.is_whitespace())
        .filter(|w| !w.is_empty())
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect();

    if words.is_empty() {
        None
    } else {
        Some(words.join(" "))
    }
}

pub fn is_omarchy_os_release(contents: &str) -> bool {
    for line in contents.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("ID=") else {
            continue;
        };
        let value = rest.trim().trim_matches('"').trim_matches('\'').trim();
        if value.eq_ignore_ascii_case("omarchy") {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKYO_NIGHT: &str = r##"
mode = "dark"
accent = "#7aa2f7"
selection = "#292e42"
muted = "#414868"

background = "#1a1b26"
dark_background = "#13141c"
darker_background = "#0e0e14"
lighter_background = "#24283b"

foreground = "#a9b1d6"
dark_foreground = "#565f89"
light_foreground = "#b4bee6"
bright_foreground = "#c0caf5"

red = "#f7768e"
yellow = "#e0af68"
orange = "#eb927b"
green = "#9ece6a"
cyan = "#449dab"
blue = "#7aa2f7"
magenta = "#ad8ee6"
brown = "#75493d"

bright_red = "#ff7a93"
bright_yellow = "#ff9e64"
bright_green = "#b9f27c"
bright_cyan = "#0db9d7"
bright_blue = "#7da6ff"
bright_magenta = "#bb9af7"
"##;

    const CATPPUCCIN_LATTE: &str = r##"
mode = "light"
accent = "#1e66f5"
selection = "#ccd0da"
muted = "#acb0be"
background = "#eff1f5"
foreground = "#4c4f69"
red = "#d20f39"
yellow = "#df8e1d"
green = "#40a02b"
cyan = "#179299"
blue = "#1e66f5"
magenta = "#ea76cb"
"##;

    #[test]
    fn parses_stock_dark_palette() {
        let (mode, p) = parse_colors_toml(TOKYO_NIGHT, false).expect("valid palette");
        assert_eq!(mode, OmarchyMode::Dark);
        assert_eq!(p.background, "#1a1b26");
        assert_eq!(p.dark_background, "#13141c");
        assert_eq!(p.darker_background, "#0e0e14");
        assert_eq!(p.lighter_background, "#24283b");
        assert_eq!(p.foreground, "#a9b1d6");
        assert_eq!(p.bright_foreground, "#c0caf5");
        assert_eq!(p.cursor, "#c0caf5");
        assert_eq!(p.selection_foreground, "#c0caf5");
        assert_eq!(p.accent, "#7aa2f7");
        assert_eq!(p.orange, "#eb927b");
        assert_eq!(p.brown, "#75493d");
    }

    #[test]
    fn parses_stock_light_palette_and_derives_shades() {
        let (mode, p) = parse_colors_toml(CATPPUCCIN_LATTE, false).expect("valid palette");
        assert_eq!(mode, OmarchyMode::Light);
        assert_eq!(p.dark_background, mix_hex("#eff1f5", "#000000", 25));
        assert_eq!(p.darker_background, mix_hex("#eff1f5", "#000000", 50));
        assert_eq!(p.orange, "#df8e1d");
        assert_eq!(p.brown, mix_hex("#df8e1d", "#000000", 50));
        assert_eq!(p.bright_red, mix_hex("#d20f39", "#ffffff", 20));
        assert_eq!(p.bright_blue, mix_hex("#1e66f5", "#ffffff", 20));
    }

    #[test]
    fn parses_legacy_short_and_ansi_aliases_with_comments() {
        let raw = r##"
bg = '#101010' # trailing comment
fg = #f0f0f0 # unquoted with comment
color0 = "#202020"
color1 = "#cc241d"
color2 = "#98971a"
color3 = "#d79921"
color4 = "#458588"
purple = "#b16286"
color6 = "#689d6a"
color7 = "#ebdbb2"
color8 = "#928374"
color15 = "#fbf1c7"
selection_background = "#504945"
selection_foreground = "#fbf1c7"
bright_purple = "#d3869b"
"##;
        let (mode, p) = parse_colors_toml(raw, false).expect("legacy palette");
        assert_eq!(mode, OmarchyMode::Dark);
        assert_eq!(p.background, "#101010");
        assert_eq!(p.foreground, "#f0f0f0");
        assert_eq!(p.lighter_background, "#202020");
        assert_eq!(p.light_foreground, "#ebdbb2");
        assert_eq!(p.bright_foreground, "#fbf1c7");
        assert_eq!(p.cursor, "#fbf1c7");
        assert_eq!(p.dark_foreground, "#928374");
        assert_eq!(p.muted, "#928374");
        assert_eq!(p.selection, "#504945");
        assert_eq!(p.selection_foreground, "#fbf1c7");
        assert_eq!(p.accent, "#458588");
        assert_eq!(p.magenta, "#b16286");
        assert_eq!(p.bright_magenta, "#d3869b");
        assert_eq!(p.ansi_black.as_deref(), Some("#202020"));
        assert_eq!(p.ansi_white.as_deref(), Some("#ebdbb2"));
    }

    #[test]
    fn rejects_non_ascii_utf8_in_hex_colors_without_panicking() {
        assert_eq!(parse_rgb("#éa"), None);
        assert_eq!(parse_rgb("#ééé"), None);
        assert_eq!(parse_color_literal("#éa"), None);
        assert_eq!(parse_color_literal("#ééé"), None);
        assert_eq!(parse_color_literal("#éééé"), None);
        assert_eq!(parse_color_literal("0xéééé"), None);
        assert_eq!(parse_color_literal("rgba(éééé)"), None);
        assert_eq!(
            parse_colors_toml("background = \"#éa\"\nforeground = \"#ééé\"\n", false),
            None
        );
    }

    #[test]
    fn mode_precedence_matches_omarchy() {
        // Explicit mode beats theme_type, light.mode file, and bright background.
        let (mode, _) = parse_colors_toml(
            "mode = \"dark\"\ntheme_type = \"light\"\nbackground = \"#ffffff\"\nforeground = \"#000000\"",
            true,
        )
        .unwrap();
        assert_eq!(mode, OmarchyMode::Dark);

        // theme_type beats light.mode file and background brightness.
        let (mode, _) = parse_colors_toml(
            "theme_type = \"dark\"\nbackground = \"#ffffff\"\nforeground = \"#000000\"",
            true,
        )
        .unwrap();
        assert_eq!(mode, OmarchyMode::Dark);

        // light.mode file beats dark background brightness.
        let (mode, _) =
            parse_colors_toml("background = \"#101010\"\nforeground = \"#eeeeee\"", true).unwrap();
        assert_eq!(mode, OmarchyMode::Light);

        // Background brightness > 382 selects Light; <= 382 selects Dark.
        let (mode, _) =
            parse_colors_toml("background = \"#808080\"\nforeground = \"#111111\"", false).unwrap();
        assert_eq!(mode, OmarchyMode::Light);

        let (mode, _) =
            parse_colors_toml("background = \"#7f7f7f\"\nforeground = \"#eeeeee\"", false).unwrap();
        assert_eq!(mode, OmarchyMode::Dark);
    }

    #[test]
    fn returns_none_when_background_and_foreground_missing() {
        assert!(parse_colors_toml("accent = \"#7aa2f7\"\nred = \"#f7768e\"", false).is_none());
        assert!(parse_colors_toml("", false).is_none());
    }

    #[test]
    fn minimal_palette_uses_safe_fallback_hues() {
        let (_, p) =
            parse_colors_toml("background = \"#111111\"\nforeground = \"#eeeeee\"", false).unwrap();
        assert_eq!(p.red, FALLBACK_RED);
        assert_eq!(p.green, FALLBACK_GREEN);
        assert_eq!(p.yellow, FALLBACK_YELLOW);
        assert_eq!(p.blue, FALLBACK_BLUE);
        assert_eq!(p.magenta, FALLBACK_MAGENTA);
        assert_eq!(p.cyan, FALLBACK_CYAN);
        assert_eq!(p.accent, "#eeeeee");
    }

    #[test]
    fn parses_shell_toml_borders_gradients_roles_and_user_overrides() {
        let (_, palette) = parse_colors_toml(TOKYO_NIGHT, false).unwrap();
        let theme_shell = r##"
[hyprland]
active-border = "45deg rgba(8a8588ee) rgba(e2dddcee)"
active-border-foreground = "rgb(7aa2f7)"

[controls]
normal-border = "foreground"
normal-border-alpha = 0.4
focus-border = "#FAFCFB"
focus-border-alpha = 0.25

[popups]
border = "hyprland.active-border"
border-alpha = 1.0
"##;
        let user_shell = r##"
[controls]
focus-border = "accent"
focus-border-alpha = 0.8
"##;
        let borders = parse_shell_toml_borders(Some(theme_shell), Some(user_shell), &palette);
        assert_eq!(
            borders.active_border.as_deref(),
            Some("rgba(138, 133, 136, 0.933)")
        );
        assert_eq!(
            borders.control_border.as_deref(),
            Some("rgba(169, 177, 214, 0.4)")
        );
        assert_eq!(
            borders.focus_border.as_deref(),
            Some("rgba(122, 162, 247, 0.8)")
        );
        assert_eq!(
            borders.popup_border.as_deref(),
            Some("rgba(138, 133, 136, 0.933)")
        );
    }

    #[test]
    fn shell_toml_handles_cycles_and_hex_alpha() {
        let (_, palette) = parse_colors_toml(TOKYO_NIGHT, false).unwrap();
        let cyclic = r##"
[hyprland]
active-border = "popups.border"

[popups]
border = "hyprland.active-border"

[controls]
normal-border = "#ff000080"
normal-border-alpha = 0.5
focus-border = "rgb(7aa2f7)"
"##;
        let borders = parse_shell_toml_borders(Some(cyclic), None, &palette);
        assert_eq!(borders.active_border, None);
        assert_eq!(borders.popup_border, None);
        assert_eq!(
            borders.control_border.as_deref(),
            Some("rgba(255, 0, 0, 0.251)")
        );
        assert_eq!(borders.focus_border.as_deref(), Some("#7aa2f7"));
    }

    #[test]
    fn formats_theme_display_names() {
        assert_eq!(
            format_theme_display_name("tokyo-night").as_deref(),
            Some("Tokyo Night")
        );
        assert_eq!(
            format_theme_display_name("starship\n").as_deref(),
            Some("Starship")
        );
        assert_eq!(
            format_theme_display_name("catppuccin-latte").as_deref(),
            Some("Catppuccin Latte")
        );
        assert_eq!(format_theme_display_name("   \n"), None);
    }

    #[test]
    fn detects_omarchy_os_release() {
        assert!(is_omarchy_os_release(
            "NAME=\"Omarchy\"\nID=omarchy\nID_LIKE=arch\n"
        ));
        assert!(is_omarchy_os_release("ID=\"omarchy\"\n"));
        assert!(is_omarchy_os_release("ID='omarchy'\n"));
        assert!(!is_omarchy_os_release("ID=arch\nLOGO=omarchy\n"));
        assert!(!is_omarchy_os_release("# ID=omarchy\nID=ubuntu\n"));
    }

    #[test]
    fn snapshot_serializes_with_expected_camel_case_keys() {
        let (mode, palette) = parse_colors_toml(TOKYO_NIGHT, false).unwrap();
        let snapshot = OmarchyThemeSnapshot {
            available: true,
            theme_name: Some("Tokyo Night".to_string()),
            mode,
            palette: Some(palette),
            chrome: OmarchyChrome {
                radius: 8,
                border_size: 2,
                active_border: Some("#7aa2f7".to_string()),
                control_border: None,
                focus_border: None,
                popup_border: None,
            },
        };
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["available"], true);
        assert_eq!(value["themeName"], "Tokyo Night");
        assert_eq!(value["mode"], "dark");
        assert_eq!(value["palette"]["darkBackground"], "#13141c");
        assert_eq!(value["palette"]["selectionForeground"], "#c0caf5");
        assert_eq!(value["chrome"]["borderSize"], 2);
        assert_eq!(value["chrome"]["activeBorder"], "#7aa2f7");
    }
}
