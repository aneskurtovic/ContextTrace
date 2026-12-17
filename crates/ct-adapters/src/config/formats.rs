//! Format helpers shared by both agents' configuration layouts.

use ct_domain::config::FrontmatterField;
use yaml_rust2::{Yaml, YamlLoader};

/// A Markdown file's YAML frontmatter block, if it opens with one.
pub struct Frontmatter<'a> {
    pub yaml: &'a str,
    /// 1-based line on which the YAML starts.
    pub first_line: u32,
    /// Lines the frontmatter block occupies, including both fences.
    pub lines: u32,
}

pub fn split_frontmatter(text: &str) -> Option<Frontmatter<'_>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let rest = text
        .strip_prefix("---\r\n")
        .or_else(|| text.strip_prefix("---\n"))?;
    let mut offset = 0;
    for (index, line) in rest.split_inclusive('\n').enumerate() {
        if line.trim_end_matches(['\r', '\n']) == "---" {
            return Some(Frontmatter {
                yaml: &rest[..offset],
                first_line: 2,
                // The opening `---`, the YAML lines, and this closing line.
                lines: index as u32 + 2,
            });
        }
        offset += line.len();
    }
    None
}

/// The text after the frontmatter block, or the whole text.
pub fn body(text: &str) -> &str {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    if let Some(rest) = text
        .strip_prefix("---\r\n")
        .or_else(|| text.strip_prefix("---\n"))
    {
        let mut offset = 0;
        for line in rest.split_inclusive('\n') {
            offset += line.len();
            if line.trim_end_matches(['\r', '\n']) == "---" {
                return &rest[offset..];
            }
        }
    }
    text
}

/// A frontmatter parse failure with the 1-based line in the file.
#[derive(Debug)]
pub struct YamlProblem {
    pub message: String,
    pub line: Option<u32>,
}

/// Parsed top-level frontmatter keys, in order, with values rendered for display.
pub fn parse_frontmatter(
    front: &Frontmatter<'_>,
    known: &[&str],
) -> Result<Vec<FrontmatterField>, YamlProblem> {
    let documents = YamlLoader::load_from_str(front.yaml).map_err(|error| YamlProblem {
        message: error.info().to_string(),
        line: Some(front.first_line + error.marker().line() as u32),
    })?;
    let Some(document) = documents.into_iter().next() else {
        return Ok(Vec::new());
    };
    let Yaml::Hash(map) = document else {
        if matches!(document, Yaml::Null) {
            return Ok(Vec::new());
        }
        return Err(YamlProblem {
            message: "frontmatter is not a mapping of keys to values".into(),
            line: Some(front.first_line),
        });
    };
    Ok(map
        .into_iter()
        .map(|(key, value)| {
            let key = match key {
                Yaml::String(key) => key,
                other => render(&other),
            };
            FrontmatterField {
                known: known.contains(&key.as_str()),
                value: render(&value),
                key,
            }
        })
        .collect())
}

/// Look up one parsed frontmatter field.
pub fn field<'a>(fields: &'a [FrontmatterField], key: &str) -> Option<&'a str> {
    fields
        .iter()
        .find(|field| field.key == key)
        .map(|field| field.value.as_str())
}

fn render(value: &Yaml) -> String {
    match value {
        Yaml::String(text) | Yaml::Real(text) => text.clone(),
        Yaml::Integer(number) => number.to_string(),
        Yaml::Boolean(flag) => flag.to_string(),
        Yaml::Null => String::new(),
        Yaml::Array(items) => {
            let inner: Vec<String> = items.iter().map(render).collect();
            format!("[{}]", inner.join(", "))
        }
        Yaml::Hash(map) => {
            let inner: Vec<String> = map
                .iter()
                .map(|(key, value)| format!("{}: {}", render(key), render(value)))
                .collect();
            format!("{{{}}}", inner.join(", "))
        }
        Yaml::Alias(_) | Yaml::BadValue => "?".into(),
    }
}

/// Values of a frontmatter list field such as `paths:`; a single string
/// counts as a one-item list.
pub fn list_values(front: &Frontmatter<'_>, key: &str) -> Option<Vec<String>> {
    let documents = YamlLoader::load_from_str(front.yaml).ok()?;
    let document = documents.into_iter().next()?;
    match &document[key] {
        Yaml::Array(items) => Some(
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect(),
        ),
        Yaml::String(single) => Some(
            single
                .split(',')
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect(),
        ),
        _ => None,
    }
}

#[derive(Debug)]
pub struct SyntaxProblem {
    pub message: String,
    pub line: Option<u32>,
}

pub fn json_problem(text: &str) -> Option<SyntaxProblem> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    serde_json::from_str::<serde_json::Value>(text)
        .err()
        .map(|error| SyntaxProblem {
            message: error.to_string(),
            line: Some(error.line() as u32),
        })
}

pub fn toml_problem(text: &str) -> Option<SyntaxProblem> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    text.parse::<toml_edit::DocumentMut>()
        .err()
        .map(|error| SyntaxProblem {
            line: error
                .span()
                .map(|span| text[..span.start.min(text.len())].matches('\n').count() as u32 + 1),
            message: error.message().to_string(),
        })
}

/// Remove HTML comments outside fenced code blocks. Claude strips block-level
/// comments before injecting a memory file.
pub fn strip_html_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_fence = false;
    let mut in_comment = false;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if !in_comment && (trimmed.starts_with("```") || trimmed.starts_with("~~~")) {
            in_fence = !in_fence;
            out.push_str(line);
            continue;
        }
        if in_fence {
            out.push_str(line);
            continue;
        }
        let mut rest = line;
        loop {
            if in_comment {
                match rest.find("-->") {
                    Some(end) => {
                        rest = &rest[end + 3..];
                        in_comment = false;
                    }
                    None => {
                        rest = "";
                        break;
                    }
                }
            } else {
                match rest.find("<!--") {
                    Some(start) => {
                        out.push_str(&rest[..start]);
                        rest = &rest[start + 4..];
                        in_comment = true;
                    }
                    None => break,
                }
            }
        }
        if !in_comment || !rest.is_empty() {
            out.push_str(rest);
        }
    }
    out
}

/// `@path` imports in a Claude memory file, with 1-based line numbers.
/// Fenced blocks and inline code spans are skipped, as Claude skips them.
pub fn claude_imports(text: &str) -> Vec<(String, u32)> {
    let mut imports = Vec::new();
    let mut in_fence = false;
    for (index, line) in text.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let mut in_code = false;
        let chars: Vec<char> = line.chars().collect();
        let mut position = 0;
        while position < chars.len() {
            let current = chars[position];
            if current == '`' {
                in_code = !in_code;
                position += 1;
                continue;
            }
            let preceded_by_space = position == 0 || chars[position - 1].is_whitespace();
            if !in_code && current == '@' && preceded_by_space {
                let mut path = String::new();
                let mut cursor = position + 1;
                while cursor < chars.len() {
                    let next = chars[cursor];
                    if next == '\\' && chars.get(cursor + 1) == Some(&' ') {
                        path.push(' ');
                        cursor += 2;
                        continue;
                    }
                    if next.is_whitespace() || next == '`' {
                        break;
                    }
                    path.push(next);
                    cursor += 1;
                }
                let path = path
                    .trim_end_matches([',', ';', ':', ')', '!', '?', '.', ']'])
                    .to_string();
                if !path.is_empty() && !path.starts_with(['"', '\'']) {
                    imports.push((path, index as u32 + 1));
                }
                position = cursor;
                continue;
            }
            position += 1;
        }
    }
    imports
}

/// Whether an `@token` looks like a file path rather than a mention.
pub fn looks_like_path(token: &str) -> bool {
    token.contains('/') || token.contains('\\') || token.contains('.') || token.starts_with('~')
}

pub fn line_count(text: &str) -> u64 {
    if text.is_empty() {
        0
    } else {
        text.lines().count() as u64
    }
}

pub fn char_count(text: &str) -> u64 {
    text.chars().count() as u64
}

/// JSON rendering of a settings value, shortened for display.
pub fn render_json(value: &serde_json::Value) -> String {
    let text = value.to_string();
    if text.chars().count() > 200 {
        let short: String = text.chars().take(200).collect();
        format!("{short}…")
    } else {
        text
    }
}

pub fn render_toml(item: &toml_edit::Item) -> String {
    let text = match item {
        toml_edit::Item::Value(value) => value.to_string().trim().to_string(),
        toml_edit::Item::Table(table) => format!("{{{}}}", table.to_string().trim()),
        toml_edit::Item::ArrayOfTables(array) => format!("[{} tables]", array.len()),
        toml_edit::Item::None => String::new(),
    };
    if text.chars().count() > 200 {
        let short: String = text.chars().take(200).collect();
        format!("{short}…")
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmatter_is_split_and_parsed_with_line_numbers() {
        let text = "---\nname: grill\ndescription: Ask hard questions\npaths:\n  - src/**/*.rs\n---\n# Body\n";
        let front = split_frontmatter(text).unwrap();
        let fields = parse_frontmatter(&front, &["name", "description"]).unwrap();
        assert_eq!(field(&fields, "name"), Some("grill"));
        assert!(fields.iter().any(|f| f.key == "paths" && !f.known));
        assert_eq!(list_values(&front, "paths").unwrap(), vec!["src/**/*.rs"]);
        assert_eq!(body(text), "# Body\n");

        let broken = "---\nname: [unclosed\n---\n";
        let front = split_frontmatter(broken).unwrap();
        let problem = parse_frontmatter(&front, &[]).err().unwrap();
        assert!(problem.line.is_some());
        assert!(split_frontmatter("# no frontmatter").is_none());
        assert!(split_frontmatter("---\nnot closed\n").is_none());
    }

    #[test]
    fn imports_skip_code_mentions_and_quotes() {
        let text = "See @AGENTS.md and @docs/guide.md.\n`@not/this.md`\n```\n@fenced.md\n```\nmail me@example.com\n@~/.claude/my.md\n\"@quoted.md\"\n@spaced\\ name.md\n";
        let imports = claude_imports(text);
        let written: Vec<&str> = imports.iter().map(|(path, _)| path.as_str()).collect();
        assert_eq!(
            written,
            vec![
                "AGENTS.md",
                "docs/guide.md",
                "~/.claude/my.md",
                "spaced name.md"
            ]
        );
        assert_eq!(imports[2].1, 7);
    }

    #[test]
    fn html_comments_are_stripped_outside_fences() {
        let text = "keep <!-- drop --> this\n<!--\nmulti\n-->\n```\n<!-- code -->\n```\n";
        assert_eq!(
            strip_html_comments(text),
            "keep  this\n\n```\n<!-- code -->\n```\n"
        );
    }

    #[test]
    fn syntax_problems_report_lines() {
        assert!(json_problem("{\"a\": 1}").is_none());
        assert_eq!(json_problem("{\n\"a\": }").unwrap().line, Some(2));
        assert!(toml_problem("a = 1\n[b]\nc = \"x\"").is_none());
        assert_eq!(toml_problem("a = 1\nb = \n").unwrap().line, Some(2));
    }
}
