//! Workspace-scoped tools for the local coding agent.
//!
//! Every path is resolved under the folder the user picked. The agent cannot
//! read or write outside that folder.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager};

const MAX_LIST: usize = 250;
const MAX_DEPTH: usize = 5;
const MAX_READ_CHARS: usize = 48_000;
const MAX_WRITE_CHARS: usize = 400_000;
const MAX_SEARCH_HITS: usize = 40;
const MAX_SEARCH_FILES: usize = 800;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    "__pycache__",
    ".venv",
    "venv",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSession {
    pub path: String,
    pub model_id: Option<String>,
    pub context_length: u32,
}

fn workspace_path(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve app data dir: {e}"))?;
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    Ok(base.join("workspace.json"))
}

#[tauri::command]
pub fn get_workspace(app: AppHandle) -> Result<Option<WorkspaceSession>, String> {
    let path = workspace_path(&app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let session: WorkspaceSession =
        serde_json::from_str(&text).map_err(|e| format!("Invalid workspace.json: {e}"))?;
    Ok(Some(session))
}

#[tauri::command]
pub fn set_workspace(app: AppHandle, mut workspace: WorkspaceSession) -> Result<WorkspaceSession, String> {
    let root = PathBuf::from(&workspace.path);
    if !root.is_dir() {
        return Err("Choose a folder that exists.".into());
    }
    let canon = root
        .canonicalize()
        .map_err(|e| format!("Could not open that folder: {e}"))?;
    workspace.path = canon.display().to_string();
    workspace.context_length = workspace.context_length.clamp(512, 131_072);
    let text = serde_json::to_string_pretty(&workspace).map_err(|e| e.to_string())?;
    fs::write(workspace_path(&app)?, text).map_err(|e| e.to_string())?;
    Ok(workspace)
}

#[tauri::command]
pub fn run_agent_tool(root: String, name: String, arguments: serde_json::Value) -> Result<String, String> {
    let root = PathBuf::from(&root);
    if !root.is_dir() {
        return Err("Workspace folder is missing. Choose it again.".into());
    }
    match dispatch(&root, &name, &arguments) {
        Ok(output) => Ok(output),
        Err(err) => Ok(format!("Error: {err}")),
    }
}

fn dispatch(root: &Path, name: &str, args: &serde_json::Value) -> Result<String, String> {
    match name {
        "list_files" => {
            let rel = arg_str(args, "path").unwrap_or_else(|| ".".into());
            list_files(root, &rel)
        }
        "read_file" => {
            let rel = arg_str(args, "path").ok_or_else(|| "read_file needs a path".to_string())?;
            read_file(root, &rel)
        }
        "search" => {
            let query = arg_str(args, "query").ok_or_else(|| "search needs a query".to_string())?;
            let rel = arg_str(args, "path").unwrap_or_else(|| ".".into());
            search_text(root, &rel, &query)
        }
        "write_file" => {
            let rel = arg_str(args, "path").ok_or_else(|| "write_file needs a path".to_string())?;
            let content = arg_str(args, "content").ok_or_else(|| "write_file needs content".to_string())?;
            write_file(root, &rel, &content)
        }
        "apply_patch" => {
            let rel = arg_str(args, "path").ok_or_else(|| "apply_patch needs a path".to_string())?;
            let old = arg_str(args, "old").ok_or_else(|| "apply_patch needs old text".to_string())?;
            let new = arg_str(args, "new").ok_or_else(|| "apply_patch needs new text".to_string())?;
            apply_patch(root, &rel, &old, &new)
        }
        other => Err(format!("Unknown tool: {other}")),
    }
}

fn arg_str(args: &serde_json::Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| match v {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Null => None,
        other => Some(other.to_string()),
    })
}

fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let root = root
        .canonicalize()
        .map_err(|e| format!("Workspace is not available: {e}"))?;
    let rel = rel.trim().trim_start_matches(['/', '\\']);
    if rel.is_empty() || rel == "." {
        return Ok(root);
    }
    let relative = Path::new(rel);
    if relative.is_absolute() {
        return Err("Use a path inside the workspace.".into());
    }
    for component in relative.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            _ => return Err("That path leaves the workspace.".into()),
        }
    }
    let joined = root.join(relative);
    if joined.exists() {
        let canon = joined
            .canonicalize()
            .map_err(|e| format!("Could not open path: {e}"))?;
        if !canon.starts_with(&root) {
            return Err("That path leaves the workspace.".into());
        }
        return Ok(canon);
    }
    let parent = joined.parent().unwrap_or(&root);
    if !parent.exists() {
        // Walk up to an existing ancestor and confirm it stays inside the root.
        let mut ancestor = parent;
        while !ancestor.exists() {
            ancestor = ancestor.parent().unwrap_or(&root);
        }
        let ancestor = ancestor
            .canonicalize()
            .map_err(|e| format!("Could not open path: {e}"))?;
        if !ancestor.starts_with(&root) {
            return Err("That path leaves the workspace.".into());
        }
        return Ok(joined);
    }
    let parent_canon = parent
        .canonicalize()
        .map_err(|e| format!("Could not open path: {e}"))?;
    if !parent_canon.starts_with(&root) {
        return Err("That path leaves the workspace.".into());
    }
    let name = joined
        .file_name()
        .ok_or_else(|| "That path leaves the workspace.".to_string())?;
    Ok(parent_canon.join(name))
}

fn skip_dir(name: &str) -> bool {
    SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

fn plain_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    text.trim_start_matches(r"\\?\").replace('/', "\\")
}

fn to_rel(root: &Path, path: &Path) -> String {
    let stripped = path.strip_prefix(root).ok().map(|p| p.to_path_buf());
    let rel = if let Some(stripped) = stripped {
        stripped
    } else {
        let root_plain = plain_path(root);
        let path_plain = plain_path(path);
        let rest = path_plain
            .strip_prefix(&root_plain)
            .unwrap_or(&path_plain)
            .trim_start_matches(['\\', '/']);
        return rest.replace('\\', "/");
    };
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn list_files(root: &Path, rel: &str) -> Result<String, String> {
    let dir = resolve_inside(root, rel)?;
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    if !dir.is_dir() {
        return Err("That path is not a folder.".into());
    }
    let mut lines = Vec::new();
    walk_list(&root, &dir, 0, &mut lines);
    if lines.is_empty() {
        return Ok("(empty folder)".into());
    }
    let truncated = lines.len() > MAX_LIST;
    lines.truncate(MAX_LIST);
    let mut out = lines.join("\n");
    if truncated {
        out.push_str("\n…list truncated");
    }
    Ok(out)
}

fn walk_list(root: &Path, dir: &Path, depth: usize, out: &mut Vec<String>) {
    if out.len() >= MAX_LIST || depth > MAX_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= MAX_LIST {
            return;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".gitignore" {
            continue;
        }
        let rel = to_rel(root, &path);
        if path.is_dir() {
            if skip_dir(&name) {
                continue;
            }
            out.push(format!("{rel}/"));
            walk_list(root, &path, depth + 1, out);
        } else {
            out.push(rel);
        }
    }
}

fn read_file(root: &Path, rel: &str) -> Result<String, String> {
    let path = resolve_inside(root, rel)?;
    if !path.is_file() {
        return Err("File not found.".into());
    }
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.iter().take(512).any(|b| *b == 0) {
        return Err("That file looks binary.".into());
    }
    let text = String::from_utf8_lossy(&bytes).to_string();
    if text.chars().count() <= MAX_READ_CHARS {
        return Ok(text);
    }
    let clipped: String = text.chars().take(MAX_READ_CHARS).collect();
    Ok(format!("{clipped}\n…file truncated"))
}

fn write_file(root: &Path, rel: &str, content: &str) -> Result<String, String> {
    if content.chars().count() > MAX_WRITE_CHARS {
        return Err("File content is too large.".into());
    }
    let path = resolve_inside(root, rel)?;
    if path.is_dir() {
        return Err("That path is a folder.".into());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, content).map_err(|e| e.to_string())?;
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    Ok(format!("Wrote {}", to_rel(&root, &path)))
}

fn apply_patch(root: &Path, rel: &str, old: &str, new: &str) -> Result<String, String> {
    if old.is_empty() {
        return Err("old text is empty. Use write_file for a new file.".into());
    }
    let path = resolve_inside(root, rel)?;
    if !path.is_file() {
        return Err("File not found.".into());
    }
    let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let count = text.matches(old).count();
    if count == 0 {
        return Err("old text was not found. Read the file and match it exactly.".into());
    }
    if count > 1 {
        return Err(format!("old text matched {count} times. Include more surrounding lines."));
    }
    let updated = text.replacen(old, new, 1);
    if updated.chars().count() > MAX_WRITE_CHARS {
        return Err("Patched file would be too large.".into());
    }
    fs::write(&path, updated).map_err(|e| e.to_string())?;
    Ok(format!("Patched {rel}"))
}

fn search_text(root: &Path, rel: &str, query: &str) -> Result<String, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("search query is empty.".into());
    }
    let start = resolve_inside(root, rel)?;
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let mut hits = Vec::new();
    let mut seen = 0usize;
    walk_search(&root, &start, query, &mut hits, &mut seen);
    if hits.is_empty() {
        return Ok("No matches.".into());
    }
    Ok(hits.join("\n"))
}

fn walk_search(root: &Path, dir: &Path, query: &str, hits: &mut Vec<String>, seen: &mut usize) {
    if hits.len() >= MAX_SEARCH_HITS || *seen >= MAX_SEARCH_FILES {
        return;
    }
    if dir.is_file() {
        search_one(root, dir, query, hits, seen);
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(|e| e.ok()) {
        if hits.len() >= MAX_SEARCH_HITS || *seen >= MAX_SEARCH_FILES {
            return;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if skip_dir(&name) || name.starts_with('.') {
                continue;
            }
            walk_search(root, &path, query, hits, seen);
        } else {
            search_one(root, &path, query, hits, seen);
        }
    }
}

fn search_one(root: &Path, path: &Path, query: &str, hits: &mut Vec<String>, seen: &mut usize) {
    if hits.len() >= MAX_SEARCH_HITS || *seen >= MAX_SEARCH_FILES {
        return;
    }
    *seen += 1;
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if meta.len() > 1_000_000 {
        return;
    }
    let Ok(bytes) = fs::read(path) else {
        return;
    };
    if bytes.iter().take(512).any(|b| *b == 0) {
        return;
    }
    let text = String::from_utf8_lossy(&bytes);
    let needle = query.to_lowercase();
    for (idx, line) in text.lines().enumerate() {
        if hits.len() >= MAX_SEARCH_HITS {
            return;
        }
        if line.to_lowercase().contains(&needle) {
            let clipped: String = line.chars().take(200).collect();
            hits.push(format!("{}:{}: {clipped}", to_rel(root, path), idx + 1));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "loclm-agent-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_parent_escape() {
        let dir = scratch();
        let err = resolve_inside(&dir, "../secret.txt").unwrap_err();
        assert!(err.contains("workspace"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_read_and_patch_stay_inside() {
        let dir = scratch();
        write_file(&dir, "src/main.txt", "hello world\n").unwrap();
        let text = read_file(&dir, "src/main.txt").unwrap();
        assert!(text.contains("hello world"));
        apply_patch(&dir, "src/main.txt", "hello", "hi").unwrap();
        let text = read_file(&dir, "src/main.txt").unwrap();
        assert!(text.contains("hi world"));
        let listed = list_files(&dir, ".").unwrap();
        assert!(listed.contains("src/main.txt") || listed.contains("src\\main.txt") || listed.contains("src/"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_finds_line() {
        let dir = scratch();
        write_file(&dir, "note.txt", "alpha\nbeta token\n").unwrap();
        let hits = search_text(&dir, ".", "beta").unwrap();
        assert!(hits.contains("note.txt"));
        assert!(hits.contains("beta token"));
        let _ = fs::remove_dir_all(&dir);
    }
}
